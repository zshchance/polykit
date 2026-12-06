import { describe, expect, it } from 'vitest';

import {
  analyzeAudioFeatures,
  createFeatureQuery,
  featureEnergyMean,
  onsetPulse,
  onsetRange,
  sampleCurve,
  sampleFeatureBand,
  type AnalyzableAudio,
} from './audio-features';

/** 用函数生成单声道测试信号 */
function makeAudio(durationSec: number, gen: (t: number) => number, sr = 44100): AnalyzableAudio {
  const n = Math.round(durationSec * sr);
  const data = new Float32Array(n);
  for (let i = 0; i < n; i++) data[i] = gen(i / sr);
  return { sampleRate: sr, numberOfChannels: 1, length: n, getChannelData: () => data };
}

/** 生成一段合成的「鼓机」：0.5s 一次底鼓 + 0.25s 一次踩镲 + 低电平长音 */
function makeDrumLoop(durationSec: number, sr = 44100): AnalyzableAudio {
  return makeAudio(
    durationSec,
    (t) => {
      // 底鼓：55Hz 下落正弦，0.12s 衰减
      const kickPhase = t % 0.5;
      const kick = Math.sin(2 * Math.PI * 55 * t) * Math.exp(-kickPhase / 0.035) * 0.8;
      // 踩镲：确定性伪噪声，0.25s 一次（偏移 0.125s），0.02s 衰减
      const hatPhase = (t + 0.125) % 0.25;
      const noise = Math.sin(Math.round(t * sr) * 12.9898) * 43758.5453;
      const hat = (noise - Math.floor(noise) - 0.5) * Math.exp(-hatPhase / 0.008) * 0.3;
      return kick + hat + Math.sin(2 * Math.PI * 440 * t) * 0.04;
    },
    sr,
  );
}

function makeSilence(durationSec: number, sr = 44100): AnalyzableAudio {
  const data = new Float32Array(Math.round(durationSec * sr));
  return { sampleRate: sr, numberOfChannels: 2, length: data.length, getChannelData: () => data };
}

const noYield = { yieldControl: () => Promise.resolve() };

