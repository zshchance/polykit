import { describe, expect, it } from 'vitest';

import type { AudioFeatures } from './audio-features';
import {
  MAX_METEORS,
  MAX_HERO_METEORS,
  MAX_MICRO_METEORS,
  MAX_REGULAR_METEORS,
  METEOR_MAX_LIFE,
  collectMeteors,
  fillerRate,
  hash01,
  meteorPose,
  onsetThreshold,
  type MeteorContext,
  type MeteorPose,
} from './meteor-sim';
import { DEFAULT_SCENE, type SceneOptions } from './options';

const HOP = 512 / 44100;

/** 手工构造离线特征：恒定能量 + 指定起音 */
function makeFeatures(opts: {
  duration?: number;
  energy?: number;
  onsets?: Array<[number, number]>;
}): AudioFeatures {
  const duration = opts.duration ?? 30;
  const e = Math.round((opts.energy ?? 0.5) * 255);
  const frames = Math.ceil(duration / HOP);
  const energy = new Uint8Array(frames).fill(e);
  const energyCum = new Float64Array(frames + 1);
  for (let i = 0; i < frames; i++) energyCum[i + 1] = energyCum[i]! + e;
  const onsets = (opts.onsets ?? []).sort((a, b) => a[0] - b[0]);
  return {
    hop: HOP,
    frames,
    duration,
    bandCount: 24,
    bands: new Uint8Array(frames * 24),
    energy,
    level: new Uint8Array(frames).fill(e),
    low: new Uint8Array(frames),
    mid: new Uint8Array(frames),
    high: new Uint8Array(frames),
    energyCum,
    onsetTimes: Float32Array.from(onsets.map((o) => o[0])),
    onsetStrength: Float32Array.from(onsets.map((o) => o[1])),
  };
}

function makeContext(over: Partial<MeteorContext> = {}): MeteorContext {
  return {
    t: 0,
    audioStart: 0,
    features: null,
    scene: { ...DEFAULT_SCENE, elements: [] },
    W: 1920,
    H: 1080,
    S: 1080,
    ...over,
  };
}

function posesAt(c: MeteorContext): Array<Record<string, number>> {
  const list = collectMeteors([], c);
  const pose = {} as MeteorPose;
  return list.map((m) => {
    meteorPose(m, c.t, c, pose);
    return {
      key: m.key,
      birth: m.birth,
      strength: m.strength,
      boost: m.boost,
      trailTime: m.trailTime,
      headX: pose.headX,
      headY: pose.headY,
      tailX: pose.tailX,
      tailY: pose.tailY,
      alpha: pose.alpha,
      dist: pose.dist,
    };
  });
}

const heroes = (c: MeteorContext) =>
  collectMeteors([], c).filter((m) => m.tier === 'regular' && m.strength > 0);

describe('collectMeteors · 确定性', () => {
  it('同一时刻两次收集逐字段一致（纯时间函数，无跨帧状态）', () => {
    const f = makeFeatures({
      onsets: [
        [1, 1],
        [2, 0.7],
        [3.2, 0.9],
      ],
    });
    const a = posesAt(makeContext({ t: 3.4, features: f }));
    const b = posesAt(makeContext({ t: 3.4, features: f }));
    expect(a).toEqual(b);
    expect(a.length).toBeGreaterThan(0);
  });

  it('先算后面再算前面，结果与直接计算相同（拖动进度条不串味）', () => {
    const f = makeFeatures({
      onsets: [
        [1, 1],
        [4, 0.9],
      ],
    });
    posesAt(makeContext({ t: 4.2, features: f }));
    const back = posesAt(makeContext({ t: 1.5, features: f }));
    const fresh = posesAt(makeContext({ t: 1.5, features: f }));
    expect(back).toEqual(fresh);
  });
});

