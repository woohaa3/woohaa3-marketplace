/**
 * 差异图合成：以 B 为底压暗，超过阈值的像素涂红，差异区域加黄色包围框。保持原分辨率。
 * 纯函数，不依赖 DOM。
 *
 * 只出这一格：A、B 本来就以节点的形式连在画布上，不在结果里重复。图上不画文字，
 * 结论与交互核对交给对比视图与 nodeData。
 */
import type { CompareResult, RgbaImage } from "./compare.js";

export type RenderComparisonOptions = {
  /** 是否绘制差异区域黄色包围框，默认 true。 */
  showBoxes?: boolean;
  /** 高亮展示的区域序号（0-based），用于弹窗中选中区域定位。 */
  highlightRegionIndex?: number | null;
};

export function renderComparison(
  b: RgbaImage,
  result: CompareResult,
  options: RenderComparisonOptions = {}
): RgbaImage {
  const { width, height } = b;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    if (result.mask[i] === 1) {
      out[p] = 235;
      out[p + 1] = 40;
      out[p + 2] = 40;
    } else {
      out[p] = b.data[p]! * 0.3;
      out[p + 1] = b.data[p + 1]! * 0.3;
      out[p + 2] = b.data[p + 2]! * 0.3;
    }
    out[p + 3] = 255;
  }

  const showBoxes = options.showBoxes ?? true;
  const highlight = options.highlightRegionIndex ?? null;
  if (showBoxes || highlight !== null) {
    const line = Math.max(2, Math.round(Math.min(width, height) / 400));
    result.report.regions.forEach((region, index) => {
      const isHighlighted = highlight === index;
      if (!showBoxes && !isHighlighted) return;
      const stroke = isHighlighted ? Math.max(3, line * 2) : line;
      const color: [number, number, number] = isHighlighted ? [56, 224, 196] : [255, 214, 0];
      // 框向外扩 stroke 像素，避免盖住差异本身。
      strokeRect(out, width, height, region.x0 - stroke, region.y0 - stroke, region.x1 + stroke, region.y1 + stroke, stroke, color);
    });
  }
  return { width, height, data: out };
}

function strokeRect(
  out: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  line: number,
  color: [number, number, number]
): void {
  const [r, g, b] = color;
  const put = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const p = (y * width + x) * 4;
    out[p] = r;
    out[p + 1] = g;
    out[p + 2] = b;
    out[p + 3] = 255;
  };
  for (let t = 0; t < line; t++) {
    for (let x = x0; x < x1; x++) {
      put(x, y0 + t);
      put(x, y1 - 1 - t);
    }
    for (let y = y0; y < y1; y++) {
      put(x0 + t, y);
      put(x1 - 1 - t, y);
    }
  }
}
