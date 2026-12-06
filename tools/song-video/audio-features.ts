/**
 * 音频特征离线分析 —— 整首歌的确定性「节奏时间线」。
 *
 * 为什么需要它：实时频谱（AnalyserNode）只给「此刻」。流星这类依赖「历史」的效果
 * （随能量加减速的位移、踩着鼓点诞生的粒子）如果逐帧累积速度，预览 / 导出 / 拖动
 * 进度条三者的画面就对不上。这里在选歌后一次性算完整首歌：
 *   频段能量包络 + 总能量 + 乐段能量 + 起音（鼓点）列表 + 能量前缀和，
 * 任意时刻 t 的特征都能 O(1) 查询 → 效果代码可以写成纯时间函数，逐帧一致。
 *
 * 纯计算模块（不依赖 DOM / Web Audio）：输入只需 AudioBuffer 的只读切片接口，便于单测。
 * 实现：1024 点 FFT、帧移 512（≈11.6ms@44.1k），分段让出主线程，选歌时不卡界面。
 */

export interface AnalyzableAudio {
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly length: number;
  getChannelData(channel: number): Float32Array;
}

/** 一首歌的离线特征（全部为时间 → 数值的确定性查询） */
export interface AudioFeatures {
  /** 特征帧间隔（秒） */
  readonly hop: number;
  /** 特征帧数 */
  readonly frames: number;
  /** 音频时长（秒） */
  readonly duration: number;
  /** 频段数（低频在前，对数分桶） */
  readonly bandCount: number;
  /** 频段能量 0-255，[frame * bandCount + band]（快攻慢放平滑） */
  readonly bands: Uint8Array;
  /** 快速总能量 0-255（跟随鼓点） */
  readonly energy: Uint8Array;
  /** 乐段能量 0-255（约 1.1s 平均，区分主歌 / 副歌） */
  readonly level: Uint8Array;
  /** 低 / 中 / 高频包络 0-255 */
  readonly low: Uint8Array;
  readonly mid: Uint8Array;
  readonly high: Uint8Array;
  /** 能量前缀和（帧单位，0-255 刻度），长度 frames + 1 */
  readonly energyCum: Float64Array;
  /** 起音时间（秒，升序） */
  readonly onsetTimes: Float32Array;
  /** 起音强度 0-1（与 onsetTimes 一一对应） */
  readonly onsetStrength: Float32Array;
}

const FFT_SIZE = 1024;
const HOP_SECONDS = 512 / 44100;
/** 频段数：足以刻画音色起伏，又不至于拖慢离线分析 */
export const FEATURE_BANDS = 24;
/** 与 renderer.computeBands 同一条对数分桶曲线（低频细、高频粗） */
const BAND_POW = 1.6;
const BAND_HI_RATIO = 0.72;
/** 包络平滑：快攻慢放（比对称平滑更跟手） */
const ATTACK = 0.72;
const RELEASE = 0.8;
/** 频段 / 能量的归一化动态范围（dB）：按歌曲自身的高分位自动定标 */
const BAND_RANGE_DB = 30;
const ENERGY_RANGE_DB = 24;
/** 静音判定：相对峰值低于该值的帧不参与定标、不产生起音 */
const ACTIVE_BELOW_PEAK_DB = 40;
const LEVEL_WINDOW_SEC = 1.1;
/** 相邻起音最小间隔（秒）：更近的两个只保留更强的那个 */
const ONSET_GAP_SEC = 0.1;
/** 起音的绝对下限：响度加权的频谱正通量（dB）。打击乐起音通常在 10dB 以上 */
const FLUX_MIN_DB = 4;
/** 起音通量的频段地板：该频段 98 分位响度往下这么多的变化不参与起音判定 */
const FLUX_FLOOR_DB = 40;

const yieldToMain = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

// ─────────────────────────── FFT ───────────────────────────

/**
 * FFT 一律用 Float64：Float32 的舍入噪声会让低电平频段随帧相位抖动几个 dB，
 * 被逐频段自适应归一化放大后变成假起音（纯长音段尤其明显）。
 */
interface FftTables {
  cos: Float64Array;
  sin: Float64Array;
  window: Float64Array;
}

let tableCache: FftTables | null = null;

function fftTables(): FftTables {
  if (tableCache) return tableCache;
  const n = FFT_SIZE;
  const cos = new Float64Array(n);
  const sin = new Float64Array(n);
  const window = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)); // Hann
  }
  tableCache = { cos, sin, window };
  return tableCache;
}

