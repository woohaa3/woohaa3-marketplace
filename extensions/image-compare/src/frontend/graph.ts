/**
 * 对比节点的图结构读取：纯函数，不依赖宿主，便于单测。
 *
 * 对比节点是一个 `image` 节点，`nodeData.imageCompare` 是它的身份标记。输入就是连到它上面的
 * 两条边：边的顺序（画布文档里的先后，也就是连线的先后）决定谁是 A、谁是 B；
 * 若在设置中开启 `options.swap`，则交换 A / B。
 */
import type { ImageDimensions, ResizeStrategy } from "./compare.js";

export const COMPARE_MARKER = "imageCompare";

export type CompareNodeOptions = {
  threshold?: number;
  swap?: boolean;
  resizeStrategy?: ResizeStrategy;
};

export type CompareNodeSummary = {
  width: number;
  height: number;
  threshold: number;
  changedRatio: number;
  changedPixels: number;
  totalPixels: number;
  maxDiff: number;
  meanDiff: number;
  regionCount: number;
  resized?: boolean;
  aSize?: ImageDimensions;
  bSize?: ImageDimensions;
};

export type CompareNodeError = {
  code: "size-mismatch" | "load-failed" | "other";
  message: string;
  aSize?: ImageDimensions;
  bSize?: ImageDimensions;
};

export type CompareNodeState = {
  schemaVersion: 1;
  /** 最近一次对比的结论全文；留在 nodeData 里便于复制和被下游读取。 */
  conclusion?: string;
  /** 持久化比对选项。 */
  options?: CompareNodeOptions;
  /** 最近一次成功比对的紧凑摘要，供画布浮层展示。 */
  summary?: CompareNodeSummary;
  /** 最近一次失败原因；通过 UI 呈现，不再生成假图片污染资产。 */
  error?: CompareNodeError | null;
};

type LooseRecord = Record<string, unknown>;

/** 宿主 `ServerCanvas` 的结构子集；字段都放宽成 unknown，宿主的真实类型可直接赋值。 */
export type CanvasLike = {
  document: {
    nodes: ReadonlyArray<{ id: string; type: string; position?: { x: number; y: number }; width?: number; height?: number }>;
    edges: ReadonlyArray<{ source: string; target: string }>;
  };
  nodeData: Readonly<Record<string, LooseRecord | undefined>>;
  assets: ReadonlyArray<{ id: string; mediaKind: string; title?: string }>;
};

export type CompareSource = { nodeId: string; title: string; assetId: string };

export type InputResolution =
  | { ok: true; sources: [CompareSource, CompareSource] }
  | { ok: false; reason: string; connectedCount: number };

function readDimensions(raw: unknown): ImageDimensions | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as LooseRecord;
  if (typeof r.width === "number" && typeof r.height === "number" && Number.isFinite(r.width) && Number.isFinite(r.height)) {
    return { width: r.width, height: r.height };
  }
  return undefined;
}

function readOptions(raw: unknown): CompareNodeOptions | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as LooseRecord;
  const out: CompareNodeOptions = {};
  if (typeof r.threshold === "number" && Number.isFinite(r.threshold) && r.threshold >= 0 && r.threshold <= 255) {
    out.threshold = Math.round(r.threshold);
  }
  if (typeof r.swap === "boolean") out.swap = r.swap;
  if (r.resizeStrategy === "none" || r.resizeStrategy === "match-a" || r.resizeStrategy === "match-b") {
    out.resizeStrategy = r.resizeStrategy;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readSummary(raw: unknown): CompareNodeSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as LooseRecord;
  if (
    typeof r.width !== "number" ||
    typeof r.height !== "number" ||
    typeof r.threshold !== "number" ||
    typeof r.changedRatio !== "number" ||
    typeof r.changedPixels !== "number" ||
    typeof r.totalPixels !== "number" ||
    typeof r.maxDiff !== "number" ||
    typeof r.meanDiff !== "number" ||
    typeof r.regionCount !== "number"
  ) {
    return undefined;
  }
  const aSize = readDimensions(r.aSize);
  const bSize = readDimensions(r.bSize);
  return {
    width: r.width,
    height: r.height,
    threshold: r.threshold,
    changedRatio: r.changedRatio,
    changedPixels: r.changedPixels,
    totalPixels: r.totalPixels,
    maxDiff: r.maxDiff,
    meanDiff: r.meanDiff,
    regionCount: r.regionCount,
    ...(typeof r.resized === "boolean" ? { resized: r.resized } : {}),
    ...(aSize ? { aSize } : {}),
    ...(bSize ? { bSize } : {})
  };
}

