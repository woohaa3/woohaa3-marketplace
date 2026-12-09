/**
 * 图片对比：在「在此处新建」里新建一个对比节点，或从图片拉出连线后直接选「对比」。
 * 把两张图片连线到它上面，选中它点「对比」或「对比视图」。
 *
 * 对比节点是一个带标记的 `image` 节点（画布不接受新的节点类型，未知类型会被规范化成 custom
 * 并丢掉 nodeData）。差异图以原分辨率清晰写回节点本身，结论、选项与状态存在 nodeData.imageCompare；
 * 失败（尺寸不一致、读取失败等）通过节点内 UI 与交互式对比弹窗呈现，不再生成假图片污染资产。
 */
import type { CanvasCommand } from "@woohaa3/contracts";
import {
  SwapColorsIcon,
  buildUploadedAsset,
  defineExtensionPlugin,
  planReplaceImage,
  type CanvasCommandsService,
  type CanvasNavigationService,
  type CanvasRuntimeService,
  type CanvasScopeService,
  type CanvasSession,
  type CanvasStoreFacade,
  type Context,
  type DialogsService,
  type MediaRemoteService,
  type SlotsService
} from "@woohaa3/frontend/extension-api";
import {
  DEFAULT_THRESHOLD,
  ImageSizeMismatchError,
  compareImages,
  computeResultNodeSize,
  describeReport,
  resolveTargetSize,
  type CompareResult,
  type ImageDimensions,
  type ResizeMeta,
  type ResizeStrategy,
  type RgbaImage
} from "./compare.js";
import { COMPARE_DIALOG_ID, compareDialogDefinition, createCompareDialogRenderer } from "./compare-dialog.js";
import { createCompareOverlayRenderer } from "./compare-overlay.js";
import { createCompareSettingsComponent } from "./compare-settings.js";
import {
  COMPARE_MARKER,
  isCompareNode,
  readCompareState,
  resolveInputs,
  type CompareNodeError,
  type CompareNodeOptions,
  type CompareNodeSummary,
  type CompareSource
} from "./graph.js";
import { metadata } from "./metadata.js";
import { decodeImage, encodePng, resizeImage } from "./pixels.js";
import { renderComparison } from "./render.js";
import "./styles.css";

type CompareContext = Context & {
  slots: SlotsService;
  dialogs: DialogsService;
  canvasState: CanvasStoreFacade;
  canvasCommands: CanvasCommandsService;
  canvasScope: CanvasScopeService;
  canvasRuntime: CanvasRuntimeService;
  canvasNavigation: CanvasNavigationService;
  canvasSession: CanvasSession;
  mediaRemote: MediaRemoteService;
};

const TEMPLATE_ID = "image-compare.node";
const COMPARE_ACTION_ID = "image-compare.compare";
const VIEW_ACTION_ID = "image-compare.view";
const OVERLAY_ID = "image-compare.overlay";
const NODE_TITLE = "图片对比";