/** 原地迭代 radix-2 FFT（实输入，虚部置 0 后调用） */
function fftInPlace(
  re: Float64Array,
  im: Float64Array,
  cos: Float64Array,
  sin: Float64Array,
): void {
  const n = re.length;
  // 位反转重排
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  // 蝶形
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0; j < half; j++) {
        const k = j * step;
        const wr = cos[k]!;
        const wi = -sin[k]!;
        const a = i + j;
        const b = a + half;
        const xr = re[b]! * wr - im[b]! * wi;
        const xi = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - xr;
        im[b] = im[a]! - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
}

/** 各频段在频谱上的起止 bin（长度 bandCount + 1） */
function bandEdges(count: number): Int32Array {
  const lo = 1; // 跳过 DC
  const hi = Math.max(lo + count, Math.floor((FFT_SIZE / 2) * BAND_HI_RATIO));
  const edges = new Int32Array(count + 1);
  for (let i = 0; i <= count; i++) {
    edges[i] = lo + Math.floor(Math.pow(i / count, BAND_POW) * (hi - lo));
  }
  // 兜底：每个频段至少 1 个 bin
  for (let i = 1; i <= count; i++) {
    if (edges[i]! <= edges[i - 1]!) edges[i] = edges[i - 1]! + 1;
  }
  return edges;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 已升序数组的分位值（线性插值） */
function percentile(sorted: ArrayLike<number>, p: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const x = (n - 1) * p;
  const lo = Math.floor(x);
  const hi = Math.ceil(x);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (x - lo);
}

function emptyFeatures(duration: number, hop: number): AudioFeatures {
  const frames = Math.max(1, Math.ceil(duration / hop));
  return {
    hop,
    frames,
    duration,
    bandCount: FEATURE_BANDS,
    bands: new Uint8Array(frames * FEATURE_BANDS),
    energy: new Uint8Array(frames),
    level: new Uint8Array(frames),
    low: new Uint8Array(frames),
    mid: new Uint8Array(frames),
    high: new Uint8Array(frames),
    energyCum: new Float64Array(frames + 1),
    onsetTimes: new Float32Array(0),
    onsetStrength: new Float32Array(0),
  };
}

// ─────────────────────────── 主流程 ───────────────────────────

export interface AnalyzeOptions {
  /** 每处理约 1000 帧让出一次主线程；测试可注入空实现 */
  yieldControl?: () => Promise<void>;
}

/**
 * 离线分析整首歌。结果只取决于音频样本本身（与播放位置、帧率无关），
 * 因此预览 / 导出 / 拖动进度条查到的特征完全一致。
 */
export async function analyzeAudioFeatures(
  audio: AnalyzableAudio,
  opts: AnalyzeOptions = {},
): Promise<AudioFeatures> {
  const yieldControl = opts.yieldControl ?? yieldToMain;
  const sr = audio.sampleRate;
  const len = audio.length;
  const nCh = Math.min(2, audio.numberOfChannels); // 多声道按前两声道混缩（5.1 罕见，视觉上足够）
  const hopSamples = Math.max(32, Math.round(sr * HOP_SECONDS));
  const hop = hopSamples / sr;
  const frames = Math.floor((len - FFT_SIZE) / hopSamples) + 1;
  if (nCh <= 0 || sr <= 0 || frames < 8) return emptyFeatures(len / sr, hop);

  const chans: Float32Array[] = [];
  for (let c = 0; c < nCh; c++) chans.push(audio.getChannelData(c));
  const ch0 = chans[0]!;
  const ch1 = chans.length > 1 ? chans[1]! : null;

  const B = FEATURE_BANDS;
  const edges = bandEdges(B);
  const { cos, sin, window } = fftTables();
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const bandDb = new Float32Array(frames * B);
  const rmsDb = new Float32Array(frames);

  // —— 1. 逐帧加窗 FFT → 频段 dB 与帧 RMS ——
  for (let n = 0; n < frames; n++) {
    const off = n * hopSamples;
    let sq = 0;
    if (!ch1) {
      for (let i = 0; i < FFT_SIZE; i++) {
        const v = ch0[off + i]!;
        re[i] = v * window[i]!;
        im[i] = 0;
        sq += v * v;
      }
    } else {
      for (let i = 0; i < FFT_SIZE; i++) {
        const v = (ch0[off + i]! + ch1[off + i]!) * 0.5;
        re[i] = v * window[i]!;
        im[i] = 0;
        sq += v * v;
      }
    }
    rmsDb[n] = 10 * Math.log10(sq / FFT_SIZE + 1e-20);
    fftInPlace(re, im, cos, sin);
    const row = n * B;
    for (let b = 0; b < B; b++) {
      let p = 0;
      for (let k = edges[b]!; k < edges[b + 1]!; k++) p += re[k]! * re[k]! + im[k]! * im[k]!;
      bandDb[row + b] = 10 * Math.log10(p + 1e-14);
    }
    if ((n & 1023) === 1023) await yieldControl();
  }

  // —— 2. 有效帧：静音段不参与定标、不产生起音 ——
  let peak = -Infinity;
  for (let n = 0; n < frames; n++) if (rmsDb[n]! > peak) peak = rmsDb[n]!;
  const active = new Uint8Array(frames);
  let activeCount = 0;
  for (let n = 0; n < frames; n++) {
    if (rmsDb[n]! > peak - ACTIVE_BELOW_PEAK_DB && rmsDb[n]! > -60) {
      active[n] = 1;
      activeCount++;
    }
  }
  if (activeCount === 0) return emptyFeatures(len / sr, hop);

  // —— 3. 频段归一化：按各频段自身 98 分位定标（抵消频谱倾斜，高频也有可见起伏） ——
  const scratch = new Float32Array(activeCount);
  const bandFloor = new Float32Array(B);
  const bandScale = new Float32Array(B);
  /** 起音通量的频段权重：按各频段响度开方加权（低频鼓点与踩镲都能触发，又不互相盖过） */
  const bandWeight = new Float32Array(B);
  /** 起音通量的频段地板（dB）：该频段响度 −40dB，之下的深谷回升不算起音 */
  const bandFluxFloor = new Float32Array(B);
  let weightSum = 0;
  for (let b = 0; b < B; b++) {
    let m = 0;
    for (let n = 0; n < frames; n++) if (active[n]) scratch[m++] = bandDb[n * B + b]!;
    const sorted = scratch.subarray(0, m);
    sorted.sort();
    const p98 = percentile(sorted, 0.98);
    const p50 = percentile(sorted, 0.5);
    bandFloor[b] = p98 - BAND_RANGE_DB;
    // 几乎不起伏的频段（持续铺底的和声 / 底噪）压暗，避免归一化把噪声放大成闪烁
    bandScale[b] = p98 - p50 < 10 ? 0.35 : 1;
    const w = Math.sqrt(Math.pow(10, p98 / 10));
    bandWeight[b] = w;
    bandFluxFloor[b] = p98 - FLUX_FLOOR_DB;
    weightSum += w;
  }
  for (let b = 0; b < B; b++) bandWeight[b] = bandWeight[b]! / (weightSum || 1);

  // —— 4. 总能量归一化（按 97 分位定标） ——
  let m = 0;
  for (let n = 0; n < frames; n++) if (active[n]) scratch[m++] = rmsDb[n]!;
  const sortedRms = scratch.subarray(0, m);
  sortedRms.sort();
  const energyFloor = percentile(sortedRms, 0.97) - ENERGY_RANGE_DB;

  // —— 5. 包络平滑（快攻慢放） ——
  const bands = new Uint8Array(frames * B);
  const energy = new Uint8Array(frames);
  const low = new Uint8Array(frames);
  const mid = new Uint8Array(frames);
  const high = new Uint8Array(frames);
  const prev = new Float32Array(B);
  let prevE = 0;
  const LOW_TO = 3; // 低频：频段 0-2
  const MID_TO = 11; // 中频：频段 3-10；其余为高频
  for (let n = 0; n < frames; n++) {
    const row = n * B;
    if (active[n]) {
      for (let b = 0; b < B; b++) {
        const raw = clamp01((bandDb[row + b]! - bandFloor[b]!) / BAND_RANGE_DB) * bandScale[b]!;
        prev[b] = raw > prev[b]! ? prev[b]! + (raw - prev[b]!) * ATTACK : prev[b]! * RELEASE;
      }
      const raw = clamp01((rmsDb[n]! - energyFloor) / ENERGY_RANGE_DB);
      prevE = raw > prevE ? prevE + (raw - prevE) * ATTACK : prevE * RELEASE;
    } else {
      for (let b = 0; b < B; b++) prev[b] = prev[b]! * RELEASE;
      prevE *= RELEASE;
    }
    let lo = 0;
    let mi = 0;
    let hi = 0;
    for (let b = 0; b < B; b++) {
      const v = prev[b]!;
      bands[row + b] = Math.round(v * 255);
      if (b < LOW_TO) lo += v;
      else if (b < MID_TO) mi += v;
      else hi += v;
    }
    energy[n] = Math.round(prevE * 255);
    low[n] = Math.round((lo / LOW_TO) * 255);
    mid[n] = Math.round((mi / (MID_TO - LOW_TO)) * 255);
    high[n] = Math.round((hi / (B - MID_TO)) * 255);
  }

  // —— 6. 乐段能量：约 1.1s 居中滑动平均 ——
  const level = new Uint8Array(frames);
  const half = Math.max(1, Math.round(LEVEL_WINDOW_SEC / hop / 2));
  let sum = 0;
  for (let n = -half; n <= half; n++) sum += energy[Math.min(frames - 1, Math.max(0, n))]!;
  for (let n = 0; n < frames; n++) {
    const add = energy[Math.min(frames - 1, n + half)]!;
    const sub = energy[Math.max(0, n - half - 1)]!;
    sum += add - sub;
    level[n] = Math.round(sum / (half * 2 + 1));
  }

  // —— 7. 起音：响度加权正通量 → 局部极大 + 自适应阈值 → 最小间隔 ——
  const flux = new Float32Array(frames);
  const FLUX_LAG = 2;
  for (let n = FLUX_LAG; n < frames; n++) {
    if (!active[n] || !active[n - FLUX_LAG]) continue;
    const row = n * B;
    const prevRow = row - FLUX_LAG * B;
    let f = 0;
    for (let b = 0; b < B; b++) {
      // 钳在频段地板上再作差：衰减尾迹与稳态音的干涉会让低电平逐帧摆动十几 dB，
      // 那是深谷里的回声，不是新的声音进来
      const d =
        Math.max(bandDb[row + b]!, bandFluxFloor[b]!) -
        Math.max(bandDb[prevRow + b]!, bandFluxFloor[b]!);
      if (d > 0) f += d * bandWeight[b]!;
    }
    flux[n] = f;
  }
  // 局部均值用前缀和求（±0.3s 窗口）
  const fluxCum = new Float64Array(frames + 1);
  for (let n = 0; n < frames; n++) fluxCum[n + 1] = fluxCum[n]! + flux[n]!;
  const win = Math.max(2, Math.round(0.3 / hop));
  const localMean = (n: number): number => {
    const a = Math.max(0, n - win);
    const b = Math.min(frames - 1, n + win);
    return (fluxCum[b + 1]! - fluxCum[a]!) / (b - a + 1);
  };

  const candN: number[] = [];
  const candS: number[] = [];
  let fluxRef: number;
  {
    let k = 0;
    for (let n = 0; n < frames; n++) if (flux[n]! > 0) scratch[k++] = flux[n]!;
    const sortedFlux = scratch.subarray(0, k);
    sortedFlux.sort();
    fluxRef = percentile(sortedFlux, 0.95);
  }
  if (fluxRef > 0) {
    const PEAK_R = 3;
    for (let n = PEAK_R; n < frames - PEAK_R; n++) {
      const v = flux[n]!;
      // 绝对下限：加权通量至少 4dB——长音尾迹 / 持续音色的 1-2dB 抖动不算起音
      if (v < FLUX_MIN_DB || !active[n]) continue;
      let isPeak = true;
      for (let j = -PEAK_R; j <= PEAK_R && isPeak; j++) {
        if (j !== 0 && flux[n + j]! > v) isPeak = false;
      }
      if (!isPeak) continue;
      const mean = localMean(n);
      if (v <= mean * 1.3) continue;
      candN.push(n);
      candS.push(clamp01((v - mean) / Math.max(1e-6, fluxRef - mean)));
    }
  }
  // 最小间隔：过近的起音只留更强的
  const keepN: number[] = [];
  const keepS: number[] = [];
  const gapFrames = ONSET_GAP_SEC / hop;
  for (let i = 0; i < candN.length; i++) {
    const n = candN[i]!;
    const s = candS[i]!;
    const last = keepN.length - 1;
    if (last >= 0 && n - keepN[last]! < gapFrames) {
      if (s > keepS[last]!) {
        keepN[last] = n;
        keepS[last] = s;
      }
      continue;
    }
    keepN.push(n);
    keepS.push(s);
  }
  const onsetTimes = new Float32Array(keepN.length);
  const onsetStrength = new Float32Array(keepN.length);
  for (let i = 0; i < keepN.length; i++) {
    // 报窗口中心时刻：命中落进窗口 [s, s+23ms) 时即触发，按窗口起点报会系统性偏早约半窗
    onsetTimes[i] = keepN[i]! * hop + FFT_SIZE / (2 * sr);
    onsetStrength[i] = keepS[i]!;
  }

  // —— 8. 能量前缀和（O(1) 区间积分） ——
  const energyCum = new Float64Array(frames + 1);
  for (let n = 0; n < frames; n++) energyCum[n + 1] = energyCum[n]! + energy[n]!;

  return {
    hop,
    frames,
    duration: len / sr,
    bandCount: B,
    bands,
    energy,
    level,
    low,
    mid,
    high,
    energyCum,
    onsetTimes,
    onsetStrength,
  };
}

// ─────────────────────────── 查询函数（全部确定性） ───────────────────────────

/** 曲线在时刻 t 的值（0-1，帧间线性插值；越界取端点） */
export function sampleCurve(f: AudioFeatures, curve: Uint8Array, t: number): number {
  const n = f.frames;
  if (n <= 0) return 0;
  const x = t / f.hop;
  if (x <= 0) return (curve[0] ?? 0) / 255;
  if (x >= n - 1) return (curve[n - 1] ?? 0) / 255;
  const i = Math.floor(x);
  const fr = x - i;
  return (curve[i]! * (1 - fr) + curve[i + 1]! * fr) / 255;
}

/** 第 band 个频段（0 起，低频在前）在时刻 t 的能量 0-1 */
export function sampleFeatureBand(f: AudioFeatures, t: number, band: number): number {
  const B = f.bandCount;
  const i = band < 0 ? 0 : band >= B ? B - 1 : band;
  const n = f.frames;
  if (n <= 0) return 0;
  const x = t / f.hop;
  if (x <= 0) return f.bands[i]! / 255;
  if (x >= n - 1) return f.bands[(n - 1) * B + i]! / 255;
  const k = Math.floor(x);
  const fr = x - k;
  return (f.bands[k * B + i]! * (1 - fr) + f.bands[(k + 1) * B + i]! * fr) / 255;
}

/** 能量曲线的原函数（帧单位，0-255 刻度）：分段线性 → 分段二次 */
function energyAntiderivative(f: AudioFeatures, x: number): number {
  const n = f.frames;
  const xc = x < 0 ? 0 : x > n - 1 ? n - 1 : x;
  const i = Math.floor(xc);
  const fr = xc - i;
  const c0 = f.energy[i]!;
  const c1 = f.energy[Math.min(n - 1, i + 1)]!;
  return f.energyCum[i]! + fr * c0 + 0.5 * fr * fr * (c1 - c0);
}

/** [t0, t1] 内的平均能量 0-1（梯形积分，O(1)；用于「随音乐加减速」的位移） */
export function featureEnergyMean(f: AudioFeatures, t0: number, t1: number): number {
  if (f.frames <= 0) return 0;
  if (t1 <= t0) return sampleCurve(f, f.energy, t0);
  const a = t0 / f.hop;
  const b = t1 / f.hop;
  return (energyAntiderivative(f, b) - energyAntiderivative(f, a)) / ((b - a) * 255);
}

/** 起音下标区间 [lo, hi)：时间落在 [t0, t1] 内（二分查找） */
export function onsetRange(f: AudioFeatures, t0: number, t1: number): [number, number] {
  const times = f.onsetTimes;
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! < t0) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t1) lo = mid + 1;
    else hi = mid;
  }
  return [start, lo];
}

