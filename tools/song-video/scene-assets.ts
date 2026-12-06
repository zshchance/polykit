/**
 * 场景素材层 —— 流星雨频谱的背景 / 元素图片：内置素材、本地上传处理、IndexedDB 素材库。
 *
 * 三种混合方式（决定素材怎么叠到画面上）：
 *   normal        自带透明通道（PNG / WebP），正常叠加
 *   add           不透明、深色底的「发光图」（星芒 / 光雾），按加色（lighter）叠加——
 *                 黑色等于透明，所以 AI 生成的黑底光效无需抠像
 *   key（仅内置） 纯色底（如绿幕）的元素，载入时用与上传相同的自动抠像得到透明通道
 *
 * 上传处理：
 *   背景 → 最长边 ≤1920，重编码为 WebP / JPEG 入库；
 *   元素 → 最长边 ≤640，已有透明通道则裁掉透明边；纯色底则自动抠像；
 *           都不像的按 add（发光叠加）保存。全部只存本机，不上传服务器。
 *
 * 存储：IndexedDB「song-video-assets」的 scenes 仓（与角色进度条素材同一个库、不同仓，
 * 版本 2 新增，旧数据不受影响）。设置里只记 svimg: 素材 id。
 */

import type { SceneAnchorId, SceneImageRef } from './options';
import { openAssetsDb } from './progress-assets';

export type SceneAssetRole = 'background' | 'element';
export type SceneBlend = 'normal' | 'add';

/** 本机素材库的一条记录 */
export interface SceneAssetRecord {
  /** 形如 svimg:abcd1234 */
  id: string;
  name: string;
  role: SceneAssetRole;
  blob: Blob;
  width: number;
  height: number;
  blend: SceneBlend;
  createdAt: number;
}

/** 已解码、可直接 drawImage 的场景图片 */
export interface LoadedSceneImage {
  img: CanvasImageSource;
  w: number;
  h: number;
  blend: SceneBlend;
}

// ─────────────────────────── 内置素材 ───────────────────────────

export interface BuiltinSceneAsset {
  id: string;
  label: string;
  role: SceneAssetRole;
  blend: 'normal' | 'add' | 'key';
  /** 原图 URL：背景按画幅分横 / 竖两张；元素一张 */
  files: { landscape: string; portrait?: string };
  /** UI 缩略图 */
  thumb: string;
  /** 内置元素的默认摆放位置 */
  anchor?: SceneAnchorId;
}

/**
 * 内置素材目录。文件名约定 <类型>-<id>[.landscape|.portrait|.thumb].<ext>：
 *   bg-starry-dusk.landscape.jpg / bg-starry-dusk.portrait.jpg / bg-starry-dusk.thumb.jpg
 *   el-cloud-bank.jpg / el-cloud-bank.thumb.png
 * 图片由本机 media-box 生成：v001 元素使用 Krea 2，v002 横 / 竖深星云带背景使用
 * Qwen-Image 2.1；v003 主彗星黑底光焰也使用 Qwen。提示词、种子与任务记录见
 * .zcode/scene-gen。背景不画流星——流星由程序按音乐实时驱动。
 */
const sceneFiles = import.meta.glob<string>('./assets/scene/*', {
  eager: true,
  query: '?url',
  import: 'default',
});

const FILE_RE = /\/(bg|el)-([a-z0-9-]+?)(?:\.(landscape|portrait|thumb))?\.[a-z0-9]+$/;

/** 素材 id → 各变体 URL */
const BUILTIN_URLS = new Map<
  string,
  { full: string; landscape: string; portrait: string; thumb: string }
>();
for (const [path, url] of Object.entries(sceneFiles)) {
  const m = FILE_RE.exec(path);
  if (!m) continue;
  const id = m[2]!;
  const entry = BUILTIN_URLS.get(id) ?? { full: '', landscape: '', portrait: '', thumb: '' };
  if (m[3] === 'landscape') entry.landscape = url;
  else if (m[3] === 'portrait') entry.portrait = url;
  else if (m[3] === 'thumb') entry.thumb = url;
  else entry.full = url;
  BUILTIN_URLS.set(id, entry);
}

function urlsOf(id: string): { landscape: string; portrait: string; thumb: string } {
  const u = BUILTIN_URLS.get(id);
  const landscape = u?.landscape || u?.full || '';
  return { landscape, portrait: u?.portrait || landscape, thumb: u?.thumb || landscape };
}

