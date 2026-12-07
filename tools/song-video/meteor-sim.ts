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

/** 回看兜底：正常画幅的航程通常低于这个值，但不以此截断仍在屏幕内的长航程流星。 */
export const METEOR_MAX_LIFE = 20;
/** 仅跳过一个起音的全部候选均已超过回看兜底的区间，不限制单颗实际寿命。 */
const ONSET_LOOKBACK = 120;
/** 三层独立预算：少数主彗星、成倍增加的中景雨幕、大量廉价微流星 */
export const MAX_HERO_METEORS = 2;
export const MAX_REGULAR_METEORS = 96;
export const MAX_MICRO_METEORS = 144;
export const MAX_METEORS = MAX_HERO_METEORS + MAX_REGULAR_METEORS + MAX_MICRO_METEORS;
/** 微流星的时间槽与最长寿命：频段越活跃，对应时间槽越容易诞生 */
const MICRO_SLOT_HZ = 8;
const MICRO_MAX_LIFE = 1.55;
/** 低空消隐从 68% 高度开始；实际落点由 meteorHorizonY 给出（横版 86%、竖版 90%） */
export const METEOR_FADE_START_Y = 0.68;
export const METEOR_FADE_Y = 0.8;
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
  /** 身份（起音 × 8 + 微流星序号；伴生中景用独立负号段；过场与频段微流星另有号段） */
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
  /** 普通流星中的少量大个体：体量接近主彗星，但仍使用简洁短尾 */
  prominent: boolean;
  /** 整体亮度 0-1 */
  dim: number;
  /** 配色 / 形态种子 0-1 */
  seed: number;
  /** 走到这个距离即出界淡出 */
  range: number;
  /** 是否以完整穿越为寿命目标；其余中景流星保留中途燃尽 */
  longFlight: boolean;
  /** 预计到达地平线的视频时刻；不会落地的流星为 Infinity */
  impactTime: number;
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

/** 普通流星的地平线；比地平线辉光稍低，让长航程真正进入下方三分之一再熄灭 */
export function meteorHorizonY(c: Pick<MeteorContext, 'W' | 'H'>): number {
  return c.H * (c.H > c.W ? 0.9 : 0.86);
}

