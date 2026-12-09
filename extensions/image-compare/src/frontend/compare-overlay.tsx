import { useCallback, useSyncExternalStore, type SyntheticEvent } from "react";
import {
  SwapColorsIcon,
  WarningIcon,
  type CanvasNavigationService,
  type CanvasRuntimeService,
  type CanvasSession,
  type CanvasStoreFacade
} from "@woohaa3/frontend/extension-api";
import { formatRatio, type ResizeStrategy } from "./compare.js";
import { isCompareNode, readCompareState, resolveInputs, type CompareNodeError, type CompareNodeSummary } from "./graph.js";

type CompareCardSnapshot = {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
  scale: number;
  hasImage: boolean;
  running: boolean;
  writable: boolean;
  inputsReady: boolean;
  inputHint: string | null;
  summary: CompareNodeSummary | null;
  error: CompareNodeError | null;
};

export type CompareOverlayDeps = {
  canvasState: CanvasStoreFacade;
  canvasRuntime: CanvasRuntimeService;
  canvasNavigation: CanvasNavigationService;
  canvasSession: CanvasSession;
  isRunning: (nodeId: string) => boolean;
  subscribeRunning: (listener: () => void) => () => void;
  onRun: (nodeId: string, overrides?: { resizeStrategy?: ResizeStrategy }) => void;
  onOpenViewer: (nodeId: string, initialMode?: "diff" | "swipe" | "side") => void;
};

function stopCanvasPointer(event: SyntheticEvent): void {
  event.stopPropagation();
}

export function createCompareOverlayRenderer(deps: CompareOverlayDeps) {
  return function CompareOverlayHost() {
    const subscribe = useCallback((notify: () => void) => {
      const runtime = deps.canvasRuntime;
      const off = [
        deps.canvasState.subscribe(notify),
        deps.canvasSession.subscribe(notify),
        deps.canvasNavigation.subscribe(notify),
        deps.subscribeRunning(notify),
        runtime.subscribe(notify),
        runtime.subscribeViewport(notify),
        runtime.subscribeScene?.(notify),
        runtime.subscribeFrame?.(notify)
      ];
      window.addEventListener("resize", notify);
      return () => {
        off.forEach((dispose) => dispose?.());
        window.removeEventListener("resize", notify);
      };
    }, []);

    const read = useCallback(() => {
      const canvas = deps.canvasState.getWorkingCanvas();
      const surface = document.getElementById("bevy-canvas")?.getBoundingClientRect();
      const runtime = deps.canvasRuntime;
      if (!canvas || !surface || deps.canvasNavigation.getSnapshot().mode.type !== "overview") return "[]";
      const origin = runtime.worldToClient({ x: 0, y: 0 });
      const unit = runtime.worldToClient({ x: 1, y: 0 });
      const scale = origin && unit ? Math.abs(unit.x - origin.x) : 0;
      if (scale < 0.35) return "[]";

      const writable = deps.canvasSession.isWritable();
      const cards: CompareCardSnapshot[] = [];
      for (const node of canvas.document.nodes) {
        if (!isCompareNode(canvas, node.id)) continue;
        const rect = runtime.nodeScreenRect(node.id, "action-toolbar");
        if (
          !rect ||
          rect.left + rect.width < surface.left ||
          rect.left > surface.right ||
          rect.top + rect.height < surface.top ||
          rect.top > surface.bottom
        ) {
          continue;
        }
        const data = canvas.nodeData[node.id];
        const state = readCompareState(data);
        const inputs = resolveInputs(canvas, node.id);
        const outputAssetId = typeof data?.outputAssetId === "string" ? data.outputAssetId : null;
        const hasImage = Boolean(outputAssetId && canvas.assets.some((a) => a.id === outputAssetId));
        cards.push({
          id: node.id,
          left: rect.left,
          top: rect.top,
          width: rect.width / scale,
          height: rect.height / scale,
          scale,
          hasImage,
          running: deps.isRunning(node.id),
          writable,
          inputsReady: inputs.ok,
          inputHint: inputs.ok ? null : inputs.reason,
          summary: state?.summary ?? null,
          error: state?.error ?? null
        });
      }
      return JSON.stringify(cards);
    }, []);

    const snapshot = useSyncExternalStore(subscribe, read, () => "[]");
    const cards = JSON.parse(snapshot) as CompareCardSnapshot[];

    return (
      <>
        {cards.map((card) => (
          <CompareNodeCard
            key={card.id}
            card={card}
            onRun={deps.onRun}
            onOpenViewer={deps.onOpenViewer}
          />
        ))}
      </>
    );
  };
}

