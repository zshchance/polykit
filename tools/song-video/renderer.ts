/**
 * 帧绘制引擎 —— 预览与视频录制共用的纯 canvas 绘制函数。
 *
 * 设计要点：
 *   - drawFrame(ctx, W, H, input, t, dt, bands, wave) 完全由参数驱动（无内部定时器），
 *     同一个函数既服务实时预览，也服务 MediaRecorder 录制的每一帧，保证所见即所得。
 *   - 时间轴 t 为「视频时间轴」（秒）：[0, intro) 开场段 → [intro, intro+audio) 主段 →
 *     之后结尾段。歌词/进度条/频谱统一换算到音频时间 ta = t - intro。
 *   - 所有尺寸以 S = min(W,H) 为基准的比例单位，任意宽高比/分辨率下构图一致。
 *   - 频谱数据（bands 频域 / wave 时域）由播放侧从 AnalyserNode 读取后传入，
 *     本模块不接触 AudioContext；传 null 时按静音绘制（开场段/无音频静态帧）。
 *
 * 场景型频谱（流星雨）额外使用两层：背景层里铺天空图（drawSceneSky，同样满幅），
 * 内容层里画元素贴图 / 星空 / 流星（drawMeteorScene，随内容层淡入淡出）。
 *
 * 开场/结尾动画只作用于「内容层」（封面/标题/可视化/歌词/进度条/署名），
 * 背景层（渐变+背景图/天空图）始终满幅，避免变换露边。
 */

import { createFeatureQuery, type AudioFeatureQuery, type AudioFeatures } from './audio-features';
import { findLyricIndex, type LyricLine } from './lyrics';
import {
  THEMES,
  isCustomVisualizerId,
  isSceneVisualizer,
  type Aspect,
  type ProgressTrailId,
  type SceneAnchorId,
  SongVideoOptions,
  Theme,
  Timeline,
  VisualizerId,
} from './options';
import { frameIndexAt } from './progress-gif';
import { drawMeteorScene, drawSceneSky, type MeteorSceneFrame } from './meteor-scene';

// ─────────────────────────── 输入类型 ───────────────────────────

/**
 * 自定义频谱样式的单帧绘制参数（AI 生成代码经 custom-visualizers.ts 编译包装后的形态）。
 * 静音帧（无频谱数据）时 bands/wave 由本模块兜底为零值/中线，包装层无需判空。
 */
export interface CustomVisualizerFrame {
  ctx: CanvasRenderingContext2D;
  /** 画布宽高（px）与短边 S=min(W,H)：尺寸一律以 S 的比例表达，适配横竖版 */
  W: number;
  H: number;
  S: number;
  /** 对数分桶频段能量（0-255，低频在前；静音全 0） */
  bands: Uint8Array;
  /** 时域波形（0-255，128=中线） */
  wave: Uint8Array;
  /** 当前音频时间（秒）与音频总时长 */
  t: number;
  dur: number;
  /** 当前渲染主题（颜色只能取自这里） */
  theme: Theme;
  /** 专辑封面黑胶盘几何（圆心 + 半径，构图参考）；disc=false 表示唱片已隐藏 */
  layout: { coverCx: number; coverCy: number; coverR: number; disc: boolean };
  /** 离线音频特征查询（整首歌的确定性节拍 / 能量时间线；未就绪时为待机版本） */
  fx: AudioFeatureQuery;
}

/**
 * 自定义频谱绘制函数：返回 false 表示本会话已放弃（代码抛错/连续超帧耗），
 * 调用方（drawVisualizer）应回退内置条形频谱。
 */
export type CustomVisualizerDraw = (frame: CustomVisualizerFrame) => boolean;

/**
 * 动图载体：GIF 解码后的帧序列。
 * 帧由渲染层按音频时间 ta 选取（循环播放），预览/拖动/导出完全一致。
 */
export interface ActorAnimation {
  frames: CanvasImageSource[];
  /** 每帧显示时长（秒） */
  delays: number[];
  /** 一轮总时长（秒） */
  duration: number;
  /** 统一裁边后的帧宽高 */
  width: number;
  height: number;
}

/** 整条进度条的布局参数（full 模式 AI 代码用） */
export interface CustomProgressLayout {
  marginX: number;
  barW: number;
  trackY: number;
  trackH: number;
  /** 当前进度对应的载体中心 */
  x: number;
  y: number;
  size: number;
  angle: number;
}

/**
 * AI 进度条效果代码的单帧参数（经 custom-progress-actors.ts 编译包装后的形态）。
 * full 模式：代码绘制整条进度条；actor 模式：代码只画角色。
 */
export interface CustomActorFrame {
  ctx: CanvasRenderingContext2D;
  W: number;
  H: number;
  S: number;
  /** 播放进度 0-1 */
  p: number;
  /** 音频时间（秒）与音频总时长 */
  t: number;
  dur: number;
  /** 角色中心坐标（px）与高度（px） */
  x: number;
  y: number;
  size: number;
  /** 运动姿态角（弧度，供代码参考） */
  angle: number;
  theme: Theme;
  /** 静态素材原图（无素材为 null） */
  img: CanvasImageSource | null;
  /** 当前显示帧（GIF 时为当前帧；可 null） */
  frame: CanvasImageSource | null;
  /** 进度条布局（full 模式用于绘制轨道/时间；actor 模式可忽略） */
  layout: CustomProgressLayout;
}

/** 自定义角色绘制函数：返回 false 表示本会话已放弃（抛错/连续超帧） */
export type CustomActorDraw = (frame: CustomActorFrame) => boolean;

/**
 * 场景型频谱（流星雨）已解析的素材：背景一张 + 元素若干（顺序与 opts.scene.elements 一致）。
 * blend: normal = 自带透明通道正常叠加；add = 深色底发光图按加色叠加。
 */
export interface SceneImages {
  background: ImageAsset | null;
  /** 与 opts.scene.elements 同序；载入失败的元素不进列表（anchor 随身携带，不靠下标配对） */
  elements: Array<{
    img: CanvasImageSource;
    w: number;
    h: number;
    blend: 'normal' | 'add';
    anchor: SceneAnchorId;
  }>;
}

/** 已加载的图片资源（img 为可直接 drawImage 的来源） */
export interface ImageAsset {
  img: CanvasImageSource;
  /** 原始像素宽（计算 cover 裁剪用） */
  w: number;
  h: number;
}

export interface RenderInput {
  opts: SongVideoOptions;
  /** 主题（accent 已应用自定义覆盖色） */
  theme: Theme;
  aspect: Aspect;
  timeline: Timeline;
  /** 已解析歌词；null=无 */
  lyrics: LyricLine[] | null;
  /** 标题文本（showTitle 才绘制） */
  title: string;
  bgImage: ImageAsset | null;
  coverImage: ImageAsset | null;
  /** 角色进度条载体图片（内置/上传素材；null 时渲染层回退发光圆点） */
  actorImage?: ImageAsset | null;
  /** 动图载体（GIF）；有值时优先于 actorImage 逐帧播放 */
  actorFrames?: ActorAnimation | null;
  /** AI 角色绘制代码（opts.progressEffect.actor 为 code: id 时由调用方解析注入） */
  customActor?: CustomActorDraw | null;
  /** true=full 模式（代码绘制整条进度条，渲染层不再画轨道/时间/尾迹） */
  customActorFull?: boolean;
  /**
   * 自定义频谱绘制函数（opts.visualizer 为 cviz: id 时由调用方解析注入；
   * 缺失（已被删除/编译失败）时回退条形频谱）。
   */
  customVisualizer?: CustomVisualizerDraw | null;
  /**
   * 场景素材（opts.visualizer 为 meteors 时由调用方按 opts.scene 解析注入；
   * 缺失时流星雨退化为「无贴图、纯程序星空 + 流星」，不会中断）。
   */
  scene?: SceneImages | null;
  /** 离线音频特征（选歌后异步分析；null = 尚未就绪，场景与 AI 频谱按待机律动绘制） */
  features?: AudioFeatures | null;
  /** 给自定义频谱代码用的特征查询对象（一般由 features 创建并缓存，避免每帧重建） */
  fx?: AudioFeatureQuery | null;
}

// ─────────────────────────── 频谱分组 ───────────────────────────

/**
 * 把 Analyser 的原始频域数据按对数间隔聚合为 count 个频段（0-255）。
 * 对数分组贴合听感（低频细、高频粗）；取组内最大值让柱状更「跳」。
 * out 可复用调用方的缓冲，避免每帧分配。
 */
export function computeBands(freq: Uint8Array, count: number, out: Uint8Array): Uint8Array {
  const lo = 1; // 跳过 DC 分量
  const hi = Math.max(lo + count, Math.floor(freq.length * 0.72)); // 高频听感弱，截去顶部
  for (let i = 0; i < count; i++) {
    const a = lo + Math.floor(Math.pow(i / count, 1.6) * (hi - lo));
    const b = Math.max(a + 1, lo + Math.floor(Math.pow((i + 1) / count, 1.6) * (hi - lo)));
    let max = 0;
    for (let j = a; j < b && j < freq.length; j++) {
      if (freq[j]! > max) max = freq[j]!;
    }
    out[i] = max;
  }
  return out;
}

// ─────────────────────────── 绘制辅助 ───────────────────────────

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
/** cubic-out 缓动（开场入场更利落） */
const easeOut = (p: number): number => 1 - Math.pow(1 - p, 3);

