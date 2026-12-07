/**
 * 流星确定性模拟 —— 纯时间函数，不含任何跨帧状态。
 *
 * 流星「何时诞生、走到哪、拖多长」全部由 (时刻 t, 离线音频特征, 场景参数) 决定：
 *   - 诞生：三级来源，各自限量，保证大中小层级不被密集强拍挤坏。
 *     ① 主彗星：稀疏强拍诞生，慢速、长尾，同屏至多两颗。
 *     ② 中景流星：其余过阈起音按强度与密度筛选，出生带指数衰减助推。
 *     ③ 微流星：24 频段 × 固定时间槽按诞生时的频段能量发射；过场另有少量中景流星。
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
  sampleFeatureBand,
  type AudioFeatures,
} from './audio-features';
import type { SceneOptions } from './options';

/** 流星最长寿命（秒）：主彗星慢速横越，决定需要回看的起音窗口 */
export const METEOR_MAX_LIFE = 6.2;
/** 三层独立预算：少数主彗星、节拍流星、大量廉价微流星 */
export const MAX_HERO_METEORS = 2;
export const MAX_REGULAR_METEORS = 12;
export const MAX_MICRO_METEORS = 56;
export const MAX_METEORS = MAX_HERO_METEORS + MAX_REGULAR_METEORS + MAX_MICRO_METEORS;
/** 微流星的时间槽与最长寿命：频段越活跃，对应时间槽越容易诞生 */
const MICRO_SLOT_HZ = 8;
const MICRO_MAX_LIFE = 1.2;
/** 出生助推的时间常数（秒） */
const BOOST_TAU = 0.28;

const DEG = Math.PI / 180;
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 确定性伪随机 0-1（整数下标 + 盐；禁 Math.random，保证预览/导出逐帧一致） */
export function hash01(i: number, salt: number): number {
  const v = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453;
  return v - Math.floor(v);
}

export type MeteorTier = 'hero' | 'regular' | 'micro';

