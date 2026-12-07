import { describe, expect, it } from 'vitest';

import {
  sampleHeroFirework,
  sampleHeroFlame,
  type HeroFireworkSample,
  type HeroFlameSample,
  type HeroFlameState,
} from './meteor-flame';

const baseState = (over: Partial<HeroFlameState> = {}): HeroFlameState => ({
  time: 2.4,
  seed: 0.23,
  variant: 0.61,
  energy: 0.5,
  high: 0.35,
  band: 0.5,
  spectrum: 0.8,
  bend: 1,
  ...over,
});

function at(q: number, state: HeroFlameState): HeroFlameSample {
  return { ...sampleHeroFlame(q, state, { offset: 0, width: 1, brightness: 1, surge: 0 }) };
}

describe('主彗星动态尾焰 · 纯时间形变', () => {
  it('同一参数逐字段一致，先采样未来再返回过去也不串帧', () => {
    const state = baseState();
    const fresh = at(0.57, state);
    expect(at(0.57, state)).toEqual(fresh);
    at(0.57, { ...state, time: 8.3 });
    expect(at(0.57, state)).toEqual(fresh);
  });

  it('同一颗彗星的中后段轮廓随时间变化，而不是整段刚性平移', () => {
    const before = baseState({ time: 3 });
    const after = baseState({ time: 3.24 });
    const a = [0.2, 0.4, 0.6, 0.8].map((q) => at(q, before));
    const b = [0.2, 0.4, 0.6, 0.8].map((q) => at(q, after));
    expect(b).not.toEqual(a);
    const deltas = a.map((v, i) => (b[i]!.offset - v.offset).toFixed(5));
    expect(new Set(deltas).size).toBeGreaterThan(1);
    expect(a.some((v, i) => v.width !== b[i]!.width)).toBe(true);
    expect(a.some((v, i) => v.brightness !== b[i]!.brightness)).toBe(true);
  });

  it('不同彗星具有不同相位、频率、宽度与伸缩，不共用同一尾焰动画', () => {
    const a = [0.25, 0.5, 0.75].map((q) => at(q, baseState()));
    const b = [0.25, 0.5, 0.75].map((q) => at(q, baseState({ seed: 0.87, variant: 0.12 })));
    expect(b).not.toEqual(a);
    for (let i = 0; i < a.length; i++) {
      expect(b[i]!.offset).not.toBe(a[i]!.offset);
      expect(b[i]!.surge).not.toBe(a[i]!.surge);
    }
  });

  it('弯曲幅度只缩放横向行波；0 拉直中心线，宽度、亮度与伸缩继续流动', () => {
    const full = [0.2, 0.45, 0.7, 0.9].map((q) => at(q, baseState({ bend: 1 })));
    for (let i = 0; i < full.length; i++) {
      const q = [0.2, 0.45, 0.7, 0.9][i]!;
      const straight = at(q, baseState({ bend: 0 }));
      const reduced = at(q, baseState({ bend: 0.45 }));
      expect(straight.offset).toBe(0);
      expect(reduced.offset).toBeCloseTo(full[i]!.offset * 0.45, 12);
      expect(straight.width).toBe(full[i]!.width);
      expect(straight.brightness).toBe(full[i]!.brightness);
      expect(straight.surge).toBe(full[i]!.surge);
    }
  });

  it('彗核保持锚定；音频能量、高频和频段改变后续尾段形态', () => {
    const head = at(0, baseState());
    expect(head.offset).toBe(0);
    expect(head.surge).toBe(0);
    expect(head.width).toBe(0.92);

    const quiet = baseState({ energy: 0.05, high: 0.02, band: 0.05 });
    const loud = baseState({ energy: 0.95, high: 0.9, band: 0.95 });
    const quietTrail = [0.3, 0.5, 0.7, 0.9].map((q) => at(q, quiet));
    const loudTrail = [0.3, 0.5, 0.7, 0.9].map((q) => at(q, loud));
    expect(loudTrail).not.toEqual(quietTrail);
    expect(loudTrail.some((v, i) => v.width !== quietTrail[i]!.width)).toBe(true);
  });

  it('长时间与多颗种子下参数始终有限且处于绘制预算内', () => {
    for (let n = 0; n < 16; n++) {
      for (let t = 0; t < 30; t += 0.37) {
        for (let q = 0; q <= 1; q += 0.1) {
          const s = at(q, baseState({ time: t, seed: n / 16, variant: ((n * 7) % 16) / 16 }));
          expect(Number.isFinite(s.offset)).toBe(true);
          expect(s.width).toBeGreaterThanOrEqual(0.48);
          expect(s.width).toBeLessThanOrEqual(1.52);
          expect(s.brightness).toBeGreaterThanOrEqual(0.58);
          expect(s.brightness).toBeLessThanOrEqual(1.24);
          expect(Math.abs(s.surge)).toBeLessThanOrEqual(0.025);
        }
      }
    }
  });
});

