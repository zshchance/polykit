/**
 * 频谱样式资产 —— 把「流星雨场景」整套存成本机记忆，之后一键套用。
 *
 * 一条资产 = 场景素材选择（背景 / 元素及摆放位置）+ 调节参数 + 唱片显隐。
 * 图片本体不在这里：内置素材随工具打包，上传的素材在 IndexedDB（这里只记 svimg: id）。
 * 应用时素材已不存在（清过缓存 / 换了浏览器）的条目自动丢弃，其余照常生效。
 *
 * 存储形态（JSON）：{ "version": 1, "items": SceneStyle[] }
 */

import { readJSON, writeJSON } from '@/core/utils/storage';

import {
  normalizeScene,
  normalizeSceneImageRef,
  type SceneAnchorId,
  type SceneOptions,
} from './options';

const STORAGE_KEY = 'song-video:scene-styles';
const CURRENT_VERSION = 1;
const ID_PREFIX = 'svscene:';

/** 一条频谱样式资产（本地存储形态） */
export interface SceneStyle {
  /** 形如 svscene:abcd1234 */
  id: string;
  /** 展示名（≤12 字） */
  name: string;
  scene: SceneOptions;
  /** 套用时是否显示居中唱片圆盘 */
  showDisc: boolean;
  createdAt: number;
}

interface SceneStyleBlob {
  version: number;
  items: SceneStyle[];
}

/** 读取全部频谱样式资产；存储损坏/为空时返回 [] */
export function loadSceneStyles(): SceneStyle[] {
  const parsed = readJSON(STORAGE_KEY) as Partial<SceneStyleBlob> | null;
  if (!parsed) return [];
  const items = parsed.items;
  if (!Array.isArray(items)) return [];
  return items
    .map((it): SceneStyle | null => {
      if (!it || typeof it !== 'object') return null;
      const o = it as unknown as Record<string, unknown>;
      if (
        typeof o.id !== 'string' ||
        !o.id.startsWith(ID_PREFIX) ||
        typeof o.name !== 'string' ||
        !o.name.trim() ||
        typeof o.createdAt !== 'number'
      ) {
        return null;
      }
      return {
        id: o.id,
        name: o.name.trim().slice(0, 12),
        scene: normalizeScene(o.scene),
        showDisc: typeof o.showDisc === 'boolean' ? o.showDisc : true,
        createdAt: o.createdAt,
      };
    })
    .filter((it): it is SceneStyle => it !== null);
}

function persist(items: SceneStyle[]): void {
  const blob: SceneStyleBlob = { version: CURRENT_VERSION, items };
  writeJSON(STORAGE_KEY, blob);
}

function newId(): string {
  return ID_PREFIX + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/** 新增或同名覆盖一条；返回更新后的完整列表 */
export function addSceneStyle(name: string, scene: SceneOptions, showDisc: boolean): SceneStyle[] {
  const trimmed = name.trim().slice(0, 12) || '我的流星夜空';
  const items = loadSceneStyles();
  const existingIdx = items.findIndex((it) => it.name.trim() === trimmed);
  const entry: SceneStyle = {
    id: existingIdx >= 0 ? items[existingIdx]!.id : newId(),
    name: trimmed,
    scene: normalizeScene(scene),
    showDisc,
    createdAt: existingIdx >= 0 ? items[existingIdx]!.createdAt : Date.now(),
  };
  if (existingIdx >= 0) items[existingIdx] = entry;
  else items.push(entry);
  persist(items);
  return items;
}

/** 删除一条；返回更新后的完整列表 */
export function removeSceneStyle(id: string): SceneStyle[] {
  const items = loadSceneStyles().filter((it) => it.id !== id);
  persist(items);
  return items;
}

/** 复制一份场景设置（避免调用方与存储态共享同一对象） */
export function cloneScene(scene: SceneOptions): SceneOptions {
  return normalizeScene(scene);
}

/**
 * 丢弃已不存在的本机素材引用（背景置空、元素移除）。
 * existingIds 为 null 表示尚未读到素材列表：原样返回。
 */
export function pruneSceneAssets(
  scene: SceneOptions,
  existingIds: Set<string> | null,
): SceneOptions {
  if (!existingIds) return scene;
  const alive = (ref: { kind: string; id: string }): boolean =>
    ref.kind === 'builtin' || existingIds.has(ref.id);
  let changed = false;
  const background = scene.background && !alive(scene.background) ? null : scene.background;
  if (background !== scene.background) changed = true;
  const elements: Array<{ kind: 'builtin' | 'asset'; id: string; anchor: SceneAnchorId }> = [];
  for (const el of scene.elements) {
    if (alive(el)) elements.push({ ...el });
    else changed = true;
  }
  if (!changed) return scene;
  return { ...scene, background, elements };
}

/** 素材 id 是否是合法引用形态（供 UI 在删除素材后判断是否需要清理设置） */
export function isSceneAssetRef(v: unknown): boolean {
  const ref = normalizeSceneImageRef(v);
  return !!ref && ref.kind === 'asset';
}
