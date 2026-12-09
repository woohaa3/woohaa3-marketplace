import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  CheckIcon,
  CopyIcon,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  SegmentedControl,
  SwapColorsIcon,
  Switch,
  WarningIcon,
  objectPayload,
  type CanvasScopeService,
  type CanvasStoreFacade,
  type DialogDefinition,
  type DialogRendererProps,
  type MediaRemoteService
} from "@woohaa3/frontend/extension-api";
import {
  DEFAULT_THRESHOLD,
  analyzeDiffMap,
  computeDiffMap,
  describeReport,
  formatRatio,
  isSameAspectRatio,
  resolveTargetSize,
  type CompareResult,
  type ResizeMeta,
  type ResizeStrategy,
  type RgbaImage
} from "./compare.js";
import { readCompareState, resolveInputs, type CompareNodeOptions, type CompareSource } from "./graph.js";
import { decodeImage, drawRgbaToCanvas, resizeImage } from "./pixels.js";
import { renderComparison } from "./render.js";

export const COMPARE_DIALOG_ID = "image-compare.viewer";

export type CompareDialogPayload = {
  nodeId: string;
  initialMode?: "diff" | "swipe" | "side";
  writable?: boolean;
};

export const compareDialogDefinition: DialogDefinition = {
  singleton: true,
  dismissible: true,
  variant: "standard",
  size: "lg",
  validatePayload: objectPayload<CompareDialogPayload>("image-compare.viewer", (raw) => {
    if (typeof raw.nodeId !== "string" || !raw.nodeId.trim()) {
      return null;
    }
    const mode = raw.initialMode === "diff" || raw.initialMode === "swipe" || raw.initialMode === "side"
      ? raw.initialMode
      : undefined;
    return {
      nodeId: raw.nodeId,
      ...(mode ? { initialMode: mode } : {}),
      ...(typeof raw.writable === "boolean" ? { writable: raw.writable } : {})
    };
  })
};

export type CompareDialogDeps = {
  canvasState: CanvasStoreFacade;
  canvasScope: CanvasScopeService;
  mediaRemote: MediaRemoteService;
  saveResult: (input: {
    nodeId: string;
    sources: readonly [CompareSource, CompareSource];
    alignedB: RgbaImage;
    result: CompareResult;
    options: CompareNodeOptions;
    aOrigSize: { width: number; height: number };
    bOrigSize: { width: number; height: number };
  }) => Promise<void>;
};

type ViewMode = "diff" | "swipe" | "side";

type LoadedImages = {
  a: RgbaImage;
  b: RgbaImage;
  urlA: string;
  urlB: string;
  sources: [CompareSource, CompareSource];
};

export function createCompareDialogRenderer(deps: CompareDialogDeps) {
  return function CompareDialogRenderer({ instance, requestClose }: DialogRendererProps) {
    const payload = instance.payload as CompareDialogPayload;
    return <CompareDialogView deps={deps} payload={payload} instanceId={instance.instanceId} onClose={requestClose} />;
  };
}