describe('主彗星伴随烟花 · 确定性生命周期', () => {
  const burstAt = (time: number, state = baseState(), channel = 0): HeroFireworkSample | null => {
    const out: HeroFireworkSample = { cycle: 0, age: 0, life: 1, q: 0, side: 1, strength: 1 };
    return sampleHeroFirework({ ...state, time }, 1, channel, out) ? { ...out } : null;
  };

  it('诞生前不绽放；寿命内有出现、有熄灭，之后还会再次绽放', () => {
    expect(burstAt(0.9)).toBeNull();
    let activeFrames = 0;
    const cycles = new Set<number>();
    for (let t = 1; t < 6; t += 0.04) {
      const b = burstAt(t);
      if (!b) continue;
      activeFrames++;
      cycles.add(b.cycle);
      expect(b.age).toBeGreaterThanOrEqual(0);
      expect(b.age).toBeLessThanOrEqual(b.life);
      expect(b.q).toBeGreaterThanOrEqual(0.1);
      expect(b.q).toBeLessThanOrEqual(0.44);
    }
    expect(activeFrames).toBeGreaterThan(8);
    expect(activeFrames).toBeLessThan(125);
    expect(cycles.size).toBeGreaterThanOrEqual(3);
  });

  it('同一事件回到过去可精确复现；不同通道错相且位置不同', () => {
    let found: HeroFireworkSample | null = null;
    let atTime = 0;
    for (let t = 1.2; t < 4; t += 0.03) {
      found = burstAt(t);
      if (found) {
        atTime = t;
        break;
      }
    }
    expect(found).not.toBeNull();
    burstAt(5.8);
    expect(burstAt(atTime)).toEqual(found);
    const other = burstAt(atTime, baseState(), 1);
    if (other) expect(other.cycle !== found!.cycle || other.q !== found!.q).toBe(true);
    const differentComet = burstAt(atTime, baseState({ seed: 0.87, variant: 0.12 }));
    expect(differentComet).not.toEqual(found);
  });

  it('同一朵烟花年龄连续增长，亮度强度受音乐能量约束', () => {
    let start = 0;
    let first: HeroFireworkSample | null = null;
    for (let t = 1.2; t < 5; t += 0.01) {
      const b = burstAt(t);
      if (b && b.age < 0.025) {
        start = t;
        first = b;
        break;
      }
    }
    expect(first).not.toBeNull();
    const later = burstAt(start + first!.life * 0.5);
    expect(later?.cycle).toBe(first!.cycle);
    expect(later!.age).toBeGreaterThan(first!.age);
    expect(burstAt(start + first!.life + 0.03)).toBeNull();
    const loud = burstAt(start, baseState({ energy: 1 }));
    if (loud?.cycle === first!.cycle) expect(loud.strength).toBeGreaterThan(first!.strength);
  });
});