const builtin = (
  id: string,
  label: string,
  role: SceneAssetRole,
  blend: BuiltinSceneAsset['blend'],
  anchor?: SceneAnchorId,
): BuiltinSceneAsset => {
  const u = urlsOf(id);
  return {
    id,
    label,
    role,
    blend,
    files: { landscape: u.landscape, portrait: u.portrait },
    thumb: u.thumb,
    ...(anchor ? { anchor } : {}),
  };
};

export const BUILTIN_SCENE_ASSETS: BuiltinSceneAsset[] = [
  builtin('starry-dusk', '星夜·暮色', 'background', 'normal'),
  builtin('cloud-bank', '积云云堤', 'element', 'key', 'tl'),
  builtin('cloud-tower', '积云云塔', 'element', 'key', 'r'),
  builtin('sparkle', '星芒闪点', 'element', 'add', 'cover'),
  builtin('nebula', '星云光雾', 'element', 'add', 'cover'),
];

export function builtinSceneAsset(id: string): BuiltinSceneAsset | undefined {
  return BUILTIN_SCENE_ASSETS.find((b) => b.id === id);
}

// ─────────────────────────── 画布与编码辅助 ───────────────────────────

function makeCanvas(
  w: number,
  h: number,
): { cv: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(w));
  cv.height = Math.max(1, Math.round(h));
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('当前浏览器无法创建画布，素材处理失败。');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return { cv, ctx };
}

function canvasToBlob(cv: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    cv.toBlob(
      (b) => {
        // 不支持该编码时浏览器会回退成 PNG：以实际类型为准
        if (b && (type === 'image/png' || b.type === type)) resolve(b);
        else if (b) resolve(b);
        else reject(new Error('素材编码失败，请换一张图片。'));
      },
      type,
      quality,
    );
  });
}

/** 带透明通道优先 WebP（体积小），浏览器不支持编码时回退 PNG */
async function encodeWithAlpha(cv: HTMLCanvasElement): Promise<Blob> {
  const webp = await canvasToBlob(cv, 'image/webp', 0.9);
  return webp.type === 'image/webp' ? webp : canvasToBlob(cv, 'image/png');
}

/** 不透明优先 WebP，回退 JPEG */
async function encodeOpaque(cv: HTMLCanvasElement): Promise<Blob> {
  const webp = await canvasToBlob(cv, 'image/webp', 0.84);
  return webp.type === 'image/webp' ? webp : canvasToBlob(cv, 'image/jpeg', 0.86);
}

/** 把任意图片来源等比缩进「最长边 ≤ maxSide」的画布 */
function toCanvas(
  source: CanvasImageSource,
  w: number,
  h: number,
  maxSide: number,
): HTMLCanvasElement {
  const scale = Math.min(1, maxSide / Math.max(1, w, h));
  const { cv, ctx } = makeCanvas(w * scale, h * scale);
  ctx.drawImage(source, 0, 0, cv.width, cv.height);
  return cv;
}