/**
 * 节拍脉冲：最近一次起音处为该起音强度，随后在 decay 秒内线性衰减到 0。
 * 最适合做「跟着鼓点跳」：scale = 1 + fx.pulse(t) * 0.3
 */
export function onsetPulse(f: AudioFeatures, t: number, decay = 0.35): number {
  const [a, b] = onsetRange(f, t - decay, t);
  let best = 0;
  for (let i = b - 1; i >= a; i--) {
    const v = f.onsetStrength[i]! * (1 - (t - f.onsetTimes[i]!) / decay);
    if (v > best) best = v;
  }
  return best;
}

// ─────────────────────────── 给效果代码用的查询对象 ───────────────────────────

/** 效果代码（内置 / AI 生成）可调用的音频特征接口 */
export interface AudioFeatureQuery {
  /** false = 歌曲尚未分析完成，以下接口返回中性的待机律动（仍是确定性的） */
  readonly ready: boolean;
  /** 瞬时能量 0-1（跟随鼓点） */
  energy(t: number): number;
  /** 乐段能量 0-1（约 1.1s 平均） */
  level(t: number): number;
  low(t: number): number;
  mid(t: number): number;
  high(t: number): number;
  /** 第 i 个频段（共 24 个，低频在前）0-1 */
  band(i: number, t: number): number;
  /** 节拍脉冲：起音处为强度，decay 秒内衰减到 0 */
  pulse(t: number, decay?: number): number;
  /** [t0, t1] 平均能量 0-1（随音乐加减速的位移用它积分） */
  integral(t0: number, t1: number): number;
  /** [t0, t1] 内的起音（时间升序） */
  onsets(t0: number, t1: number): Array<{ t: number; strength: number }>;
}