export function imageCompareExtension() {
  return defineExtensionPlugin<CompareContext>((ctx) => {
    const log = ctx.log.scope(metadata.extensionId);
    const running = new Set<string>();
    const runningListeners = new Set<() => void>();
    const emitRunning = () => {
      for (const listener of runningListeners) listener();
    };
    const setRunning = (nodeId: string, active: boolean) => {
      if (active) running.add(nodeId);
      else running.delete(nodeId);
      emitRunning();
    };

    const submit = (commands: CanvasCommand[]) => {
      const result = ctx.canvasCommands.submit(
        commands,
        `image-compare-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      );
      if (!result.ok) throw new Error(result.reason);
    };

    /** 将失败状态写入 nodeData（不生成假图片，不修改节点尺寸）。 */
    const writeError = (nodeId: string, error: CompareNodeError, options?: CompareNodeOptions) => {
      const canvas = ctx.canvasState.getWorkingCanvas();
      const prev = canvas ? readCompareState(canvas.nodeData[nodeId]) : null;
      const mergedOptions = options ?? prev?.options;
      try {
        submit([
          {
            type: "nodeData.patch",
            nodeId,
            value: {
              suppressModelPanel: true,
              [COMPARE_MARKER]: {
                schemaVersion: 1,
                ...(prev?.conclusion ? { conclusion: prev.conclusion } : {}),
                ...(prev?.summary ? { summary: prev.summary } : {}),
                ...(mergedOptions ? { options: mergedOptions } : {}),
                error
              }
            }
          }
        ]);
      } catch (submitError) {
        log({ level: "warn", message: "image-compare writeError skipped", error: String(submitError) });
      }
    };

    /** 将清晰的差异图与结构化结果写回对比节点本身（清除旧错误，并保证节点尺寸满足宿主下限）。 */
    const saveResult = async (input: {
      nodeId: string;
      sources: readonly [CompareSource, CompareSource];
      alignedB: RgbaImage;
      result: CompareResult;
      options: CompareNodeOptions;
      aOrigSize: ImageDimensions;
      bOrigSize: ImageDimensions;
    }) => {
      const canvasId = ctx.canvasScope.canvasId();
      const names = { a: input.sources[0].title, b: input.sources[1].title };
      const picture = renderComparison(input.alignedB, input.result);
      const blob = await encodePng(picture);
      const fileName = `${NODE_TITLE}：${names.a} vs ${names.b}`;
      const file = new File([blob], `${fileName}.png`, { type: "image/png" });
      const uploaded = await ctx.mediaRemote.upload({ file, canvasId });
      if (!uploaded.ok) throw new Error(`上传失败：${uploaded.error}`);

      const asset = buildUploadedAsset({ media: uploaded.media, mediaKind: "image", file });
      const canvas = ctx.canvasState.getWorkingCanvas();
      const currentNode = canvas?.document.nodes.find((n) => n.id === input.nodeId);
      const nextSize = computeResultNodeSize(currentNode?.width, picture.width, picture.height);

      const report = input.result.report;
      const conclusion = describeReport(report, names);
      const summary: CompareNodeSummary = {
        width: report.width,
        height: report.height,
        threshold: report.threshold,
        changedRatio: report.changedRatio,
        changedPixels: report.changedPixels,
        totalPixels: report.totalPixels,
        maxDiff: report.maxDiff,
        meanDiff: report.meanDiff,
        regionCount: report.regions.length + report.omittedRegions,
        ...(report.resized ? { resized: true } : {}),
        aSize: input.aOrigSize,
        bSize: input.bOrigSize
      };

      submit([
        ...planReplaceImage({ nodeId: input.nodeId, asset }),
        {
          type: "node.update",
          nodeId: input.nodeId,
          width: nextSize.width,
          height: nextSize.height
        },
        {
          type: "nodeData.patch",
          nodeId: input.nodeId,
          value: {
            suppressModelPanel: true,
            [COMPARE_MARKER]: {
              schemaVersion: 1,
              conclusion,
              options: input.options,
              summary,
              error: null
            }
          }
        }
      ]);
    };

    const openViewer = (nodeId: string, initialMode?: "diff" | "swipe" | "side") => {
      const writable = ctx.canvasSession.isWritable();
      ctx.dialogs.open({
        dialogId: COMPARE_DIALOG_ID,
        payload: {
          nodeId,
          ...(initialMode ? { initialMode } : {}),
          writable
        }
      });
    };

    const runCompare = async (nodeId: string, optionOverrides?: CompareNodeOptions) => {
      if (running.has(nodeId)) return;
      const canvas = ctx.canvasState.getWorkingCanvas();
      if (!canvas || !isCompareNode(canvas, nodeId)) return;

      const prev = readCompareState(canvas.nodeData[nodeId]);
      const options: CompareNodeOptions = {
        threshold: optionOverrides?.threshold ?? prev?.options?.threshold ?? DEFAULT_THRESHOLD,
        swap: optionOverrides?.swap ?? prev?.options?.swap ?? false,
        resizeStrategy: optionOverrides?.resizeStrategy ?? prev?.options?.resizeStrategy ?? "none"
      };
      const inputs = resolveInputs(canvas, nodeId, { swap: options.swap });
      if (!inputs.ok) return;

      setRunning(nodeId, true);
      const canvasId = ctx.canvasScope.canvasId();
      try {
        const assets = inputs.sources.map((s) => canvas.assets.find((a) => a.id === s.assetId));
        const urls = assets.map((asset) => (asset ? ctx.mediaRemote.resolveCanonicalUrl(asset, canvasId) : null));
        if (!urls[0] || !urls[1]) throw new Error("图片地址不可用（资产缺失或不受信任）");

        const [a, b] = await Promise.all([decodeImage(urls[0]), decodeImage(urls[1])]);
        const sizeMismatch = a.width !== b.width || a.height !== b.height;
        const strategy: ResizeStrategy = options.resizeStrategy ?? "none";
        const target = resolveTargetSize(a, b, strategy);
        if (!target) {
          throw new ImageSizeMismatchError(a, b);
        }

        const alignedA = a.width === target.width && a.height === target.height ? a : resizeImage(a, target.width, target.height);
        const alignedB = b.width === target.width && b.height === target.height ? b : resizeImage(b, target.width, target.height);
        const resized: ResizeMeta | undefined = sizeMismatch && strategy !== "none"
          ? {
              fromA: { width: a.width, height: a.height },
              fromB: { width: b.width, height: b.height },
              target,
              strategy
            }
          : undefined;
        const result = compareImages(alignedA, alignedB, {
          ...(options.threshold !== undefined ? { threshold: options.threshold } : {}),
          ...(resized ? { resized } : {})
        });
        await saveResult({
          nodeId,
          sources: inputs.sources,
          alignedB,
          result,
          options,
          aOrigSize: { width: a.width, height: a.height },
          bOrigSize: { width: b.width, height: b.height }
        });
      } catch (error) {
        if (error instanceof ImageSizeMismatchError) {
          const message = `${error.message}。可在对比视图中缩放对齐或使用卷帘对比。`;
          log({ level: "warn", message: "image-compare size mismatch", error: message });
          writeError(nodeId, { code: "size-mismatch", message, aSize: error.a, bSize: error.b }, options);
          // 直接弹出交互式对比视图，让用户一键选择缩放对齐或直接卷帘对比，不再无声失败。
          openViewer(nodeId, "diff");
        } else {
          const message = error instanceof Error ? error.message : String(error);
          log({ level: "warn", message: "image-compare failed", error: message });
          writeError(nodeId, { code: "load-failed", message }, options);
        }
      } finally {
        setRunning(nodeId, false);
      }
    };

    const CompareSettings = createCompareSettingsComponent({
      canvasState: ctx.canvasState,
      onApply: (nodeId, options) => {
        void runCompare(nodeId, options);
      }
    });

    const CompareOverlayHost = createCompareOverlayRenderer({
      canvasState: ctx.canvasState,
      canvasRuntime: ctx.canvasRuntime,
      canvasNavigation: ctx.canvasNavigation,
      canvasSession: ctx.canvasSession,
      isRunning: (nodeId) => running.has(nodeId),
      subscribeRunning: (listener) => {
        runningListeners.add(listener);
        return () => runningListeners.delete(listener);
      },
      onRun: (nodeId, overrides) => {
        void runCompare(nodeId, overrides);
      },
      onOpenViewer: (nodeId, initialMode) => {
        openViewer(nodeId, initialMode);
      }
    });

    ctx.effect(
      () => ctx.dialogs.registerDialog(COMPARE_DIALOG_ID, {
        definition: compareDialogDefinition,
        renderer: createCompareDialogRenderer({
          canvasState: ctx.canvasState,
          canvasScope: ctx.canvasScope,
          mediaRemote: ctx.mediaRemote,
          saveResult
        })
      }),
      "image-compare-dialog"
    );

    ctx.effect(
      () => ctx.slots.register("canvas.node-template", {
        id: TEMPLATE_ID,
        owner: metadata.extensionId,
        nodeType: "image",
        label: "对比",
        icon: SwapColorsIcon,
        order: 10,
        acceptsConnection: true,
        createNodeData: (context) => {
          // 只有从图片拉出的线才能直接落成对比节点；其它类型连过来没有可对比的像素。
          if (context.connectFrom && context.connectFrom.nodeType !== "image") return undefined;
          return { title: NODE_TITLE, suppressModelPanel: true, [COMPARE_MARKER]: { schemaVersion: 1 } };
        }
      }),
      "image-compare-node-template"
    );

    ctx.effect(
      () => ctx.slots.register("canvas.node-action", {
        id: COMPARE_ACTION_ID,
        owner: metadata.extensionId,
        order: 50,
        available: ({ nodeId }) => {
          const canvas = ctx.canvasState.getWorkingCanvas();
          return canvas !== null && isCompareNode(canvas, nodeId);
        },
        describe: ({ nodeId, writable }) => {
          const canvas = ctx.canvasState.getWorkingCanvas();
          if (!canvas || !isCompareNode(canvas, nodeId)) return null;
          if (running.has(nodeId)) return { label: "对比中…", enabled: false, reason: "正在计算差异", menu: true };
          if (!writable) return { label: "对比", enabled: false, reason: "画布只读", menu: true };
          const inputs = resolveInputs(canvas, nodeId);
          if (!inputs.ok) return { label: "对比", enabled: false, reason: inputs.reason, menu: true };
          return { label: "对比", enabled: true, tone: "primary", menu: true };
        },
        activate: ({ nodeId, writable, menu }) => {
          if (menu || !writable || running.has(nodeId)) return;
          void runCompare(nodeId);
        },
        settings: CompareSettings
      }),
      "image-compare-node-action"
    );

    ctx.effect(
      () => ctx.slots.register("canvas.node-action", {
        id: VIEW_ACTION_ID,
        owner: metadata.extensionId,
        order: 51,
        available: ({ nodeId }) => {
          const canvas = ctx.canvasState.getWorkingCanvas();
          return canvas !== null && isCompareNode(canvas, nodeId);
        },
        describe: ({ nodeId }) => {
          const canvas = ctx.canvasState.getWorkingCanvas();
          if (!canvas || !isCompareNode(canvas, nodeId)) return null;
          const inputs = resolveInputs(canvas, nodeId);
          if (!inputs.ok) return { label: "对比视图", enabled: false, reason: inputs.reason };
          return { label: "对比视图", enabled: true };
        },
        activate: ({ nodeId, menu }) => {
          if (menu) return;
          const canvas = ctx.canvasState.getWorkingCanvas();
          if (!canvas || !isCompareNode(canvas, nodeId)) return;
          const inputs = resolveInputs(canvas, nodeId);
          if (!inputs.ok) return;
          const state = readCompareState(canvas.nodeData[nodeId]);
          openViewer(nodeId, state?.error?.code === "size-mismatch" ? "swipe" : "diff");
        }
      }),
      "image-compare-view-action"
    );

    ctx.effect(
      () => ctx.slots.register("canvas.overlay", {
        id: OVERLAY_ID,
        owner: metadata.extensionId,
        priority: 25,
        render: CompareOverlayHost
      }),
      "image-compare-overlay"
    );
  }, {
    name: metadata.extensionId,
    inject: [
      "slots",
      "dialogs",
      "canvasState",
      "canvasCommands",
      "canvasScope",
      "canvasRuntime",
      "canvasNavigation",
      "canvasSession",
      "mediaRemote",
      "log"
    ]
  });
}