/** 解码图片文件（优先 createImageBitmap，回退 Image） */
async function decodeBlob(
  blob: Blob,
): Promise<{ source: CanvasImageSource; w: number; h: number; close?: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      return { source: bmp, w: bmp.width, h: bmp.height, close: () => bmp.close() };
    } catch {
      /* 个别格式不支持：回退 Image */
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片解码失败，请换一张试试。'));
      el.src = url;
    });
    return { source: img, w: img.naturalWidth, h: img.naturalHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ─────────────────────────── 纯色底自动抠像 ───────────────────────────

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (v: number): number => {
  const x = clamp01(v);
  return x * x * (3 - 2 * x);
};

/** 距离阈值（0-255 色距）：底色附近全透明，远离底色全不透明，中间平滑过渡 */
const KEY_DIST_LO = 36;
const KEY_DIST_HI = 110;
/**
 * 彩色底的色度占优阈值（相对底色自身的占优幅度）：主导通道超出其它通道达到
 * KEY_DOM_FULL 倍以上判为底，KEY_DOM_NONE 倍以下判为前景，中间平滑过渡
 */
const KEY_DOM_FULL = 0.55;
const KEY_DOM_NONE = 0.15;

/**
 * 纯色底自动抠像（见文件头）。返回 null = 不像「纯色底 + 居中主体」。
 *   - 底色取四角均值并双线性插值到每个像素（容忍轻微渐变 / 暗角）；
 *   - alpha = 色距过渡 ∩ 色度占优（彩色底：主导通道明显超出其它通道才算底）；
 *   - 按 alpha 反解前景色去掉半透明边缘的溢色，再全局压制主导通道的溢出；
 *   - 主体被画面裁断的一侧做羽化，避免出现生硬的直边。
 */
export function keyOutFlatBackground(src: HTMLCanvasElement): HTMLCanvasElement | null {
  const w = src.width;
  const h = src.height;
  if (w < 16 || h < 16) return null;
  const sctx = src.getContext('2d', { willReadFrequently: true });
  if (!sctx) return null;
  const data = sctx.getImageData(0, 0, w, h);
  const px = data.data;

  // 四角取色
  const k = Math.max(2, Math.round(Math.min(w, h) * 0.02));
  type RGB = [number, number, number];
  const patch = (x0: number, y0: number): { mean: RGB; spread: number } => {
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (let y = y0; y < y0 + k; y++) {
      for (let x = x0; x < x0 + k; x++) {
        const i = (y * w + x) * 4;
        r += px[i]!;
        g += px[i + 1]!;
        b += px[i + 2]!;
        n++;
      }
    }
    const mean: RGB = [r / n, g / n, b / n];
    let spread = 0;
    for (let y = y0; y < y0 + k; y++) {
      for (let x = x0; x < x0 + k; x++) {
        const i = (y * w + x) * 4;
        spread = Math.max(
          spread,
          Math.abs(px[i]! - mean[0]) +
            Math.abs(px[i + 1]! - mean[1]) +
            Math.abs(px[i + 2]! - mean[2]),
        );
      }
    }
    return { mean, spread };
  };
  const tl = patch(0, 0);
  const tr = patch(w - k, 0);
  const bl = patch(0, h - k);
  const br = patch(w - k, h - k);
  const corners = [tl, tr, bl, br];
  // 四角必须各自均匀、且彼此接近，否则不是纯色底
  for (const c of corners) if (c.spread > 60) return null;
  for (let a = 0; a < 4; a++) {
    for (let b = a + 1; b < 4; b++) {
      const p = corners[a]!.mean;
      const q = corners[b]!.mean;
      if (Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > 90) return null;
    }
  }
  const avg: RGB = [
    (tl.mean[0] + tr.mean[0] + bl.mean[0] + br.mean[0]) / 4,
    (tl.mean[1] + tr.mean[1] + bl.mean[1] + br.mean[1]) / 4,
    (tl.mean[2] + tr.mean[2] + bl.mean[2] + br.mean[2]) / 4,
  ];
  // 彩色底：找出主导通道，后面用「色度占优」把偏色阴影也判成底
  let domCh = -1;
  let domA = 0;
  let domB = 0;
  let domRange = 0;
  const hi = Math.max(avg[0], avg[1], avg[2]);
  const lo = Math.min(avg[0], avg[1], avg[2]);
  if (hi - lo > 60) {
    domCh = avg[0] === hi ? 0 : avg[1] === hi ? 1 : 2;
    const others = [0, 1, 2].filter((c) => c !== domCh);
    domA = others[0]!;
    domB = others[1]!;
    domRange = hi - Math.max(avg[domA]!, avg[domB]!);
  }

  const out = new Uint8ClampedArray(px.length);
  let opaque = 0;
  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const lr = tl.mean[0] + (bl.mean[0] - tl.mean[0]) * v;
    const lg = tl.mean[1] + (bl.mean[1] - tl.mean[1]) * v;
    const lb = tl.mean[2] + (bl.mean[2] - tl.mean[2]) * v;
    const rr = tr.mean[0] + (br.mean[0] - tr.mean[0]) * v;
    const rg = tr.mean[1] + (br.mean[1] - tr.mean[1]) * v;
    const rb = tr.mean[2] + (br.mean[2] - tr.mean[2]) * v;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const u = x / (w - 1);
      const kr = lr + (rr - lr) * u;
      const kg = lg + (rg - lg) * u;
      const kb = lb + (rb - lb) * u;
      const r = px[i]!;
      const g = px[i + 1]!;
      const b = px[i + 2]!;
      let a = smoothstep(
        (Math.hypot(r - kr, g - kg, b - kb) - KEY_DIST_LO) / (KEY_DIST_HI - KEY_DIST_LO),
      );
      if (domCh >= 0) {
        const c = [r, g, b];
        const dom = c[domCh]! - Math.max(c[domA]!, c[domB]!);
        a = Math.min(
          a,
          smoothstep((KEY_DOM_FULL * domRange - dom) / ((KEY_DOM_FULL - KEY_DOM_NONE) * domRange)),
        );
      }
      let fr = r;
      let fg = g;
      let fb = b;
      if (a > 0.004) {
        // 反解前景：观测色 = a × 前景 + (1 − a) × 底色
        fr = Math.min(255, Math.max(0, (r - (1 - a) * kr) / a));
        fg = Math.min(255, Math.max(0, (g - (1 - a) * kg) / a));
        fb = Math.min(255, Math.max(0, (b - (1 - a) * kb) / a));
        if (domCh >= 0) {
          // 溢色压制：主导通道不许明显超出其它通道
          const f = [fr, fg, fb];
          const rest = Math.max(f[domA]!, f[domB]!);
          if (f[domCh]! > rest) f[domCh] = rest + (f[domCh]! - rest) * 0.15;
          fr = f[0]!;
          fg = f[1]!;
          fb = f[2]!;
        }
      }
      const alpha = Math.round(a * 255);
      out[i] = fr;
      out[i + 1] = fg;
      out[i + 2] = fb;
      out[i + 3] = alpha;
      if (alpha > 127) opaque++;
    }
  }
  const ratio = opaque / (w * h);
  // 几乎没抠掉东西 / 几乎全被抠掉：判定失败
  if (ratio < 0.004 || ratio > 0.97) return null;

  // 触边羽化：主体在某侧被画面裁断时，把这条边化开
  const fe = Math.max(10, Math.round(0.07 * Math.min(w, h)));
  const ramp = new Float32Array(fe);
  for (let i = 0; i < fe; i++) ramp[i] = smoothstep(i / fe);
  const alphaAt = (x: number, y: number): number => out[(y * w + x) * 4 + 3]!;
  /** 该边内侧 2px 内是否有实心像素（= 主体被画面裁断） */
  const sideSolid = (side: 'top' | 'bottom' | 'left' | 'right'): boolean => {
    const n = side === 'top' || side === 'bottom' ? w : h;
    for (let i = 0; i < n; i++) {
      for (let d = 0; d < 2; d++) {
        const a =
          side === 'top'
            ? alphaAt(i, d)
            : side === 'bottom'
              ? alphaAt(i, h - 1 - d)
              : side === 'left'
                ? alphaAt(d, i)
                : alphaAt(w - 1 - d, i);
        if (a > 127) return true;
      }
    }
    return false;
  };
  const feather = {
    top: sideSolid('top'),
    bottom: sideSolid('bottom'),
    left: sideSolid('left'),
    right: sideSolid('right'),
  };
  for (let y = 0; y < h; y++) {
    const vm =
      feather.top && y < fe ? ramp[y]! : feather.bottom && h - 1 - y < fe ? ramp[h - 1 - y]! : 1;
    for (let x = 0; x < w; x++) {
      const hm =
        feather.left && x < fe ? ramp[x]! : feather.right && w - 1 - x < fe ? ramp[w - 1 - x]! : 1;
      const mul = vm * hm;
      if (mul === 1) continue;
      const i = (y * w + x) * 4 + 3;
      out[i] = Math.round(out[i]! * mul);
    }
  }

  const { cv, ctx } = makeCanvas(w, h);
  ctx.putImageData(new ImageData(out, w, h), 0, 0);
  return cv;
}