describe('collectMeteors · 诞生规则', () => {
  it('鼓点流星：起音处诞生、带助推；窗口外的起音不再出现', () => {
    const f = makeFeatures({ onsets: [[1, 1]] });
    const at = (t: number) => heroes(makeContext({ t, features: f }));
    expect(at(0.95)).toHaveLength(0);
    const born = at(1.1);
    expect(born.length).toBeGreaterThanOrEqual(1);
    for (const m of born) {
      expect(m.birth).toBeGreaterThanOrEqual(1);
      expect(m.birth).toBeLessThan(1.1);
      expect(m.boost).toBeGreaterThan(0);
    }
    expect(at(1 + METEOR_MAX_LIFE + 1)).toHaveLength(0);
  });

  it('密度决定收录阈值：弱起音只在密度大时出流星', () => {
    const f = makeFeatures({ onsets: [[1, 0.5]] });
    const low = { ...DEFAULT_SCENE, elements: [], density: 0.2 } satisfies SceneOptions;
    const high = { ...DEFAULT_SCENE, elements: [], density: 2.5 } satisfies SceneOptions;
    expect(heroes(makeContext({ t: 1.1, features: f, scene: low }))).toHaveLength(0);
    expect(onsetThreshold(low.density)).toBeGreaterThan(0.5);
    expect(heroes(makeContext({ t: 1.1, features: f, scene: high })).length).toBeGreaterThan(0);
  });

  it('强拍 + 高密度一次迸出多颗（流星雨），且同屏不超过上限', () => {
    const onsets: Array<[number, number]> = [];
    for (let t = 0.4; t < 12; t += 0.23) onsets.push([t, 1]);
    const f = makeFeatures({ onsets });
    const dense = {
      ...DEFAULT_SCENE,
      elements: [],
      density: 2.5,
      trail: 2.5,
    } satisfies SceneOptions;
    const all = collectMeteors([], makeContext({ t: 8, features: f, scene: dense }));
    expect(all.length).toBeGreaterThan(4);
    expect(all.length).toBeLessThanOrEqual(MAX_METEORS);
    const total = collectMeteors([], makeContext({ t: 8, features: f, scene: dense })).length;
    expect(total).toBe(all.length);
  });

  it('没有音频 / 前奏段：只有过场流星，天空不空', () => {
    const c = makeContext({ t: 5, audioStart: Infinity });
    const list = collectMeteors([], c);
    expect(list.length).toBeGreaterThanOrEqual(1);
    for (const m of list) expect(m.strength).toBe(0);
    expect(fillerRate(1)).toBeGreaterThan(0);
  });

  it('前奏段（音频尚未进入）不诞生鼓点流星', () => {
    const f = makeFeatures({ onsets: [[0.2, 1]] });
    const c = makeContext({ t: 2.5, audioStart: 3, features: f }); // 视频 2.5s 仍在 3s 前奏里
    for (const m of collectMeteors([], c)) expect(m.strength).toBe(0);
  });
});

describe('collectMeteors · 主彗星 / 中景 / 微流星层级', () => {
  it('少数强拍产生主彗星；主彗星更大、更慢、寿命与尾迹更长', () => {
    const f = makeFeatures({
      onsets: [
        [1, 1],
        [1.3, 0.7],
        [1.6, 0.8],
        [1.9, 1],
        [2.2, 0.8],
        [2.5, 0.7],
      ],
    });
    const list = collectMeteors([], makeContext({ t: 2.4, features: f }));
    const hero = list.find((m) => m.tier === 'hero');
    const regular = list.find((m) => m.tier === 'regular' && m.strength > 0);
    expect(hero).toBeDefined();
    expect(regular).toBeDefined();
    expect(hero!.size).toBeGreaterThan(regular!.size * 1.8);
    expect(hero!.speed).toBeLessThan(regular!.speed);
    expect(hero!.life).toBeGreaterThan(regular!.life);
    expect(hero!.trailTime).toBeGreaterThan(regular!.trailTime * 2);
  });

  it('密集强拍下三层各自限量，微流星不被主彗星挤掉', () => {
    const onsets: Array<[number, number]> = [];
    for (let t = 0.4; t < 8; t += 0.1) onsets.push([t, 1]);
    const f = makeFeatures({ onsets });
    f.bands.fill(230);
    const scene = { ...DEFAULT_SCENE, elements: [], density: 2.5 } satisfies SceneOptions;
    const list = collectMeteors([], makeContext({ t: 4.2, features: f, scene }));
    const count = (tier: string) => list.filter((m) => m.tier === tier).length;
    expect(count('hero')).toBeLessThanOrEqual(MAX_HERO_METEORS);
    expect(count('regular')).toBeLessThanOrEqual(MAX_REGULAR_METEORS);
    expect(count('micro')).toBeLessThanOrEqual(MAX_MICRO_METEORS);
    expect(count('micro')).toBeGreaterThan(count('hero') + count('regular'));
    expect(list.length).toBeLessThanOrEqual(MAX_METEORS);
    expect(new Set(list.map((m) => m.key)).size).toBe(list.length);
  });

  it('微流星在诞生时刻采样频段：强频段明显多于沉寂频段', () => {
    const quiet = makeFeatures({ duration: 2 });
    const loud = makeFeatures({ duration: 2 });
    loud.bands.fill(255);
    const counts = (f: AudioFeatures): number => {
      let total = 0;
      for (let t = 0.2; t < 1.8; t += 0.1) {
        total += collectMeteors([], makeContext({ t, features: f })).filter(
          (m) => m.tier === 'micro',
        ).length;
      }
      return total;
    };
    expect(counts(loud)).toBeGreaterThan(counts(quiet) * 1.8);
  });

  it('诞生后的流星不被当前乐段 level 反向改写', () => {
    const low = makeFeatures({ onsets: [[1, 0.7]] });
    const high = makeFeatures({ onsets: [[1, 0.7]] });
    low.level.fill(0);
    high.level.fill(255);
    const quiet = makeContext({ t: 1.1, features: low, level: 0 });
    const loud = makeContext({ t: 1.1, features: high, level: 1 });
    const a = collectMeteors([], quiet).filter((m) => m.strength > 0);
    const b = collectMeteors([], loud).filter((m) => m.strength > 0);
    expect(a.map((m) => m.key)).toEqual(b.map((m) => m.key));
  });

  it('无音频时仍有大量短寿命微流星，而非只有几条中景流星', () => {
    const list = collectMeteors([], makeContext({ t: 5, audioStart: Infinity }));
    const micro = list.filter((m) => m.tier === 'micro');
    expect(micro.length).toBeGreaterThan(8);
    expect(micro.every((m) => m.life < 1.2)).toBe(true);
  });
});

