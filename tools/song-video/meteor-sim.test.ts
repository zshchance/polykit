import { describe, expect, it } from 'vitest';

import type { AudioFeatures } from './audio-features';
import {
  MAX_METEORS,
  MAX_HERO_METEORS,
  MAX_MICRO_METEORS,
  MAX_REGULAR_METEORS,
  METEOR_FADE_START_Y,
  METEOR_MAX_LIFE,
  collectMeteors,
  fillerRate,
  hash01,
  meteorHorizonY,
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
      size: m.size,
      prominent: m.prominent ? 1 : 0,
      longFlight: m.longFlight ? 1 : 0,
      impactTime: m.impactTime,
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
  it('回看窗口边界不会杀死仍在航程中的流星，也不会在下一帧让其重复出现', () => {
    const f = makeFeatures({ onsets: [[1, 1]] });
    const c = makeContext({
      t: 3,
      features: f,
      scene: { ...DEFAULT_SCENE, elements: [], speed: 0 },
    });
    const m = collectMeteors([], c).find((it) => it.key === 0);
    expect(m).toBeDefined();
    const death = m!.birth + m!.life;
    for (const t of [death - 0.01, death + 0.001, death + 0.02, death + 0.5]) {
      const count = collectMeteors([], makeContext({ ...c, t })).filter(
        (it) => it.key === 0,
      ).length;
      expect(count).toBe(t <= death ? 1 : 0);
    }
  });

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
    const regular = list.find((m) => m.tier === 'regular' && m.strength > 0 && !m.prominent);
    expect(hero).toBeDefined();
    expect(regular).toBeDefined();
    expect(hero!.size).toBeGreaterThan(regular!.size * 1.8);
    expect(hero!.speed).toBeLessThan(regular!.speed);
    expect(hero!.life).toBeGreaterThan(regular!.life);
    expect(hero!.trailTime).toBeGreaterThan(regular!.trailTime * 2);
  });

  it('普通流星中确定性穿插少量大型个体，体量接近主彗星但仍略小', () => {
    const onsets = Array.from({ length: 60 }, (_, i): [number, number] => [0.4 + i * 0.37, 0.75]);
    const f = makeFeatures({ duration: 30, onsets });
    const regulars = [];
    for (let i = 0; i < onsets.length; i++) {
      const c = makeContext({ t: onsets[i]![0]! + 0.12, features: f });
      const m = collectMeteors([], c).find((it) => it.key === i * 8);
      if (m?.tier === 'regular') regulars.push(m);
    }
    expect(regulars).toHaveLength(onsets.length);
    const large = regulars.filter((m) => m.prominent);
    const small = regulars.filter((m) => !m.prominent);
    expect(large.length).toBeGreaterThan(10);
    expect(large.length).toBeLessThan(regulars.length * 0.45);
    expect(Math.min(...large.map((m) => m.size))).toBeGreaterThan(
      Math.max(...small.map((m) => m.size)),
    );
    for (const m of large) {
      // 相同哈希种子的主彗星基准；只比较尺寸，不改变这颗普通流星的类型或运动。
      const heroReference = 1080 * (0.012 + hash01(m.key, 13.8) * 0.007) * (0.9 + 0.2 * m.strength);
      expect(m.size / heroReference).toBeGreaterThanOrEqual(0.76);
      expect(m.size / heroReference).toBeLessThanOrEqual(0.9);
      expect(m.trailTime).toBeLessThan((1.1 + 0.75 * hash01(m.key, 5.9)) * DEFAULT_SCENE.trail);
    }
  });

  it('彗星大小只等比缩放主彗星，不改轨迹、尾长或普通流星尺寸', () => {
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
    const at = (cometSize: number) =>
      collectMeteors(
        [],
        makeContext({
          t: 2.4,
          features: f,
          scene: { ...DEFAULT_SCENE, elements: [], cometSize },
        }),
      );
    const base = at(1);
    const hero = base.find((m) => m.tier === 'hero');
    const regular = base.find((m) => m.tier === 'regular');
    expect(hero).toBeDefined();
    expect(regular).toBeDefined();
    for (const scale of [0.5, 1.8]) {
      const scaled = at(scale);
      const nextHero = scaled.find((m) => m.key === hero!.key);
      const nextRegular = scaled.find((m) => m.key === regular!.key);
      expect(nextHero?.size).toBeCloseTo(hero!.size * scale, 8);
      expect(nextRegular?.size).toBe(regular!.size);
      expect(nextHero).toMatchObject({
        birth: hero!.birth,
        life: hero!.life,
        trailTime: hero!.trailTime,
        x0: hero!.x0,
        y0: hero!.y0,
        dx: hero!.dx,
        dy: hero!.dy,
        speed: hero!.speed,
      });
    }
  });

  it('强拍诞生后音乐突然静音，主彗星与中景流星仍飞到低空，闪光时刻与头部对齐', () => {
    const f = makeFeatures({
      duration: 30,
      energy: 1,
      onsets: [
        [0.4, 0.75],
        [0.7, 0.75],
        [1, 0.75],
        [1.3, 1],
      ],
    });
    // 所有候选都在高能量强拍出生，随后能量归零；旧算法会按出生速度提前结束寿命。
    f.energy.fill(0, Math.ceil(1.5 / HOP));
    for (let i = 0; i < f.frames; i++) f.energyCum[i + 1] = f.energyCum[i]! + f.energy[i]!;
    const scene = { ...DEFAULT_SCENE, elements: [], speed: 1 } satisfies SceneOptions;
    const c = makeContext({ t: 1.4, features: f, scene });
    const list = collectMeteors([], c).filter((m) => m.tier !== 'micro' && m.longFlight);
    expect(list.some((m) => m.tier === 'hero' && Math.abs(m.birth - 1.3) < 1e-5)).toBe(true);
    expect(list.length).toBeGreaterThan(2);
    for (const m of list) {
      const horizonY = meteorHorizonY(c);
      const groundRange = (horizonY - m.y0) / m.dy;
      const slowestArrival = groundRange / (m.speed * 0.55);
      expect(m.life).toBeGreaterThanOrEqual(slowestArrival + 1.1);
      expect(Number.isFinite(m.impactTime)).toBe(true);
      const atImpact = {} as MeteorPose;
      meteorPose(m, m.impactTime, c, atImpact);
      expect(Math.abs(atImpact.headY - horizonY)).toBeLessThan(1);
      expect(atImpact.headY).toBeGreaterThan((c.H * 2) / 3);
    }
  });

  it('主彗星与长航程中景流星覆盖到出界 / 落地，而不是刚进画面就燃尽', () => {
    const f = makeFeatures({
      onsets: [
        [1, 1],
        [1.4, 0.75],
        [1.8, 0.75],
        [2.2, 0.75],
      ],
    });
    const c = makeContext({ t: 2.35, features: f });
    const list = collectMeteors([], c).filter((m) => m.tier !== 'micro');
    expect(list.filter((m) => m.tier === 'hero').every((m) => m.longFlight)).toBe(true);
    const longFlights = list.filter((m) => m.longFlight);
    expect(longFlights.length).toBeGreaterThan(1);
    for (const m of longFlights) {
      const horizonY = meteorHorizonY(c);
      const groundRange = m.dy > 0 ? (horizonY - m.y0) / m.dy : Infinity;
      const journey = Math.min(m.range, Math.max(0, groundRange));
      // 即使之后遇到全曲最高速度，寿命也覆盖完整航程；出生助推只会让它更早到达。
      expect(m.life).toBeGreaterThan(journey / (m.speed * 1.6));
      if (groundRange > 0 && groundRange <= m.range) {
        expect(Number.isFinite(m.impactTime)).toBe(true);
        expect(m.life - (m.impactTime - m.birth)).toBeGreaterThan(1.05);
        const atImpact = {} as MeteorPose;
        meteorPose(m, m.impactTime, c, atImpact);
        expect(Math.abs(atImpact.headY - horizonY)).toBeLessThan(c.S * 0.02);
      } else {
        expect(m.impactTime).toBe(Infinity);
      }
    }
  });

  it('同屏主彗星、普通流星与微流星严格同向，不再出现交叉下落', () => {
    const onsets: Array<[number, number]> = [];
    for (let t = 0.3, i = 0; t < 10; t += 0.17, i++) {
      onsets.push([t, i % 6 === 3 ? 1 : 0.75]);
    }
    const f = makeFeatures({ duration: 20, onsets });
    f.bands.fill(210);
    for (const viewport of [
      { W: 1920, H: 1080, S: 1080 },
      { W: 1080, H: 1920, S: 1080 },
    ]) {
      const c = makeContext({
        ...viewport,
        t: 6.3,
        features: f,
        scene: { ...DEFAULT_SCENE, elements: [], density: 4 },
      });
      const list = collectMeteors([], c);
      expect(new Set(list.map((m) => m.tier))).toEqual(new Set(['hero', 'regular', 'micro']));
      const reference = list[0]!;
      for (const m of list) {
        expect(m.dx).toBeCloseTo(reference.dx, 12);
        expect(m.dy).toBeCloseTo(reference.dy, 12);
      }
      expect(reference.dx).toBeLessThan(0);
      expect(reference.dy).toBeGreaterThan(0);
    }
  });

  it('绝大多数中景流星进入下方三分之一后才消隐，横竖版轨迹都不会向上或提前撞边', () => {
    const onsets = Array.from({ length: 80 }, (_, i): [number, number] => [0.3 + i * 0.23, 0.75]);
    const f = makeFeatures({ duration: 30, energy: 0.5, onsets });
    for (const viewport of [
      { W: 1920, H: 1080, S: 1080 },
      { W: 1080, H: 1920, S: 1080 },
    ]) {
      let total = 0;
      let lowerThird = 0;
      for (let i = 0; i < onsets.length; i++) {
        const c = makeContext({ ...viewport, t: onsets[i]![0]! + 0.12, features: f });
        const m = collectMeteors([], c).find((it) => it.key === i * 8);
        if (!m || m.tier !== 'regular') continue;
        total++;
        expect(m.dy).toBeGreaterThan(0);
        expect(m.dx).toBeLessThan(0);
        const exitY = m.y0 + m.dy * m.range;
        expect(exitY).toBeGreaterThanOrEqual(c.H * METEOR_FADE_START_Y - 1);
        const end = Math.min(m.impactTime, m.birth + m.life) - 0.025;
        const pose = {} as MeteorPose;
        meteorPose(m, end, c, pose);
        if (pose.headY >= (c.H * 2) / 3) lowerThird++;
        if (Number.isFinite(m.impactTime)) {
          expect(pose.headY).toBeGreaterThan(meteorHorizonY(c) - c.S * 0.025);
          expect(pose.alpha).toBeGreaterThan(0);
        }
      }
      expect(total).toBe(onsets.length);
      expect(lowerThird / total).toBeGreaterThan(0.9);
    }
  });

  it('主彗星名额在出生时确定，画外候补不会从画面中途突然插入', () => {
    const onsets = Array.from({ length: 18 }, (_, i): [number, number] => [0.4 + i * 0.22, 1]);
    const f = makeFeatures({ duration: 25, onsets });
    const seen = new Set<number>();
    const lateArrivals: Array<{ key: number; age: number; x: number; y: number }> = [];
    let maxHeroes = 0;
    for (let t = 0; t < 18; t += 0.05) {
      const c = makeContext({ t, features: f });
      const list = collectMeteors([], c).filter((m) => m.tier === 'hero');
      maxHeroes = Math.max(maxHeroes, list.length);
      for (const m of list) {
        const pose = {} as MeteorPose;
        meteorPose(m, t, c, pose);
        const insideSky =
          pose.headX > c.W * 0.03 &&
          pose.headX < c.W * 0.97 &&
          pose.headY > c.H * 0.03 &&
          pose.headY < c.H * 0.78;
        if (!seen.has(m.key) && pose.age > 0.45 && pose.alpha > 0.08 && insideSky) {
          lateArrivals.push({ key: m.key, age: pose.age, x: pose.headX, y: pose.headY });
        }
        seen.add(m.key);
      }
    }
    expect(maxHeroes).toBe(MAX_HERO_METEORS);
    expect(lateArrivals).toEqual([]);
    const direct = posesAt(makeContext({ t: 7.65, features: f }));
    posesAt(makeContext({ t: 13.2, features: f }));
    posesAt(makeContext({ t: 2.1, features: f }));
    expect(posesAt(makeContext({ t: 7.65, features: f }))).toEqual(direct);
  });

  it('超预算时优先保留画内可见的大流星，而不是让它们在半空突然让位', () => {
    const onsets: Array<[number, number]> = [];
    for (let t = 0.4; t < 12; t += 0.1) onsets.push([t, 0.75]);
    const f = makeFeatures({ duration: 20, onsets });
    const c = makeContext({
      t: 8,
      features: f,
      scene: { ...DEFAULT_SCENE, elements: [], density: 4 },
    });
    const list = collectMeteors([], c).filter((m) => m.tier === 'regular');
    expect(list).toHaveLength(MAX_REGULAR_METEORS);
    const visible = list.filter((m) => {
      const pose = {} as MeteorPose;
      meteorPose(m, c.t, c, pose);
      return pose.alpha > 0.004;
    });
    expect(visible.length).toBeGreaterThan(MAX_REGULAR_METEORS * 0.85);
    expect(visible.some((m) => m.prominent)).toBe(true);
  });

  it('提高密度会增加长航程中景流星的比例', () => {
    const onsets: Array<[number, number]> = [];
    for (let i = 0; i < 40; i++) onsets.push([0.4 + i * 0.37, 0.8]);
    const f = makeFeatures({ duration: 20, onsets });
    const ratio = (density: number): number => {
      let total = 0;
      let long = 0;
      for (let i = 0; i < onsets.length; i++) {
        const birth = onsets[i]![0]!;
        const scene = { ...DEFAULT_SCENE, elements: [], density } satisfies SceneOptions;
        const m = collectMeteors([], makeContext({ t: birth + 0.15, features: f, scene })).find(
          (it) => it.key === i * 8,
        );
        if (!m || m.tier !== 'regular') continue;
        total++;
        if (m.longFlight) long++;
      }
      expect(total).toBe(onsets.length);
      return long / total;
    };
    expect(ratio(4)).toBeGreaterThan(ratio(0.2));
    expect(ratio(4)).toBeGreaterThan(0.85);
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

  it('4× 密度通过错相伴生显著增加中景流星，形成雨幕而非只增加微光痕', () => {
    const onsets: Array<[number, number]> = [];
    for (let t = 0.4; t < 8; t += 0.32) onsets.push([t, 0.75]);
    const f = makeFeatures({ onsets });
    const countAt = (density: number): number => {
      const scene = { ...DEFAULT_SCENE, elements: [], density } satisfies SceneOptions;
      return collectMeteors([], makeContext({ t: 6.3, features: f, scene })).filter(
        (m) => m.tier === 'regular',
      ).length;
    };
    const normal = countAt(1);
    const rain = countAt(4);
    expect(rain).toBeGreaterThan(normal * 2.5);
    expect(rain).toBeGreaterThan(50);
    expect(rain).toBeLessThanOrEqual(MAX_REGULAR_METEORS);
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
    expect(micro.every((m) => m.life < 1.55)).toBe(true);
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
