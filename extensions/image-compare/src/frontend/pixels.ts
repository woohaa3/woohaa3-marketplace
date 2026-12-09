/** 浏览器侧的像素读写：URL → RGBA、缩放对齐、RGBA → PNG / Canvas 绘制。纯比对逻辑在 compare.ts，这里只碰 DOM。 */
import type { RgbaImage } from "./compare.js";

/** 浏览器画布的保守上限：单边 16384、总面积约 1 亿像素（再大 Safari/移动端会静默失败）。 */
export const MAX_CANVAS_EDGE = 16384;
export const MAX_CANVAS_AREA = 100_000_000;

export function fitsCanvas(width: number, height: number): boolean {
  return width <= MAX_CANVAS_EDGE && height <= MAX_CANVAS_EDGE && width * height <= MAX_CANVAS_AREA;
}

/**
 * 拉取并解码成 RGBA。关闭色彩空间转换：比对的是文件里的原始数值，
 * 不让浏览器按各图嵌入的 ICC 做不一致的转换。
 */
export async function decodeImage(url: string, signal?: AbortSignal): Promise<RgbaImage> {
  const response = await fetch(url, { credentials: "same-origin", ...(signal ? { signal } : {}) });
  if (!response.ok) throw new Error(`图片读取失败（HTTP ${response.status}）`);
  const bitmap = await createImageBitmap(await response.blob(), {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none"
  });
  try {
    if (!fitsCanvas(bitmap.width, bitmap.height)) throw new Error(`图片过大（${bitmap.width}×${bitmap.height}），超出浏览器画布上限`);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("无法创建画布上下文");
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    return { width: bitmap.width, height: bitmap.height, data };
  } finally {
    bitmap.close();
  }
}

/** 将 RGBA 像素按高质量插值缩放到目标尺寸（仅在用户显式选择缩放对齐时调用）。 */
export function resizeImage(image: RgbaImage, targetWidth: number, targetHeight: number): RgbaImage {
  if (image.width === targetWidth && image.height === targetHeight) return image;
  if (!fitsCanvas(targetWidth, targetHeight)) {
    throw new Error(`目标尺寸过大（${targetWidth}×${targetHeight}），超出浏览器画布上限`);
  }
  const source = new OffscreenCanvas(image.width, image.height);
  const sctx = source.getContext("2d");
  if (!sctx) throw new Error("无法创建画布上下文");
  const srcPixels = new Uint8ClampedArray(image.data.length);
  srcPixels.set(image.data);
  sctx.putImageData(new ImageData(srcPixels, image.width, image.height), 0, 0);

  const dest = new OffscreenCanvas(targetWidth, targetHeight);
  const dctx = dest.getContext("2d", { willReadFrequently: true });
  if (!dctx) throw new Error("无法创建画布上下文");
  dctx.imageSmoothingEnabled = true;
  dctx.imageSmoothingQuality = "high";
  dctx.drawImage(source, 0, 0, targetWidth, targetHeight);
  const { data } = dctx.getImageData(0, 0, targetWidth, targetHeight);
  return { width: targetWidth, height: targetHeight, data };
}

/** 把 RGBA 绘制到可见 `<canvas>`，供对比弹窗实时预览。 */
export function drawRgbaToCanvas(canvas: HTMLCanvasElement, image: RgbaImage): void {
  if (canvas.width !== image.width) canvas.width = image.width;
  if (canvas.height !== image.height) canvas.height = image.height;
  const context = canvas.getContext("2d");
  if (!context) return;
  const pixels = new Uint8ClampedArray(image.data.length);
  pixels.set(image.data);
  context.putImageData(new ImageData(pixels, image.width, image.height), 0, 0);
}

export async function encodePng(image: RgbaImage): Promise<Blob> {
  if (!fitsCanvas(image.width, image.height)) throw new Error(`对比图过大（${image.width}×${image.height}）`);
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建画布上下文");
  const pixels = new Uint8ClampedArray(image.data.length);
  pixels.set(image.data);
  context.putImageData(new ImageData(pixels, image.width, image.height), 0, 0);
  return canvas.convertToBlob({ type: "image/png" });
}
