import { beforeEach, describe, expect, it } from 'vitest';

import { normalizeScene, normalizeSceneImageRef, type SceneOptions } from './options';
import {
  addSceneStyle,
  isSceneAssetRef,
  loadSceneStyles,
  pruneSceneAssets,
  removeSceneStyle,
} from './scene-styles';

const store = new Map<string, string>();
function stubStorage(): void {
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
}

const sceneWith = (over: Partial<SceneOptions>): SceneOptions => ({
  ...normalizeScene(null),
  elements: [],
  ...over,
});

describe('normalizeScene · 场景参数归一化', () => {
  it('空值 / 非对象 / 数组 → 默认场景（每次返回独立元素数组）', () => {
    for (const bad of [null, undefined, 'x', 3, []]) {
      const sc = normalizeScene(bad);
      expect(sc).toEqual(normalizeScene(null));
      expect(sc.elements).not.toBe(normalizeScene(null).elements);
      expect(sc.elements).toEqual([]);
    }
  });

  it('参数越界夹回取值范围，非数字回退默认值，合法值原样保留', () => {
    const sc = normalizeScene({
      density: 99,
      stars: 99,
      flash: -1,
      cometSize: 99,
      cometBend: 99,
      trail: 2.5,
      spectrum: -1,
      jitter: 0,
      glow: '1',
      speed: 0.3,
    });
    expect(sc.density).toBe(4);
    expect(sc.stars).toBe(3);
    expect(sc.flash).toBe(0);
    expect(sc.cometSize).toBe(1.8);
    expect(sc.cometBend).toBe(1.5);
    expect(sc.trail).toBe(2.5);
    expect(sc.spectrum).toBe(0);
    expect(sc.jitter).toBe(0);
    expect(sc.glow).toBe(1);
    expect(sc.speed).toBe(0.3);
  });

  it('旧设置补齐星光 / 闪光 / 彗星大小 / 彗尾弯曲默认值，合法新值原样保留', () => {
    const legacy = normalizeScene({ density: 2.5 });
    expect(legacy.stars).toBe(1);
    expect(legacy.flash).toBe(0.65);
    expect(legacy.cometSize).toBe(1);
    expect(legacy.cometBend).toBe(0.45);
    const custom = normalizeScene({ stars: 3, flash: 0, cometSize: 1.5, cometBend: 0 });
    expect(custom.stars).toBe(3);
    expect(custom.flash).toBe(0);
    expect(custom.cometSize).toBe(1.5);
    expect(custom.cometBend).toBe(0);
  });

  it('素材引用：合法的内置 / 本机 id 保留，其余丢弃；位置非法回退左上', () => {
    expect(normalizeSceneImageRef({ kind: 'builtin', id: 'starry-dusk' })).toEqual({
      kind: 'builtin',
      id: 'starry-dusk',
    });
    expect(normalizeSceneImageRef({ kind: 'asset', id: 'svimg:abcd1234' })).toEqual({
      kind: 'asset',
      id: 'svimg:abcd1234',
    });
    // 本机 id 形态不对（前缀 / 字符 / 长度）→ 丢弃
    expect(normalizeSceneImageRef({ kind: 'asset', id: 'img:abcd1234' })).toBeNull();
    expect(normalizeSceneImageRef({ kind: 'asset', id: 'svimg:ABCD1234' })).toBeNull();
    expect(normalizeSceneImageRef({ kind: 'asset', id: 'svimg:ab' })).toBeNull();
    expect(normalizeSceneImageRef({ kind: 'builtin', id: '-bad' })).toBeNull();
    expect(normalizeSceneImageRef('builtin:cloud')).toBeNull();

    const sc = normalizeScene({
      elements: [
        { kind: 'builtin', id: 'cloud-bank', anchor: 'br' },
        { kind: 'asset', id: 'nope', anchor: 'tl' }, // 引用非法 → 整个元素丢弃
        { kind: 'builtin', id: 'sparkle', anchor: 'middle' }, // 位置非法 → 回退左上
      ],
    });
    expect(sc.elements).toEqual([
      { kind: 'builtin', id: 'cloud-bank', anchor: 'br' },
      { kind: 'builtin', id: 'sparkle', anchor: 'tl' },
    ]);
  });

  it('旧版默认两团云迁移为云带留白，自定义云布局不动', () => {
    expect(
      normalizeScene({
        elements: [
          { kind: 'builtin', id: 'cloud-bank', anchor: 'tl' },
          { kind: 'builtin', id: 'cloud-tower', anchor: 'r' },
        ],
      }).elements,
    ).toEqual([]);
    const custom = [
      { kind: 'builtin' as const, id: 'cloud-bank', anchor: 'tl' as const },
      { kind: 'builtin' as const, id: 'cloud-tower', anchor: 'br' as const },
    ];
    expect(normalizeScene({ elements: custom }).elements).toEqual(custom);
  });

  it('元素最多 8 个；background 显式为 null 表示不使用场景背景', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      kind: 'builtin' as const,
      id: `el-${i}`,
      anchor: 'tl' as const,
    }));
    expect(normalizeScene({ elements: many }).elements).toHaveLength(8);
    expect(normalizeScene({ background: null }).background).toBeNull();
    // background 缺省 / 非法 → 也是 null（不擅自套用默认背景）
    expect(normalizeScene({}).background).toBeNull();
  });
});