function readError(raw: unknown): CompareNodeError | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as LooseRecord;
  if (typeof r.message !== "string" || !r.message.trim()) return undefined;
  const code = r.code === "size-mismatch" || r.code === "load-failed" || r.code === "other" ? r.code : "other";
  const aSize = readDimensions(r.aSize);
  const bSize = readDimensions(r.bSize);
  return {
    code,
    message: r.message,
    ...(aSize ? { aSize } : {}),
    ...(bSize ? { bSize } : {})
  };
}

export function readCompareState(data: LooseRecord | undefined): CompareNodeState | null {
  const raw = data?.[COMPARE_MARKER];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const state = raw as LooseRecord;
  if (state.schemaVersion !== 1) return null;
  const options = readOptions(state.options);
  const summary = readSummary(state.summary);
  const error = readError(state.error);
  return {
    schemaVersion: 1,
    ...(typeof state.conclusion === "string" ? { conclusion: state.conclusion } : {}),
    ...(options ? { options } : {}),
    ...(summary ? { summary } : {}),
    ...(error ? { error } : {})
  };
}

export function isCompareNode(canvas: CanvasLike, nodeId: string): boolean {
  const node = canvas.document.nodes.find((n) => n.id === nodeId);
  return node?.type === "image" && readCompareState(canvas.nodeData[nodeId]) !== null;
}

function titleOf(canvas: CanvasLike, nodeId: string, assetTitle: string | undefined): string {
  const title = canvas.nodeData[nodeId]?.title;
  if (typeof title === "string" && title.trim()) return title.trim();
  return assetTitle?.trim() || nodeId;
}

/** 找出连到对比节点上的两张图片。数量不对、或有输入还没有产物时给出可读的原因。 */
export function resolveInputs(
  canvas: CanvasLike,
  nodeId: string,
  overrides?: { swap?: boolean }
): InputResolution {
  const incoming: string[] = [];
  for (const edge of canvas.document.edges) {
    if (edge.target !== nodeId || edge.source === nodeId || incoming.includes(edge.source)) continue;
    const source = canvas.document.nodes.find((n) => n.id === edge.source);
    // 其它类型的节点不算输入。
    if (source?.type === "image") incoming.push(source.id);
  }
  if (incoming.length < 2) {
    return { ok: false, reason: `需要连入两张图片（现在 ${incoming.length} 张）`, connectedCount: incoming.length };
  }
  if (incoming.length > 2) {
    return { ok: false, reason: `只能连入两张图片（现在 ${incoming.length} 张）`, connectedCount: incoming.length };
  }

  const sources: CompareSource[] = [];
  for (const id of incoming) {
    const assetId = canvas.nodeData[id]?.outputAssetId;
    const asset = typeof assetId === "string" ? canvas.assets.find((a) => a.id === assetId) : undefined;
    if (!asset || asset.mediaKind !== "image") {
      return { ok: false, reason: `「${titleOf(canvas, id, undefined)}」还没有图片产物`, connectedCount: incoming.length };
    }
    sources.push({ nodeId: id, title: titleOf(canvas, id, asset.title), assetId: asset.id });
  }
  const swap = overrides?.swap ?? readCompareState(canvas.nodeData[nodeId])?.options?.swap === true;
  return {
    ok: true,
    sources: swap ? [sources[1]!, sources[0]!] : [sources[0]!, sources[1]!]
  };
}