/** hex → rgba（尾迹渐变用；非法色原样返回） */
function withAlpha(hex: string, alpha: number): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1]!, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** 素材缺失/代码失效时的发光圆点（画在当前坐标原点） */
function drawActorFallback(ctx: CanvasRenderingContext2D, theme: Theme, height: number): void {
  ctx.fillStyle = withAlpha(theme.accent, 0.9);
  ctx.beginPath();
  ctx.arc(0, 0, height * 0.3, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = withAlpha('#ffffff', 0.8);
  ctx.lineWidth = Math.max(1, height * 0.035);
  ctx.stroke();
}

/** 载体外围光晕（径向渐变 + 细环，避免大面积 shadowBlur） */
function drawActorHalo(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  intensity: number,
  theme: Theme,
  baseAlpha: number,
): void {
  if (intensity <= 0 || radius <= 0) return;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  const grad = ctx.createRadialGradient(x, y, radius * 0.2, x, y, radius * 1.2);
  grad.addColorStop(0, withAlpha(theme.accent, 0.32 * intensity));
  grad.addColorStop(0.6, withAlpha(theme.accent, 0.12 * intensity));
  grad.addColorStop(1, withAlpha(theme.accent, 0));
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, radius * 1.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = baseAlpha * intensity * 0.45;
  ctx.strokeStyle = theme.accent;
  ctx.lineWidth = Math.max(1, radius * 0.05);
  ctx.beginPath();
  ctx.arc(x, y, radius * 1.02, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function fontOf(weight: string, size: number): string {
  return `${weight} ${size}px ui-sans-serif, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif`;
}

/** CSS cover 语义：等比铺满 (cx, cy) 为中心的 (cw × ch) 区域后裁剪绘制 */
function drawImageCover(
  ctx: CanvasRenderingContext2D,
  asset: ImageAsset,
  x: number,
  y: number,
  cw: number,
  ch: number,
): void {
  const scale = Math.max(cw / asset.w, ch / asset.h);
  const dw = asset.w * scale;
  const dh = asset.h * scale;
  ctx.drawImage(asset.img, x + (cw - dw) / 2, y + (ch - dh) / 2, dw, dh);
}

/** 圆角矩形路径（兼容个别不支持 roundRect 的环境） */
function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

// ─────────────────────────── 歌词列表滚动动画 ───────────────────────────
// drawFrame 是纯参数驱动，但「滚动列表」需要跨帧状态：每次当前句切换时，
// 从当前位置向新目标行做一段固定时长的缓动滚动（ease-out 带轻微回弹，
// 类音乐 App 的歌单滚动），到时后稳稳定格；seek/换歌时整体复位。
// 帧率无关：以累计 dt 推进进度，预览与逐帧录制表现一致。

let listScroll = 0;
let animFrom = 0;
let animTarget = 0;
let animElapsed = Number.MAX_SAFE_INTEGER;

/** 每次歌词切换的滚动时长（秒） */
const LYRIC_SCROLL_DUR = 0.55;
/** ease-out 带轻微回弹（back-out，过冲约 6%），比纯 cubic 更有滚动惯性 */
function easeLyricScroll(p: number): number {
  const s = 1.2;
  const t = p - 1;
  return 1 + t * t * ((s + 1) * t + s);
}

/** 重置滚动动画（换歌/seek 到明显不同位置时调用，避免长距离滑动掠过） */
export function resetListScroll(): void {
  listScroll = 0;
  animFrom = 0;
  animTarget = 0;
  animElapsed = Number.MAX_SAFE_INTEGER;
}

// ─────────────────────────── 主绘制函数 ───────────────────────────

/** 封面圆盘布局（drawFrame / drawVisualizer 共用，保证环形频谱与盘面同心） */
interface Layout {
  coverCx: number;
  coverCy: number;
  coverR: number;
  /** 唱片是否显示（隐藏时几何仍保留给环形频谱 / AI 代码当构图参考，歌词改用它补位） */
  disc: boolean;
}

function layoutOf(W: number, H: number, S: number, disc: boolean): Layout {
  const isPortrait = H > W;
  return {
    coverCx: W / 2,
    coverCy: H * (isPortrait ? 0.3 : 0.36),
    coverR: S * (isPortrait ? 0.24 : 0.17),
    disc,
  };
}

/** 没有离线特征时给 AI 频谱代码的待机查询（纯函数，可全局共享） */
const NEUTRAL_FX = createFeatureQuery(null);

/** 流星雨场景帧参数（每帧复用，避免分配） */
const meteorFrame: MeteorSceneFrame = {
  W: 1,
  H: 1,
  S: 1,
  tc: 0,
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
  images: null,
  theme: THEMES[0]!,
};

export function drawFrame(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  src: RenderInput,
  t: number,
  dt: number,
  bands: Uint8Array | null,
  wave: Uint8Array | null,
): void {
  let input = src;
  const { opts, timeline } = input;
  let theme = input.theme;
  const S = Math.min(W, H);

  // —— 0. 片头封面段：歌曲播放前的静态画面（含首尾轻微淡入淡出） ——
  if (timeline.cover > 0 && t < timeline.cover) {
    drawCoverPage(ctx, W, H, S, input, t);
    return;
  }
  // 封面段之后时间轴整体前移 cover（下方各段逻辑不变）
  const tc = t - timeline.cover;

  // —— 时间轴换算 ——
  const ta = tc - timeline.intro; // 音频时间（<0 = 开场段）
  const outroStart = timeline.intro + timeline.audio;
  const inOutro = timeline.audio > 0 && tc >= outroStart;

  // —— 1. 背景层 ——
  // 场景自带天空图且用户没有另选背景图时：天空图接管背景，跳过昂贵的封面毛玻璃
  const sceneOn = isSceneVisualizer(opts.visualizer);
  const skyTakenOver = sceneOn && !input.bgImage && !!input.scene?.background;
  // 夜空图是深色画面：浅色主题的深色字压上去看不见，文字配色切到深色系（片头封面页仍用原主题）
  if (skyTakenOver && theme.light) {
    input = { ...input, theme: nightTextTheme(theme) };
    theme = input.theme;
  }
  paintBackground(ctx, W, H, S, input, bands, skyTakenOver);
  if (skyTakenOver) drawSceneSky(ctx, W, H, input.scene ?? null, tc);

  // —— 2. 内容层入场/退场变换 ——
  let alpha = 1;
  let scale = 1;
  let shiftY = 0;
  if (timeline.intro > 0 && tc < timeline.intro) {
    const p = easeOut(clamp01(tc / timeline.intro));
    if (opts.introAnim === 'fade') alpha = p;
    if (opts.introAnim === 'zoom') {
      alpha = p;
      scale = 1.07 - 0.07 * p;
    }
    if (opts.introAnim === 'slide') {
      alpha = p;
      shiftY = (1 - p) * S * 0.06;
    }
  } else if (inOutro) {
    const t2 = tc - outroStart;
    // 淡出固定在结尾段开头 0.8s 内完成；none 也需在滚动字幕前快速让位
    const fadeDur = opts.outroAnim === 'none' ? 0.5 : 0.8;
    const p = clamp01(t2 / fadeDur);
    if (opts.outroAnim === 'zoom') scale = 1 - 0.04 * easeOut(p);
    if (p > 0) alpha = 1 - easeOut(p);
  }

  ctx.save();
  if (alpha < 1 || scale !== 1 || shiftY !== 0) {
    ctx.globalAlpha = clamp01(alpha);
    ctx.translate(W / 2, H / 2 + shiftY);
    ctx.scale(scale, scale);
    ctx.translate(-W / 2, -H / 2);
  }

  // —— 3. 标题 ——
  if (opts.showTitle && input.title) {
    ctx.save();
    ctx.fillStyle = theme.fg;
    ctx.font = fontOf('700', S * 0.046);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = theme.light ? 'rgba(255,255,255,0.6)' : 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = S * 0.02;
    drawClippedText(ctx, input.title, W / 2, S * 0.095, W * 0.86);
    ctx.restore();
  }

  // —— 4. 发行者署名（右上角） ——
  if (opts.publisher.trim()) {
    ctx.save();
    ctx.fillStyle = theme.muted;
    ctx.font = fontOf('500', S * 0.026);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(opts.publisher.trim().slice(0, 30), W - S * 0.05, S * 0.09);
    ctx.restore();
  }

  // —— 5. 专辑封面（黑胶圆盘；可在设置里隐藏，隐藏时歌词自动补位）——
  const layout = layoutOf(W, H, S, opts.showDisc);
  if (opts.showDisc) drawCoverDisc(ctx, layout, input, tc, theme);

  // —— 6. 音频可视化（t 传音频内时间：开场段音频未起时为 0，负值不影响确定性） ——
  if (sceneOn) {
    meteorFrame.W = W;
    meteorFrame.H = H;
    meteorFrame.S = S;
    meteorFrame.tc = tc;
    // 音频起点（视频时间）：流星在主段才踩鼓点，前奏 / 尾奏走确定性的过场时间表
    meteorFrame.audioStart = timeline.audio > 0 ? timeline.intro : Infinity;
    meteorFrame.features = input.features ?? null;
    meteorFrame.scene = opts.scene;
    meteorFrame.images = input.scene ?? null;
    meteorFrame.theme = theme;
    drawMeteorScene(ctx, meteorFrame);
  } else {
    drawVisualizer(ctx, W, H, S, layout, input, bands, wave, Math.max(0, ta), timeline.audio);
  }

  // —— 7. 歌词 ——
  drawLyrics(ctx, W, H, S, layout, input, ta, dt);

  // —— 8. 进度条 ——
  drawProgress(ctx, W, H, S, input, tc, bands);

  ctx.restore(); // 内容层变换结束

  // —— 9. 片尾滚动字幕（不参与内容层动画；淡入绘制在背景之上） ——
  if (inOutro && opts.endRollEnabled) {
    drawEndRoll(ctx, W, H, S, input, tc - outroStart, theme);
  }
}

/**
 * 背景层：主题渐变 + 背景图（随频段轻微脉动）或封面毛玻璃 + 压暗遮罩。
 * skipCoverBlur：背景马上会被场景天空图整幅盖住时跳过毛玻璃（全屏模糊每帧开销大）。
 */
function paintBackground(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  S: number,
  input: RenderInput,
  bands: Uint8Array | null,
  skipCoverBlur = false,
): void {
  const { theme } = input;
  const bgGrad = ctx.createLinearGradient(0, 0, W * 0.35, H);
  bgGrad.addColorStop(0, theme.bg[0]);
  bgGrad.addColorStop(1, theme.bg[1]);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  if (input.bgImage) {
    ctx.save();
    // 轻微呼吸缩放（随第一频段脉动），让背景更有生命感
    const pulse = 1 + ((bands?.[2] ?? 0) / 255) * 0.02;
    ctx.translate(W / 2, H / 2);
    ctx.scale(pulse, pulse);
    ctx.translate(-W / 2, -H / 2);
    drawImageCover(ctx, input.bgImage, -S * 0.02, -S * 0.02, W + S * 0.04, H + S * 0.04);
    ctx.restore();
    ctx.fillStyle = theme.light ? 'rgba(255,255,255,0.5)' : 'rgba(0,0,0,0.45)';
    ctx.fillRect(0, 0, W, H);
  } else if (input.coverImage && !skipCoverBlur) {
    // 无背景图时：用专辑封面做毛玻璃播放背景（放大裁剪 + 高斯模糊 + 压暗）
    ctx.save();
    // 四周外扩绘制：避免模糊边缘露出底色；ctx.filter 不支持时直接铺原图（遮罩兜底）
    const supportsFilter = typeof ctx.filter === 'string';
    if (supportsFilter) ctx.filter = `blur(${Math.round(S * 0.06)}px)`;
    drawImageCover(ctx, input.coverImage, -S * 0.1, -S * 0.1, W + S * 0.2, H + S * 0.2);
    ctx.restore();
    ctx.fillStyle = theme.light ? 'rgba(255,255,255,0.42)' : 'rgba(0,0,0,0.52)';
    ctx.fillRect(0, 0, W, H);
  }
}

/** hex 颜色相对亮度（粗略），用于在主色横幅上选黑/白文字 */
function hexLuminance(hex: string): number {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!m) return 0.5;
  const n = parseInt(m[1]!, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/**
 * 夜空场景上的文字配色：场景天空图一律是深色画面，浅色主题的深色字压上去看不见，
 * 所以天空图接管背景时文字切到「深空蓝」的浅色字；主色只在本身偏深（同样看不清）时才一并替换。
 */
function nightTextTheme(theme: Theme): Theme {
  const night = THEMES[0]!;
  return {
    ...theme,
    bg: night.bg,
    fg: night.fg,
    muted: night.muted,
    accent: hexLuminance(theme.accent) < 0.45 ? night.accent : theme.accent,
    light: false,
  };
}

/**
 * 描边大字标题（短视频爆款封面风）：渐变填充 + 粗描边，描边先画在填充之下。
 * 超宽自动缩字号。shadowBlur 会被调用方置 0，保证描边干净利落。
 */
function drawStrokedTitle(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  size: number,
  maxW: number,
  fillFrom: string,
  fillTo: string,
): void {
  let s = size;
  ctx.font = fontOf('900', s);
  while (ctx.measureText(text).width > maxW && s > 12) {
    s *= 0.92;
    ctx.font = fontOf('900', s);
  }
  const w = ctx.measureText(text).width;
  const grad = ctx.createLinearGradient(x - w / 2, y - s / 2, x + w / 2, y + s / 2);
  grad.addColorStop(0, fillFrom);
  grad.addColorStop(1, fillTo);
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.strokeStyle = 'rgba(12,14,20,0.92)';
  ctx.lineWidth = s * 0.16;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = grad;
  ctx.fillText(text, x, y);
}

/** 居中文本并返回其宽度（先设字体） */
function centeredTextW(ctx: CanvasRenderingContext2D, text: string): number {
  return ctx.measureText(text).width;
}

/**
 * 片头封面页：歌曲播放前的静态画面。背景与主画面一致（背景图/封面毛玻璃/主题渐变），
 * 内容按 coverStyle 布局：标题（空则跟随歌曲标题）、副标题、简介（多行），
 * 有专辑封面时按样式配图。首 0.25s 淡入、尾 0.35s 淡出，衔接开场动画。
 */
function drawCoverPage(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  S: number,
  input: RenderInput,
  t: number,
): void {
  const { opts, theme } = input;
  paintBackground(ctx, W, H, S, input, null);

  const title = opts.coverTitle.trim() || input.title;
  const subtitle = opts.coverSubtitle.trim();
  const descLines = opts.coverDesc
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const isPortrait = H > W;
  const alpha = Math.min(clamp01(t / 0.25), clamp01((input.timeline.cover - t) / 0.35));

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.textBaseline = 'middle';
  ctx.shadowColor = theme.light ? 'rgba(255,255,255,0.6)' : 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = S * 0.018;

  /** 简介区：多行，自 anchorY 向下排列 */
  const drawDesc = (x: number, anchorY: number, align: CanvasTextAlign): void => {
    if (descLines.length === 0) return;
    ctx.save();
    ctx.textAlign = align;
    ctx.fillStyle = theme.muted;
    ctx.font = fontOf('400', S * 0.024);
    const lineH = S * 0.036;
    descLines.slice(0, 6).forEach((ln, i) => {
      ctx.fillText(ln, x, anchorY + i * lineH, W * 0.8);
    });
    ctx.restore();
  };

  /** 圆角方形封面图 */
  const drawArtSquare = (x: number, y: number, size: number, radius: number): void => {
    if (!input.coverImage) return;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.4)';
    ctx.shadowBlur = S * 0.03;
    ctx.shadowOffsetY = S * 0.012;
    roundRectPath(ctx, x, y, size, size, radius);
    ctx.clip();
    drawImageCover(ctx, input.coverImage, x, y, size, size);
    ctx.restore();
  };

  if (opts.coverStyle === 'bold') {
    // 爆款描边：渐变大字 + 粗黑描边（任何背景上都能立住），副标题装进主色胶囊
    if (input.coverImage) {
      const size = S * (isPortrait ? 0.3 : 0.22);
      drawArtSquare((W - size) / 2, H * 0.13, size, size * 0.1);
    }
    const titleY = H * (input.coverImage ? 0.55 : 0.45);
    ctx.save();
    ctx.shadowBlur = 0; // 描边要干净，不吃环境阴影
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    drawStrokedTitle(
      ctx,
      title,
      W / 2,
      titleY,
      S * (isPortrait ? 0.085 : 0.075),
      W * 0.9,
      '#ffe082',
      '#ff8f00',
    );
    // 主色短横条
    ctx.fillStyle = theme.accent;
    roundRectPath(ctx, W / 2 - S * 0.07, titleY + S * 0.075, S * 0.14, S * 0.012, S * 0.006);
    ctx.fill();
    // 副标题胶囊（主色底 + 黑白自适应文字）
    if (subtitle) {
      ctx.font = fontOf('700', S * 0.028);
      const tw = centeredTextW(ctx, subtitle);
      const pillW = tw + S * 0.05;
      const pillH = S * 0.048;
      const pillY = titleY + S * 0.115;
      ctx.fillStyle = theme.accent;
      roundRectPath(ctx, W / 2 - pillW / 2, pillY - pillH / 2, pillW, pillH, pillH / 2);
      ctx.fill();
      ctx.fillStyle = hexLuminance(theme.accent) > 0.6 ? '#111' : '#fff';
      ctx.fillText(subtitle, W / 2, pillY + S * 0.001);
    }
    ctx.restore();
    drawDesc(W / 2, H * 0.88, 'center');
    ctx.restore();
    return;
  }

  if (opts.coverStyle === 'sticker') {
    // 高亮贴纸：微倾斜主色块像贴纸一样贴住标题，四角小方块点缀
    const blockY = H * (input.coverImage ? 0.52 : 0.45);
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // 先以目标字号量宽（自动缩放）
    let fs = S * 0.062;
    ctx.font = fontOf('900', fs);
    while (centeredTextW(ctx, title) > W * 0.74 && fs > 12) {
      fs *= 0.92;
      ctx.font = fontOf('900', fs);
    }
    const tw = centeredTextW(ctx, title);
    const padX = S * 0.035;
    const padY = S * 0.022;
    const bw = tw + padX * 2;
    const bh = fs + padY * 2;
    ctx.save();
    ctx.translate(W / 2, blockY);
    ctx.rotate(-0.035); // 轻微倾斜,贴纸感
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = S * 0.02;
    ctx.shadowOffsetY = S * 0.008;
    ctx.fillStyle = theme.accent;
    roundRectPath(ctx, -bw / 2, -bh / 2, bw, bh, S * 0.012);
    ctx.fill();
    // 角落小方块点缀(同色系错位)
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.fillStyle = theme.bg[1];
    const dot = S * 0.018;
    ctx.fillRect(-bw / 2 - dot * 0.7, -bh / 2 - dot * 0.7, dot, dot);
    ctx.fillRect(bw / 2 - dot * 0.3, bh / 2 - dot * 0.3, dot, dot);
    ctx.fillStyle = hexLuminance(theme.accent) > 0.6 ? '#111' : '#fff';
    ctx.fillText(title, 0, S * 0.004);
    ctx.restore();
    if (subtitle) {
      ctx.fillStyle = theme.fg;
      ctx.font = fontOf('500', S * 0.03);
      drawClippedText(ctx, subtitle, W / 2, blockY + S * 0.085, W * 0.8);
    }
    ctx.restore();
    drawDesc(W / 2, H * 0.88, 'center');
    ctx.restore();
    return;
  }

  if (opts.coverStyle === 'center') {
    const hasArt = !!input.coverImage;
    if (hasArt) {
      const size = S * (isPortrait ? 0.44 : 0.32);
      drawArtSquare((W - size) / 2, H * 0.14, size, size * 0.08);
    }
    const titleY = H * (hasArt ? 0.66 : 0.44);
    ctx.textAlign = 'center';
    ctx.fillStyle = theme.fg;
    ctx.font = fontOf('700', S * 0.062);
    drawClippedText(ctx, title, W / 2, titleY, W * 0.86);
    if (subtitle) {
      ctx.fillStyle = theme.muted;
      ctx.font = fontOf('500', S * 0.03);
      drawClippedText(ctx, subtitle, W / 2, titleY + S * 0.062, W * 0.8);
    }
    drawDesc(W / 2, H * 0.84, 'center');
    ctx.restore();
    return;
  }

  if (opts.coverStyle === 'left') {
    if (input.coverImage && !isPortrait) {
      // 横版：右侧圆形封面；竖版：上方居中封面
      const r = S * 0.17;
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.4)';
      ctx.shadowBlur = S * 0.03;
      ctx.beginPath();
      ctx.arc(W * 0.78, H * 0.42, r, 0, Math.PI * 2);
      ctx.clip();
      drawImageCover(ctx, input.coverImage, W * 0.78 - r, H * 0.42 - r, r * 2, r * 2);
      ctx.restore();
    } else if (input.coverImage && isPortrait) {
      const size = S * 0.4;
      drawArtSquare((W - size) / 2, H * 0.16, size, size * 0.08);
    }
    // 主色短线 + 左对齐标题
    ctx.fillStyle = theme.accent;
    ctx.fillRect(W * 0.1, H * 0.38, S * 0.07, S * 0.008);
    ctx.textAlign = 'left';
    ctx.fillStyle = theme.fg;
    ctx.font = fontOf('700', S * 0.055);
    drawClippedText(ctx, title, W * 0.1, H * (isPortrait ? 0.62 : 0.45), W * 0.62);
    if (subtitle) {
      ctx.fillStyle = theme.muted;
      ctx.font = fontOf('500', S * 0.028);
      drawClippedText(ctx, subtitle, W * 0.1, H * (isPortrait ? 0.68 : 0.51), W * 0.6);
    }
    drawDesc(W * 0.1, H * 0.86, 'left');
    ctx.restore();
    return;
  }

  if (opts.coverStyle === 'band') {
    // 主色横幅承载标题；文字按主色亮度自动选黑/白
    const bandY = H * 0.42;
    const bandH = S * 0.14;
    const grad = ctx.createLinearGradient(0, bandY, W, bandY + bandH);
    grad.addColorStop(0, theme.accent);
    grad.addColorStop(1, theme.bg[1]);
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.3)';
    ctx.shadowBlur = S * 0.025;
    ctx.shadowOffsetY = S * 0.008;
    ctx.fillStyle = grad;
    ctx.fillRect(0, bandY, W, bandH);
    ctx.restore();
    const bandText = hexLuminance(theme.accent) > 0.6 ? '#111' : '#fff';
    ctx.textAlign = 'center';
    ctx.fillStyle = bandText;
    ctx.font = fontOf('700', S * 0.055);
    drawClippedText(ctx, title, W / 2, bandY + bandH * 0.42, W * 0.84);
    if (subtitle) {
      ctx.fillStyle = theme.fg;
      ctx.font = fontOf('500', S * 0.028);
      drawClippedText(ctx, subtitle, W / 2, bandY + bandH + S * 0.05, W * 0.8);
    }
    drawDesc(W / 2, H * 0.86, 'center');
    ctx.restore();
    return;
  }

  // minimal：细线 + 标题 + 副标题，无配图
  ctx.fillStyle = theme.accent;
  ctx.fillRect(W / 2 - S * 0.05, H * 0.4, S * 0.1, Math.max(1, S * 0.004));
  ctx.textAlign = 'center';
  ctx.fillStyle = theme.fg;
  ctx.font = fontOf('700', S * 0.052);
  drawClippedText(ctx, title, W / 2, H * 0.46, W * 0.86);
  if (subtitle) {
    ctx.fillStyle = theme.muted;
    ctx.font = fontOf('500', S * 0.028);
    drawClippedText(ctx, subtitle, W / 2, H * 0.52, W * 0.8);
  }
  drawDesc(W / 2, H * 0.86, 'center');
  ctx.restore();
}

// ─────────────────────────── 子绘制 ───────────────────────────

/** 标题绘制：超宽自动缩字号（最多两行以内的整体缩放，不换行） */
function drawClippedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxW: number,
): void {
  let size = Number(/([\d.]+)px/.exec(ctx.font)?.[1] ?? 24);
  ctx.fillText(text, x, y);
  // 简单收缩：超宽按比例缩字号重画一次
  const w = ctx.measureText(text).width;
  if (w > maxW && w > 0) {
    size = Math.max(12, size * (maxW / w));
    const weight = /^(.*?)\d+px/.exec(ctx.font)?.[1] ?? '700 ';
    ctx.font = fontOf(weight.trim() || '700', size);
    ctx.fillText(text, x, y);
  }
}