/** 待机节拍周期（秒）：未分析 / 无音频时按这个周期给确定性脉冲与起音 */
export const IDLE_BEAT_SEC = 0.6;

/** 未分析完成时的待机律动：缓慢呼吸 + 柔和起伏，保证画面「活着」但不乱跳 */
export function idleEnergy(t: number): number {
  return clamp01(0.42 + 0.16 * Math.sin(t * 5.1) + 0.1 * Math.sin(t * 0.7));
}

/** idleEnergy 在 [t0, t1] 上的平均值（闭式积分，不采样） */
function idleEnergyMean(t0: number, t1: number): number {
  const d = t1 - t0;
  if (d <= 1e-6) return idleEnergy(t0);
  const area =
    0.42 * d +
    (0.16 * (Math.cos(5.1 * t0) - Math.cos(5.1 * t1))) / 5.1 +
    (0.1 * (Math.cos(0.7 * t0) - Math.cos(0.7 * t1))) / 0.7;
  return clamp01(area / d);
}

/** 由离线特征创建查询对象；传 null 得到确定性的待机版本 */
export function createFeatureQuery(features: AudioFeatures | null): AudioFeatureQuery {
  if (!features) {
    return {
      ready: false,
      energy: idleEnergy,
      level: (t) => 0.45 + 0.1 * Math.sin(t * 0.7),
      low: (t) => idleEnergy(t) * 0.9,
      mid: (t) => 0.4 + 0.12 * Math.sin(t * 3.3 + 1),
      high: (t) => 0.35 + 0.15 * Math.sin(t * 4.7 + 2),
      band: (i, t) => 0.3 + 0.25 * Math.sin(t * 4.2 + i * 0.9) + 0.15 * Math.sin(t * 2.1),
      pulse: (t, decay = 0.35) => {
        const phase = (((t / IDLE_BEAT_SEC) % 1) + 1) % 1;
        return Math.max(0, 1 - (phase * IDLE_BEAT_SEC) / Math.max(1e-6, decay));
      },
      integral: (t0, t1) => idleEnergyMean(t0, t1),
      // 待机起音：固定周期的节拍，依赖 fx.onsets 的效果代码在分析完成前也有东西可画
      onsets: (t0, t1) => {
        const out: Array<{ t: number; strength: number }> = [];
        for (
          let k = Math.max(0, Math.ceil(t0 / IDLE_BEAT_SEC - 1e-9));
          k * IDLE_BEAT_SEC <= t1;
          k++
        ) {
          out.push({ t: k * IDLE_BEAT_SEC, strength: k % 4 === 0 ? 1 : k % 2 === 0 ? 0.8 : 0.55 });
        }
        return out;
      },
    };
  }
  const f = features;
  return {
    ready: true,
    energy: (t) => sampleCurve(f, f.energy, t),
    level: (t) => sampleCurve(f, f.level, t),
    low: (t) => sampleCurve(f, f.low, t),
    mid: (t) => sampleCurve(f, f.mid, t),
    high: (t) => sampleCurve(f, f.high, t),
    band: (i, t) => sampleFeatureBand(f, t, i),
    pulse: (t, decay) => onsetPulse(f, t, decay),
    integral: (t0, t1) => featureEnergyMean(f, t0, t1),
    onsets: (t0, t1) => {
      const [a, b] = onsetRange(f, t0, t1);
      const out: Array<{ t: number; strength: number }> = [];
      for (let i = a; i < b; i++) {
        out.push({ t: f.onsetTimes[i]!, strength: f.onsetStrength[i]! });
      }
      return out;
    },
  };
}
