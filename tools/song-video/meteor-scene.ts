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
 *   频段  → 微流星诞生概率、主彗星光丝亮度与拖尾各段粗细
 *
 * 三层绘制：微流星只画短光痕；中景用少量几何辉光；主彗星不使用固定尾图，
 * 由连续光丝、沿尾部行进的亮段、开合分叉和伴随星芒烟花组成。每颗有独立的
 * 生长、流散与闪烁节奏；全部只由时间、种子和音频决定，不用大面积 shadowBlur。
 */

import { idleEnergy, sampleCurve, sampleFeatureBand, type AudioFeatures } from './audio-features';
import { IMPACT_FLASH_LIFE, sampleImpactFlash, sceneStarCount } from './meteor-atmosphere';
import {
  sampleHeroFirework,
  sampleHeroFlame,
  type HeroFireworkSample,
  type HeroFlameSample,
  type HeroFlameState,
} from './meteor-flame';
import {
  collectMeteors,
  hash01,
  meteorHorizonY,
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

/** 主彗星 / 普通流星的拖尾采样点数；微流星直接画短光痕 */
const TRAIL_POINTS = 64;
const REGULAR_POINTS = 20;
const TAU = Math.PI * 2;
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

// 复用缓冲：drawFrame 每帧调用，避免每帧分配
const centerX = new Float32Array(TRAIL_POINTS);
const centerY = new Float32Array(TRAIL_POINTS);
const halfW = new Float32Array(TRAIL_POINTS);
const flameBrightness = new Float32Array(TRAIL_POINTS);
const flameState: HeroFlameState = {
  time: 0,
  seed: 0,
  variant: 0,
  energy: 0,
  high: 0,
  band: 0,
  spectrum: 0,
  bend: 0.45,
};
const flameSample: HeroFlameSample = { offset: 0, width: 1, brightness: 1, surge: 0 };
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
const impactPose: MeteorPose = {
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
    stars: 1,
    flash: 0.65,
    cometSize: 1,
    cometBend: 0.45,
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

/** 两个 hex 颜色按 t 混合；仍返回 hex，保证能继续交给 rgba() 加透明度 */
function mix(a: string, b: string, t: number): string {
  const x = rgbOf(a);
  const y = rgbOf(b);
  const k = clamp01(t);
  const channel = (i: number): string =>
    Math.round(x[i]! + (y[i]! - x[i]!) * k)
      .toString(16)
      .padStart(2, '0');
  return `#${channel(0)}${channel(1)}${channel(2)}`;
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

/** 无白核的彩色光雾；只缓存量化后的有限配色，连续播放不会无限积累。 */
const MIST_SPRITES = new Map<string, HTMLCanvasElement>();
function mistSprite(color: string): HTMLCanvasElement {
  let cv = MIST_SPRITES.get(color);
  if (!cv) {
    cv = document.createElement('canvas');
    cv.width = 64;
    cv.height = 64;
    const c = cv.getContext('2d');
    if (c) {
      const g = c.createRadialGradient(32, 32, 0, 32, 32, 32);
      g.addColorStop(0, rgba(color, 0.52));
      g.addColorStop(0.32, rgba(color, 0.28));
      g.addColorStop(0.72, rgba(color, 0.06));
      g.addColorStop(1, rgba(color, 0));
      c.fillStyle = g;
      c.fillRect(0, 0, 64, 64);
    }
    MIST_SPRITES.set(color, cv);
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
  const n = sceneStarCount(H > W ? 90 : 120, f.scene.stars);
  if (n === 0) return;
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
    if (big > 0.975) {
      // 极少数亮星带短四芒，避免与频谱流星争夺视线
      const len = r * (4 + 2 * tw);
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
  points: number,
): void {
  let last = points - 1;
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
 * 辉光由宽到窄层层叠加，透明度按平滑步进的累积差分配。
 * 主彗星用更宽更多层，普通流星只保留少量薄光；不使用昂贵的逐流星 shadowBlur。
 */
function glowCum(u: number, spread: number): number {
  const s = (u - 1) / (spread - 1);
  return 1 - s * s * (3 - 2 * s);
}

function drawGlow(
  ctx: CanvasRenderingContext2D,
  nx: number,
  ny: number,
  peak: number,
  capAngle: number,
  points: number,
  spread: number,
  layers: number,
): void {
  let prev = spread;
  for (let n = 1; n <= layers; n++) {
    const u = spread - ((spread - 1) * n) / layers;
    ctx.globalAlpha = peak * (glowCum(u, spread) - glowCum(prev, spread));
    fillTrailBand(ctx, nx, ny, u, capAngle, points);
    prev = u;
  }
}

const HERO_STRANDS = 10;
const HERO_FLOW = 7;
const LASER_COLORS = ['#62efff', '#4d8fff', '#8b63ff', '#ed55dc', '#ff86c8', '#ffd0e9'];
const fireworkSample: HeroFireworkSample = {
  cycle: 0,
  age: 0,
  life: 1,
  q: 0,
  side: 1,
  strength: 1,
};

/** 激光色沿每条光丝缓慢流转；不同光丝不会同时换成同一种颜色。 */
function laserColor(m: Meteor, k: number, tc: number, steps = 32): string {
  const p =
    (m.seed * 5 + k * 0.73 + tc * (0.13 + hash01(m.key + k, 151.3) * 0.09)) % LASER_COLORS.length;
  const i = Math.floor(p);
  const t = steps > 0 ? Math.round((p - i) * steps) / steps : p - i;
  return mix(LASER_COLORS[i]!, LASER_COLORS[(i + 1) % LASER_COLORS.length]!, t);
}

/**
 * 一条有生命的火舌：固定的是身份，不是轮廓。扇形开合、行波、长度与亮度均随时间变化。
 * 高亮流段还会把 from/to 推向尾梢，让光像火焰一样真的沿尾部流动。
 */
function strokeHeroStrand(
  ctx: CanvasRenderingContext2D,
  m: Meteor,
  music: MusicState,
  k: number,
  count: number,
  fromQ: number,
  toQ: number,
  nx: number,
  ny: number,
): void {
  const from = Math.max(1, Math.floor(fromQ * (TRAIL_POINTS - 1)));
  const to = Math.min(TRAIL_POINTS - 1, Math.ceil(toQ * (TRAIL_POINTS - 1)));
  if (to - from < 2) return;
  const u1 = hash01(k + m.key * 13, 31.7);
  const u2 = hash01(k + m.key * 13, 41.1);
  const phase = u1 * TAU + m.seed * 4.3;
  const lane = (k - (count - 1) / 2) / Math.max(1, count - 1);
  ctx.beginPath();
  for (let i = from; i <= to; i++) {
    const q = i / (TRAIL_POINTS - 1);
    const opening =
      0.68 + 0.32 * Math.sin(flameState.time * (1.8 + u2 * 1.4) - q * (6 + u1 * 5) + phase);
    const fan = lane * m.size * (1.1 + 7.2 * q) * Math.pow(q, 0.9) * opening;
    const wave =
      m.size *
      flameState.bend *
      (0.28 + 0.42 * music.high) *
      Math.pow(q, 0.95) *
      (0.58 * Math.sin(q * (9 + u1 * 9) - flameState.time * (3.4 + u2 * 2.2) + phase) +
        0.28 * Math.sin(q * (21 + u2 * 8) - flameState.time * (6.2 + music.high * 3) - phase) +
        0.14 * Math.sin(q * 37 + flameState.time * 4.1 + u2 * TAU));
    const x = centerX[i]! + nx * (fan + wave);
    const y = centerY[i]! + ny * (fan + wave);
    if (i === from) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

/** 四芒闪点只出现在烟火绽放与少量碎光上，不给所有流星套同一种星芒。 */
function strokeSpark(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  tx: number,
  ty: number,
  nx: number,
  ny: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x - tx * r, y - ty * r);
  ctx.lineTo(x + tx * r, y + ty * r);
  ctx.moveTo(x - nx * r * 0.7, y - ny * r * 0.7);
  ctx.lineTo(x + nx * r * 0.7, y + ny * r * 0.7);
  ctx.stroke();
}

/** 尾侧伴随烟花：先闪出星芒，再把彩色光丝抛向尾后；扩散、下坠、熄灭都是纯时间函数。 */
function drawHeroFireworks(
  ctx: CanvasRenderingContext2D,
  m: Meteor,
  glow: number,
  base: number,
  nx: number,
  ny: number,
  vx: number,
  vy: number,
  len: number,
): void {
  const tx = vx / len;
  const ty = vy / len;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  for (let channel = 0; channel < 2; channel++) {
    if (!sampleHeroFirework(flameState, m.birth, channel, fireworkSample)) continue;
    const b = fireworkSample;
    const idx = Math.min(TRAIL_POINTS - 1, Math.floor(b.q * (TRAIL_POINTS - 1)));
    const originX = centerX[idx]! + nx * b.side * m.size * b.q * 0.7;
    const originY = centerY[idx]! + ny * b.side * m.size * b.q * 0.7;
    const life = clamp01(b.age / b.life);
    const ease = 1 - (1 - life) * (1 - life);
    const fade = Math.pow(1 - life, 1.35) * b.strength;
    const color = laserColor(m, b.cycle + channel * 3, flameState.time, 8);
    const eventKey = m.key * 31 + b.cycle * 17 + channel * 701;

    // 短促白金星芒是「绽放」，随后让位给飞散的彩色光线，不长期挂着固定十字星。
    const flash = clamp01(1 - life / 0.34);
    if (flash > 0) {
      if (glow > 0) {
        const gs = m.size * (3 + 5 * flash) * flameBrightness[idx]!;
        ctx.globalAlpha = base * flash * 0.48;
        ctx.drawImage(glowSprite(color), originX - gs / 2, originY - gs / 2, gs, gs);
      }
      ctx.strokeStyle = '#fff7e6';
      ctx.lineWidth = Math.max(0.6, m.size * 0.055);
      ctx.globalAlpha = base * flash * 0.9;
      strokeSpark(ctx, originX, originY, m.size * (1.5 + 3 * flash), tx, ty, nx, ny);
    }

    for (let j = 0; j < 11; j++) {
      const u1 = hash01(eventKey + j, 181.1);
      const u2 = hash01(eventKey + j, 191.7);
      const u3 = hash01(eventKey + j, 197.3);
      const back = 0.2 + u1 * 1.1;
      const lateral = (u2 - 0.5) * 2.1 + b.side * 0.3;
      const norm = Math.hypot(back, lateral);
      const dx = (tx * back + nx * lateral) / norm;
      const dy = (ty * back + ny * lateral) / norm;
      const radius = m.size * (1.8 + 10.5 * ease) * (0.38 + 0.72 * u3);
      const start = radius * (0.36 + 0.3 * u1);
      const drift = m.size * life * life * (0.7 + u2);
      const x0 = originX + dx * start;
      const y0 = originY + dy * start + drift;
      const x1 = originX + dx * radius;
      const y1 = originY + dy * radius + drift;
      ctx.strokeStyle = j % 5 === 0 ? '#fff2cf' : j % 3 === 0 ? '#7df3ff' : color;
      ctx.lineWidth = Math.max(0.45, m.size * (0.025 + 0.045 * u2) * (1 - life * 0.5));
      ctx.globalAlpha = base * fade * (0.42 + 0.5 * u1);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
      if (j % 4 === 0 && life < 0.72) {
        ctx.strokeStyle = j % 8 === 0 ? '#fff8e9' : color;
        ctx.lineWidth = Math.max(0.45, m.size * 0.035);
        ctx.globalAlpha = base * fade * (1 - life / 0.72) * 0.9;
        strokeSpark(ctx, x1, y1, m.size * (0.35 + 0.55 * u3), tx, ty, nx, ny);
      }
    }
  }
  ctx.restore();
}

/** 主彗星：小亮核、向后展开的彩色尾焰、独立发散光丝与分叉；同屏最多两颗。 */
function drawHeroMeteor(
  ctx: CanvasRenderingContext2D,
  m: Meteor,
  f: MeteorSceneFrame,
  audioT: number | null,
  music: MusicState,
): void {
  const { S, tc, scene, theme } = f;
  const vx = pose.tailX - pose.headX;
  const vy = pose.tailY - pose.headY;
  const len = Math.hypot(vx, vy);
  if (len < 2) return;
  const nx = -vy / len;
  const ny = vx / len;
  const capAngle = Math.atan2(-vy, -vx);
  const bandCount = f.features?.bandCount ?? 24;
  const specMix = scene.spectrum * (0.7 + 0.5 * m.strength);
  const jitterAmp = S * 0.0025 * scene.jitter * (0.25 + 0.75 * music.high);
  const variant = hash01(m.key, 143.7);
  flameState.time = tc;
  flameState.seed = m.seed;
  flameState.variant = variant;
  flameState.energy = music.energy;
  flameState.high = music.high;
  flameState.spectrum = scene.spectrum;
  flameState.bend = scene.cometBend;

  for (let i = 0; i < TRAIL_POINTS; i++) {
    const q = i / (TRAIL_POINTS - 1);
    const band = trailBand(f, audioT, q, q * (bandCount - 1));
    flameState.band = band;
    sampleHeroFlame(q, flameState, flameSample);
    const off =
      m.size * (1.7 + variant * 1.6) * flameSample.offset +
      jitterAmp * Math.pow(q, 1.6) * Math.sin(tc * 31 + q * 8 + m.seed * TAU) +
      S * 0.002 * scene.jitter * q * q * Math.sin(tc * 1.7 + m.seed * 9.1);
    const along = len * flameSample.surge;
    centerX[i] = pose.headX + vx * q + (vx / len) * along + nx * off;
    centerY[i] = pose.headY + vy * q + (vy / len) * along + ny * off;
    flameBrightness[i] = flameSample.brightness;
    // 光雾只提供柔和底色；清晰可辨的形态全部由下面持续流动的光丝生成。
    const plume = Math.pow(Math.sin(Math.PI * q), 0.82) * (0.65 + 0.35 * q);
    halfW[i] =
      m.size *
      (0.08 * Math.exp(-q * 18) + (0.13 + 0.2 * specMix * band) * plume) *
      flameSample.width;
  }

  const base = ctx.globalAlpha * pose.alpha * (0.82 + 0.35 * music.energy);
  const cool = mix('#9cf7ff', theme.accent, 0.18);
  const mid = mix('#3276f2', theme.accent, 0.12);
  const tailA = m.seed < 0.5 ? '#6638ed' : '#913cef';
  const tailB = m.seed < 0.5 ? '#f52da9' : '#f14f91';

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (scene.glow > 0) {
    const halo = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
    halo.addColorStop(0, rgba('#bfffff', 0.9));
    halo.addColorStop(0.18, rgba(cool, 0.82));
    halo.addColorStop(0.42, rgba(mid, 0.74));
    halo.addColorStop(0.7, rgba(tailA, 0.68));
    halo.addColorStop(0.92, rgba(tailB, 0.42));
    halo.addColorStop(1, rgba(tailB, 0));
    ctx.fillStyle = halo;
    drawGlow(ctx, nx, ny, base * 0.38 * Math.min(1.5, scene.glow), capAngle, TRAIL_POINTS, 7.4, 12);
    drawGlow(ctx, nx, ny, base * 0.52 * Math.min(1.5, scene.glow), capAngle, TRAIL_POINTS, 2.8, 6);

    // 四团无白核光雾沿尾部行进、鼓起并消散；给火舌体积，但不覆盖线条细节。
    for (let k = 0; k < 4; k++) {
      const u1 = hash01(m.key + k * 7, 161.3);
      const u2 = hash01(m.key + k * 7, 171.7);
      const travel = (tc * (0.1 + 0.07 * u1 + 0.04 * music.energy) + u2) % 1;
      const q = 0.08 + 0.88 * travel;
      const idx = Math.min(TRAIL_POINTS - 1, Math.floor(q * (TRAIL_POINTS - 1)));
      const envelope = Math.pow(Math.sin(Math.PI * travel), 0.8);
      const drift = m.size * Math.sin(tc * (1.7 + u2) - q * 8 + u1 * TAU) * q * 1.4;
      const size = m.size * (5.5 + 5 * u2) * (0.72 + 0.28 * music.low) * envelope;
      const color = laserColor(m, k + 31, tc, 8);
      ctx.globalAlpha = base * envelope * 0.24 * scene.glow;
      ctx.drawImage(
        mistSprite(color),
        centerX[idx]! + nx * drift - size / 2,
        centerY[idx]! + ny * drift - size / 2,
        size,
        size,
      );
    }
  }

  // 默认主体由两层柔光构成，没有硬边实体带；关闭辉光时才退回这条实体轮廓。
  const body = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
  body.addColorStop(0, rgba('#fffdf4', base * 0.9));
  body.addColorStop(0.035, rgba(cool, base * 0.95));
  body.addColorStop(0.2, rgba(mid, base * 0.9));
  body.addColorStop(0.5, rgba(tailA, base * 0.88));
  body.addColorStop(0.8, rgba(tailB, base * 0.78));
  body.addColorStop(1, rgba(tailB, 0));
  if (scene.glow <= 0) {
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = body;
    fillTrailBand(ctx, nx, ny, 1, capAngle, TRAIL_POINTS);
  }
  ctx.globalCompositeOperation = 'lighter';

  // 靠头的短白芯，绝不贯穿整条彩色尾迹。
  const core = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
  core.addColorStop(0, rgba('#ffffff', base * 0.72));
  core.addColorStop(0.06, rgba('#e9ffff', base * 0.38));
  core.addColorStop(0.18, rgba(cool, 0));
  core.addColorStop(1, rgba(cool, 0));
  ctx.strokeStyle = core;
  ctx.globalAlpha = 1;
  strokeTrail(ctx, 0, Math.floor(TRAIL_POINTS * 0.18), nx, ny, 0, m.size * 0.1);

  // 十条连续火舌负责主体；长度、扇形开合与颜色都在时间中生长，而非复用尾图。
  ctx.globalCompositeOperation = 'source-over';
  for (let k = 0; k < HERO_STRANDS; k++) {
    const u1 = hash01(k + m.key * 13, 31.7);
    const u2 = hash01(k + m.key * 13, 41.1);
    const color = laserColor(m, k, tc);
    const g = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
    g.addColorStop(0, rgba(cool, 0.72));
    g.addColorStop(0.16 + 0.08 * u1, rgba(color, 0.95));
    g.addColorStop(0.62, rgba(color, 0.64));
    g.addColorStop(1, rgba(tailB, 0));
    ctx.strokeStyle = g;
    ctx.lineWidth = Math.max(0.5, m.size * (0.04 + 0.065 * u2));
    const bandQ = 0.16 + 0.065 * k;
    const bandEnergy =
      scene.spectrum === 0 ? 0.5 : trailBand(f, audioT, bandQ, bandQ * (bandCount - 1));
    ctx.globalAlpha =
      base * (0.26 + 0.52 * bandEnergy) * (0.76 + 0.24 * Math.sin(tc * (2.7 + u2) - u1 * TAU));
    const fromQ = 0.012 + 0.035 * u1;
    const toQ = 0.72 + 0.22 * u2 + 0.06 * Math.sin(tc * (1.3 + u1) + u2 * TAU);
    strokeHeroStrand(ctx, m, music, k, HERO_STRANDS, fromQ, toQ, nx, ny);
  }

  // 七段高亮火焰从彗核向尾梢行进；首尾正弦包络让亮段自然长出并熄灭。
  ctx.globalCompositeOperation = 'lighter';
  for (let k = 0; k < HERO_FLOW; k++) {
    const u1 = hash01(k + m.key * 23, 51.7);
    const u2 = hash01(k + m.key * 23, 61.1);
    const travel = (tc * (0.22 + 0.16 * u1 + 0.08 * music.energy) + u2) % 1;
    const span = 0.18 + 0.24 * u1;
    const fromQ = Math.max(0.015, travel - span);
    const toQ = Math.min(0.995, travel + 0.035);
    const envelope = Math.pow(Math.sin(Math.PI * travel), 0.65);
    const color = laserColor(m, k + HERO_STRANDS, tc);
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(0.55, m.size * (0.055 + 0.07 * u2));
    ctx.globalAlpha = base * envelope * (0.48 + 0.36 * music.high);
    strokeHeroStrand(ctx, m, music, k + HERO_STRANDS, HERO_STRANDS + HERO_FLOW, fromQ, toQ, nx, ny);
  }

  // 3–5 条分叉有自己的开合周期，尾端会像火舌一样抽出、卷回、再散开。
  ctx.globalCompositeOperation = 'lighter';
  const branches = 3 + Math.floor(m.seed * 3);
  for (let k = 0; k < branches; k++) {
    const u1 = hash01(k + m.key * 19, 111.3);
    const u2 = hash01(k + m.key * 19, 121.7);
    const fromQ = 0.16 + 0.38 * u1 + 0.035 * Math.sin(tc * (1.4 + u2) + u1 * TAU);
    const from = Math.floor(fromQ * (TRAIL_POINTS - 1));
    const toQ = 0.72 + 0.25 * u2 + 0.05 * Math.sin(tc * (1.7 + u1) - u2 * TAU);
    const to = Math.max(from + 3, Math.floor(toQ * (TRAIL_POINTS - 1)));
    const sign = k % 2 === 0 ? 1 : -1;
    const color = laserColor(m, k + 21, tc);
    const g = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
    g.addColorStop(0, rgba(color, 0));
    g.addColorStop(Math.min(0.7, fromQ), rgba(color, 0.7));
    g.addColorStop(1, rgba(tailB, 0));
    ctx.strokeStyle = g;
    ctx.lineWidth = Math.max(0.5, m.size * (0.04 + 0.035 * u2));
    ctx.globalAlpha = base * 0.48 * (0.76 + 0.24 * Math.sin(tc * (2.8 + u1) + u2 * TAU));
    ctx.beginPath();
    for (let i = from; i <= to; i++) {
      const q = i / (TRAIL_POINTS - 1);
      const d = q - fromQ;
      const opening = 0.7 + 0.3 * Math.sin(tc * (2.4 + u1 * 1.8) - q * 8 + u2 * TAU);
      const lash =
        m.size *
        flameState.bend *
        0.55 *
        Math.max(0, d) *
        (0.5 + music.high) *
        Math.sin(q * 14 - tc * (5 + u2) + u1 * TAU);
      const spread =
        sign * m.size * (3.2 + 2.4 * u2) * Math.pow(Math.max(0, d), 1.15) * opening + lash;
      const x = centerX[i]! + nx * spread;
      const y = centerY[i]! + ny * spread;
      if (i === from) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // 白青彗核保持小而锐利，宽光晕留给彩色尾焰。
  if (scene.glow > 0) {
    const gs = m.size * (3.8 + 1.2 * music.low) * scene.glow;
    ctx.globalAlpha = base * 0.65;
    ctx.drawImage(glowSprite(cool), pose.headX - gs / 2, pose.headY - gs / 2, gs, gs);
  }
  ctx.globalAlpha = base;
  ctx.fillStyle = '#fffef7';
  ctx.beginPath();
  ctx.arc(pose.headX, pose.headY, m.size * 0.18, 0, TAU);
  ctx.fill();

  // 碎光随尾部向后流动并淡出；偶发的小星芒与两条独立烟火时间线相互呼应。
  for (let j = 0; j < 14; j++) {
    const u1 = hash01(j + m.key * 17, 81.1);
    const u2 = hash01(j + m.key * 17, 91.7);
    const u3 = hash01(j + m.key * 17, 97.3);
    const life = (tc * (0.35 + 0.5 * u1) + u2) % 1;
    const q = 0.12 + 0.78 * life;
    const idx = Math.min(TRAIL_POINTS - 1, Math.floor(q * (TRAIL_POINTS - 1)));
    const lateral =
      (u3 - 0.5) * m.size * 8 * Math.pow(q, 1.25) +
      m.size * 0.35 * Math.sin(tc * (2 + u2) - q * 9 + u3 * TAU);
    const x = centerX[idx]! + nx * lateral;
    const y = centerY[idx]! + ny * lateral;
    const r = Math.max(0.35, m.size * (0.035 + 0.055 * u1) * (1 - life));
    ctx.globalAlpha = base * Math.pow(Math.sin(Math.PI * life), 0.65) * 0.52;
    ctx.fillStyle = j % 5 === 0 ? '#e8ffff' : j % 3 === 0 ? tailA : tailB;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
  }
  drawHeroFireworks(ctx, m, scene.glow, base, nx, ny, vx, vy, len);
  ctx.restore();
}

/** 微流星：单条细短光痕，没有白核、光珠、星芒、光晕贴图或分叉。 */
function drawMicroMeteor(
  ctx: CanvasRenderingContext2D,
  m: Meteor,
  f: MeteorSceneFrame,
  audioT: number | null,
): void {
  const energy =
    f.features && audioT !== null && m.band >= 0 && audioT <= f.features.duration
      ? sampleFeatureBand(f.features, audioT, m.band)
      : idleEnergy(f.tc) * 0.7;
  const base = ctx.globalAlpha * pose.alpha * (0.45 + 0.55 * energy);
  const colors = ['#9fc7ff', '#a9b6ff', '#c1b3ff', '#83d9ff', '#e0b6ef'];
  const color = colors[m.band % colors.length] ?? colors[0]!;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(0.5, m.size * (0.42 + 0.28 * energy));
  ctx.globalAlpha = base;
  ctx.beginPath();
  ctx.moveTo(pose.headX, pose.headY);
  ctx.lineTo(pose.tailX, pose.tailY);
  ctx.stroke();
  ctx.restore();
}

function drawRegularMeteor(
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
  const jitterAmp = S * 0.006 * scene.jitter * (0.25 + 0.75 * music.high) * (0.6 + 0.8 * m.seed);
  const specMix = scene.spectrum * (0.45 + 0.75 * m.strength);
  for (let i = 0; i < REGULAR_POINTS; i++) {
    const q = i / (REGULAR_POINTS - 1);
    // 抖动：高频驱动的快速颤动（越靠尾越大）+ 慢速蛇形
    const off =
      jitterAmp * Math.pow(q, 1.7) * Math.sin(tc * 36 + q * 7 + m.seed * TAU) +
      S * 0.003 * scene.jitter * q * q * Math.sin(tc * 2.3 + m.seed * 9.1);
    centerX[i] = pose.headX + vx * q + nx * off;
    centerY[i] = pose.headY + vy * q + ny * off;
    // 中景是细锥形，不画鼓起的胶囊头；光焰与分叉只属于主彗星。
    const taper = Math.pow(1 - q, 0.7);
    const band = trailBand(f, audioT, q, q * (bandCount - 1));
    const prominenceWidth = m.prominent ? 1.45 : 1;
    halfW[i] = m.size * (0.1 + 0.18 * specMix * band) * taper * prominenceWidth;
  }

  const base = ctx.globalAlpha * alpha * (0.72 + 0.45 * music.energy) * (m.prominent ? 0.62 : 0.36);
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
    if (m.prominent) {
      drawGlow(ctx, nx, ny, base * 0.24 * Math.min(1.5, glow), capAngle, REGULAR_POINTS, 3.2, 4);
    }
    drawGlow(ctx, nx, ny, base * 0.2 * Math.min(1.5, glow), capAngle, REGULAR_POINTS, 2.2, 3);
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
  fillTrailBand(ctx, nx, ny, 1, null, REGULAR_POINTS);
  ctx.globalCompositeOperation = 'lighter';

  // —— c. 内芯：靠头的亮白细线（只到拖尾前段，后段留给彩色，免得整条发白） ——
  const coreEnd = Math.floor(REGULAR_POINTS * 0.18);
  const core = ctx.createLinearGradient(pose.headX, pose.headY, pose.tailX, pose.tailY);
  core.addColorStop(0, rgba('#ffffff', base * 0.4));
  core.addColorStop(0.4, rgba('#eafcff', base * 0.2));
  core.addColorStop(1, rgba(cool, 0));
  ctx.strokeStyle = core;
  strokeTrail(ctx, 0, coreEnd, nx, ny, 0, m.size * (m.prominent ? 0.22 : 0.18));

  // —— d. 光丝：主体内几条错落的彩色细线，叠出参考图那种多股拖尾的质感 ——
  const filaments = 1;
  for (let k = 0; k < filaments; k++) {
    const s1 = hash01(k + m.key * 13, 31.7);
    const s2 = hash01(k + m.key * 13, 41.1);
    const s3 = hash01(k + m.key * 13, 53.3);
    const from = Math.floor((0.04 + 0.24 * s2) * (REGULAR_POINTS - 1));
    const to = Math.max(from + 2, Math.floor((0.55 + 0.45 * s3) * (REGULAR_POINTS - 1)));
    ctx.strokeStyle = rgba(
      FILAMENT_COLORS[(k + Math.floor(m.seed * 5)) % FILAMENT_COLORS.length]!,
      1,
    );
    ctx.globalAlpha = base * (0.3 + 0.22 * hash01(k + m.key * 13, 61.9));
    strokeTrail(ctx, from, to, nx, ny, (s1 - 0.5) * 1.2, m.size * (0.14 + 0.2 * s2));
  }

  // —— 普通流星没有主彗星式白核；大型个体有更清楚的冷色头光，但仍没有烟花和分叉 ——
  if (m.prominent && glow > 0) {
    const gs = m.size * (3.1 + 0.7 * music.low) * Math.min(1.5, glow);
    ctx.globalAlpha = base * 0.48;
    ctx.drawImage(glowSprite(cool), pose.headX - gs / 2, pose.headY - gs / 2, gs, gs);
  }
  ctx.globalAlpha = base * (m.prominent ? 0.94 : 0.7);
  ctx.fillStyle = m.prominent ? '#c5f6ff' : cool;
  ctx.beginPath();
  ctx.arc(pose.headX, pose.headY, m.size * (m.prominent ? 0.18 : 0.1), 0, TAU);
  ctx.fill();

  ctx.restore();
}

// ─────────────────────────── 地平线辉光 ───────────────────────────

/** 地平线上的一条暖色辉光，亮度随低频（底鼓）脉冲——稀疏段落也能看到节奏 */
function drawHorizonGlow(ctx: CanvasRenderingContext2D, f: MeteorSceneFrame, low: number): void {
  const { W, H, S } = f;
  const y = H * (H > W ? 0.87 : 0.825);
  const h = S * 0.16;
  const a = (0.025 + 0.075 * low) * ctx.globalAlpha;
  const base = ctx.globalAlpha;
  const g = ctx.createLinearGradient(0, y - h * 0.25, 0, y + h);
  g.addColorStop(0, rgba('#8874ff', 0));
  g.addColorStop(0.3, rgba('#cf83c8', a));
  g.addColorStop(1, rgba('#ff7ab8', 0));
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = 1;
  ctx.fillStyle = g;
  ctx.fillRect(0, y - h * 0.25, W, h * 1.25);
  ctx.globalAlpha = base;
  ctx.restore();
}

// ─────────────────────────── 落地局部闪光 ───────────────────────────

/** 长航程流星抵达地平线时照亮附近云带与地面；径向 / 水平衰减，绝不整幅提亮。 */
function drawImpactFlashes(ctx: CanvasRenderingContext2D, f: MeteorSceneFrame, low: number): void {
  const intensity = f.scene.flash;
  if (intensity <= 0) return;
  const { W, S, tc } = f;
  const horizonY = meteorHorizonY(simContext);
  const base = ctx.globalAlpha;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const m of meteorBuf) {
    if (m.tier === 'micro' || !Number.isFinite(m.impactTime)) continue;
    const age = tc - m.impactTime;
    if (age < 0 || age > IMPACT_FLASH_LIFE) continue;
    const strength = m.tier === 'hero' ? 1 : Math.max(0.38, m.strength);
    const a = sampleImpactFlash(age, strength, low, intensity);
    if (a <= 0.002) continue;
    meteorPose(m, m.impactTime, simContext, impactPose);
    const x = impactPose.headX;
    if (x < -S * 0.25 || x > W + S * 0.25) continue;
    const radius = S * (0.19 + 0.13 * strength) * (m.tier === 'hero' ? 1.25 : 1);

    // 横向宽、纵向窄的光域贴着地面扩散，中心暖白，外围只留少量粉紫反光。
    ctx.save();
    ctx.translate(x, horizonY);
    ctx.scale(1, 0.36);
    const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, radius);
    glow.addColorStop(0, rgba('#fff0d2', 0.48));
    glow.addColorStop(0.2, rgba('#ffc1cf', 0.3));
    glow.addColorStop(0.55, rgba('#a18cff', 0.1));
    glow.addColorStop(1, rgba('#8174ff', 0));
    ctx.globalAlpha = base * a;
    ctx.fillStyle = glow;
    ctx.fillRect(-radius, -radius, radius * 2, radius * 2);
    ctx.restore();

    // 很短的水平反光让光像落在地平线 / 地面上，而不是悬浮的圆形光球。
    const line = ctx.createLinearGradient(x - radius, horizonY, x + radius, horizonY);
    line.addColorStop(0, rgba('#c7a5ff', 0));
    line.addColorStop(0.5, rgba('#ffe2cb', 0.32));
    line.addColorStop(1, rgba('#c7a5ff', 0));
    ctx.globalAlpha = base * a * 0.72;
    ctx.fillStyle = line;
    ctx.fillRect(x - radius, horizonY - S * 0.005, radius * 2, S * 0.01);
  }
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

  // 地平线光先画，避免最后叠色把彩色尾焰洗白。
  drawHorizonGlow(ctx, f, music.low);

  simContext.t = tc;
  simContext.audioStart = inMain ? audioStart : Infinity;
  simContext.features = features;
  simContext.scene = scene;
  simContext.W = f.W;
  simContext.H = f.H;
  simContext.S = f.S;
  simContext.level = music.level;
  collectMeteors(meteorBuf, simContext);
  drawImpactFlashes(ctx, f, music.low);

  // 明确的遮挡层级：大量微流星垫底，中景其次，主彗星最后。
  for (let tier = 0; tier < 3; tier++) {
    const wanted = tier === 0 ? 'micro' : tier === 1 ? 'regular' : 'hero';
    for (let i = 0; i < meteorBuf.length; i++) {
      const m = meteorBuf[i]!;
      if (m.tier !== wanted) continue;
      meteorPose(m, tc, simContext, pose);
      if (pose.alpha <= 0.004) continue;
      const at = live ? audioT : null;
      if (m.tier === 'micro') drawMicroMeteor(ctx, m, f, at);
      else if (m.tier === 'hero') drawHeroMeteor(ctx, m, f, at, music);
      else drawRegularMeteor(ctx, m, f, at, music);
    }
  }
}