/** 无音频时偶尔出现的中景流星速率（颗/秒）；天空主体由频段微流星填充 */
export function fillerRate(density: number): number {
  // 同一密度的基础雨幕约为旧版两倍，高密度继续叠加，而不只是增加极细光痕。
  return 0.16 + 0.13 * density + 0.2 * Math.max(0, density - 1);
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

/** 不依赖 Meteor 本体的位移函数，供生成阶段求实际落地时刻与位姿阶段共用。 */
function distanceAtAge(
  c: MeteorContext,
  birth: number,
  age: number,
  speed: number,
  boost: number,
): number {
  if (age <= 0) return 0;
  const τ = birth + age;
  const e = energyMean(c, birth, τ);
  return speed * speedFactor(c, e) * age + boost * BOOST_TAU * (1 - Math.exp(-age / BOOST_TAU));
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
  // 任一边界先被穿过就已经出界，应取较小的正向距离，而不是另一边的较远交点。
  return Math.max(0, Math.min(exitAxis(x0, dx, -pad, W + pad), exitAxis(y0, dy, -pad, H + pad)));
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
  const u3 = hash01(key, 4.1);
  const u4 = hash01(key, 5.9);
  const u5 = hash01(key, 7.7);
  const u6 = hash01(key, 9.4);
  const u7 = hash01(key, 11.2);
  const u8 = hash01(key, 13.8);
  const u9 = hash01(key, 131.4);
  // 约三分之一的普通流星成为大型个体。身份只由 key 决定，调密度或任意 seek 不会换脸。
  const prominent = !hero && !micro && hash01(key, 149.6) < 0.34;

  // 同一画幅共用严格一致的方向，不使用逐颗角度扰动：平行轨迹不会在空中交叉。
  // 横版保留舒展的斜向长航程，竖版更陡，避免狭窄画面里过早碰到左边界。
  const rad = (portrait ? 118 : 148) * DEG;
  const dx = Math.cos(rad);
  const dy = Math.sin(rad);

  const pad = S * 0.06;
  let x0: number;
  let y0: number;
  if (micro) {
    // 微流星散落在天空里，但仍与主彗星、中景流星共用同一方向。
    x0 = W * (0.06 + u6 * 1.08);
    y0 = H * (0.025 + u5 * (portrait ? 0.68 : 0.61));
  } else {
    // 先确定低空消隐点，再沿共同的反方向与顶部 / 右侧画外边界求交。
    // 因此无需逐颗改角度修正落点；不同起点也始终保持平行。
    const horizonY = meteorHorizonY(c);
    const impactX = W * (hero ? 0.1 + u6 * 0.5 : 0.06 + u6 * 0.86);
    const fromTop = (horizonY + pad) / dy;
    const fromRight = (W + pad - impactX) / -dx;
    // 至少保留一段完整飞行距离；若右侧入画太靠近低空，就继续向右上画外反推。
    const entryRange = Math.max(Math.min(fromTop, fromRight), S * (hero ? 1.8 : 1.15));
    x0 = impactX - dx * entryRange;
    y0 = horizonY - dy * entryRange;
  }

  let life = micro
    ? 0.65 + u7 * 0.85
    : hero
      ? 4.2 + u7 * 1.5
      : (2.1 + u7 * 1.3) * (0.85 + 0.25 * scene.trail);
  const trailTime = micro
    ? (0.022 + 0.052 * u4) * scene.trail
    : hero
      ? (1.1 + 0.75 * u4) * scene.trail
      : (prominent ? 0.46 + 0.5 * u4 * u4 : 0.22 + 0.35 * u4 * u4) * scene.trail;
  const speed = micro
    ? diag * (0.35 + u3 * 0.3)
    : hero
      ? diag * (0.12 + u3 * 0.08)
      : diag * (0.24 + u3 * 0.14) * 0.9;
  // 大型普通流星以「同种子的主彗星」为参照，默认为其 76%–90%，显眼但仍不反客为主。
  // cometSize 只缩放彩色主彗星，普通流星的大小与数量保持稳定。
  const heroBaseSize = S * (0.012 + u8 * 0.007) * (0.9 + 0.2 * strength);
  const size = micro
    ? S * (0.001 + u8 * 0.0015)
    : hero
      ? heroBaseSize * scene.cometSize
      : prominent
        ? heroBaseSize * (0.76 + 0.14 * hash01(key, 157.9))
        : S * (0.0035 + u8 * 0.003) * (0.85 + 0.3 * strength);
  const boost = !micro && strength > 0 ? diag * (hero ? 0.24 : 0.45) * strength : 0;
  const range = exitDistance(x0, y0, dx, dy, W, H, pad);
  // 绝大多数中景流星飞到地平线；仅保留少量中途燃尽的短流星，避免整齐地同时落地。
  const longFlight = !micro && (hero || u9 < Math.min(0.995, 0.94 + scene.density * 0.015));
  let impactTime = Infinity;
  if (longFlight) {
    const groundRange = dy > 1e-6 ? (meteorHorizonY(c) - y0) / dy : Infinity;
    const journeyRange = Math.min(range, Math.max(0, groundRange));
    // 不能按出生瞬间能量估算寿命：强拍后音乐变弱会让流星减速，旧算法会让它半路消失。
    // 最低速度对应 energy=0；正向助推只会缩短航程，因此这个上界覆盖之后的任意音频变化。
    const maxJourneyTime = journeyRange / (speed * speedFactor(c, 0));
    const impacts = groundRange > 0 && groundRange <= range;
    if (impacts) {
      // 能量积分使位移随时间严格递增；二分求实际落地时刻，让局部闪光与头部位置对齐。
      let lo = 0;
      let hi = maxJourneyTime;
      for (let n = 0; n < 22; n++) {
        const mid = (lo + hi) / 2;
        if (distanceAtAge(c, birth, mid, speed, boost) < journeyRange) lo = mid;
        else hi = mid;
      }
      impactTime = birth + (lo + hi) / 2;
    }
    life = Math.max(life, maxJourneyTime + (impacts ? 1.15 : 0.3));
  }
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
    boost,
    size,
    prominent,
    dim: micro
      ? 0.35 + 0.45 * u1
      : hero
        ? 0.88 + 0.12 * strength
        : prominent
          ? 0.64 + 0.28 * strength
          : 0.55 + 0.3 * strength,
    seed: hash01(key, 17.3),
    range,
    longFlight,
    impactTime,
    strength,
  };
}

/** 生成旧起音前仅检查它是否还有存活候选；通常已在回看窗口外被整体跳过。 */
function isAlive(m: Meteor, t: number): boolean {
  return t >= m.birth && t <= m.birth + m.life;
}