/** 裁掉透明边（alpha ≤ 8 视为透明），四周留 2px 安全边 */
export function trimAlpha(src: HTMLCanvasElement): HTMLCanvasElement {
  const w = src.width;
  const h = src.height;
  const sctx = src.getContext('2d', { willReadFrequently: true });
  if (!sctx) return src;
  const px = sctx.getImageData(0, 0, w, h).data;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (px[(y * w + x) * 4 + 3]! > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) throw new Error('素材是全透明的，没有可见内容，请换一张。');
  const pad = 2;
  const x0 = Math.max(0, minX - pad);
  const y0 = Math.max(0, minY - pad);
  const x1 = Math.min(w, maxX + pad + 1);
  const y1 = Math.min(h, maxY + pad + 1);
  if (x0 === 0 && y0 === 0 && x1 === w && y1 === h) return src;
  const { cv, ctx } = makeCanvas(x1 - x0, y1 - y0);
  ctx.drawImage(src, x0, y0, x1 - x0, y1 - y0, 0, 0, cv.width, cv.height);
  return cv;
}

/** 画布里是否存在「有意义的透明像素」（部分透明且不是全透明） */
function hasUsableAlpha(cv: HTMLCanvasElement): boolean {
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  const px = ctx.getImageData(0, 0, cv.width, cv.height).data;
  let clear = 0;
  let solid = 0;
  for (let i = 3; i < px.length; i += 4) {
    if (px[i]! < 250) clear++;
    else solid++;
  }
  return clear > 0 && solid > 0;
}

