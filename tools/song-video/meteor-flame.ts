/**
 * 主彗星尾焰的确定性形变场。
 *
 * 三个不同频率的行波从彗核向尾梢传播，分别控制横向摆动、宽度呼吸与亮度闪烁；
 * 每颗彗星用稳定的 seed / variant 改变相位、频率和振幅。这里不读 DOM、不保存上一帧，
 * 因而实时预览、任意 seek 与逐帧导出都能得到同一形态。
 */

export interface HeroFlameState {
  /** 视频内容时间（秒） */
  time: number;
  /** 流星的稳定形态种子 0-1 */
  seed: number;
  /** 由流星 key 派生的第二种子，避免同 seed 参数完全同形 */
  variant: number;
  energy: number;
  high: number;
  /** 当前尾段对应的频段能量 0-1 */
  band: number;
  /** 用户的「频谱影响」强度 */
  spectrum: number;
  /** 彗尾横向行波幅度；与高频抖动分开控制 */
  bend: number;
}

export interface HeroFlameSample {
  /** 横向位移系数，最终由渲染层乘彗星尺寸 */
  offset: number;
  /** 尾段宽度倍率 */
  width: number;
  /** 尾段亮度倍率 */
  brightness: number;
  /** 沿轨迹的局部伸缩（占尾长的比例） */
  surge: number;
}

export interface HeroFireworkSample {
  /** 稳定的事件序号；渲染层据此给每束烟火不同的光线 */
  cycle: number;
  /** 已绽放时间（秒） */
  age: number;
  life: number;
  /** 在尾焰上的起源位置 0-1 */
  q: number;
  /** 向尾焰哪一侧飞散 */
  side: -1 | 1;
  strength: number;
}

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** 采样 q=0 彗核 … q=1 尾梢的火焰形态；out 复用，避免逐段分配。 */
export function sampleHeroFlame(
  q: number,
  s: HeroFlameState,
  out: HeroFlameSample,
): HeroFlameSample {
  const phase = s.seed * TAU + s.variant * 3.7;
  const flow = 1.6 + s.variant * 0.9 + s.energy * 0.8;
  // 空间相位随 q 增加、时间相位递减：波峰不断从彗核向尾端流动，而非整条尾部刚性摇摆。
  const billow = Math.sin(q * (5.4 + s.variant * 2.6) - s.time * flow + phase);
  const tongue = Math.sin(
    q * (12.2 + s.seed * 4.8) - s.time * (3.9 + s.energy * 2.1) + phase * 1.9,
  );
  const lick = Math.sin(q * (23.5 + s.variant * 8.5) - s.time * (6.6 + s.high * 4.8) - phase * 0.7);
  const envelope = Math.pow(Math.max(0, q), 1.25);
  const edge = Math.sin(Math.PI * clamp(q, 0, 1));

  out.offset =
    s.bend *
    envelope *
    (0.56 * billow + 0.29 * tongue + 0.15 * lick) *
    (0.62 + 0.38 * s.high + 0.18 * s.energy);
  out.width = clamp(
    0.92 +
      edge *
        ((0.13 + 0.13 * s.energy) * billow +
          (0.08 + 0.13 * s.high) * tongue +
          0.07 * lick +
          s.spectrum * (s.band - 0.5) * 0.34),
    0.48,
    1.52,
  );
  out.brightness = clamp(
    0.9 + edge * (0.12 * tongue + 0.08 * lick + s.spectrum * (s.band - 0.5) * 0.22),
    0.58,
    1.24,
  );
  out.surge = edge * (0.009 + 0.015 * s.energy) * (0.68 * billow + 0.32 * tongue);
  if (q <= 0 || s.bend === 0) {
    // 明确返回 +0，避免波相位为负时彗核或零弯曲配置出现 -0 的无效差异。
    out.offset = 0;
  }
  if (q <= 0) {
    out.surge = 0;
  }
  return out;
}

const unit = (n: number): number => {
  const v = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return v - Math.floor(v);
};

/**
 * 伴随主彗星的微型烟火：每颗有两条不同相位的烟花时间线，绽放在尾部不同位置。
 * 返回 false 表示当前没有活跃烟花；只由时间和种子决定，不维护粒子发射器状态。
 */
export function sampleHeroFirework(
  s: HeroFlameState,
  birth: number,
  channel: number,
  out: HeroFireworkSample,
): boolean {
  const elapsed = s.time - birth;
  if (elapsed < 0) return false;
  const period = 1.12 + 0.62 * unit(s.variant * 19 + channel * 7.3) - 0.16 * s.energy;
  const phase = (s.seed * 3.17 + s.variant * 5.13 + channel * 0.47) % 1;
  const cycle = Math.floor(elapsed / period + phase);
  const eventTime = birth + (cycle - phase) * period;
  const age = s.time - eventTime;
  const life = 0.58 + 0.32 * unit(cycle * 1.7 + channel * 11.9 + s.seed);
  if (eventTime < birth + 0.2 || age < 0 || age > life) return false;
  out.cycle = cycle;
  out.age = age;
  out.life = life;
  out.q = 0.1 + 0.34 * unit(cycle * 2.3 + channel * 13.1 + s.variant);
  out.side = unit(cycle * 3.7 + channel * 17.3 + s.seed) < 0.5 ? -1 : 1;
  out.strength = 0.62 + 0.38 * s.energy;
  return true;
}