/** 黑胶唱片式封面圆盘（盘面随唱片旋转；高光/阴影固定不转，玻璃罩质感） */
function drawCoverDisc(
  ctx: CanvasRenderingContext2D,
  layout: Layout,
  input: RenderInput,
  t: number,
  theme: Theme,
): void {
  const { coverCx: cx, coverCy: cy, coverR: R } = layout;
  const spin = input.opts.coverSpin ? t * 0.9 : 0; // 唱片转速（rad/s）
  const accent = theme.accent;

  // —— a. 落地软阴影（双层：大范围柔影 + 近距实影，营造悬浮厚度） ——
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.42)';
  ctx.shadowBlur = R * 0.32;
  ctx.shadowOffsetY = R * 0.1;
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fillStyle = '#101114';
  ctx.fill();
  ctx.restore();

  // —— b. 胶盘主体：左上受光的径向渐变 + 边缘亮环（金属厚度感） ——
  const vinyl = ctx.createRadialGradient(cx - R * 0.4, cy - R * 0.45, R * 0.08, cx, cy, R * 1.02);
  vinyl.addColorStop(0, '#33363f');
  vinyl.addColorStop(0.55, '#1a1c22');
  vinyl.addColorStop(1, '#0a0b0e');
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fillStyle = vinyl;
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.lineWidth = Math.max(1, R * 0.008);
  ctx.stroke();

  // —— 唱片细纹（同心圆，弱反射纹理） ——
  ctx.strokeStyle = 'rgba(255,255,255,0.045)';
  ctx.lineWidth = Math.max(1, R * 0.005);
  for (let i = 1; i <= 4; i++) {
    ctx.beginPath();
    ctx.arc(cx, cy, R * (0.72 + i * 0.065), 0, Math.PI * 2);
    ctx.stroke();
  }

  // —— c. 盘面内容（旋转坐标系：封面/首字随唱片转） ——
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(spin);
  ctx.beginPath();
  ctx.arc(0, 0, R * 0.66, 0, Math.PI * 2);
  ctx.clip();
  if (input.coverImage) {
    const d = R * 1.32;
    drawImageCover(ctx, input.coverImage, -d / 2, -d / 2, d, d);
  } else {
    // 无封面：主题渐变盘面 + 标题首字符
    const g = ctx.createLinearGradient(-R, -R, R, R);
    g.addColorStop(0, accent);
    g.addColorStop(1, theme.bg[1]);
    ctx.fillStyle = g;
    ctx.fillRect(-R, -R, R * 2, R * 2);
    const ch = [...input.title.trim()][0] ?? '♪';
    ctx.fillStyle = theme.light ? 'rgba(255,255,255,0.92)' : 'rgba(255,255,255,0.9)';
    ctx.font = fontOf('700', R * 0.62);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(ch, 0, R * 0.04);
  }
  // 封面玻璃感：对角高光（左上亮、右下暗），模拟覆盖在封面上的弧面玻璃
  const glass = ctx.createLinearGradient(-R * 0.66, -R * 0.66, R * 0.66, R * 0.66);
  glass.addColorStop(0, 'rgba(255,255,255,0.30)');
  glass.addColorStop(0.32, 'rgba(255,255,255,0.06)');
  glass.addColorStop(0.62, 'rgba(0,0,0,0)');
  glass.addColorStop(1, 'rgba(0,0,0,0.22)');
  ctx.fillStyle = glass;
  ctx.fillRect(-R, -R, R * 2, R * 2);
  ctx.restore();

  // 封面与胶盘交界的内缘环：外亮内暗两圈细线（凹陷层次）
  ctx.beginPath();
  ctx.arc(cx, cy, R * 0.66, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  ctx.lineWidth = Math.max(1, R * 0.012);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, R * 0.66 + R * 0.012, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255,255,255,0.09)';
  ctx.lineWidth = Math.max(1, R * 0.004);
  ctx.stroke();

  // —— d. 中心金属孔：暗孔 + 双圈金属反光 ——
  ctx.beginPath();
  ctx.arc(cx, cy, R * 0.055, 0, Math.PI * 2);
  ctx.fillStyle = '#08090b';
  ctx.fill();
  const hub = ctx.createLinearGradient(cx - R * 0.06, cy - R * 0.06, cx + R * 0.06, cy + R * 0.06);
  hub.addColorStop(0, 'rgba(255,255,255,0.5)');
  hub.addColorStop(0.5, 'rgba(255,255,255,0.08)');
  hub.addColorStop(1, 'rgba(0,0,0,0.5)');
  ctx.beginPath();
  ctx.arc(cx, cy, R * 0.055, 0, Math.PI * 2);
  ctx.strokeStyle = hub;
  ctx.lineWidth = Math.max(1, R * 0.012);
  ctx.stroke();

  // —— e. 整体顶部反光（固定不随唱片转：像罩在唱片上的玻璃罩受顶光） ——
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.clip();
  const sheen = ctx.createLinearGradient(cx, cy - R, cx, cy + R * 0.25);
  sheen.addColorStop(0, 'rgba(255,255,255,0.13)');
  sheen.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = sheen;
  ctx.fillRect(cx - R, cy - R, R * 2, R * 1.25);
  ctx.restore();
}