function CompareNodeCard({
  card,
  onRun,
  onOpenViewer
}: {
  card: CompareCardSnapshot;
  onRun: (nodeId: string, overrides?: { resizeStrategy?: ResizeStrategy }) => void;
  onOpenViewer: (nodeId: string, initialMode?: "diff" | "swipe" | "side") => void;
}) {
  const style = {
    left: card.left,
    top: card.top,
    width: card.width,
    height: card.height,
    transform: `scale(${card.scale})`
  };

  if (card.error) {
    const isMismatch = card.error.code === "size-mismatch";
    return (
      <div className="ic-node" data-compare-node={card.id} style={style}>
        <div
          className={`ic-node__surface ic-node__surface--error${isMismatch ? "" : " is-danger"}`}
          onPointerDown={stopCanvasPointer}
          onPointerUp={stopCanvasPointer}
          onClick={stopCanvasPointer}
          onDoubleClick={stopCanvasPointer}
        >
          <div className="ic-node__error">
            <div className="ic-node__error-head">
              <WarningIcon size={14} />
              <span>{isMismatch ? "图片尺寸不一致" : "对比失败"}</span>
            </div>
            <div className="ic-node__error-meta">
              {isMismatch && card.error.aSize && card.error.bSize
                ? `A ${card.error.aSize.width}×${card.error.aSize.height} · B ${card.error.bSize.width}×${card.error.bSize.height}`
                : card.error.message}
            </div>
            <div className="ic-node__actions">
              {isMismatch && card.writable && (
                <button
                  type="button"
                  className="ic-node__btn ic-node__btn--primary"
                  disabled={card.running}
                  onClick={() => onRun(card.id, { resizeStrategy: "match-a" })}
                >
                  {card.running ? "对比中…" : "缩放对齐并对比"}
                </button>
              )}
              <button
                type="button"
                className={`ic-node__btn${isMismatch ? "" : " ic-node__btn--primary"}`}
                onClick={() => onOpenViewer(card.id, isMismatch ? "swipe" : "diff")}
              >
                {isMismatch ? "卷帘查看" : "打开对比"}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!card.hasImage) {
    return (
      <div className="ic-node" data-compare-node={card.id} style={style}>
        <div
          className="ic-node__surface ic-node__surface--empty"
          onPointerDown={stopCanvasPointer}
          onPointerUp={stopCanvasPointer}
          onClick={stopCanvasPointer}
          onDoubleClick={stopCanvasPointer}
        >
          <div className="ic-node__empty">
            <SwapColorsIcon size={22} />
            <span>{card.running ? "正在对比…" : card.inputHint ?? "两张图片已就绪"}</span>
            {card.inputsReady && !card.running && (
              <div className="ic-node__actions">
                {card.writable && (
                  <button
                    type="button"
                    className="ic-node__btn ic-node__btn--primary"
                    onClick={() => onRun(card.id)}
                  >
                    对比
                  </button>
                )}
                <button
                  type="button"
                  className="ic-node__btn"
                  onClick={() => onOpenViewer(card.id, "swipe")}
                >
                  卷帘
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // 已有差异图产物：只在底部叠加紧凑摘要条，不遮挡画布渲染的差异图。
  const summary = card.summary;
  const hasDiff = summary ? summary.changedPixels > 0 : false;
  return (
    <div className="ic-node" data-compare-node={card.id} style={style}>
      <div className="ic-node__surface ic-node__surface--ready">
        <div
          className="ic-node__footer"
          onPointerDown={stopCanvasPointer}
          onPointerUp={stopCanvasPointer}
          onClick={stopCanvasPointer}
          onDoubleClick={stopCanvasPointer}
        >
          <span className="ic-node__footer-meta">
            {summary ? (
              <>
                <span className={`ic-node__dot${hasDiff ? " is-diff" : ""}`} />
                <span>{hasDiff ? `差异 ${formatRatio(summary.changedRatio)}` : "一致"}</span>
                {summary.resized && <span className="ic-node__tag">已缩放</span>}
              </>
            ) : (
              <span>已生成差异图</span>
            )}
          </span>
          {card.inputsReady && (
            <button
              type="button"
              className="ic-node__open-link"
              onClick={() => onOpenViewer(card.id, "diff")}
            >
              对比视图
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
