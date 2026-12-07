/** 流星雨背景的轻量纯函数：星光数量与落地余光，不依赖 DOM 或上一帧。 */

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 保留原有星星的下标序列，只按 0–3 倍密度增加或减少采样数量。 */
export function sceneStarCount(base: number, density: number): number {
  if (!Number.isFinite(base) || base <= 0) return 0;
  const d = Number.isFinite(density) ? clamp01(density / 3) * 3 : 1;
  return Math.round(base * d);
}

export const IMPACT_FLASH_LIFE = 1.05;

/**
 * 落地闪光的「快攻 + 指数感衰减 + 微弱颤动」包络。
 * intensity 是用户参数，0 时严格关闭；strength 来自起音，low 让底鼓带动照亮幅度。
 */
export function sampleImpactFlash(
  age: number,
  strength: number,
  low: number,
  intensity: number,
): number {
  if (age < 0 || age > IMPACT_FLASH_LIFE || intensity <= 0) return 0;
  const attack = clamp01(age / 0.055);
  const decay = Math.pow(1 - age / IMPACT_FLASH_LIFE, 1.75);
  const flicker = 0.93 + 0.07 * Math.sin(age * 57);
  return (
    clamp01(intensity) * clamp01(strength) * (0.72 + 0.28 * clamp01(low)) * attack * decay * flicker
  );
}