/**
 * 可视化纵向几何（bars/mirror/wave 的基线与振幅），drawVisualizer 与 drawLyrics 共用。
 *
 * 竖版（9:16）的画面高度远大于宽度，若仍按 H 百分比定位会把频谱推得离歌词很远：
 * 这里竖版改为「贴底 + 以宽度 S 计量高度」，歌词带相应以唱片为锚（见 drawLyrics），
 * 保证唱片 → 歌词 → 频谱 → 进度条自上而下均匀分布、互不干涉。
 * 横版保持原构图：频谱底缘 0.92H 与胶囊进度条（0.948H）仅留一线间距。
 */
interface VisMetrics {
  /** 条形/声波的底部基线 */
  baseY: number;
  /** 条形柱最大高度 */
  maxH: number;
  /** 镜像频谱中轴 */
  midY: number;
  /** 声波振幅 */
  amp: number;
  /** 可视化顶界（ px）：滚动列表歌词可用带的下边界 */
  top: number;
}

function visMetrics(input: RenderInput, H: number, S: number): VisMetrics {
  const isPortrait = H > S;
  const list = input.opts.lyricMode === 'list' && !!input.lyrics && input.lyrics.length > 0;
  switch (input.opts.visualizer) {
    case 'bars': {
      const baseY = isPortrait ? H - S * 0.12 : H * 0.92;
      const maxH = S * (list ? 0.12 : 0.17);
      return { baseY, maxH, midY: 0, amp: 0, top: baseY - maxH };
    }
    case 'mirror': {
      const midY = isPortrait ? H - S * 0.115 : H * 0.83;
      const maxH = S * 0.085;
      return { baseY: 0, maxH, midY, amp: 0, top: midY - maxH };
    }
    default: {
      // wave
      const baseY = isPortrait ? H - S * (list ? 0.11 : 0.125) : H * (list ? 0.855 : 0.845);
      const amp = S * (list ? 0.045 : 0.055);
      return { baseY, maxH: 0, midY: 0, amp, top: baseY - amp };
    }
  }
}