// ─────────────────────────── 上传处理 ───────────────────────────

export interface ProcessedSceneImage {
  blob: Blob;
  width: number;
  height: number;
  blend: SceneBlend;
  /** 元素图的处理方式（背景恒为 opaque）：alpha=自带透明通道；keyed=纯色底已自动抠像；add=按发光叠加 */
  processed: 'alpha' | 'keyed' | 'add' | 'opaque';
}

/** 背景最长边：1080p 导出够用，1440p 轻微放大（手绘背景可接受） */
const MAX_BACKGROUND_SIDE = 1920;
/** 元素最长边：云 / 光效按画面宽 20%-40% 摆放，640 足够清晰 */
const MAX_ELEMENT_SIDE = 640;
const MAX_BACKGROUND_FILE = 30 * 1024 * 1024;
const MAX_ELEMENT_FILE = 15 * 1024 * 1024;

/** 背景图：等比缩到最长边 ≤1920 后重编码 */
export async function prepareSceneBackground(file: File): Promise<ProcessedSceneImage> {
  if (file.size > MAX_BACKGROUND_FILE) throw new Error('背景图过大（上限 30MB），请压缩后再试。');
  const decoded = await decodeBlob(file);
  try {
    const cv = toCanvas(decoded.source, decoded.w, decoded.h, MAX_BACKGROUND_SIDE);
    const blob = hasUsableAlpha(cv) ? await encodeWithAlpha(cv) : await encodeOpaque(cv);
    return { blob, width: cv.width, height: cv.height, blend: 'normal', processed: 'opaque' };
  } finally {
    decoded.close?.();
  }
}

/**
 * 元素图：透明底直接用（裁透明边）；纯色底自动抠像；其余按发光叠加。
 * 返回的 blend 告诉渲染层该怎么画。
 */
export async function prepareSceneElement(file: File): Promise<ProcessedSceneImage> {
  if (file.size > MAX_ELEMENT_FILE) throw new Error('元素图过大（上限 15MB），请压缩后再试。');
  const decoded = await decodeBlob(file);
  try {
    const base = toCanvas(decoded.source, decoded.w, decoded.h, MAX_ELEMENT_SIDE);
    let cv = base;
    let blend: SceneBlend = 'add';
    let processed: ProcessedSceneImage['processed'] = 'add';
    if (hasUsableAlpha(base)) {
      cv = trimAlpha(base);
      blend = 'normal';
      processed = 'alpha';
    } else {
      const keyed = keyOutFlatBackground(base);
      if (keyed) {
        cv = trimAlpha(keyed);
        blend = 'normal';
        processed = 'keyed';
      }
    }
    const blob = blend === 'normal' ? await encodeWithAlpha(cv) : await encodeOpaque(cv);
    return { blob, width: cv.width, height: cv.height, blend, processed };
  } finally {
    decoded.close?.();
  }
}

// ─────────────────────────── IndexedDB 素材库 ───────────────────────────

const STORE = 'scenes';
const ID_PATTERN = /^svimg:[a-z0-9]{4,32}$/;
/** 元素数量上限（同屏叠太多既乱又费性能） */
export const MAX_SCENE_ELEMENTS = 8;

function validRecord(it: unknown): it is SceneAssetRecord {
  if (!it || typeof it !== 'object') return false;
  const o = it as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    ID_PATTERN.test(o.id) &&
    typeof o.name === 'string' &&
    o.blob instanceof Blob &&
    typeof o.width === 'number' &&
    typeof o.height === 'number' &&
    typeof o.createdAt === 'number' &&
    (o.role === 'background' || o.role === 'element') &&
    (o.blend === 'normal' || o.blend === 'add')
  );
}

