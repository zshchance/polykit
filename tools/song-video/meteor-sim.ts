/**
 * 流星确定性模拟 —— 纯时间函数，不含任何跨帧状态。
 *
 * 流星「何时诞生、走到哪、拖多长」全部由 (时刻 t, 离线音频特征, 场景参数) 决定：
 *   - 诞生：两类来源。
 *     ① 鼓点流星：离线分析出的每个起音（鼓点 / 拨弦）按强度与密度阈值筛选后诞生，
 *        强拍一次迸出 2-4 颗 = 流星雨；出生瞬间带一段指数衰减的「助推」，
 *        所以是踩着鼓点窜出去再放缓——这是「随音乐加减速」的第一层。
 *     ② 过场流星：按恒定速率的确定性时间表诞生，保证前奏 / 间奏 / 静音段天空不空。
 *   - 位移：速度 = 基础速度 × (0.55 + 1.05 × 能量)。位移是对能量的积分，用特征里的
 *     能量前缀和 O(1) 求出——副歌能量高流星就冲得快，主歌就缓；拖尾取「一段时间之前
 *     的位置」，所以冲得快时尾迹自然拉长，慢时收短。
 *   - 抖动：由渲染层按瞬时高频能量做垂直于轨迹的确定性颤动（见 meteor-scene.ts）。
 *
 * 因为没有跨帧累积，预览（实时播放）/ 导出（逐帧录制）/ 拖动进度条看到的流星完全一致。
 * 纯计算模块，不依赖 DOM，便于单测。
 */

import {
  featureEnergyMean,
  idleEnergy,
  onsetRange,
  sampleCurve,
  type AudioFeatures,
} from './audio-features';
import type { SceneOptions } from './options';

/** 流星最长寿命（秒）：决定需要回看的起音窗口 */
export const METEOR_MAX_LIFE = 3.6;
/** 同屏流星上限（超出时先丢最老的过场流星） */
export const MAX_METEORS = 18;
/** 出生助推的时间常数（秒） */
const BOOST_TAU = 0.28;

const DEG = Math.PI / 180;
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 确定性伪随机 0-1（整数下标 + 盐；禁 Math.random，保证预览/导出逐帧一致） */
export function hash01(i: number, salt: number): number {
  const v = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453;
  return v - Math.floor(v);
}

export interface Meteor {
  /** 身份（起音流星 = 起音下标 × 8 + 序号；过场流星 = 序号） */
  key: number;
  /** 诞生时刻（视频时间轴，秒） */
  birth: number;
  /** 寿命（秒） */
  life: number;
  /** 拖尾覆盖的时间跨度（秒）：尾点 = 这么久之前的位置 */
  trailTime: number;
  /** 起点与单位方向（方向 y 向下为正） */
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  /** 基础速度（px/s） */
  speed: number;
  /** 出生助推的峰值速度（px/s），按 BOOST_TAU 指数衰减 */
  boost: number;
  /** 头部粗细（px） */
  size: number;
  /** 整体亮度 0-1 */
  dim: number;
  /** 配色 / 形态种子 0-1 */
  seed: number;
  /** 走到这个距离即出界淡出 */
  range: number;
  /** 起音强度（过场流星为 0） */
  strength: number;
}

/** 模拟上下文：渲染层每帧组装一次 */
export interface MeteorContext {
  /** 视频时间（秒） */
  t: number;
  /** 音频起点对应的视频时间；Infinity = 没有音频（静态示意帧） */
  audioStart: number;
  features: AudioFeatures | null;
  scene: SceneOptions;
  W: number;
  H: number;
  S: number;
  /** 当前乐段能量 0-1（安静段落少出流星）；缺省按 0.5 */
  level?: number;
}

export interface MeteorPose {
  headX: number;
  headY: number;
  tailX: number;
  tailY: number;
  /** 0-1 整体可见度（淡入 / 淡出 / 出界） */
  alpha: number;
  /** 当前速度（px/s） */
  velocity: number;
  /** 已走过的距离（px） */
  dist: number;
  /** 年龄（秒） */
  age: number;
}

/**
 * 密度 + 乐段能量 → 起音收录阈值：密度大时弱拍也出流星，小时只留强拍；
 * 安静段落（主歌 / 间奏）阈值抬高，副歌自然更密集。
 */
export function onsetThreshold(density: number, level = 0.5): number {
  return Math.min(0.92, Math.max(0.08, 0.98 - 0.32 * density - 0.28 * clamp01(level)));
}

/** 过场流星诞生速率（颗/秒） */
export function fillerRate(density: number): number {
  return 0.14 + 0.2 * density;
}

// ─────────────────────────── 能量 ───────────────────────────

/** 视频时刻 τ 处的瞬时能量 0-1（主段内查离线特征，其余用待机律动） */
function energyAt(c: MeteorContext, τ: number): number {
  const f = c.features;
  if (!f || τ < c.audioStart) return idleEnergy(τ);
  const ta = τ - c.audioStart;
  if (ta > f.duration + 0.05) return idleEnergy(τ);
  return sampleCurve(f, f.energy, ta);
}