describe('频谱样式资产 · 本机记忆', () => {
  beforeEach(() => {
    store.clear();
    stubStorage();
  });

  it('未存储 / 存储损坏 / 结构不对 → 空列表', () => {
    expect(loadSceneStyles()).toEqual([]);
    store.set('song-video:scene-styles', '{oops');
    expect(loadSceneStyles()).toEqual([]);
    store.set('song-video:scene-styles', JSON.stringify({ version: 1, items: 'x' }));
    expect(loadSceneStyles()).toEqual([]);
    store.set('song-video:scene-styles', JSON.stringify([1, 2]));
    expect(loadSceneStyles()).toEqual([]);
  });

  it('新增后能读回：名称裁到 12 字、场景归一化、唱片显隐一并保存', () => {
    addSceneStyle(
      '  我的星夜流星雨传说最漂亮的一套  ',
      sceneWith({ density: 5, glow: 0, stars: 3, flash: 0, cometSize: 1.5, cometBend: 0.8 }),
      false,
    );
    const [st] = loadSceneStyles();
    expect(st?.id).toMatch(/^svscene:/);
    expect(st?.name).toBe('我的星夜流星雨传说最漂亮'); // 12 字
    expect(st?.showDisc).toBe(false);
    expect(st?.scene.density).toBe(4); // 越界夹回取值范围
    expect(st?.scene.glow).toBe(0);
    expect(st?.scene.stars).toBe(3);
    expect(st?.scene.flash).toBe(0);
    expect(st?.scene.cometSize).toBe(1.5);
    expect(st?.scene.cometBend).toBe(0.8);
    expect(typeof st?.createdAt).toBe('number');
  });

  it('空名回退默认名；同名保存 = 覆盖同一条（id 与创建时间不变）', () => {
    addSceneStyle('   ', sceneWith({ trail: 1.5 }), true);
    expect(loadSceneStyles()[0]?.name).toBe('我的流星夜空');

    addSceneStyle('夜空A', sceneWith({ trail: 1 }), true);
    const first = loadSceneStyles().find((s) => s.name === '夜空A')!;
    addSceneStyle(' 夜空A ', sceneWith({ trail: 2.5 }), false);
    const items = loadSceneStyles();
    expect(items).toHaveLength(2); // 没有多出一条
    const saved = items.find((s) => s.name === '夜空A')!;
    expect(saved.id).toBe(first.id);
    expect(saved.createdAt).toBe(first.createdAt);
    expect(saved.scene.trail).toBe(2.5);
    expect(saved.showDisc).toBe(false);
  });

  it('列表里的坏条目逐条丢弃，不影响其余', () => {
    store.set(
      'song-video:scene-styles',
      JSON.stringify({
        version: 1,
        items: [
          null,
          { id: 'wrong:1', name: 'x', createdAt: 1 },
          { id: 'svscene:good1', name: '好的', createdAt: 7, scene: { trail: 2 } },
          { id: 'svscene:bad2', createdAt: 8 }, // 缺 name
        ],
      }),
    );
    const items = loadSceneStyles();
    expect(items).toHaveLength(1);
    expect(items[0]?.name).toBe('好的');
    expect(items[0]?.scene.trail).toBe(2);
    expect(items[0]?.showDisc).toBe(true); // 缺省显示唱片
  });

  it('删除指定条目（不存在的 id 无副作用）', () => {
    addSceneStyle('A', sceneWith({}), true);
    addSceneStyle('B', sceneWith({}), false);
    const [a, b] = loadSceneStyles();
    removeSceneStyle('svscene:nope');
    expect(loadSceneStyles()).toHaveLength(2);
    removeSceneStyle(a!.id);
    expect(loadSceneStyles().map((s) => s.name)).toEqual(['B']);
    expect(loadSceneStyles()[0]?.id).toBe(b!.id);
  });

  it('pruneSceneAssets：已不存在的本机素材被移除，内置素材保留', () => {
    const sc = sceneWith({
      background: { kind: 'asset', id: 'svimg:gone0000' },
      elements: [
        { kind: 'builtin', id: 'cloud-bank', anchor: 'tl' },
        { kind: 'asset', id: 'svimg:alive000', anchor: 'r' },
        { kind: 'asset', id: 'svimg:gone0001', anchor: 'br' },
      ],
    });
    const pruned = pruneSceneAssets(sc, new Set(['svimg:alive000']));
    expect(pruned.background).toBeNull();
    expect(pruned.elements).toEqual([
      { kind: 'builtin', id: 'cloud-bank', anchor: 'tl' },
      { kind: 'asset', id: 'svimg:alive000', anchor: 'r' },
    ]);
    // 参数不动
    expect(pruned.density).toBe(sc.density);
    // 尚未读到素材列表（null）：原样返回；全部健在：返回同一对象
    expect(pruneSceneAssets(sc, null)).toBe(sc);
    const all = new Set(['svimg:gone0000', 'svimg:alive000', 'svimg:gone0001']);
    expect(pruneSceneAssets(sc, all)).toBe(sc);
  });

  it('isSceneAssetRef 只认本机素材引用', () => {
    expect(isSceneAssetRef({ kind: 'asset', id: 'svimg:abcd1234' })).toBe(true);
    expect(isSceneAssetRef({ kind: 'builtin', id: 'cloud-bank' })).toBe(false);
    expect(isSceneAssetRef(null)).toBe(false);
  });
});
