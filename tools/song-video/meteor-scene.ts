/**
 * 流星雨场景渲染 —— 背景天空、元素贴图、程序星空、流星的 canvas 绘制（预览与录制共用）。
 *
 * 分两层调用（见 renderer.drawFrame）：
 *   drawSceneSky     背景层：满幅铺天空图 / 程序化天空，不参与开场结尾的内容层变换；
 *   drawMeteorScene  内容层：元素贴图 + 星星 + 流星 + 地平线辉光，随整体淡入淡出。
 *
 * 音乐响应（全部是确定性的纯时间函数）：
 *   鼓点  → 流星诞生与出生助推（meteor-sim.ts）
 *   能量  → 速度（位移积分）、拖尾长度、整体亮度
 *   低频  → 流星头部炫光脉冲、地平线辉光
 *   高频  → 拖尾垂直颤动（抖动）、星星闪烁
 *   频段  → 拖尾各段粗细 = 对应频段能量：拖尾本身就是一条频谱
 *
 * 发光元素一律用 lighter（加色）叠加，靠多层描边伪造辉光，不用大面积 shadowBlur。
 */

import { idleEnergy, sampleCurve, sampleFeatureBand, type AudioFeatures } from './audio-features';
import {
  collectMeteors,
  hash01,
  meteorPose,
  type Meteor,
  type MeteorContext,
  type MeteorPose,
} from './meteor-sim';
import type { SceneAnchorId, SceneOptions, Theme } from './options';
import type { SceneImages } from './renderer';

/** 一帧的绘制参数（渲染层每帧组装，浅对象） */
export interface MeteorSceneFrame {
  W: number;
  H: number;
  S: number;
  /** 视频时间（秒，已扣除片头封面段） */
  tc: number;
  /** 音频起点的视频时间；无音频 = Infinity */
  audioStart: number;
  features: AudioFeatures | null;
  scene: SceneOptions;
  images: SceneImages | null;
  theme: Theme;
}

/** 拖尾采样点数：足以表现平滑的频段起伏与颤动，又不拖慢绘制 */
const TRAIL_POINTS = 48;
const TAU = Math.PI * 2;
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

// 复用缓冲：drawFrame 每帧调用，避免每帧分配
const centerX = new Float32Array(TRAIL_POINTS);
const centerY = new Float32Array(TRAIL_POINTS);
const halfW = new Float32Array(TRAIL_POINTS);
const meteorBuf: Meteor[] = [];
const pose: MeteorPose = {
  headX: 0,
  headY: 0,
  tailX: 0,
  tailY: 0,
  alpha: 0,
  velocity: 0,
  dist: 0,
  age: 0,
};
const simContext: MeteorContext = {
  t: 0,
  audioStart: Infinity,
  features: null,
  scene: {
    background: null,
    elements: [],
    density: 1,
    trail: 1,
    spectrum: 0.7,
    jitter: 0.6,
    glow: 1,
    speed: 0.8,
  },
  W: 1,
  H: 1,
  S: 1,
  level: 0.5,
};

// ─────────────────────────── 颜色 ───────────────────────────

const RGB_RE = /^#([0-9a-fA-F]{6})$/;
const rgbCache = new Map<string, [number, number, number]>();

function rgbOf(hex: string): [number, number, number] {
  let c = rgbCache.get(hex);
  if (c) return c;
  const m = RGB_RE.exec(hex);
  const n = m ? parseInt(m[1]!, 16) : 0xffffff;
  c = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  rgbCache.set(hex, c);
  return c;
}

function rgba(hex: string, a: number): string {
  const [r, g, b] = rgbOf(hex);
  return `rgba(${r},${g},${b},${clamp01(a).toFixed(3)})`;
}

/** 两个 hex 颜色按 t 混合（返回 rgb() 字符串） */
function mix(a: string, b: string, t: number): string {
  const x = rgbOf(a);
  const y = rgbOf(b);
  const k = clamp01(t);
  return `rgb(${Math.round(x[0] + (y[0] - x[0]) * k)},${Math.round(x[1] + (y[1] - x[1]) * k)},${Math.round(
    x[2] + (y[2] - x[2]) * k,
  )})`;
}