/** [t0, t1] 的平均能量：在音频起点处切成「待机段 + 真实段」分别求均值再按时长加权 */
function energyMean(c: MeteorContext, t0: number, t1: number): number {
  const f = c.features;
  const d = t1 - t0;
  if (d <= 1e-6) return energyAt(c, t0);
  if (!f || t1 <= c.audioStart) return idleMean(t0, t1);
  const split = Math.max(t0, c.audioStart);
  const idlePart = split > t0 ? idleMean(t0, split) * (split - t0) : 0;
  const a0 = split - c.audioStart;
  const a1 = Math.min(t1, c.audioStart + f.duration + 0.05) - c.audioStart;
  const realSpan = a1 - a0;
  const realPart = realSpan > 1e-6 ? featureEnergyMean(f, a0, a1) * realSpan : 0;
  const tailSpan = t1 - (c.audioStart + f.duration + 0.05);
  const tailPart = tailSpan > 1e-6 ? idleMean(t1 - tailSpan, t1) * tailSpan : 0;
  return (idlePart + realPart + tailPart) / d;
}

/** idleEnergy 在 [t0, t1] 的均值（闭式积分） */
function idleMean(t0: number, t1: number): number {
  const d = t1 - t0;
  const area =
    0.42 * d +
    (0.16 * (Math.cos(5.1 * t0) - Math.cos(5.1 * t1))) / 5.1 +
    (0.1 * (Math.cos(0.7 * t0) - Math.cos(0.7 * t1))) / 0.7;
  return clamp01(area / d);
}

/** 能量 → 速度倍率：0.55（安静）… 1.075（中性）… 1.6（副歌）；speedMix=0 时恒速 */
function speedFactor(c: MeteorContext, e: number): number {
  const mix = c.scene.speed;
  return 0.55 + 1.05 * (mix * e + (1 - mix) * 0.5);
}

// ─────────────────────────── 诞生 ───────────────────────────

/** 从起点沿方向离开「画面外扩 pad」矩形所需走的距离 */
function exitDistance(
  x0: number,
  y0: number,
  dx: number,
  dy: number,
  W: number,
  H: number,
  pad: number,
): number {
  const exitAxis = (p: number, d: number, lo: number, hi: number): number => {
    if (d > 1e-6) return (hi - p) / d;
    if (d < -1e-6) return (lo - p) / d;
    return -Infinity;
  };
  return Math.max(0, exitAxis(x0, dx, -pad, W + pad), exitAxis(y0, dy, -pad, H + pad));
}

/** 按 key 的确定性哈希生成一颗流星的全部常量（strength=0 为过场流星） */
function spawnMeteor(key: number, birth: number, strength: number, c: MeteorContext): Meteor {
  const { W, H, S, scene } = c;
  const portrait = H > W;
  const diag = Math.hypot(W, H);
  const hero = strength > 0;
  const u1 = hash01(key, 1.3);
  const u2 = hash01(key, 2.7);
  const u3 = hash01(key, 4.1);
  const u4 = hash01(key, 5.9);
  const u5 = hash01(key, 7.7);
  const u6 = hash01(key, 9.4);
  const u7 = hash01(key, 11.2);
  const u8 = hash01(key, 13.8);

  // 方向：主流向左下（与参考图的流星朝向一致）；横版贴近水平，竖版画面窄，
  // 角度太水平会挤在顶部就飞出去，所以更陡一些，让流星斜穿整幅画面。约一成是斜向散落的「散兵」
  let ang = (portrait ? 124 : 158) + (u1 - 0.5) * 18;
  if (u2 < 0.1) ang = u3 < 0.5 ? 118 + u4 * 34 : 196 + u4 * 22;
  const rad = ang * DEG;
  const dx = Math.cos(rad);
  const dy = Math.sin(rad);

  // 起点：从上边或右边画面外飞入。流星朝左下飞，所以起点偏向右上，
  // 让轨迹尽量横穿画面中部，而不是都堆在左半边
  const pad = S * 0.06;
  let x0: number;
  let y0: number;
  if (!portrait && u5 < 0.42) {
    x0 = W + pad;
    y0 = H * u6 * 0.5;
  } else if (portrait && u5 < 0.3) {
    // 竖版：三成从右侧飞入中上部，免得流星全挤在顶端
    x0 = W + pad;
    y0 = H * (0.08 + u6 * 0.42);
  } else if (portrait) {
    x0 = W * (u6 * 1.3 - 0.15);
    y0 = -pad;
  } else {
    x0 = W * (0.28 + u6 * 0.95);
    y0 = -pad;
  }

  const life = (hero ? 2.1 + u7 * 1.3 : 2.5 + u7 * 1.1) * (0.85 + 0.25 * scene.trail);
  return {
    key,
    birth,
    life,
    trailTime: (0.3 + 0.5 * u4 * u4) * scene.trail * (hero ? 1.5 : 0.9),
    x0,
    y0,
    dx,
    dy,
    speed: diag * (0.24 + u3 * 0.14) * (hero ? 1.15 : 0.8),
    boost: hero ? diag * 0.55 * strength : 0,
    // 粗细：强拍流星也要保持「细长的流星痕」，不能粗成一条光带；密度拉满时同屏十几颗更不能糊
    size: S * (hero ? 0.009 + u8 * 0.006 : 0.004 + u8 * 0.0035) * (0.85 + 0.3 * strength),
    dim: hero ? 0.75 + 0.25 * strength : 0.5 + 0.2 * u1,
    seed: hash01(key, 17.3),
    range: exitDistance(x0, y0, dx, dy, W, H, pad),
    strength,
  };
}

