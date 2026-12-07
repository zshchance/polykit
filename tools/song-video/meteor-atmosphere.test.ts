import { describe, expect, it } from 'vitest';

import { IMPACT_FLASH_LIFE, sampleImpactFlash, sceneStarCount } from './meteor-atmosphere';

describe('背景星光密度', () => {
  it('1 倍保持原数量，3 倍精确扩到三倍，0 关闭', () => {
    expect(sceneStarCount(120, 0)).toBe(0);
    expect(sceneStarCount(120, 1)).toBe(120);
    expect(sceneStarCount(120, 3)).toBe(360);
    expect(sceneStarCount(90, 2)).toBe(180);
  });

  it('越界与非法值被安全归一化', () => {
    expect(sceneStarCount(120, -1)).toBe(0);
    expect(sceneStarCount(120, 99)).toBe(360);
    expect(sceneStarCount(120, Number.NaN)).toBe(120);
    expect(sceneStarCount(0, 3)).toBe(0);
  });
});

describe('落地局部闪光包络', () => {
  it('触地前不出现，快速亮起后在固定寿命内消散', () => {
    expect(sampleImpactFlash(-0.01, 1, 0.5, 1)).toBe(0);
    expect(sampleImpactFlash(0, 1, 0.5, 1)).toBe(0);
    const early = sampleImpactFlash(0.07, 1, 0.5, 1);
    const late = sampleImpactFlash(0.7, 1, 0.5, 1);
    expect(early).toBeGreaterThan(0.5);
    expect(late).toBeGreaterThan(0);
    expect(late).toBeLessThan(early * 0.3);
    expect(sampleImpactFlash(IMPACT_FLASH_LIFE + 0.001, 1, 0.5, 1)).toBe(0);
  });

  it('用户强度为 0 时严格关闭，强度 / 低频变化有界且确定', () => {
    expect(sampleImpactFlash(0.08, 1, 1, 0)).toBe(0);
    const a = sampleImpactFlash(0.08, 0.8, 0.3, 0.65);
    expect(sampleImpactFlash(0.08, 0.8, 0.3, 0.65)).toBe(a);
    expect(sampleImpactFlash(0.08, 1, 1, 1)).toBeGreaterThan(a);
    for (let age = 0; age <= IMPACT_FLASH_LIFE; age += 0.01) {
      const v = sampleImpactFlash(age, 1, 1, 1);
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });
});