export interface Meteor {
  /** 身份（起音流星 = 起音下标 × 8 + 序号；过场流星 = 序号；频段微流星有独立大偏移） */
  key: number;
  /** 视觉与运动层级：主彗星 / 节拍流星 / 频段微流星 */
  tier: MeteorTier;
  /** 微流星所属频段；其它层级为 -1 */
  band: number;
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

/** 无音频时偶尔出现的中景流星速率（颗/秒）；天空主体由频段微流星填充 */
export function fillerRate(density: number): number {
  return 0.07 + 0.05 * density;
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

/** 按 key 的确定性哈希生成一颗流星的全部常量 */
function spawnMeteor(
  key: number,
  birth: number,
  strength: number,
  c: MeteorContext,
  tier: MeteorTier,
  band = -1,
): Meteor {
  const { W, H, S, scene } = c;
  const portrait = H > W;
  const diag = Math.hypot(W, H);
  const hero = tier === 'hero';
  const micro = tier === 'micro';
  const u1 = hash01(key, 1.3);
  const u2 = hash01(key, 2.7);
  const u3 = hash01(key, 4.1);
  const u4 = hash01(key, 5.9);
  const u5 = hash01(key, 7.7);
  const u6 = hash01(key, 9.4);
  const u7 = hash01(key, 11.2);
  const u8 = hash01(key, 13.8);

  // 主彗星和小流星共用一个大趋势，但各自只轻微偏转；普通流星保留少量斜向散兵。
  // 竖版更陡，让轨迹斜穿画面而不是挤在顶端。
  let ang = (portrait ? 124 : hero ? 154 : 158) + (u1 - 0.5) * (micro ? 10 : hero ? 12 : 18);
  if (!micro && !hero && u2 < 0.1) ang = u3 < 0.5 ? 118 + u4 * 34 : 196 + u4 * 22;
  const rad = ang * DEG;
  const dx = Math.cos(rad);
  const dy = Math.sin(rad);

  const pad = S * 0.06;
  let x0: number;
  let y0: number;
  if (micro) {
    // 微流星是散落在天空里的短光痕，不必都从画外飞入；频段只决定诞生，不决定硬直位置。
    x0 = W * (0.06 + u6 * 1.08);
    y0 = H * (0.025 + u5 * (portrait ? 0.68 : 0.61));
  } else if (hero && u5 < 0.72) {
    // 主彗星多从右侧进入，保留足够长的横越空间，让发散尾焰完整可读。
    x0 = W + pad;
    y0 = H * (0.035 + u6 * (portrait ? 0.44 : 0.36));
  } else if (!portrait && u5 < 0.42) {
    x0 = W + pad;
    y0 = H * u6 * 0.5;
  } else if (portrait && u5 < 0.3) {
    x0 = W + pad;
    y0 = H * (0.08 + u6 * 0.42);
  } else if (portrait) {
    x0 = W * (u6 * 1.3 - 0.15);
    y0 = -pad;
  } else {
    x0 = W * (0.28 + u6 * 0.95);
    y0 = -pad;
  }

  const life = micro
    ? 0.45 + u7 * 0.65
    : hero
      ? 4.2 + u7 * 1.5
      : (2.1 + u7 * 1.3) * (0.85 + 0.25 * scene.trail);
  const trailTime = micro
    ? (0.018 + 0.045 * u4) * scene.trail
    : hero
      ? (1.1 + 0.75 * u4) * scene.trail
      : (0.22 + 0.35 * u4 * u4) * scene.trail;
  const speed = micro
    ? diag * (0.35 + u3 * 0.3)
    : hero
      ? diag * (0.12 + u3 * 0.08)
      : diag * (0.24 + u3 * 0.14) * 0.9;
  const size = micro
    ? S * (0.0009 + u8 * 0.0014)
    : hero
      ? S * (0.012 + u8 * 0.007) * (0.9 + 0.2 * strength)
      : S * (0.0035 + u8 * 0.003) * (0.85 + 0.3 * strength);
  return {
    key,
    tier,
    band,
    birth,
    life,
    trailTime,
    x0,
    y0,
    dx,
    dy,
    speed,
    boost: !micro && strength > 0 ? diag * (hero ? 0.24 : 0.45) * strength : 0,
    size,
    dim: micro ? 0.35 + 0.45 * u1 : hero ? 0.88 + 0.12 * strength : 0.55 + 0.3 * strength,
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

  // ① 节拍：少数强拍诞生主彗星，其余收录起音诞生普通流星，并伴生一簇微流星。
  if (f && Number.isFinite(c.audioStart)) {
    const ta = t - c.audioStart;
    if (ta >= 0 && ta <= f.duration + 0.05) {
      const [a, b] = onsetRange(f, ta - METEOR_MAX_LIFE, ta);
      for (let i = a; i < b; i++) {
        const s = f.onsetStrength[i]!;
        const onsetT = f.onsetTimes[i]!;
        // 必须用诞生时的乐段能量：不能用当前 level 让旧流星 retroactively 出现 / 消失。
        const birthLevel = sampleCurve(f, f.level, onsetT);
        const thr = onsetThreshold(scene.density, birthLevel);
        if (s < thr) continue;
        const isHero =
          s >= Math.max(0.82, thr) &&
          (i % 7 === 3 || hash01(i, 27.6) < 0.16 + 0.03 * scene.density);
        const birth = onsetT + c.audioStart;
        out.push(spawnMeteor(i * 8, birth, s, c, isHero ? 'hero' : 'regular'));
        const burst = Math.floor((isHero ? 2 : 0) + s * s * scene.density * 1.8 * hash01(i, 21.9));
        for (let j = 1; j <= burst; j++) {
          const key = i * 8 + j;
          out.push(
            spawnMeteor(
              key,
              birth + j * 0.035 * hash01(key, 23.3),
              0,
              c,
              'micro',
              Math.floor(hash01(key, 29.2) * f.bandCount),
            ),
          );
        }
      }
    }
  }

  // ② 极少量中景过场流星：没有音频时也有慢节奏主体，但不挤占微流星配额。
  const rate = fillerRate(scene.density);
  const kMax = Math.floor(t * rate);
  const kMin = Math.max(0, Math.ceil((t - METEOR_MAX_LIFE) * rate) - 1);
  for (let k = kMin; k <= kMax; k++) {
    const birth = (k + hash01(k, 3.7)) / rate;
    if (birth > t) continue;
    out.push(spawnMeteor(-1 - k, birth, 0, c, 'regular'));
  }

  // ③ 频段 × 固定时间槽的微流星：在诞生时刻采样对应频段，越活跃越容易发射。
  // 槽位只负责确定性时间表，位置仍由哈希散开，不会排成直立的频谱柱。
  const bandCount = f?.bandCount ?? 24;
  const slotMax = Math.floor(t * MICRO_SLOT_HZ);
  const slotMin = Math.max(0, Math.ceil((t - MICRO_MAX_LIFE) * MICRO_SLOT_HZ) - 1);
  for (let slot = slotMin; slot <= slotMax; slot++) {
    for (let band = 0; band < bandCount; band++) {
      const key = 1_000_000 + slot * 32 + band;
      const birth = (slot + hash01(key, 63.1)) / MICRO_SLOT_HZ;
      if (birth > t) continue;
      const audioT = birth - c.audioStart;
      const live = f && Number.isFinite(c.audioStart) && audioT >= 0 && audioT <= f.duration;
      const energy = live
        ? sampleFeatureBand(f, audioT, band)
        : idleEnergy(birth) * (0.65 + 0.35 * hash01(band, 67.7));
      const probability = (0.045 + 0.06 * scene.density) * (0.3 + 1.4 * energy);
      if (hash01(key, 71.9) >= probability) continue;
      out.push(spawnMeteor(key, birth, 0, c, 'micro', band));
    }
  }

  // 只留仍在寿命内的
  let write = 0;
  const counts = { hero: 0, regular: 0, micro: 0 };
  for (let i = 0; i < out.length; i++) {
    const m = out[i]!;
    const age = t - m.birth;
    if (age < 0 || age > m.life) continue;
    out[write++] = m;
    counts[m.tier]++;
  }
  out.length = write;

  // 各层独立限额，不能让强拍把全部微流星挤没。超限时优先保留新生的，顺序仍确定。
  if (
    counts.hero > MAX_HERO_METEORS ||
    counts.regular > MAX_REGULAR_METEORS ||
    counts.micro > MAX_MICRO_METEORS
  ) {
    out.sort((a, b) => b.birth - a.birth || b.strength - a.strength || a.key - b.key);
    counts.hero = 0;
    counts.regular = 0;
    counts.micro = 0;
    write = 0;
    for (let i = 0; i < out.length; i++) {
      const m = out[i]!;
      const cap =
        m.tier === 'hero'
          ? MAX_HERO_METEORS
          : m.tier === 'regular'
            ? MAX_REGULAR_METEORS
            : MAX_MICRO_METEORS;
      if (counts[m.tier] >= cap) continue;
      counts[m.tier]++;
      out[write++] = m;
    }
    out.length = write;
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