describe('meteorPose · 运动', () => {
  const heroAt = (c: Partial<MeteorContext>) => {
    const f = makeFeatures({ onsets: [[1, 1]], ...(c.features ? {} : {}) });
    const ctx = makeContext({ features: f, ...c });
    const m = collectMeteors([], ctx).find((it) => it.tier === 'regular' && it.strength > 0);
    if (!m) throw new Error('no hero meteor');
    const pose = {} as MeteorPose;
    meteorPose(m, ctx.t, ctx, pose);
    return { m, pose };
  };

  it('淡入 / 淡出：诞生瞬间不可见，中段可见，寿命结束后不再出现', () => {
    expect(heroAt({ t: 1.0 }).pose.alpha).toBe(0);
    expect(heroAt({ t: 1.6 }).pose.alpha).toBeGreaterThan(0.3);
    const late = makeContext({
      t: 1 + METEOR_MAX_LIFE + 0.5,
      features: makeFeatures({ onsets: [[1, 1]] }),
    });
    for (const m of collectMeteors([], late)) expect(m.strength).toBe(0);
  });

  it('出生助推：起步比匀速冲得更快', () => {
    const { m, pose } = heroAt({ t: 1.3, scene: { ...DEFAULT_SCENE, elements: [], speed: 0 } });
    const uniform = m.speed * 1.075 * 0.3;
    expect(pose.dist).toBeGreaterThan(uniform * 1.2);
  });

  it('随音乐加减速：能量高的歌同一年龄走得更远、拖尾更长', () => {
    const loud = heroAt({ t: 1.5, features: makeFeatures({ energy: 1, onsets: [[1, 1]] }) });
    const quiet = heroAt({ t: 1.5, features: makeFeatures({ energy: 0, onsets: [[1, 1]] }) });
    expect(loud.pose.dist).toBeGreaterThan(quiet.pose.dist * 1.3);
    const trailLen = (p: MeteorPose) => Math.hypot(p.headX - p.tailX, p.headY - p.tailY);
    expect(trailLen(loud.pose)).toBeGreaterThan(trailLen(quiet.pose) * 1.3);
  });

  it('速度感应关闭时能量不影响位移', () => {
    const scene = { ...DEFAULT_SCENE, elements: [], speed: 0 } satisfies SceneOptions;
    const loud = heroAt({ t: 1.5, scene, features: makeFeatures({ energy: 1, onsets: [[1, 1]] }) });
    const quiet = heroAt({
      t: 1.5,
      scene,
      features: makeFeatures({ energy: 0, onsets: [[1, 1]] }),
    });
    expect(loud.pose.dist).toBeCloseTo(quiet.pose.dist, 6);
  });

  it('拖尾从头后长出：刚诞生头尾重合，随后尾在头后', () => {
    const { pose: born } = heroAt({ t: 1.0001 });
    expect(Math.hypot(born.headX - born.tailX, born.headY - born.tailY)).toBeLessThan(1);
    const { m, pose } = heroAt({ t: 1.4 });
    const len = Math.hypot(pose.headX - pose.tailX, pose.headY - pose.tailY);
    expect(len).toBeGreaterThan(10);
    // 尾在头的运动反方向上
    const dot = (pose.tailX - pose.headX) * m.dx + (pose.tailY - pose.headY) * m.dy;
    expect(dot).toBeLessThan(0);
  });

  it('流星沿左下方向飞行（与参考图流星朝向一致）', () => {
    const { m } = heroAt({ t: 1.5 });
    expect(m.dx).toBeLessThan(0);
    expect(m.dy).toBeGreaterThan(-0.05);
  });

  it('hash01 值域 0-1 且确定', () => {
    for (let i = 0; i < 50; i++) {
      const v = hash01(i, 3.3);
      expect(v).toBe(hash01(i, 3.3));
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