describe('analyzeAudioFeatures · 鼓机合成信号', () => {
  /** 鼓点网格：底鼓 k×0.5s，踩镲 0.125 + k×0.25s。返回距最近鼓点的时间偏差（秒） */
  const distToHit = (t: number): number => {
    const dk = Math.abs(t / 0.5 - Math.round(t / 0.5)) * 0.5;
    const dh = Math.abs((t + 0.125) / 0.25 - Math.round((t + 0.125) / 0.25)) * 0.25;
    return Math.min(dk, dh);
  };
  const isKick = (t: number): boolean => Math.abs(t / 0.5 - Math.round(t / 0.5)) * 0.5 < 0.05;

  it('起音全部落在鼓点上（±45ms），底鼓强度饱和、不弱于踩镲', async () => {
    const f = await analyzeAudioFeatures(makeDrumLoop(12), noYield);
    expect(f.onsetTimes.length).toBeGreaterThanOrEqual(18);
    let kicks = 0;
    let kickStrength = 0;
    let hatStrength = 0;
    let hats = 0;
    for (let i = 0; i < f.onsetTimes.length; i++) {
      const t = f.onsetTimes[i]!;
      const s = f.onsetStrength[i]!;
      expect(distToHit(t)).toBeLessThanOrEqual(0.045);
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(1);
      if (i > 0) expect(t).toBeGreaterThan(f.onsetTimes[i - 1]!);
      if (isKick(t)) {
        kicks++;
        kickStrength += s;
      } else {
        hats++;
        hatStrength += s;
      }
    }
    expect(kicks).toBeGreaterThanOrEqual(18); // 24 个底鼓基本不漏
    expect(kickStrength / kicks).toBeGreaterThan(0.9);
    expect(kickStrength / kicks).toBeGreaterThanOrEqual(hatStrength / Math.max(1, hats));
  });

  it('底鼓后低频与能量抬升，随后衰减', async () => {
    const f = await analyzeAudioFeatures(makeDrumLoop(12), noYield);
    for (const beat of [2.5, 4, 6.5]) {
      const before = sampleCurve(f, f.low, beat - 0.04);
      const after = sampleCurve(f, f.low, beat + 0.06);
      expect(after).toBeGreaterThan(before + 0.2);
      expect(sampleCurve(f, f.energy, beat + 0.06)).toBeGreaterThan(
        sampleCurve(f, f.energy, beat + 0.42),
      );
    }
  });

  it('频段查询值域 0-1，越界下标取首尾频段', async () => {
    const f = await analyzeAudioFeatures(makeDrumLoop(12), noYield);
    expect(f.bandCount).toBe(24);
    for (let b = 0; b < f.bandCount; b++) {
      const v = sampleFeatureBand(f, 3.06, b);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(sampleFeatureBand(f, 3.06, -5)).toBe(sampleFeatureBand(f, 3.06, 0));
    expect(sampleFeatureBand(f, 3.06, 999)).toBe(sampleFeatureBand(f, 3.06, 23));
  });

  it('结果确定：同一段音频分析两次逐字节一致', async () => {
    const a = await analyzeAudioFeatures(makeDrumLoop(6), noYield);
    const b = await analyzeAudioFeatures(makeDrumLoop(6), noYield);
    expect(Array.from(a.bands)).toEqual(Array.from(b.bands));
    expect(Array.from(a.energy)).toEqual(Array.from(b.energy));
    expect(Array.from(a.onsetTimes)).toEqual(Array.from(b.onsetTimes));
  });
});

describe('analyzeAudioFeatures · 边界', () => {
  it('静音：全零且无起音', async () => {
    const f = await analyzeAudioFeatures(makeSilence(3), noYield);
    expect(f.onsetTimes.length).toBe(0);
    expect(sampleCurve(f, f.energy, 1)).toBe(0);
    expect(sampleFeatureBand(f, 1, 0)).toBe(0);
    expect(featureEnergyMean(f, 0, 3)).toBe(0);
  });

  it('过短音频：不抛错，返回空特征', async () => {
    const f = await analyzeAudioFeatures(makeSilence(0.01), noYield);
    expect(f.frames).toBeGreaterThanOrEqual(1);
    expect(f.onsetTimes.length).toBe(0);
  });
});

describe('查询函数', () => {
  it('featureEnergyMean 与数值积分一致；区间均值的均值 = 总均值', async () => {
    const f = await analyzeAudioFeatures(makeDrumLoop(8), noYield);
    // 数值积分（细采样梯形）
    let sum = 0;
    const steps = 4000;
    for (let i = 0; i < steps; i++) sum += sampleCurve(f, f.energy, (i + 0.5) * (7 / steps));
    const numeric = sum / steps;
    expect(featureEnergyMean(f, 0, 7)).toBeCloseTo(numeric, 2);
    const whole = featureEnergyMean(f, 0, 7);
    const halves = (featureEnergyMean(f, 0, 3.5) * 3.5 + featureEnergyMean(f, 3.5, 7) * 3.5) / 7;
    expect(halves).toBeCloseTo(whole, 5);
  });

  it('onsetRange / onsetPulse：区间二分与节拍脉冲衰减（稀疏鼓点）', async () => {
    // 1.0s 与 3.0s 各一次底鼓，其余是低电平长音
    const sparse = makeAudio(5, (t) => {
      const k1 = Math.max(0, t - 1);
      const k3 = Math.max(0, t - 3);
      const kick =
        (t >= 1 ? Math.sin(2 * Math.PI * 55 * t) * Math.exp(-k1 / 0.05) : 0) +
        (t >= 3 ? Math.sin(2 * Math.PI * 55 * t) * Math.exp(-k3 / 0.05) : 0);
      return kick * 0.8 + Math.sin(2 * Math.PI * 440 * t) * 0.03;
    });
    const f = await analyzeAudioFeatures(sparse, noYield);
    const [a, b] = onsetRange(f, 0.9, 1.2);
    expect(b - a).toBe(1);
    for (let i = a; i < b; i++) {
      expect(f.onsetTimes[i]).toBeGreaterThanOrEqual(0.9);
      expect(f.onsetTimes[i]).toBeLessThanOrEqual(1.2);
    }
    expect(onsetRange(f, 1.3, 2.7)).toEqual([1, 1]); // 两次鼓点之间没有起音
    const peakT = f.onsetTimes[a]!;
    expect(onsetPulse(f, 0.5)).toBe(0);
    const p1 = onsetPulse(f, peakT + 0.02);
    const p2 = onsetPulse(f, peakT + 0.15);
    const p3 = onsetPulse(f, peakT + 0.3);
    expect(p1).toBeGreaterThan(0.5);
    expect(p1).toBeGreaterThan(p2);
    expect(p2).toBeGreaterThan(p3);
    expect(onsetPulse(f, peakT + 0.5, 0.35)).toBe(0);
  });

  it('createFeatureQuery(null)：待机版本仍是确定性的，值域 0-1', () => {
    const fx = createFeatureQuery(null);
    expect(fx.ready).toBe(false);
    for (const t of [0, 0.3, 1.7, 12.5, 99]) {
      for (const v of [fx.energy(t), fx.level(t), fx.low(t), fx.mid(t), fx.high(t)]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
      expect(fx.band(5, t)).toBe(fx.band(5, t));
      expect(fx.integral(t, t + 2)).toBeGreaterThanOrEqual(0);
      expect(fx.integral(t, t + 2)).toBeLessThanOrEqual(1);
    }
    expect(fx.pulse(0)).toBeGreaterThan(0.5);
    expect(fx.pulse(0.4)).toBeLessThan(0.5);
    // 待机起音：固定周期、升序、在区间内——依赖 fx.onsets 的效果代码分析完成前也有东西可画
    const idle = fx.onsets(1, 2.2);
    expect(idle.length).toBeGreaterThan(0);
    for (const o of idle) {
      expect(o.t).toBeGreaterThanOrEqual(1);
      expect(o.t).toBeLessThanOrEqual(2.2);
      expect(o.strength).toBeGreaterThan(0);
    }
    expect(fx.onsets(-5, -1)).toEqual([]);
  });

  it('createFeatureQuery(features)：onsets 返回区间内升序事件', async () => {
    const f = await analyzeAudioFeatures(makeDrumLoop(6), noYield);
    const fx = createFeatureQuery(f);
    expect(fx.ready).toBe(true);
    const list = fx.onsets(1, 2);
    expect(list.length).toBeGreaterThan(0);
    for (let i = 0; i < list.length; i++) {
      expect(list[i]!.t).toBeGreaterThanOrEqual(1);
      expect(list[i]!.t).toBeLessThanOrEqual(2);
      if (i > 0) expect(list[i]!.t).toBeGreaterThan(list[i - 1]!.t);
    }
  });
});