/** 静音帧（无 analyser 数据）时传给自定义频谱的兜底频段/波形（只读语义，绘制后无人再读） */
const FALLBACK_BANDS = new Uint8Array(64);
const FALLBACK_WAVE = new Uint8Array(2048).fill(128);

/** 音频可视化（bars / mirror / wave / circle 环形 / cviz: 自定义样式） */
function drawVisualizer(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  S: number,
  layout: Layout,
  input: RenderInput,
  bands: Uint8Array | null,
  wave: Uint8Array | null,
  t: number,
  dur: number,
): void {
  const { opts, theme } = input;
  const accent = theme.accent;
  const v = (i: number): number => (bands && i < bands.length ? (bands[i] ?? 0) / 255 : 0);

  // 自定义频谱（AI 生成代码）：绘制成功即返回；包装层返回 false（本会话放弃）或
  // id 已失效（样式被删）时，落到下方内置分支按条形频谱兜底。
  const sel = opts.visualizer;
  if (isCustomVisualizerId(sel) && input.customVisualizer) {
    const drew = input.customVisualizer({
      ctx,
      W,
      H,
      S,
      bands: bands ?? FALLBACK_BANDS,
      wave: wave ?? FALLBACK_WAVE,
      t,
      dur,
      theme,
      layout,
      fx: input.fx ?? NEUTRAL_FX,
    });
    if (drew) return;
  }
  const style: VisualizerId = isCustomVisualizerId(sel) ? 'bars' : sel;

  if (style === 'bars') {
    const m = visMetrics(input, H, S);
    const n = bands?.length ?? 48;
    const zoneW = W * 0.78;
    const x0 = (W - zoneW) / 2;
    const gap = zoneW * 0.24 * (1 / n);
    const bw = (zoneW - gap * (n - 1)) / n;
    const grad = ctx.createLinearGradient(0, m.top, 0, m.baseY);
    grad.addColorStop(0, accent);
    grad.addColorStop(1, theme.light ? 'rgba(13,148,136,0.35)' : 'rgba(255,255,255,0.28)');
    ctx.fillStyle = grad;
    for (let i = 0; i < n; i++) {
      const h = Math.max(bw * 0.5, v(i) * m.maxH);
      roundRectPath(ctx, x0 + i * (bw + gap), m.baseY - h, bw, h, bw * 0.45);
      ctx.fill();
    }
    return;
  }

  if (style === 'mirror') {
    const m = visMetrics(input, H, S);
    const n = bands?.length ?? 48;
    const zoneW = W * 0.8;
    const x0 = (W - zoneW) / 2;
    const gap = zoneW * 0.22 * (1 / n);
    const bw = (zoneW - gap * (n - 1)) / n;
    // 以当前 globalAlpha 为基准（内容层淡入/淡出时随整体缩放）
    const base = ctx.globalAlpha;
    ctx.fillStyle = accent;
    for (let i = 0; i < n; i++) {
      const h = Math.max(bw * 0.4, v(i) * m.maxH);
      ctx.globalAlpha = base * 0.95;
      roundRectPath(ctx, x0 + i * (bw + gap), m.midY - h, bw, h, bw * 0.4);
      ctx.fill();
      ctx.globalAlpha = base * 0.4;
      roundRectPath(ctx, x0 + i * (bw + gap), m.midY + bw * 0.2, bw, h * 0.62, bw * 0.4);
      ctx.fill();
    }
    ctx.globalAlpha = base;
    return;
  }

  if (style === 'circle') {
    // 放射状频谱：环绕封面圆盘，内外两层（外长内短）营造节奏感。
    // 跳过正下方 ±40° 扇区：封面下沿中央让位给歌词带，避免放射线与歌词文字干涉。
    const n = bands?.length ?? 64;
    const innerR = layout.coverR * 1.1;
    const base = ctx.globalAlpha;
    ctx.strokeStyle = accent;
    ctx.lineCap = 'round';
    ctx.lineWidth = S * 0.009;
    const skip = (40 * Math.PI) / 180; // 正下方 = 90°，跳过 50°~130°
    for (let i = 0; i < n; i++) {
      const ang = (i / n) * Math.PI * 2 - Math.PI / 2;
      const down = Math.sin(ang); // >0 表示朝画面下方
      if (down > Math.sin(Math.PI / 2 - skip)) continue; // 底部扇区跳过
      const len = S * 0.012 + v(i) * S * 0.06;
      const cos = Math.cos(ang);
      const sin = Math.sin(ang);
      ctx.globalAlpha = base * 0.95;
      ctx.beginPath();
      ctx.moveTo(layout.coverCx + cos * innerR, layout.coverCy + sin * innerR);
      ctx.lineTo(layout.coverCx + cos * (innerR + len), layout.coverCy + sin * (innerR + len));
      ctx.stroke();
      // 内侧短倒影
      ctx.globalAlpha = base * 0.35;
      ctx.beginPath();
      ctx.moveTo(
        layout.coverCx + cos * (innerR - S * 0.008),
        layout.coverCy + sin * (innerR - S * 0.008),
      );
      ctx.lineTo(
        layout.coverCx + cos * (innerR - S * 0.008 - len * 0.3),
        layout.coverCy + sin * (innerR - S * 0.008 - len * 0.3),
      );
      ctx.stroke();
    }
    ctx.globalAlpha = base;
    return;
  }

  // wave：双层描边营造辉光（避免 canvas shadow 的性能开销）
  const m = visMetrics(input, H, S);
  const n = 96;
  const baseY = m.baseY;
  const amp = m.amp;
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i <= n; i++) {
    const idx = Math.floor(((wave?.length ?? n) - 1) * (i / n));
    const raw = wave ? (wave[idx] ?? 128) : 128;
    const y = baseY + ((raw - 128) / 128) * amp;
    const x = (W / n) * i;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = accent;
  const waveBase = ctx.globalAlpha;
  ctx.globalAlpha = waveBase * 0.3;
  ctx.lineWidth = S * 0.016;
  ctx.stroke();
  ctx.globalAlpha = waveBase;
  ctx.lineWidth = S * 0.005;
  ctx.stroke();
  ctx.restore();
}