/** 拖尾从尾到头的光丝配色（蓝 → 紫 → 品红 → 粉 → 青） */
const FILAMENT_COLORS = ['#5aa8ff', '#8f6bff', '#ff5fd2', '#ff9be0', '#7df3ff'];
/** 星星配色（多数冷白，少量暖黄 / 粉） */
const STAR_COLORS = ['#ffffff', '#dbeeff', '#bcd9ff', '#ffffff', '#ffe9c4', '#ffd6f2'];

/** 头部炫光贴图（按颜色缓存 64px 径向渐变：白核 + 彩色晕） */
const GLOW_SPRITES = new Map<string, HTMLCanvasElement>();

function glowSprite(color: string): HTMLCanvasElement {
  let cv = GLOW_SPRITES.get(color);
  if (!cv) {
    cv = document.createElement('canvas');
    cv.width = 64;
    cv.height = 64;
    const c = cv.getContext('2d');
    if (c) {
      const g = c.createRadialGradient(32, 32, 0, 32, 32, 32);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.12, rgba(color, 0.85));
      g.addColorStop(0.4, rgba(color, 0.26));
      g.addColorStop(1, rgba(color, 0));
      c.fillStyle = g;
      c.fillRect(0, 0, 64, 64);
    }
    GLOW_SPRITES.set(color, cv);
  }
  return cv;
}

// ─────────────────────────── 背景层 ───────────────────────────

/** CSS cover 语义铺满（以画面中心为基准） */
function drawCover(
  ctx: CanvasRenderingContext2D,
  img: NonNullable<SceneImages['background']>,
  W: number,
  H: number,
  zoom: number,
): void {
  const w = W * zoom;
  const h = H * zoom;
  const scale = Math.max(w / img.w, h / img.h);
  const dw = img.w * scale;
  const dh = img.h * scale;
  ctx.drawImage(img.img, (W - dw) / 2, (H - dh) / 2, dw, dh);
}

/**
 * 场景背景层：天空图满幅铺开（极缓慢的呼吸推拉，静帧也有生命感）+ 轻微暗角。
 * 只在「场景选了背景素材且用户没有另选顶部背景图」时被调用——其余情况沿用原有背景。
 */
export function drawSceneSky(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  images: SceneImages | null,
  tc: number,
): void {
  const bg = images?.background ?? null;
  if (!bg) return;
  drawCover(ctx, bg, W, H, 1.014 + 0.008 * Math.sin(tc * 0.12));
  // 暗角：四周压暗约 20%，视线集中到中部
  const vignette = ctx.createRadialGradient(
    W / 2,
    H * 0.46,
    Math.min(W, H) * 0.42,
    W / 2,
    H * 0.46,
    Math.hypot(W, H) * 0.62,
  );
  vignette.addColorStop(0, 'rgba(4,8,24,0)');
  vignette.addColorStop(1, 'rgba(4,8,24,0.2)');
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, W, H);
}

// ─────────────────────────── 元素贴图 ───────────────────────────

/** 各摆放位置下元素占画面宽度的比例（竖版画面窄，比例放大） */
const ANCHOR_WIDTH: Record<SceneAnchorId, { landscape: number; portrait: number }> = {
  tl: { landscape: 0.36, portrait: 0.64 },
  tr: { landscape: 0.3, portrait: 0.52 },
  l: { landscape: 0.24, portrait: 0.44 },
  r: { landscape: 0.3, portrait: 0.56 },
  bl: { landscape: 0.3, portrait: 0.5 },
  br: { landscape: 0.3, portrait: 0.5 },
  cover: { landscape: 1, portrait: 1 },
};