function hasActiveOnsetMeteor(c: MeteorContext, i: number): boolean {
  const f = c.features;
  if (!f) return false;
  const s = f.onsetStrength[i]!;
  const birth = f.onsetTimes[i]! + c.audioStart;
  const isHero =
    s >=
      Math.max(0.82, onsetThreshold(c.scene.density, sampleCurve(f, f.level, f.onsetTimes[i]!))) &&
    (i % 7 === 3 || hash01(i, 27.6) < 0.16 + 0.03 * c.scene.density);
  const meteor = spawnMeteor(i * 8, birth, s, c, isHero ? 'hero' : 'regular');
  return isAlive(meteor, c.t);
}

/** 三层限额时使用的位姿缓存；只比较同一帧，不保存任何跨帧模拟状态。 */
const priorityPoseA: MeteorPose = {
  headX: 0,
  headY: 0,
  tailX: 0,
  tailY: 0,
  alpha: 0,
  velocity: 0,
  dist: 0,
  age: 0,
};
const priorityPoseB: MeteorPose = { ...priorityPoseA };

function tierRank(m: Meteor): number {
  return m.tier === 'hero' ? 0 : m.tier === 'regular' ? 1 : 2;
}

/**
 * 超预算时先舍弃画外、尚未淡入或已经消隐的候选，再保留显眼的大流星。
 * 这样密度提高不会把仍在屏幕中央飞行的旧流星无征兆地替换成刚出生的小流星。
 */
function retentionPriority(a: Meteor, b: Meteor, c: MeteorContext): number {
  // 先按层分组，确保普通 / 微流星的相对优先级不会间接挤掉仍在画内的主彗星。
  const tierDifference = tierRank(a) - tierRank(b);
  if (tierDifference !== 0) return tierDifference;
  meteorPose(a, c.t, c, priorityPoseA);
  meteorPose(b, c.t, c, priorityPoseB);
  const visibleA = priorityPoseA.alpha > 0.004 ? 1 : 0;
  const visibleB = priorityPoseB.alpha > 0.004 ? 1 : 0;
  if (a.tier === 'hero') {
    // 同屏最多两颗：优先保住已经进入可见阶段的旧主彗星，不用刚出生的大彗星顶替它。
    return visibleB - visibleA || a.birth - b.birth || a.key - b.key;
  }
  return (
    visibleB - visibleA ||
    Number(b.prominent) - Number(a.prominent) ||
    b.birth - a.birth ||
    b.strength - a.strength ||
    a.key - b.key
  );
}

/**
 * 收集时刻 t 的全部在世流星（写入 out 并返回；out 复用避免每帧分配）。
 * 不超上限时保持诞生顺序（鼓点流星在前，过场流星在后）。
 */