/**
 * 收集时刻 t 的全部在世流星（写入 out 并返回；out 复用避免每帧分配）。
 * 不超上限时保持诞生顺序（鼓点流星在前，过场流星在后）。
 */
export function collectMeteors(out: Meteor[], c: MeteorContext): Meteor[] {
  out.length = 0;
  const { t, features: f, scene } = c;

  // ① 鼓点流星：回看一个寿命窗口内的起音
  if (f && Number.isFinite(c.audioStart)) {
    const ta = t - c.audioStart;
    if (ta >= 0 && ta <= f.duration + 0.05) {
      const [a, b] = onsetRange(f, ta - METEOR_MAX_LIFE, ta);
      const thr = onsetThreshold(scene.density, c.level ?? 0.5);
      for (let i = a; i < b; i++) {
        const s = f.onsetStrength[i]!;
        if (s < thr) continue;
        // 强拍 + 高密度时一次迸出多颗（流星雨）
        const count = 1 + Math.floor(s * s * scene.density * 1.7 * hash01(i, 21.9));
        const birth = f.onsetTimes[i]! + c.audioStart;
        for (let j = 0; j < count; j++) {
          out.push(spawnMeteor(i * 8 + j, birth + j * 0.07 * hash01(i * 8 + j, 23.3), s, c));
        }
      }
    }
  }

  // ② 过场流星：视频时间轴上的恒定速率时间表（前奏 / 尾奏也连续）
  const rate = fillerRate(scene.density);
  const kMax = Math.floor(t * rate);
  const kMin = Math.max(0, Math.ceil((t - METEOR_MAX_LIFE) * rate) - 1);
  for (let k = kMin; k <= kMax; k++) {
    const birth = (k + hash01(k, 3.7)) / rate;
    if (birth > t) continue;
    out.push(spawnMeteor(-1 - k, birth, 0, c));
  }

  // 只留仍在寿命内的
  let write = 0;
  for (let i = 0; i < out.length; i++) {
    const m = out[i]!;
    const age = t - m.birth;
    if (age < 0 || age > m.life) continue;
    out[write++] = m;
  }
  out.length = write;

  // 硬上限：强拍密集的歌可能同时迸出几十颗，按「强度优先、新生的优先」保留
  if (out.length > MAX_METEORS) {
    out.sort((a, b) => b.strength - a.strength || b.birth - a.birth);
    out.length = MAX_METEORS;
  }
  return out;
}

// ─────────────────────────── 位姿 ───────────────────────────

/** 流星在时刻 τ 已走过的距离（px）：能量积分 + 出生助推 */
function traveled(m: Meteor, τ: number, c: MeteorContext): number {
  const d = τ - m.birth;
  if (d <= 0) return 0;
  const e = energyMean(c, m.birth, τ);
  return m.speed * speedFactor(c, e) * d + m.boost * BOOST_TAU * (1 - Math.exp(-d / BOOST_TAU));
}

/** 时刻 t 的位姿：头 / 尾位置、可见度、瞬时速度 */
export function meteorPose(m: Meteor, t: number, c: MeteorContext, out: MeteorPose): MeteorPose {
  const age = t - m.birth;
  const alive = age >= 0 && age <= m.life;
  const dist = alive ? traveled(m, t, c) : 0;
  const headDist = dist;
  // 尾点 = trailTime 之前的位置（不早于诞生）：刚诞生时拖尾从无到有「长」出来
  const tailDist = alive ? traveled(m, Math.max(m.birth, t - m.trailTime), c) : 0;
  const fadeIn = clamp01(age / 0.12);
  const fadeOut = clamp01((m.life - age) / 0.45);
  const exitFade = clamp01((m.range - headDist) / (m.range * 0.25 + 1));
  out.headX = m.x0 + m.dx * headDist;
  out.headY = m.y0 + m.dy * headDist;
  out.tailX = m.x0 + m.dx * tailDist;
  out.tailY = m.y0 + m.dy * tailDist;
  // 落到地平线附近就化掉：流星不该压在地面 / 进度条上
  const horizonFade = clamp01((c.H * (c.H > c.W ? 0.9 : 0.84) - out.headY) / (c.H * 0.1));
  out.alpha = alive ? Math.min(fadeIn, fadeOut, exitFade, horizonFade) * m.dim : 0;
  out.dist = headDist;
  out.age = age;
  const e = alive ? energyAt(c, t) : 0;
  out.velocity = m.speed * speedFactor(c, e) + m.boost * Math.exp(-Math.max(0, age) / BOOST_TAU);
  return out;
}