/** 歌词：fade 单行淡入 / list 平滑滚动列表 */
function drawLyrics(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  S: number,
  layout: Layout,
  input: RenderInput,
  ta: number,
  dt: number,
): void {
  const { opts, theme, lyrics } = input;
  if (opts.lyricMode === 'none' || !lyrics || lyrics.length === 0) return;
  const idx = findLyricIndex(lyrics, ta);

  if (opts.lyricMode === 'fade') {
    if (idx < 0) return;
    const line = lyrics[idx];
    if (!line) return;
    // 行首 0.35s 淡入上移，行尾 0.35s 淡出
    const inP = clamp01((ta - line.start) / 0.35);
    const remain = line.end - ta;
    const outP = line.end === Infinity ? 0 : clamp01(1 - remain / 0.35);
    const a = easeOut(inP) * (1 - easeOut(outP));
    if (a <= 0.01) return;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = theme.light ? 'rgba(255,255,255,0.7)' : 'rgba(0,0,0,0.5)';
    ctx.shadowBlur = S * 0.02;

    // 前一句 / 后一句（弱化小字，随当前句一起淡入淡出；跟随整体内容层 alpha）
    const layerAlpha = ctx.globalAlpha; // 内容层整体 alpha（开场/结尾动画）
    const contextAlpha = layerAlpha * a;
    // 锚定唱片下缘 + 固定间距：横版约 0.655H，竖版自动跟随唱片（避免中带出现大空隙）；
    // 唱片隐藏时歌词落在画面中下部（横版 0.6H / 竖版 0.52H），中部留给背景 / 流星
    const contextY = layout.disc
      ? layout.coverCy + layout.coverR + S * 0.125
      : H * (H > S ? 0.52 : 0.6);
    if (opts.showPrevLyric && idx > 0) {
      const prev = lyrics[idx - 1];
      if (prev) {
        ctx.globalAlpha = contextAlpha * 0.42;
        ctx.fillStyle = theme.muted;
        ctx.font = fontOf('500', S * 0.028);
        drawClippedText(ctx, prev.text, W / 2, contextY - S * 0.05, W * 0.82);
      }
    }
    if (opts.showNextLyric && idx < lyrics.length - 1) {
      const next = lyrics[idx + 1];
      if (next) {
        ctx.globalAlpha = contextAlpha * 0.42;
        ctx.fillStyle = theme.muted;
        ctx.font = fontOf('500', S * 0.028);
        drawClippedText(ctx, next.text, W / 2, contextY + S * 0.05, W * 0.82);
      }
    }

    ctx.globalAlpha = contextAlpha;
    ctx.fillStyle = theme.fg;
    ctx.font = fontOf('600', S * 0.05);
    const y = contextY + (1 - easeOut(inP)) * S * 0.02;
    drawClippedText(ctx, line.text, W / 2, y, W * 0.88);
    ctx.restore();
    return;
  }

  // —— list 滚动列表 ——
  // 行数可配（上方 opts.lyricAbove 行 / 当前行 / 下方 opts.lyricBelow 行，默认上 1 下 3）。
  // 可用带：环形频谱模式 = 唱片下方到胶囊进度条之间的整块空白（放射线已跳过正下方
  // 扇区，上界只需避开左右两侧放射线的最低端点）；其余模式 = 唱片下缘到可视化顶界
  // （list 模式频谱自动压扁，见 visMetrics）。行高按带高自适应压缩（下限），仍放不下
  // 时距当前行最远的行自动省略。当前行基准取「块在带内居中」，上下留白均衡。
  const isPortrait = H > S;
  // 底部没有可视化元素的样式（环形频谱 / 流星雨）：可用带一直延伸到进度条之上
  const openBottom = opts.visualizer === 'circle' || isSceneVisualizer(opts.visualizer);
  const coverBottom = layout.coverCy + layout.coverR;
  let boundBottom: number;
  let boundTop: number;
  if (openBottom) {
    const progressY = H - S * (isPortrait ? 0.065 : 0.052);
    // 唱片显示：避开左右放射线最低端点（±50°）之下；隐藏：从标题下方开始
    boundTop = layout.disc ? coverBottom + S * 0.035 : S * 0.17;
    boundBottom = progressY - H * 0.02; // 胶囊进度条之上
  } else {
    boundBottom = visMetrics(input, H, S).top - H * 0.012;
    boundTop = layout.disc ? coverBottom + S * 0.03 : S * 0.17;
  }
  // 角色进度条：载体 + 尾迹占用带状区域，歌词可用带需再上移避让
  const actorTop = actorBandTop(input, W, H, S);
  if (actorTop !== null) boundBottom = Math.min(boundBottom, actorTop);
  const n = opts.lyricAbove + 1 + opts.lyricBelow;
  const lineH = Math.max(S * 0.03, Math.min(S * 0.048, (boundBottom - boundTop) / n));
  // —— 句间切换滚动动画：目标行变化时从当前位置缓动滚向新目标（带轻微回弹） ——
  const target = idx < 0 ? 0 : idx;
  if (target !== animTarget) {
    animFrom = listScroll;
    animTarget = target;
    animElapsed = 0;
  }
  if (animElapsed < LYRIC_SCROLL_DUR) {
    animElapsed += dt;
    const p = clamp01(animElapsed / LYRIC_SCROLL_DUR);
    listScroll = animFrom + (animTarget - animFrom) * easeLyricScroll(p);
  } else {
    listScroll = animTarget;
  }
  // 当前行基准：整块在带内居中（上留白 = 下留白），并保证上/下方行各自有位
  let curY = boundTop + opts.lyricAbove * lineH + (boundBottom - boundTop - (n - 1) * lineH) / 2;
  curY = Math.min(curY, boundBottom - opts.lyricBelow * lineH);
  curY = Math.max(curY, boundTop + opts.lyricAbove * lineH);
  curY = Math.min(Math.max(curY, boundTop), boundBottom);
  const listBase = ctx.globalAlpha;
  // 可用带裁剪 + 双重渐隐：行从带边缘/配置窗口边缘平滑滑入滑出。
  // 修复「切换瞬间闪现一行」：此前绘制圈比配置窗口多一行余量，行进入可见区
  // 只靠硬性 y 阈值瞬时出现/消失（回弹过冲时尤其明显），无裁剪无渐变。
  const clipTop = boundTop - lineH * 0.55;
  const clipH = boundBottom - boundTop + lineH * 1.1;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, clipTop, W, clipH);
  ctx.clip();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // 流星雨场景的歌词压在明亮的地平线晚霞上：勾一圈暗色描边才读得清（浅色主题是深色字，不需要）。
  // 用描边而不是 shadowBlur：模糊阴影的耗时随分辨率涨得很快，录制 1080p 时拖帧
  const sceneLyrics = isSceneVisualizer(opts.visualizer) && !theme.light;
  const from = Math.max(0, Math.floor(listScroll) - opts.lyricAbove - 1);
  const to = Math.min(lyrics.length - 1, Math.ceil(listScroll) + opts.lyricBelow + 1);
  for (let i = from; i <= to; i++) {
    const line = lyrics[i];
    if (!line) continue;
    const d = i - listScroll; // 相对当前行的连续行距
    // 行位置锚定连续滚动位置 listScroll（而非整数 idx）：切换动画期间整块
    // 随缓动插值平移，滚到位后各行恰好落在 curY 上/下方的整数行槽位上
    const y = curY + d * lineH;
    if (i !== idx && (y < clipTop - lineH * 0.1 || y > clipTop + clipH + lineH * 0.1)) continue;
    // 带边缘渐隐：贴近可用带边缘的行淡出（配合裁剪 = 滑入滑出，不空降）
    const edgeFade = Math.min(
      clamp01((y - clipTop) / (lineH * 0.95)),
      clamp01((clipTop + clipH - y) / (lineH * 0.95)),
    );
    // 窗口渐隐：超出「上 above / 下 below」配置窗口的行（动画余量扫过的边缘行）渐隐至 0
    const winFade = Math.min(
      clamp01(d + opts.lyricAbove + 0.5),
      clamp01(opts.lyricBelow + 0.5 - d),
    );
    const active = i === idx;
    const dist = Math.min(1, Math.abs(d) / (opts.lyricAbove + opts.lyricBelow + 1));
    ctx.globalAlpha = listBase * (active ? 1 : 0.55 * (1 - dist * 0.7)) * edgeFade * winFade;
    ctx.fillStyle = active ? theme.accent : theme.fg;
    ctx.font = fontOf(active ? '700' : '500', S * (active ? 0.038 : 0.03));
    if (sceneLyrics) {
      // 暗色描边垫在填充之下：背景再亮、主题色再浅都立得住
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(0,0,0,0.5)';
      ctx.lineWidth = S * (active ? 0.0062 : 0.0052);
      ctx.strokeText(line.text, W / 2, y, W * 0.86);
    }
    ctx.fillText(line.text, W / 2, y, W * 0.86);
  }
  ctx.restore();
}

/** 播放进度轨道几何（角色模式与歌词避让共用） */
function progressTrackGeometry(
  W: number,
  H: number,
  S: number,
): { marginX: number; barW: number; y: number; h: number } {
  const isPortrait = H > S;
  const marginX = W * 0.12;
  return {
    marginX,
    barW: W - marginX * 2,
    y: H - S * (isPortrait ? 0.065 : 0.052),
    h: S * 0.006,
  };
}

/** 角色进度条占用的带状上边界；未启用角色效果时返回 null（歌词避让用） */
function actorBandTop(input: RenderInput, W: number, H: number, S: number): number | null {
  const eff = input.opts.progressEffect;
  if (!eff) return null;
  const g = progressTrackGeometry(W, H, S);
  const h = eff.size * S;
  const lift =
    eff.motion === 'fly' || eff.motion === 'float' ? h * 0.6 : eff.motion === 'run' ? h * 0.12 : 0;
  return g.y - h - lift + eff.offsetY * S - H * 0.015;
}

/** 尾迹绘制参数 */
interface ProgressTrailCtx {
  x: number;
  /** 载体中心 y */
  y: number;
  /** 尾迹长度（px） */
  len: number;
  aw: number;
  ah: number;
  angle: number;
  theme: Theme;
  /** 音频内时间（火星闪烁的确定性种子） */
  ta: number;
  /** 当前显示的帧/静态图（残影复用同一帧） */
  frame: CanvasImageSource | null;
  /** 频段能量 0-1（tempoSync 时放大尾迹亮度） */
  energy: number;
  /** 内容层整体 alpha（尾迹必须乘上，不能打穿开场/结尾淡入淡出） */
  baseAlpha: number;
}