export function collectMeteors(out: Meteor[], c: MeteorContext): Meteor[] {
  out.length = 0;
  const { t, features: f, scene } = c;

  // 主彗星在出生时就确定是否占有名额，不把画外候补留到日后突然插入画面。
  // 这里只保存同一时间轴可重算的可见结束时刻，不是跨帧状态；任意 seek 都会得到同一套取舍。
  const activeHeroEnds: number[] = [];

  // ① 节拍：少数强拍诞生主彗星，其余收录起音诞生普通流星，并伴生一簇微流星。
  if (f && Number.isFinite(c.audioStart)) {
    const ta = t - c.audioStart;
    if (ta >= 0 && ta <= f.duration + 0.05) {
      const [a, b] = onsetRange(f, ta - ONSET_LOOKBACK, ta);
      for (let i = a; i < b; i++) {
        const s = f.onsetStrength[i]!;
        const onsetT = f.onsetTimes[i]!;
        // 窗口必须随单颗实际寿命推进，避免刚越过回看边界的流星突然再次出现。
        if (ta - onsetT > METEOR_MAX_LIFE && !hasActiveOnsetMeteor(c, i)) continue;
        // 必须用诞生时的乐段能量：不能用当前 level 让旧流星 retroactively 出现 / 消失。
        const birthLevel = sampleCurve(f, f.level, onsetT);
        const thr = onsetThreshold(scene.density, birthLevel);
        if (s < thr) continue;
        const wantsHero =
          s >= Math.max(0.82, thr) &&
          (i % 7 === 3 || hash01(i, 27.6) < 0.16 + 0.03 * scene.density);
        const birth = onsetT + c.audioStart;
        let meteor = spawnMeteor(i * 8, birth, s, c, wantsHero ? 'hero' : 'regular');
        if (meteor.tier === 'hero') {
          for (let n = activeHeroEnds.length - 1; n >= 0; n--) {
            if (activeHeroEnds[n]! <= birth) activeHeroEnds.splice(n, 1);
          }
          if (activeHeroEnds.length >= MAX_HERO_METEORS) {
            // 名额在出生时已满：这一拍改生普通流星，不保留一颗未来才半路出现的主彗星。
            meteor = spawnMeteor(i * 8, birth, s, c, 'regular');
          } else {
            // 触地时 horizonFade 已为 0；名额释放不必等待最低速度寿命上界的额外余量。
            activeHeroEnds.push(Math.min(birth + meteor.life, meteor.impactTime));
          }
        }
        out.push(meteor);
        // 高密度强拍错相伴生至多 6 颗中景流星，配合更高的同屏预算形成真正的雨幕。
        const companions = Math.min(
          6,
          Math.floor(Math.max(0, scene.density - 0.35) * s * (1.3 + 0.75 * hash01(i, 33.9))),
        );
        for (let j = 1; j <= companions; j++) {
          const key = -1_000_000 - i * 8 - j;
          const delay = j * (0.035 + 0.055 * hash01(i, 37.3));
          const companionStrength = s * (0.68 + 0.22 * hash01(key, 39.7));
          out.push(spawnMeteor(key, birth + delay, companionStrength, c, 'regular'));
        }
        const burst = Math.min(
          9,
          Math.floor(
            (meteor.tier === 'hero' ? 3 : 0) + s * s * scene.density * 3.4 * hash01(i, 21.9),
          ),
        );
        for (let j = 1; j <= burst; j++) {
          // 独立负号段：不能复用 i*8+j，否则会与后续起音的主流星 key 相撞。
          const key = -10_000_000 - i * 16 - j;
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

  // ② 中景过场流星：基础雨幕与高密度增量同时翻倍，长航程不会被固定回看窗口截断。
  const rate = fillerRate(scene.density);
  const kMax = Math.floor(t * rate);
  const kMin = Math.max(0, Math.ceil((t - METEOR_MAX_LIFE) * rate) - 1);
  for (let k = kMin; k <= kMax; k++) {
    const birth = (k + hash01(k, 3.7)) / rate;
    const m = spawnMeteor(-1 - k, birth, 0, c, 'regular');
    if (isAlive(m, t)) out.push(m);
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
      const probability = (0.12 + 0.12 * scene.density) * (0.3 + 1.4 * energy);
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

  // 各层独立限额；超限时优先保留画内可见、尺寸大的个体，其余再按新生与强度排序。
  if (
    counts.hero > MAX_HERO_METEORS ||
    counts.regular > MAX_REGULAR_METEORS ||
    counts.micro > MAX_MICRO_METEORS
  ) {
    out.sort((a, b) => retentionPriority(a, b, c));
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
  return distanceAtAge(c, m.birth, τ - m.birth, m.speed, m.boost);
}

/** 时刻 t 的位姿：头 / 尾位置、可见度、瞬时速度 */
export function meteorPose(m: Meteor, t: number, c: MeteorContext, out: MeteorPose): MeteorPose {
  const age = t - m.birth;
  const alive = age >= 0 && age <= m.life;
  const dist = alive ? traveled(m, t, c) : 0;
  const headDist = dist;
  // 尾点 = trailTime 之前的位置（不早于诞生）：刚诞生时拖尾从无到有「长」出来
  const tailDist = alive ? traveled(m, Math.max(m.birth, t - m.trailTime), c) : 0;
  const fadeIn = clamp01(age / 0.1);
  const fadeOut = clamp01((m.life - age) / 0.18);
  const exitFade = clamp01((m.range - headDist) / (c.S * (m.longFlight ? 0.06 : 0.16) + 1));
  out.headX = m.x0 + m.dx * headDist;
  out.headY = m.y0 + m.dy * headDist;
  out.tailX = m.x0 + m.dx * tailDist;
  out.tailY = m.y0 + m.dy * tailDist;
  const horizon = meteorHorizonY(c);
  // 主彗星与普通流星进入画面下方三分之一后，才在低空光带内快速、连续地熄灭。
  // 中途燃尽的少数流星仍由 fadeOut 处理，不会被这条地平线规则强行续命。
  const horizonFade = m.longFlight
    ? clamp01((horizon - out.headY) / (c.H * (METEOR_FADE_Y - METEOR_FADE_START_Y)))
    : 1;
  out.alpha = alive ? Math.min(fadeIn, fadeOut, exitFade, horizonFade) * m.dim : 0;
  out.dist = headDist;
  out.age = age;
  const e = alive ? energyAt(c, t) : 0;
  out.velocity = m.speed * speedFactor(c, e) + m.boost * Math.exp(-Math.max(0, age) / BOOST_TAU);
  return out;
}