function drawElement(
  ctx: CanvasRenderingContext2D,
  f: MeteorSceneFrame,
  el: SceneImages['elements'][number],
  idx: number,
  level: number,
): void {
  const anchor = el.anchor;
  const { W, H, tc } = f;
  const portrait = H > W;
  const ratio = el.h / Math.max(1, el.w);
  let w: number;
  let h: number;
  let x: number;
  let y: number;
  if (anchor === 'cover') {
    // 铺满：略放大并缓慢漂移，边缘不露底
    const zoom = 1.04 + 0.02 * Math.sin(tc * 0.09 + idx * 1.7);
    const scale = Math.max((W * zoom) / el.w, (H * zoom) / el.h);
    w = el.w * scale;
    h = el.h * scale;
    x = (W - w) / 2 + Math.sin(tc * 0.13 + idx) * W * 0.006;
    y = (H - h) / 2;
  } else {
    w = W * (portrait ? ANCHOR_WIDTH[anchor].portrait : ANCHOR_WIDTH[anchor].landscape);
    h = w * ratio;
    if (h > H * 0.52) {
      const k = (H * 0.52) / h;
      w *= k;
      h *= k;
    }
    const driftX = Math.sin(tc * 0.21 + idx * 2.1) * W * 0.008;
    const driftY = Math.cos(tc * 0.17 + idx * 1.3) * H * 0.004;
    switch (anchor) {
      case 'tl':
        x = -W * 0.02 + driftX;
        y = H * 0.02 + driftY;
        break;
      case 'tr':
        x = W * 1.02 - w + driftX;
        y = H * 0.03 + driftY;
        break;
      case 'l':
        x = -W * 0.04 + driftX;
        y = H * 0.3 + driftY;
        break;
      case 'r':
        x = W * 1.04 - w + driftX;
        y = H * 0.24 + driftY;
        break;
      case 'bl':
        x = -W * 0.02 + driftX;
        y = H * 0.88 - h + driftY;
        break;
      default:
        x = W * 1.02 - w + driftX;
        y = H * 0.9 - h + driftY;
    }
  }
  const base = ctx.globalAlpha;
  ctx.save();
  if (el.blend === 'add') {
    // 发光图：加色叠加，亮度随乐段能量呼吸、随时间轻微闪烁
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = base * (0.5 + 0.32 * level) * (0.86 + 0.14 * Math.sin(tc * 2.6 + idx * 2.3));
  } else {
    ctx.globalAlpha = base * 0.94;
  }
  ctx.drawImage(el.img, x, y, w, h);
  ctx.restore();
}

// ─────────────────────────── 星空 ───────────────────────────

/** 程序星空：位置 / 大小 / 相位由下标哈希决定；闪烁随时间，亮度随高频 */
function drawStars(ctx: CanvasRenderingContext2D, f: MeteorSceneFrame, treble: number): void {
  const { W, H, S, tc } = f;
  const n = H > W ? 90 : 120;
  const base = ctx.globalAlpha;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < n; i++) {
    const x = hash01(i, 101.3) * W;
    const y = hash01(i, 202.7) * H * 0.76; // 只落在天空区域，不压地平线与地面
    const big = hash01(i, 303.1);
    const r = S * (0.0011 + 0.0024 * big * big);
    const tw =
      0.55 + 0.45 * Math.sin(tc * (0.9 + 2.2 * hash01(i, 404.9)) * 1.7 + hash01(i, 505.3) * TAU);
    const a = base * (0.3 + 0.6 * hash01(i, 606.7)) * tw * (1 + 0.8 * treble * hash01(i, 707.1));
    ctx.globalAlpha = Math.min(1, a);
    ctx.fillStyle = STAR_COLORS[Math.floor(hash01(i, 808.9) * STAR_COLORS.length)]!;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
    if (big > 0.93) {
      // 最亮的一批带四芒
      const len = r * (6 + 3 * tw);
      ctx.globalAlpha = Math.min(1, a * 0.55);
      ctx.strokeStyle = '#dff3ff';
      ctx.lineWidth = Math.max(0.6, r * 0.35);
      ctx.beginPath();
      ctx.moveTo(x - len, y);
      ctx.lineTo(x + len, y);
      ctx.moveTo(x, y - len);
      ctx.lineTo(x, y + len);
      ctx.stroke();
    }
  }
  ctx.restore();
}

// ─────────────────────────── 流星 ───────────────────────────

interface MusicState {
  energy: number;
  low: number;
  high: number;
  level: number;
}

/**
 * 拖尾某段对应的频段能量；pos 是浮点频段位置（0…bandCount-1），在相邻两个频段间插值，
 * 轮廓才不会一节一节跳。没有特征时用确定性的待机起伏。
 */
function trailBand(f: MeteorSceneFrame, audioT: number | null, q: number, pos: number): number {
  const feat = f.features;
  if (!feat || audioT === null || audioT > feat.duration) {
    return clamp01(
      0.34 + 0.22 * Math.sin(q * 7 + f.tc * 4.6 + pos * 0.7) + 0.14 * Math.sin(q * 15 - f.tc * 7.3),
    );
  }
  const last = feat.bandCount - 1;
  const p = Math.min(last, Math.max(0, pos));
  const i0 = Math.floor(p);
  const i1 = Math.min(last, i0 + 1);
  const k = p - i0;
  return sampleFeatureBand(feat, audioT, i0) * (1 - k) + sampleFeatureBand(feat, audioT, i1) * k;
}