/** 确定性伪随机 0-1（禁 Math.random，保证预览/导出逐帧一致） */
function hash01(i: number, seed: number): number {
  const v = Math.sin(i * 127.1 + seed * 311.7) * 43758.5453;
  return v - Math.floor(v);
}

/** 尾迹：光晕 / 火焰 / 粒子 / 残影（全部确定性生成） */
function drawProgressTrail(
  ctx: CanvasRenderingContext2D,
  kind: ProgressTrailId,
  c: ProgressTrailCtx,
): void {
  if (kind === 'glow') {
    ctx.save();
    const grad = ctx.createLinearGradient(c.x - c.len, 0, c.x, 0);
    grad.addColorStop(0, withAlpha(c.theme.accent, 0));
    grad.addColorStop(0.55, withAlpha(c.theme.accent, 0.24));
    grad.addColorStop(1, withAlpha(c.theme.accent, 0.85));
    ctx.strokeStyle = grad;
    ctx.lineWidth = Math.max(2, c.ah * 0.16);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(c.x - c.len, c.y);
    ctx.lineTo(c.x, c.y);
    ctx.stroke();
    // 内芯提亮，避免长光带显得灰
    ctx.strokeStyle = withAlpha('#ffffff', 0.34);
    ctx.lineWidth = Math.max(1, c.ah * 0.045);
    ctx.beginPath();
    ctx.moveTo(c.x - c.len * 0.7, c.y);
    ctx.lineTo(c.x, c.y);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (kind === 'fire' || kind === 'particles') {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const boost = 1 + c.energy * 0.3;

    if (kind === 'fire') {
      // 火焰核心：由细到粗的锥形光带
      const grad = ctx.createLinearGradient(c.x - c.len, 0, c.x, 0);
      grad.addColorStop(0, withAlpha(c.theme.accent, 0));
      grad.addColorStop(1, withAlpha(c.theme.accent, 0.5));
      ctx.strokeStyle = grad;
      ctx.lineWidth = Math.max(2, c.ah * 0.11);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(c.x - c.len, c.y);
      ctx.lineTo(c.x, c.y);
      ctx.stroke();
    }

    const n = kind === 'fire' ? 26 : 14;
    for (let i = 0; i < n; i++) {
      const q = i / (n - 1); // 0=头部，1=尾部
      const seed = hash01(i, Math.floor(c.ta * 14));
      const px = c.x - c.len * q;
      const spread = kind === 'fire' ? c.ah * (0.08 + q * 0.16) : c.ah * (0.22 + q * 0.3);
      const py = c.y + Math.sin(seed * 6.283 + q * 4.2) * spread;
      const r = Math.max(
        1,
        (kind === 'fire' ? c.ah * (0.055 - q * 0.038) : c.ah * (0.03 - q * 0.018)) *
          (0.6 + seed * 0.7),
      );
      const fade = Math.pow(1 - q, kind === 'fire' ? 1.5 : 1.2);
      ctx.globalAlpha = c.baseAlpha * fade * (kind === 'fire' ? 0.9 : 0.6) * boost;
      ctx.fillStyle = i % 5 === 0 ? '#ffffff' : c.theme.accent;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    return;
  }

  // echo：沿轨迹重复淡出的分身；没有图片时退化为光晕
  if (kind === 'echo') {
    ctx.save();
    if (!c.frame) {
      const grad = ctx.createLinearGradient(c.x - c.len, 0, c.x, 0);
      grad.addColorStop(0, withAlpha(c.theme.accent, 0));
      grad.addColorStop(1, withAlpha(c.theme.accent, 0.7));
      ctx.strokeStyle = grad;
      ctx.lineWidth = Math.max(2, c.ah * 0.14);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(c.x - c.len, c.y);
      ctx.lineTo(c.x, c.y);
      ctx.stroke();
      ctx.restore();
      return;
    }
    const steps = [0.14, 0.32, 0.52, 0.74];
    for (const q of steps) {
      const px = c.x - c.len * q;
      const scale = 1 - q * 0.12;
      ctx.save();
      ctx.globalAlpha = c.baseAlpha * (1 - q) * 0.35;
      ctx.translate(px, c.y);
      ctx.rotate(c.angle);
      ctx.drawImage(c.frame, (-c.aw * scale) / 2, (-c.ah * scale) / 2, c.aw * scale, c.ah * scale);
      ctx.restore();
    }
    ctx.restore();
  }
}

/** 角色进度条：轨道 + 尾迹 + 载体 + 时间（进度只随音频推进） */
function drawActorProgress(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  S: number,
  input: RenderInput,
  t: number,
  bands: Uint8Array | null,
): void {
  const { opts, theme, timeline } = input;
  const eff = opts.progressEffect;
  if (!eff) return;
  const custom = input.customActor ?? null;

  const ta = Math.max(0, t - timeline.intro);
  const p = timeline.audio > 0 ? clamp01(ta / timeline.audio) : 0;
  const g = progressTrackGeometry(W, H, S);
  const x = g.marginX + g.barW * p;
  const energy = eff.tempoSync && bands ? (bands[2] ?? 0) / 255 : 0;
  const height = Math.max(S * 0.05, eff.size * S * (1 + energy * 0.08));

  // —— full 模式：AI 代码绘制整条进度条，渲染层不再画轨道/时间/尾迹 ——
  if (custom && input.customActorFull) {
    const anim = input.actorFrames ?? null;
    const img = input.actorImage ?? null;
    const frame: CanvasImageSource | null = anim
      ? (anim.frames[frameIndexAt(anim.delays, anim.duration, ta)] ?? null)
      : (img?.img ?? null);
    const size = height;
    const y = g.y - size / 2;
    const layout: CustomProgressLayout = {
      marginX: g.marginX,
      barW: g.barW,
      trackY: g.y,
      trackH: g.h,
      x,
      y,
      size,
      angle: 0,
    };
    ctx.save();
    const alive = custom({
      ctx,
      W,
      H,
      S,
      p,
      t: ta,
      dur: timeline.audio,
      x,
      y,
      size,
      angle: 0,
      theme,
      img: img?.img ?? null,
      frame,
      layout,
    });
    ctx.restore();
    if (!alive) {
      // 代码失效：画一条基础轨道 + 光点 + 时间，避免整条进度条消失
      ctx.save();
      ctx.fillStyle = 'rgba(128,128,128,0.35)';
      roundRectPath(ctx, g.marginX, g.y, g.barW, g.h, g.h / 2);
      ctx.fill();
      if (p > 0.001) {
        ctx.fillStyle = withAlpha(theme.accent, 0.72);
        roundRectPath(ctx, g.marginX, g.y, Math.max(g.h, g.barW * p), g.h, g.h / 2);
        ctx.fill();
      }
      ctx.translate(x, y);
      drawActorFallback(ctx, theme, size);
      ctx.restore();
    }
    return;
  }

  // —— 轨道 ——
  ctx.save();
  ctx.fillStyle = 'rgba(128,128,128,0.35)';
  roundRectPath(ctx, g.marginX, g.y, g.barW, g.h, g.h / 2);
  ctx.fill();
  if (p > 0.001) {
    ctx.fillStyle = withAlpha(theme.accent, 0.72);
    roundRectPath(ctx, g.marginX, g.y, Math.max(g.h, g.barW * p), g.h, g.h / 2);
    ctx.fill();
  }
  ctx.restore();

  // —— 载体尺寸：contain 进 size 高度、宽度上限 1.9 倍的框 ——
  const anim = input.actorFrames ?? null;
  const img = input.actorImage ?? null;
  const srcW = anim?.width ?? img?.w ?? height;
  const srcH = anim?.height ?? img?.h ?? height;
  const maxW = height * 1.9;
  let aw: number;
  let ah: number;
  const ratio = srcW / Math.max(1, srcH);
  if (ratio > maxW / height) {
    aw = maxW;
    ah = maxW / ratio;
  } else {
    ah = height;
    aw = height * ratio;
  }

  // —— 运动轨迹（bottom = 载体底边）；进度 x 与姿态互不干扰 ——
  let bottom = g.y;
  let angle: number;
  const phase = ta;
  // 旋转速度：按已走过的距离×半径计算（倍数可调），地球等非滚动载体同样随进度自转
  const spinAngle = ((x - g.marginX) / Math.max(1, height / 2)) * eff.spin;
  switch (eff.motion) {
    case 'roll':
      angle = spinAngle;
      break;
    case 'fly':
      bottom = g.y - height * 0.55 + Math.sin(phase * 2.2) * height * 0.07;
      angle = Math.sin(phase * 1.6) * 0.08 + spinAngle;
      break;
    case 'run':
      bottom = g.y - Math.abs(Math.sin(phase * Math.PI * 4.2)) * height * 0.1;
      angle = Math.sin(phase * Math.PI * 4.2) * 0.06 + spinAngle;
      break;
    case 'float':
      bottom = g.y - height * 0.5 + Math.sin(phase * 1.5) * height * 0.1;
      angle = Math.sin(phase * 1.1) * 0.1 + spinAngle;
      break;
    default:
      bottom = g.y;
      angle = spinAngle;
  }

  const cy = bottom - ah / 2 + eff.offsetY * S;
  // 动图按音频时间循环取帧（ta 与进度同源，拖动/导出不会跳帧）
  const frame: CanvasImageSource | null = anim
    ? (anim.frames[frameIndexAt(anim.delays, anim.duration, ta)] ?? null)
    : (img?.img ?? null);
  const trailLen = clamp01(eff.trailLen);
  const trail = Math.min(x - g.marginX, g.barW * 0.45 * trailLen);
  if (eff.trail !== 'none' && trail > S * 0.008) {
    drawProgressTrail(ctx, eff.trail, {
      x,
      y: cy,
      len: trail,
      aw,
      ah,
      angle,
      theme,
      ta,
      frame,
      energy,
      baseAlpha: ctx.globalAlpha,
    });
  }

  // 外围光晕：画在尾迹之上、载体之下
  if (eff.halo > 0) {
    drawActorHalo(ctx, x, cy, Math.max(aw, ah) * 0.55, eff.halo, theme, ctx.globalAlpha);
  }

  // 贴地投影：滚动/奔跑更像踩在轨道上
  if (eff.motion === 'roll' || eff.motion === 'run' || eff.motion === 'glide') {
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.beginPath();
    ctx.ellipse(
      x,
      g.y + g.h,
      Math.max(2, aw * 0.35),
      Math.max(1.5, height * 0.035),
      0,
      0,
      Math.PI * 2,
    );
    ctx.fill();
    ctx.restore();
  }

  if (custom) {
    // 旧版 actor 代码：全局坐标系直接画在 (x, cy)，不叠加渲染层旋转
    const layout: CustomProgressLayout = {
      marginX: g.marginX,
      barW: g.barW,
      trackY: g.y,
      trackH: g.h,
      x,
      y: cy,
      size: height,
      angle,
    };
    ctx.save();
    const alive = custom({
      ctx,
      W,
      H,
      S,
      p,
      t: ta,
      dur: timeline.audio,
      x,
      y: cy,
      size: height,
      angle,
      theme,
      img: img?.img ?? null,
      frame,
      layout,
    });
    ctx.restore();
    if (!alive) {
      ctx.save();
      ctx.translate(x, cy);
      drawActorFallback(ctx, theme, height);
      ctx.restore();
    }
  } else {
    ctx.save();
    ctx.translate(x, cy);
    ctx.rotate(angle);
    if (frame) {
      ctx.drawImage(frame, -aw / 2, -ah / 2, aw, ah);
    } else {
      drawActorFallback(ctx, theme, height);
    }
    ctx.restore();
  }

  // —— 时间标签 ——
  ctx.save();
  ctx.fillStyle = 'rgba(200,200,200,0.85)';
  ctx.font = fontOf('500', S * 0.02);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillText(fmtTime(Math.max(0, ta)), g.marginX, g.y + g.h + S * 0.024);
  ctx.textAlign = 'right';
  ctx.fillText(fmtTime(timeline.audio), g.marginX + g.barW, g.y + g.h + S * 0.024);
  ctx.restore();
}

/**
 * 进度条：角色模式优先（轨道 + 载体 + 尾迹）；
 * 否则 line 细线 / full 胶囊+时间（进度只随音频推进；开场 0%，结尾保持满格）。
 */
function drawProgress(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  S: number,
  input: RenderInput,
  t: number,
  bands: Uint8Array | null,
): void {
  if (input.opts.progressEffect) {
    drawActorProgress(ctx, W, H, S, input, t, bands);
    return;
  }

  const { opts, timeline } = input;
  const accent = input.theme.accent;
  if (opts.progressBar === 'none' || timeline.audio <= 0) return;
  const ta = t - timeline.intro;
  const p = clamp01(ta / timeline.audio);

  if (opts.progressBar === 'line') {
    const y = H - S * 0.014;
    ctx.fillStyle = 'rgba(128,128,128,0.28)';
    ctx.fillRect(0, y, W, S * 0.007);
    ctx.fillStyle = accent;
    ctx.fillRect(0, y, W * p, S * 0.007);
    return;
  }

  // full：胶囊条紧贴可视化的下方（横版仅留一线间距，竖版按宽度计量间距），时间文字放条下方
  const isPortrait = H > S;
  const marginX = W * 0.12;
  const barW = W - marginX * 2;
  const y = H - S * (isPortrait ? 0.065 : 0.052);
  const h = S * 0.012;
  ctx.fillStyle = 'rgba(128,128,128,0.3)';
  roundRectPath(ctx, marginX, y, barW, h, h / 2);
  ctx.fill();
  if (p > 0.001) {
    ctx.fillStyle = accent;
    roundRectPath(ctx, marginX, y, Math.max(h, barW * p), h, h / 2);
    ctx.fill();
    // 播放头
    ctx.beginPath();
    ctx.arc(marginX + barW * p, y + h / 2, h * 0.85, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
  }
  ctx.fillStyle = 'rgba(200,200,200,0.85)';
  ctx.font = fontOf('500', S * 0.02);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillText(fmtTime(Math.max(0, ta)), marginX, y + h + S * 0.024);
  ctx.textAlign = 'right';
  ctx.fillText(fmtTime(timeline.audio), marginX + barW, y + h + S * 0.024);
}

/**
 * 片尾字幕。三种显示方式（opts.endRollMode）：
 *   roll  整块从画面下方滚入；endRollStopCenter 开启且内容不超过一屏时，
 *         滚到「块中心与屏幕正中央对齐」后停住定格到结尾，否则贯穿滚出（原行为）
 *   fade  内容按每屏行数分页，每屏淡入 → 停留 → 淡出
 *   cut   内容分屏直接切换，无动画
 * endFreeze 开启（默认）时最终字幕状态保持显示到视频最后一帧：
 *   滚动停在中央的块、淡入淡出/无动画的最后一屏都不再消失；贯穿滚出无定格意义。
 * 关闭时维持原行为——结尾段结束前约 0.35s 字幕消失。
 * 时间轴已按显示方式预留时长（computeTimeline），节奏参数与其保持一致。
 */
function drawEndRoll(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  S: number,
  input: RenderInput,
  t2: number,
  theme: Theme,
): void {
  const { opts } = input;
  const lines = opts.endRollText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return;
  const lineH = S * 0.045;
  const regionTop = H * 0.15;
  const regionBottom = H * 0.88;
  const perScreen = Math.max(1, Math.floor((regionBottom - regionTop) / lineH));

  const rollStart = 0.45;
  const rollEnd = Math.max(rollStart + 1, input.timeline.outro - 0.35);
  const span = rollEnd - rollStart;
  // 结束定格：开启时字幕的最终状态（停在中央 / 最后一屏）保持显示到视频最后一帧；
  // 关闭时维持原行为——结尾段结束前约 0.35s 字幕消失（滚出/淡出后以空白收尾）。
  const freeze = opts.endFreeze;
  if (t2 < rollStart) return;
  if (!freeze && t2 > rollEnd + 0.2) return;

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  /** 画一行（首行加粗放大，作为字幕标题） */
  const drawLine = (text: string, y: number, i: number, alpha: number): void => {
    if (y < -lineH || y > H + lineH) return;
    ctx.globalAlpha = clamp01(alpha);
    ctx.fillStyle = theme.fg;
    ctx.font = fontOf(i === 0 ? '700' : '400', S * (i === 0 ? 0.038 : 0.03));
    ctx.fillText(text, W / 2, y, W * 0.84);
  };

  if (opts.endRollMode === 'roll') {
    const contentH = lines.length * lineH;
    const stopCenter = opts.endRollStopCenter && contentH <= regionBottom - regionTop;
    if (stopCenter) {
      // 滚到「块中心 = 屏幕正中央」后停住定格；ease-out 收尾更从容
      const startCY = H + contentH / 2;
      const cy = startCY + (H / 2 - startCY) * easeOut(clamp01((t2 - rollStart) / span));
      lines.forEach((line, i) => drawLine(line, cy - contentH / 2 + i * lineH + lineH / 2, i, 1));
    } else {
      // 贯穿滚动：从画面底部之外匀速滚入、顶部之外滚出（y 随时间递减）
      const dist = H + contentH;
      const yOff = H - ((t2 - rollStart) * dist) / span;
      lines.forEach((line, i) => {
        const y = yOff + i * lineH + lineH / 2;
        // 底部入口区渐入（进入画面后保持完全不透明）
        const fadeIn = clamp01((H - y) / (H * 0.15));
        drawLine(line, y, i, fadeIn);
      });
    }
    ctx.restore();
    return;
  }

  // —— fade / cut：分屏显示 ——
  const pages = Math.max(1, Math.ceil(lines.length / perScreen));
  const pageDur = span / pages;
  const pageIdx = Math.min(pages - 1, Math.floor((t2 - rollStart) / pageDur));
  const pp = (t2 - rollStart - pageIdx * pageDur) / pageDur;
  const pageLines = lines.slice(pageIdx * perScreen, (pageIdx + 1) * perScreen);
  // 屏号角标（多屏时提示进度，如 2/3）
  const pageBadge = pages > 1 ? `${pageIdx + 1} / ${pages}` : '';

  let alpha = 1;
  if (opts.endRollMode === 'fade') {
    // 每屏前后 18% 时长淡入淡出；定格开启时最后一屏淡入后保持，不再淡出
    const lastPage = pageIdx >= pages - 1;
    const fadeOut = lastPage && freeze ? 1 : clamp01((1 - pp) / 0.18);
    alpha = Math.min(easeOut(clamp01(pp / 0.18)), fadeOut);
  }
  const contentH = pageLines.length * lineH;
  const startY = (regionTop + regionBottom) / 2 - contentH / 2 + lineH / 2;
  pageLines.forEach((line, i) => drawLine(line, startY + i * lineH, i, alpha));
  if (pageBadge) {
    ctx.globalAlpha = alpha * 0.5;
    ctx.fillStyle = theme.muted;
    ctx.font = fontOf('400', S * 0.022);
    ctx.fillText(pageBadge, W / 2, regionBottom + lineH * 0.8);
  }
  ctx.restore();
}