function CompareDialogView({
  deps,
  payload,
  instanceId,
  onClose
}: {
  deps: CompareDialogDeps;
  payload: CompareDialogPayload;
  instanceId: string;
  onClose: () => void;
}) {
  const initialCanvas = deps.canvasState.getWorkingCanvas();
  const initialState = initialCanvas ? readCompareState(initialCanvas.nodeData[payload.nodeId]) : null;

  const [mode, setMode] = useState<ViewMode>(payload.initialMode ?? "diff");
  const [threshold, setThreshold] = useState<number>(initialState?.options?.threshold ?? DEFAULT_THRESHOLD);
  const [swap, setSwap] = useState<boolean>(initialState?.options?.swap ?? false);
  const [resizeStrategy, setResizeStrategy] = useState<ResizeStrategy>(initialState?.options?.resizeStrategy ?? "none");
  const [showBoxes, setShowBoxes] = useState<boolean>(true);
  const [highlightRegion, setHighlightRegion] = useState<number | null>(null);
  const [swipeRatio, setSwipeRatio] = useState<number>(0.5);

  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<LoadedImages | null>(null);

  const [saving, setSaving] = useState<boolean>(false);
  const [status, setStatus] = useState<{ text: string; isError?: boolean } | null>(null);
  const [copied, setCopied] = useState<boolean>(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const swipeRef = useRef<HTMLDivElement | null>(null);

  // 加载原始图片（只在 nodeId 或 swap 变化时重读）
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    setStatus(null);
    const canvas = deps.canvasState.getWorkingCanvas();
    const canvasId = deps.canvasScope.canvasId();
    if (!canvas) {
      setLoading(false);
      setLoadError("画布尚未就绪");
      return;
    }
    const inputs = resolveInputs(canvas, payload.nodeId, { swap });
    if (!inputs.ok) {
      setLoading(false);
      setLoaded(null);
      setLoadError(inputs.reason);
      return;
    }
    const assets = inputs.sources.map((s) => canvas.assets.find((a) => a.id === s.assetId));
    const urlA = assets[0] ? deps.mediaRemote.resolveCanonicalUrl(assets[0], canvasId) : null;
    const urlB = assets[1] ? deps.mediaRemote.resolveCanonicalUrl(assets[1], canvasId) : null;
    if (!urlA || !urlB) {
      setLoading(false);
      setLoaded(null);
      setLoadError("图片地址不可用（资产缺失或不受信任）");
      return;
    }

    Promise.all([decodeImage(urlA, controller.signal), decodeImage(urlB, controller.signal)])
      .then(([a, b]) => {
        if (controller.signal.aborted) return;
        setLoaded({ a, b, urlA, urlB, sources: inputs.sources });
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoaded(null);
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      });

    return () => controller.abort();
  }, [deps, payload.nodeId, swap]);

  const sizeMismatch = loaded ? loaded.a.width !== loaded.b.width || loaded.a.height !== loaded.b.height : false;
  const sameAspect = loaded ? isSameAspectRatio(loaded.a, loaded.b) : false;

  // 按策略对齐并预计算差分图（仅在图片或策略改变时重算）
  const aligned = useMemo(() => {
    if (!loaded) return null;
    const target = resolveTargetSize(loaded.a, loaded.b, resizeStrategy);
    if (!target) return null;
    try {
      const alignedA = loaded.a.width === target.width && loaded.a.height === target.height
        ? loaded.a
        : resizeImage(loaded.a, target.width, target.height);
      const alignedB = loaded.b.width === target.width && loaded.b.height === target.height
        ? loaded.b
        : resizeImage(loaded.b, target.width, target.height);
      const resized: ResizeMeta | undefined = sizeMismatch && resizeStrategy !== "none"
        ? {
            fromA: { width: loaded.a.width, height: loaded.a.height },
            fromB: { width: loaded.b.width, height: loaded.b.height },
            target,
            strategy: resizeStrategy
          }
        : undefined;
      const diffMap = computeDiffMap(alignedA, alignedB, resized);
      return { alignedA, alignedB, diffMap, error: null as string | null };
    } catch (error) {
      return { alignedA: null, alignedB: null, diffMap: null, error: error instanceof Error ? error.message : String(error) };
    }
  }, [loaded, resizeStrategy, sizeMismatch]);

  // 根据阈值实时分析差分图
  const compareResult = useMemo(() => {
    if (!aligned?.diffMap) return null;
    return analyzeDiffMap(aligned.diffMap, { threshold });
  }, [aligned, threshold]);

  // 绘制差异画布
  useEffect(() => {
    if (mode !== "diff" || !canvasRef.current || !aligned?.alignedB || !compareResult) return;
    const picture = renderComparison(aligned.alignedB, compareResult, {
      showBoxes,
      highlightRegionIndex: highlightRegion
    });
    drawRgbaToCanvas(canvasRef.current, picture);
  }, [mode, aligned, compareResult, showBoxes, highlightRegion]);

  // 清除越界的区域高亮
  useEffect(() => {
    if (highlightRegion !== null && (!compareResult || highlightRegion >= compareResult.report.regions.length)) {
      setHighlightRegion(null);
    }
  }, [compareResult, highlightRegion]);

  const conclusionText = useMemo(() => {
    if (!loaded || !compareResult) return "";
    return describeReport(compareResult.report, { a: loaded.sources[0].title, b: loaded.sources[1].title });
  }, [loaded, compareResult]);

  const handleCopy = async () => {
    if (!conclusionText) return;
    try {
      await navigator.clipboard.writeText(conclusionText);
      setCopied(true);
      setStatus({ text: "结论已复制到剪贴板" });
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setStatus({ text: "剪贴板不可用", isError: true });
    }
  };

  const handleSave = async () => {
    if (!loaded || !aligned?.alignedB || !compareResult || saving) return;
    setSaving(true);
    setStatus(null);
    try {
      await deps.saveResult({
        nodeId: payload.nodeId,
        sources: loaded.sources,
        alignedB: aligned.alignedB,
        result: compareResult,
        options: { threshold, swap, resizeStrategy },
        aOrigSize: { width: loaded.a.width, height: loaded.a.height },
        bOrigSize: { width: loaded.b.width, height: loaded.b.height }
      });
      setStatus({ text: "差异图已写回节点" });
    } catch (error) {
      setStatus({ text: error instanceof Error ? error.message : String(error), isError: true });
    } finally {
      setSaving(false);
    }
  };

  const updateSwipeFromEvent = (clientX: number) => {
    const rect = swipeRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const next = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    setSwipeRatio(next);
  };

  const titleId = `ic-dialog-title-${instanceId}`;
  const writable = payload.writable !== false;
  const report = compareResult?.report ?? null;

  return (
    <Dialog.Content className="ic-dialog" size="lg" variant="standard" labelledBy={titleId} instanceId={instanceId} busy={saving}>
      <DialogHeader onClose={onClose}>
        <DialogTitle id={titleId}>
          {loaded ? `图片对比 · A「${loaded.sources[0].title}」vs B「${loaded.sources[1].title}」` : "图片对比"}
        </DialogTitle>
      </DialogHeader>

      <DialogBody className="ic-dialog__body">
        <div className="ic-dialog__toolbar">
          <SegmentedControl
            label="对比模式"
            value={mode}
            onValueChange={(value) => setMode(value as ViewMode)}
            options={[
              { value: "diff", label: "差异" },
              { value: "swipe", label: "卷帘" },
              { value: "side", label: "并排" }
            ]}
          />

          <div className="ic-dialog__controls">
            {mode === "diff" && (
              <>
                <label className="ic-dialog__threshold">
                  <span>阈值</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={threshold}
                    onChange={(event) => setThreshold(Number(event.target.value))}
                  />
                  <span className="ic-dialog__threshold-num">{threshold}</span>
                </label>
                <label className="ic-dialog__switch">
                  <Switch checked={showBoxes} onCheckedChange={setShowBoxes} aria-label="显示区域框" />
                  <span>区域框</span>
                </label>
              </>
            )}
            <Button size="sm" onClick={() => setSwap((prev) => !prev)}>
              <SwapColorsIcon size={14} />
              交换 A/B
            </Button>
          </div>
        </div>

        {loaded && sizeMismatch && (
          <div className="ic-dialog__mismatch-bar">
            <div className="ic-dialog__mismatch-info">
              <WarningIcon size={15} />
              <span>
                尺寸不同：A {loaded.a.width}×{loaded.a.height} · B {loaded.b.width}×{loaded.b.height}
              </span>
              {sameAspect && <span className="ic-dialog__badge">同比例</span>}
            </div>
            <SegmentedControl
              label="尺寸对齐策略"
              value={resizeStrategy}
              onValueChange={(value) => setResizeStrategy(value as ResizeStrategy)}
              options={[
                { value: "none", label: "不缩放" },
                { value: "match-a", label: `对齐 A (${loaded.a.width}×${loaded.a.height})` },
                { value: "match-b", label: `对齐 B (${loaded.b.width}×${loaded.b.height})` }
              ]}
            />
          </div>
        )}

        <div className="ic-dialog__workspace">
          <div className="ic-stage">
            {loading && <div className="ic-stage__state">正在加载图片…</div>}
            {!loading && loadError && (
              <div className="ic-stage__state">
                <WarningIcon size={24} />
                <div>{loadError}</div>
              </div>
            )}
            {!loading && !loadError && loaded && mode === "diff" && (
              aligned?.error ? (
                <div className="ic-stage__state">
                  <WarningIcon size={24} />
                  <div>{aligned.error}</div>
                </div>
              ) : !compareResult ? (
                <div className="ic-stage__state">
                  <WarningIcon size={24} />
                  <div>两张图尺寸不一致，逐像素差异需要相同尺寸</div>
                  <div className="ic-stage__state-sub">
                    A {loaded.a.width}×{loaded.a.height} · B {loaded.b.width}×{loaded.b.height}
                    {sameAspect ? "（宽高比相同）" : "（宽高比不同）"}
                  </div>
                  <div className="ic-stage__state-actions">
                    <Button size="sm" tone="primary" onClick={() => setResizeStrategy("match-a")}>
                      对齐到 A ({loaded.a.width}×{loaded.a.height})
                    </Button>
                    <Button size="sm" onClick={() => setResizeStrategy("match-b")}>
                      对齐到 B ({loaded.b.width}×{loaded.b.height})
                    </Button>
                    <Button size="sm" onClick={() => setMode("swipe")}>
                      先用卷帘对比
                    </Button>
                  </div>
                </div>
              ) : (
                <canvas ref={canvasRef} className="ic-stage__canvas" />
              )
            )}

            {!loading && !loadError && loaded && mode === "swipe" && (
              <div
                ref={swipeRef}
                className="ic-swipe"
                onPointerDown={(event) => {
                  event.currentTarget.setPointerCapture(event.pointerId);
                  updateSwipeFromEvent(event.clientX);
                }}
                onPointerMove={(event) => {
                  if (event.buttons === 0) return;
                  updateSwipeFromEvent(event.clientX);
                }}
              >
                <img className="ic-swipe__base" src={loaded.urlB} alt="B" draggable={false} />
                <img
                  className="ic-swipe__top"
                  src={loaded.urlA}
                  alt="A"
                  draggable={false}
                  style={{ clipPath: `inset(0 ${((1 - swipeRatio) * 100).toFixed(2)}% 0 0)` }}
                />
                <div className="ic-swipe__divider" style={{ left: `${(swipeRatio * 100).toFixed(2)}%` }}>
                  <div className="ic-swipe__handle">
                    <SwapColorsIcon size={14} />
                  </div>
                </div>
                <span className="ic-swipe__pill ic-swipe__pill--a">
                  A · {loaded.a.width}×{loaded.a.height}
                </span>
                <span className="ic-swipe__pill ic-swipe__pill--b">
                  B · {loaded.b.width}×{loaded.b.height}
                </span>
              </div>
            )}

            {!loading && !loadError && loaded && mode === "side" && (
              <div className="ic-side-by-side">
                <div className="ic-side-by-side__pane">
                  <div className="ic-side-by-side__label">
                    <span>A · {loaded.sources[0].title}</span>
                    <span>{loaded.a.width}×{loaded.a.height}</span>
                  </div>
                  <div className="ic-side-by-side__frame">
                    <img src={loaded.urlA} alt="A" draggable={false} />
                  </div>
                </div>
                <div className="ic-side-by-side__pane">
                  <div className="ic-side-by-side__label">
                    <span>B · {loaded.sources[1].title}</span>
                    <span>{loaded.b.width}×{loaded.b.height}</span>
                  </div>
                  <div className="ic-side-by-side__frame">
                    <img src={loaded.urlB} alt="B" draggable={false} />
                  </div>
                </div>
              </div>
            )}
          </div>

          <aside className="ic-sidebar">
            {report ? (
              <>
                <div className="ic-metrics">
                  <div className="ic-metric">
                    <span className="ic-metric__label">差异占比</span>
                    <span className="ic-metric__val">{formatRatio(report.changedRatio)}</span>
                  </div>
                  <div className="ic-metric">
                    <span className="ic-metric__label">最大通道差</span>
                    <span className="ic-metric__val">{report.maxDiff}</span>
                  </div>
                  <div className="ic-metric">
                    <span className="ic-metric__label">差异像素</span>
                    <span className="ic-metric__val">{report.changedPixels.toLocaleString()}</span>
                  </div>
                  <div className="ic-metric">
                    <span className="ic-metric__label">平均通道差</span>
                    <span className="ic-metric__val">{report.meanDiff.toFixed(2)}</span>
                  </div>
                </div>

                <div className="ic-section">
                  <div className="ic-section__title">
                    <span>阈值分布</span>
                    <span>{report.width}×{report.height}</span>
                  </div>
                  <div className="ic-hist">
                    {report.histogram.map((bucket) => {
                      const ratio = report.totalPixels > 0 ? bucket.pixels / report.totalPixels : 0;
                      const active = threshold === bucket.threshold;
                      return (
                        <button
                          key={bucket.threshold}
                          type="button"
                          className={`ic-hist__row${active ? " is-active" : ""}`}
                          onClick={() => {
                            setThreshold(bucket.threshold);
                            setMode("diff");
                          }}
                        >
                          <span>&gt;{bucket.threshold}</span>
                          <span className="ic-hist__bar">
                            <span className="ic-hist__fill" style={{ width: `${Math.min(100, ratio * 100)}%` }} />
                          </span>
                          <span>{formatRatio(ratio)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="ic-section">
                  <div className="ic-section__title">
                    <span>差异区域</span>
                    <span>{report.regions.length + report.omittedRegions}</span>
                  </div>
                  {report.regions.length === 0 ? (
                    <div className="ic-stage__state-sub">
                      {report.maxDiff === 0 ? "逐像素完全一致" : `阈值 ${report.threshold} 下无差异`}
                    </div>
                  ) : (
                    <div className="ic-regions">
                      {report.regions.map((region, index) => (
                        <button
                          key={`${region.x0}-${region.y0}-${index}`}
                          type="button"
                          className={`ic-region${highlightRegion === index ? " is-active" : ""}`}
                          onMouseEnter={() => setHighlightRegion(index)}
                          onMouseLeave={() => setHighlightRegion((prev) => (prev === index ? null : prev))}
                          onClick={() => {
                            setMode("diff");
                            setHighlightRegion((prev) => (prev === index ? null : index));
                          }}
                        >
                          <span>#{index + 1} {region.x1 - region.x0}×{region.y1 - region.y0}</span>
                          <span>{region.pixels.toLocaleString()} px</span>
                        </button>
                      ))}
                      {report.omittedRegions > 0 && (
                        <div className="ic-stage__state-sub">另有 {report.omittedRegions} 个较小区域</div>
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="ic-stage__state-sub">
                {sizeMismatch ? "选择对齐尺寸后可查看像素统计与差异区域。" : "等待图片加载完成。"}
              </div>
            )}
          </aside>
        </div>
      </DialogBody>

      <DialogFooter>
        <div className="ic-dialog__footer">
          <span className={`ic-dialog__status${status?.isError ? " is-error" : ""}`}>
            {status?.text ?? (report?.resized ? "已缩放对齐 · 非严格逐像素" : "")}
          </span>
          <div className="ic-dialog__footer-actions">
            <Button size="sm" disabled={!conclusionText} onClick={() => void handleCopy()}>
              {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
              {copied ? "已复制" : "复制结论"}
            </Button>
            {writable && (
              <Button size="sm" tone="primary" disabled={!compareResult || saving} onClick={() => void handleSave()}>
                {saving ? "写回中…" : "写回节点"}
              </Button>
            )}
            <Button size="sm" onClick={onClose}>
              关闭
            </Button>
          </div>
        </div>
      </DialogFooter>
    </Dialog.Content>
  );
}