/** 沿中心线 [from, to] 段描边（偏移 offset × 该点半厚） */
function strokeTrail(
  ctx: CanvasRenderingContext2D,
  from: number,
  to: number,
  nx: number,
  ny: number,
  offset: number,
  width: number,
): void {
  ctx.lineWidth = Math.max(0.5, width);
  ctx.beginPath();
  for (let i = from; i <= to; i++) {
    const o = halfW[i]! * offset;
    const x = centerX[i]! + nx * o;
    const y = centerY[i]! + ny * o;
    if (i === from) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

/**
 * 填充一条「宽度 = 各点半厚 × k」的收束带（主体 k=1；辉光用更大的 k）。
 * capAngle（弧度）不为空时在头部补一个朝该方向的半圆头：多边形起点的平切口会露出「凿子」形。
 * 尾端半厚不足半像素的采样点直接截掉：省顶点，视觉无差。
 */
function fillTrailBand(
  ctx: CanvasRenderingContext2D,
  nx: number,
  ny: number,
  k: number,
  capAngle: number | null,
): void {
  let last = TRAIL_POINTS - 1;
  while (last > 1 && halfW[last]! * k < 0.4) last--;
  ctx.beginPath();
  for (let i = 0; i <= last; i++) {
    const o = halfW[i]! * k;
    const x = centerX[i]! + nx * o;
    const y = centerY[i]! + ny * o;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let i = last; i >= 0; i--) {
    ctx.lineTo(centerX[i]! - nx * halfW[i]! * k, centerY[i]! - ny * halfW[i]! * k);
  }
  ctx.closePath();
  ctx.fill();
  if (capAngle !== null) {
    const r = halfW[0]! * k;
    if (r >= 0.4) {
      ctx.beginPath();
      // 只补朝前的一半：整圆会与多边形后半重叠，辉光层叠出亮斑
      ctx.arc(centerX[0]!, centerY[0]!, r, capAngle - Math.PI / 2, capAngle + Math.PI / 2);
      ctx.closePath();
      ctx.fill();
    }
  }
}

/**
 * 辉光层数与最外层宽度（拖尾半厚的倍数）。由宽到窄层层叠加，透明度按平滑衰减分配，
 * 叠出边缘柔和、随拖尾收束的光管。
 *
 * 为什么不用渐变贴图沿中心线铺：贴图要缩放采样，每次绘制比纯几何填充贵一个数量级，
 * 一屏流星每帧近两千次就是上百毫秒；同样的画面用收束多边形只要几毫秒，
 * 预览与录制（CPU / GPU 光栅化）都稳。
 */
const GLOW_LAYERS = 12;
const GLOW_SPREAD = 2.6;
/** 各层透明度占比（累加为 1）：累积曲线是平滑步进，贴着主体最亮、向外柔和归零 */
const GLOW_PROFILE: readonly number[] = (() => {
  const cum = (u: number): number => {
    const s = (u - 1) / (GLOW_SPREAD - 1);
    return 1 - s * s * (3 - 2 * s);
  };
  const out: number[] = [];
  for (let n = 1; n <= GLOW_LAYERS; n++) {
    const uPrev = GLOW_SPREAD - ((GLOW_SPREAD - 1) * (n - 1)) / GLOW_LAYERS;
    const u = GLOW_SPREAD - ((GLOW_SPREAD - 1) * n) / GLOW_LAYERS;
    out.push(cum(uPrev) - cum(u));
  }
  return out;
})();

/** 拖尾辉光：peak 是贴着主体边缘的累积透明度；capAngle 见 fillTrailBand */
function drawGlow(
  ctx: CanvasRenderingContext2D,
  nx: number,
  ny: number,
  peak: number,
  capAngle: number,
): void {
  for (let n = 1; n <= GLOW_LAYERS; n++) {
    const u = GLOW_SPREAD - ((GLOW_SPREAD - 1) * n) / GLOW_LAYERS;
    ctx.globalAlpha = peak * GLOW_PROFILE[n - 1]!;
    fillTrailBand(ctx, nx, ny, u, capAngle);
  }
}

function drawMeteor(
  ctx: CanvasRenderingContext2D,
  m: Meteor,
  f: MeteorSceneFrame,
  audioT: number | null,
  music: MusicState,
): void {
  const { S, tc, scene, theme } = f;
  const { alpha } = pose;
  const vx = pose.tailX - pose.headX;
  const vy = pose.tailY - pose.headY;
  const len = Math.hypot(vx, vy) || 1;
  // 垂直于轨迹的单位向量
  const nx = -vy / len;
  const ny = vx / len;
  // 头部前进方向（弧度）：主体与辉光的圆头半圆朝这个方向
  const capAngle = Math.atan2(-vy, -vx);
  const glow = scene.glow;
  const bandCount = f.features?.bandCount ?? 24;

  // —— 采样中心线与各段半厚 ——
  const jitterAmp = S * 0.012 * scene.jitter * (0.25 + 0.75 * music.high) * (0.6 + 0.8 * m.seed);
  const specMix = scene.spectrum * (0.45 + 0.75 * m.strength);
  for (let i = 0; i < TRAIL_POINTS; i++) {
    const q = i / (TRAIL_POINTS - 1);
    // 抖动：高频驱动的快速颤动（越靠尾越大）+ 慢速蛇形
    const off =
      jitterAmp * Math.pow(q, 1.7) * Math.sin(tc * 44 + q * 7 + m.seed * TAU) +
      S * 0.006 * q * q * Math.sin(tc * 2.3 + m.seed * 9.1);
    centerX[i] = pose.headX + vx * q + nx * off;
    centerY[i] = pose.headY + vy * q + ny * off;
    // 粗细曲线：前段基本等粗（1-q² 缓降）、尾段才收尖——细长的流星痕，而不是近头就变窄的「剑刃」
    const taper = Math.pow(1 - q * q, 0.6);
    // 头部对应低频、尾端对应高频：整条拖尾铺开全部频段
    const band = trailBand(f, audioT, q, q * (bandCount - 1));
    // 粗细 = 基础细身 + 频段起伏（拖尾即频谱）+ 头部一点鼓起
    halfW[i] = m.size * ((0.36 + 0.3 * specMix * band) * taper + 0.12 * Math.exp(-q * 14));
  }

  const base = ctx.globalAlpha * alpha * (0.72 + 0.45 * music.energy);
  // 每颗流星的配色：冷色随主题主色偏移，尾色按种子在「紫→品红 / 蓝→青→紫 / 粉→玫红」间选
  const cool = mix('#8ef4ff', theme.accent, 0.3);
  const [tailA, tailB] =
    m.seed < 0.4
      ? ['#6f7dff', '#c25cff']
      : m.seed < 0.72
        ? ['#8a5bff', '#ff54d4']
        : ['#ff6fd0', '#ff3f9e'];
  const mid = mix('#3f9bff', theme.accent, 0.3);

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // —— a. 外层辉光：随拖尾收束的柔光带，颜色从头部冷色过渡到尾部品红、尾端渐隐 ——
  if (glow > 0) {
    const halo = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
    halo.addColorStop(0, rgba(cool, 1));
    halo.addColorStop(0.28, rgba(tailA, 0.92));
    halo.addColorStop(0.7, rgba(tailB, 0.7));
    halo.addColorStop(1, rgba(tailB, 0));
    ctx.fillStyle = halo;
    drawGlow(ctx, nx, ny, base * 0.3 * Math.min(1.5, glow), capAngle);
  }

  // —— b. 主体：只在头部一点点是白的，随后尽快走完 青 → 蓝 → 紫 → 品红，尾部透明 ——
  // 用正常混合画：加色叠加在明亮的天空上必然发白，正常混合才保得住饱和的蓝紫品红
  const body = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
  body.addColorStop(0, rgba('#ffffff', base));
  body.addColorStop(0.02, rgba(cool, base * 0.97));
  body.addColorStop(0.09, rgba(mid, base * 0.96));
  body.addColorStop(0.3, rgba(tailA, base * 0.94));
  body.addColorStop(0.6, rgba(tailB, base * 0.9));
  body.addColorStop(0.88, rgba(tailB, base * 0.45));
  body.addColorStop(1, rgba(tailB, 0));
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.fillStyle = body;
  fillTrailBand(ctx, nx, ny, 1, capAngle);
  ctx.globalCompositeOperation = 'lighter';

  // —— c. 内芯：靠头的亮白细线（只到拖尾前段，后段留给彩色，免得整条发白） ——
  const coreEnd = Math.floor(TRAIL_POINTS * 0.22);
  const core = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
  core.addColorStop(0, rgba('#ffffff', base * 0.4));
  core.addColorStop(0.4, rgba('#eafcff', base * 0.2));
  core.addColorStop(1, rgba(cool, 0));
  ctx.strokeStyle = core;
  strokeTrail(ctx, 0, coreEnd, nx, ny, 0, m.size * 0.42);

  // —— d. 光丝：主体内几条错落的彩色细线，叠出参考图那种多股拖尾的质感 ——
  const filaments = 3 + Math.floor(m.seed * 3);
  for (let k = 0; k < filaments; k++) {
    const s1 = hash01(k + m.key * 13, 31.7);
    const s2 = hash01(k + m.key * 13, 41.1);
    const s3 = hash01(k + m.key * 13, 53.3);
    const from = Math.floor((0.04 + 0.24 * s2) * (TRAIL_POINTS - 1));
    const to = Math.max(from + 2, Math.floor((0.55 + 0.45 * s3) * (TRAIL_POINTS - 1)));
    ctx.strokeStyle = rgba(
      FILAMENT_COLORS[(k + Math.floor(m.seed * 5)) % FILAMENT_COLORS.length]!,
      1,
    );
    ctx.globalAlpha = base * (0.3 + 0.22 * hash01(k + m.key * 13, 61.9));
    strokeTrail(ctx, from, to, nx, ny, (s1 - 0.5) * 1.2, m.size * (0.14 + 0.2 * s2));
  }

  // —— d2. 频谱光珠：拖尾每一段对应一个频段，频段越强这一节越亮越鼓——频谱在拖尾上「看得见」 ——
  if (specMix > 0.05 && audioT !== null) {
    const bead = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
    bead.addColorStop(0, rgba('#ffffff', 1));
    bead.addColorStop(0.3, rgba(mid, 1));
    bead.addColorStop(0.7, rgba(tailA, 1));
    bead.addColorStop(1, rgba(tailB, 1));
    ctx.fillStyle = bead;
    for (let i = 2; i < TRAIL_POINTS - 1; i += 4) {
      const q = i / (TRAIL_POINTS - 1);
      const energy = trailBand(f, audioT, q, q * (bandCount - 1));
      if (energy < 0.15) continue;
      // 光珠始终收在拖尾轮廓之内（0.3-0.8 倍半厚）：是拖尾里的亮点，不是盖住画面的大光团
      const r = halfW[i]! * (0.3 + 0.5 * energy);
      ctx.globalAlpha = base * Math.min(1, specMix) * 0.5 * Math.pow(energy, 1.5) * (1 - q * 0.55);
      ctx.beginPath();
      ctx.arc(centerX[i]!, centerY[i]!, r, 0, TAU);
      ctx.fill();
    }
  }

  // —— e. 头部炫光：径向光斑 + 白核 + 四芒（保持紧凑，不抢拖尾的戏） ——
  const pulse = 1 + 0.4 * music.low + 0.2 * m.strength;
  const gs = m.size * 5.5 * Math.max(0.2, glow) * pulse;
  ctx.globalAlpha = base * 0.95;
  ctx.drawImage(glowSprite(cool), pose.headX - gs / 2, pose.headY - gs / 2, gs, gs);
  ctx.globalAlpha = base;
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(pose.headX, pose.headY, m.size * 0.36, 0, TAU);
  ctx.fill();
  if (glow > 0) {
    const flare = m.size * (3.4 + 2.4 * music.low) * glow;
    ctx.strokeStyle = rgba(cool, 1);
    ctx.lineWidth = Math.max(0.6, m.size * 0.16);
    ctx.globalAlpha = base * 0.6;
    ctx.beginPath();
    ctx.moveTo(pose.headX - flare, pose.headY);
    ctx.lineTo(pose.headX + flare, pose.headY);
    ctx.moveTo(pose.headX, pose.headY - flare * 0.8);
    ctx.lineTo(pose.headX, pose.headY + flare * 0.8);
    ctx.stroke();
    // 45° 的短芒，让闪点更「星」
    const d = flare * 0.42;
    ctx.globalAlpha = base * 0.32;
    ctx.beginPath();
    ctx.moveTo(pose.headX - d, pose.headY - d);
    ctx.lineTo(pose.headX + d, pose.headY + d);
    ctx.moveTo(pose.headX + d, pose.headY - d);
    ctx.lineTo(pose.headX - d, pose.headY + d);
    ctx.stroke();
  }

  // —— f. 火星：从头部往后散落的细小光点（确定性循环） ——
  for (let j = 0; j < 10; j++) {
    const u1 = hash01(j + m.key * 17, 81.1);
    const u2 = hash01(j + m.key * 17, 91.7);
    const u3 = hash01(j + m.key * 17, 97.3);
    const life = (tc * (0.5 + u1) + u2) % 1;
    const q = 0.05 + 0.55 * life;
    const lateral = (u3 - 0.5) * m.size * 4 * (0.3 + life);
    const x = pose.headX + vx * q + nx * lateral;
    const y = pose.headY + vy * q + ny * lateral;
    const r = Math.max(0.4, m.size * (0.28 - 0.16 * life) * (0.6 + 0.8 * u1));
    ctx.globalAlpha = base * (1 - life) * 0.85;
    ctx.fillStyle = j % 3 === 0 ? '#ffffff' : tailB;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

// ─────────────────────────── 地平线辉光 ───────────────────────────

/** 地平线上的一条暖色辉光，亮度随低频（底鼓）脉冲——稀疏段落也能看到节奏 */
function drawHorizonGlow(ctx: CanvasRenderingContext2D, f: MeteorSceneFrame, low: number): void {
  const { W, H, S } = f;
  const y = H * (H > W ? 0.87 : 0.825);
  const h = S * 0.16;
  const a = (0.08 + 0.24 * low) * ctx.globalAlpha;
  const base = ctx.globalAlpha;
  const g = ctx.createLinearGradient(0, y - h * 0.25, 0, y + h);
  g.addColorStop(0, rgba('#ffb36b', 0));
  g.addColorStop(0.3, rgba('#ffb36b', a));
  g.addColorStop(1, rgba('#ff7ab8', 0));
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = 1;
  ctx.fillStyle = g;
  ctx.fillRect(0, y - h * 0.25, W, h * 1.25);
  ctx.globalAlpha = base;
  ctx.restore();
}

// ─────────────────────────── 入口 ───────────────────────────

/**
 * 场景内容层：元素贴图 → 星空 → 流星 → 地平线辉光。
 * 在渲染层的内容变换内调用（随开场 / 结尾整体淡入淡出）。
 */
export function drawMeteorScene(ctx: CanvasRenderingContext2D, f: MeteorSceneFrame): void {
  const { features, tc, audioStart, scene, images } = f;
  const inMain = features !== null && Number.isFinite(audioStart);
  const audioT = inMain ? tc - audioStart : null;
  const live =
    inMain && features !== null && audioT !== null && audioT >= 0 && audioT <= features.duration;
  const music: MusicState = live
    ? {
        energy: sampleCurve(features!, features!.energy, audioT!),
        low: sampleCurve(features!, features!.low, audioT!),
        high: sampleCurve(features!, features!.high, audioT!),
        level: sampleCurve(features!, features!.level, audioT!),
      }
    : {
        energy: idleEnergy(tc),
        low: idleEnergy(tc),
        high: 0.28 + 0.18 * Math.sin(tc * 3.1),
        level: 0.45,
      };

  if (images) {
    for (let i = 0; i < images.elements.length; i++) {
      drawElement(ctx, f, images.elements[i]!, i, music.level);
    }
  }
  drawStars(ctx, f, music.high);

  simContext.t = tc;
  simContext.audioStart = inMain ? audioStart : Infinity;
  simContext.features = features;
  simContext.scene = scene;
  simContext.W = f.W;
  simContext.H = f.H;
  simContext.S = f.S;
  simContext.level = music.level;
  collectMeteors(meteorBuf, simContext);
  for (let i = 0; i < meteorBuf.length; i++) {
    meteorPose(meteorBuf[i]!, tc, simContext, pose);
    if (pose.alpha > 0.004) drawMeteor(ctx, meteorBuf[i]!, f, live ? audioT : null, music);
  }

  drawHorizonGlow(ctx, f, music.low);
}
