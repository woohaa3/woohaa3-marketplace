import { useState } from "react";
import {
  Button,
  SegmentedControl,
  SwapColorsIcon,
  type CanvasStoreFacade
} from "@woohaa3/frontend/extension-api";
import { DEFAULT_THRESHOLD, type ResizeStrategy } from "./compare.js";
import { readCompareState, resolveInputs, type CompareNodeOptions } from "./graph.js";

export type CompareSettingsProps = {
  nodeId: string;
  nodeType: string;
  writable: boolean;
  onClose: () => void;
};

export function createCompareSettingsComponent(deps: {
  canvasState: CanvasStoreFacade;
  onApply: (nodeId: string, options: CompareNodeOptions) => void;
}) {
  return function CompareSettingsPanel({ nodeId, writable, onClose }: CompareSettingsProps) {
    const canvas = deps.canvasState.getWorkingCanvas();
    const state = canvas ? readCompareState(canvas.nodeData[nodeId]) : null;

    const [threshold, setThreshold] = useState<number>(state?.options?.threshold ?? DEFAULT_THRESHOLD);
    const [swap, setSwap] = useState<boolean>(state?.options?.swap ?? false);
    const [resizeStrategy, setResizeStrategy] = useState<ResizeStrategy>(state?.options?.resizeStrategy ?? "none");

    const inputs = canvas ? resolveInputs(canvas, nodeId, { swap }) : null;

    return (
      <div
        className="ic-settings"
        onPointerDown={(event) => event.stopPropagation()}
        onPointerUp={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onWheel={(event) => event.stopPropagation()}
      >
        <div className="ic-settings__row">
          <div className="ic-settings__head">
            <span>差异阈值</span>
            <span className="ic-settings__value">{threshold}</span>
          </div>
          <input
            className="ic-settings__slider"
            type="range"
            min={0}
            max={100}
            value={threshold}
            onChange={(event) => setThreshold(Number(event.target.value))}
          />
        </div>

        <div className="ic-settings__row">
          <div className="ic-settings__head">
            <span>尺寸不一致时</span>
          </div>
          <SegmentedControl
            label="尺寸对齐策略"
            value={resizeStrategy}
            onValueChange={(value) => setResizeStrategy(value as ResizeStrategy)}
            options={[
              { value: "none", label: "提示" },
              { value: "match-a", label: "对齐 A" },
              { value: "match-b", label: "对齐 B" }
            ]}
          />
        </div>

        <div className="ic-settings__order">
          <span className="ic-settings__pair">
            {inputs?.ok ? `A「${inputs.sources[0].title}」→ B「${inputs.sources[1].title}」` : "连入两张图片"}
          </span>
          <Button size="sm" onClick={() => setSwap((prev) => !prev)}>
            <SwapColorsIcon size={13} />
            交换
          </Button>
        </div>

        <div className="ic-settings__footer">
          <Button size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            size="sm"
            tone="primary"
            disabled={!writable || !inputs?.ok}
            onClick={() => {
              deps.onApply(nodeId, { threshold, swap, resizeStrategy });
              onClose();
            }}
          >
            应用并对比
          </Button>
        </div>
      </div>
    );
  };
}