function newAssetId(): string {
  return 'svimg:' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/** 保存一条场景素材；IndexedDB 不可用时返回 null（调用方提示） */
export async function saveSceneAsset(input: {
  name: string;
  role: SceneAssetRole;
  blob: Blob;
  width: number;
  height: number;
  blend: SceneBlend;
}): Promise<SceneAssetRecord | null> {
  const db = await openAssetsDb();
  if (!db) return null;
  const record: SceneAssetRecord = {
    id: newAssetId(),
    name: input.name.slice(0, 12) || '我的素材',
    role: input.role,
    blob: input.blob,
    width: input.width,
    height: input.height,
    blend: input.blend,
    createdAt: Date.now(),
  };
  const ok = await new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
  return ok ? record : null;
}

/** 列出全部场景素材（新导入的在前） */
export async function listSceneAssets(): Promise<SceneAssetRecord[]> {
  const db = await openAssetsDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => {
        const items = Array.isArray(req.result) ? req.result : [];
        resolve(items.filter(validRecord).sort((a, b) => b.createdAt - a.createdAt));
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

/** 删除一条场景素材 */
export async function deleteSceneAsset(id: string): Promise<boolean> {
  const db = await openAssetsDb();
  if (!db) return false;
  const ok = await new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
  IMAGE_CACHE.delete(id);
  return ok;
}

// ─────────────────────────── 载入（带缓存） ───────────────────────────

/** key：素材 id（svimg:…）或内置 `b:<id>:<横|竖>` */
const IMAGE_CACHE = new Map<string, Promise<LoadedSceneImage | null>>();
let heroCometPromise: Promise<LoadedSceneImage | null> | null = null;

function decodeUrl(url: string): Promise<HTMLCanvasElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      const { cv, ctx } = makeCanvas(img.naturalWidth, img.naturalHeight);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      resolve(cv);
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/** 素材删除 / 覆盖后失效缓存 */
export function invalidateSceneImageCache(id?: string): void {
  if (id === undefined) {
    IMAGE_CACHE.clear();
    heroCometPromise = null;
  } else IMAGE_CACHE.delete(id);
}

/**
 * 按引用载入场景图片（内置素材按画幅选横 / 竖图；本机素材从 IndexedDB 读）。
 * 失败返回 null，渲染层跳过该素材。
 */
export function loadSceneImage(
  ref: SceneImageRef,
  portrait: boolean,
): Promise<LoadedSceneImage | null> {
  const key = ref.kind === 'builtin' ? `b:${ref.id}:${portrait ? 'p' : 'l'}` : ref.id;
  const cached = IMAGE_CACHE.get(key);
  if (cached) return cached;
  const pending =
    ref.kind === 'builtin' ? loadBuiltinImage(ref.id, portrait) : loadStoredImage(ref.id);
  pending.then((loaded) => {
    if (!loaded) IMAGE_CACHE.delete(key); // 失败不缓存，下次重试
  });
  IMAGE_CACHE.set(key, pending);
  return pending;
}

async function loadBuiltinImage(id: string, portrait: boolean): Promise<LoadedSceneImage | null> {
  const meta = builtinSceneAsset(id);
  const url = portrait ? meta?.files.portrait : meta?.files.landscape;
  if (!meta || !url) return null;
  const cv = await decodeUrl(url);
  if (!cv) return null;
  if (meta.blend === 'key') {
    // 纯色底元素：抠像得到透明通道；失败就退化为发光叠加
    const keyed = keyOutFlatBackground(cv);
    if (keyed) {
      const trimmed = trimAlpha(keyed);
      return { img: trimmed, w: trimmed.width, h: trimmed.height, blend: 'normal' };
    }
  }
  const blend: SceneBlend = meta.blend === 'normal' ? 'normal' : 'add';
  return { img: cv, w: cv.width, h: cv.height, blend };
}

/**
 * 主彗星专用的黑底光焰（不是用户可选元素，也不进入场景样式元素列表）。
 * 由渲染层按实际头尾向量旋转缩放；加载失败时程序尾焰回退。
 */
export function loadHeroCometImage(): Promise<LoadedSceneImage | null> {
  if (heroCometPromise) return heroCometPromise;
  const url = urlsOf('hero-comet').landscape;
  if (!url) return Promise.resolve(null);
  heroCometPromise = decodeUrl(url).then((cv) =>
    cv ? { img: cv, w: cv.width, h: cv.height, blend: 'add' } : null,
  );
  return heroCometPromise;
}

async function loadStoredImage(id: string): Promise<LoadedSceneImage | null> {
  const db = await openAssetsDb();
  if (!db) return null;
  const rec = await new Promise<unknown>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
  if (!validRecord(rec)) return null;
  const url = URL.createObjectURL(rec.blob);
  try {
    const img = await new Promise<HTMLImageElement | null>((resolve) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => resolve(null);
      el.src = url;
    });
    if (!img) return null;
    return { img, w: rec.width, h: rec.height, blend: rec.blend };
  } finally {
    URL.revokeObjectURL(url);
  }
}
