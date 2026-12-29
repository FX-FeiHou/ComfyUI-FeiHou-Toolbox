import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { setWidgetConfig } from "../../extensions/core/widgetInputs.js";
import { applyTextReplacements } from "../../scripts/utils.js";

// The V2 backend only changes final-file saving.  This frontend retains the
// VideoHelperSuite Video Combine state, preview, and context-menu behavior.
const NODE_NAME = "VideoCombineV2";

function chainCallback(object, property, callback) {
  if (object === undefined) {
    console.error("Tried to add callback to non-existent object");
    return;
  }
  if (property in object && object[property]) {
    const original = object[property];
    object[property] = function () {
      const result = original.apply(this, arguments);
      return callback.apply(this, arguments) ?? result;
    };
  } else object[property] = callback;
}

const convDict = {
  [NODE_NAME]: ["frame_rate", "loop_count", "filename_prefix", "format", "pingpong", "save_output"],
};

// The original node gets these from VideoHelperSuite's VHS.core.js.  V2 must
// provide them too: otherwise an installation without VideoHelperSuite turns
// VHSFLOAT/VHSINT into required sockets, including loop_count.  They are
// registered under FeiHou-only names: custom widget names are global, so
// reusing VHSFLOAT/VHSINT would replace VideoHelperSuite's own widgets on
// every VHS node (Load Video, Video Combine, ...) whenever this file loads last.
const WIDGET_PREFIX = "FEIHOU_VHS";
function roundVhsNumber(value, precision) {
  const fixed = Number(value).toFixed(precision);
  const dot = fixed.indexOf(".");
  if (dot < 0) return fixed;
  let end = fixed.length - 1;
  while (end > dot && fixed[end] === "0") end--;
  if (end === dot) end--;
  return fixed.slice(0, end + 1);
}

function clampVhsNumber(value, options, integer) {
  let result = Number(value);
  if (!Number.isFinite(result)) result = options.default ?? 0;
  if (options.min != null) result = Math.max(options.min, result);
  if (options.max != null) result = Math.min(options.max, result);
  if (integer) {
    const step = options.step ?? 1;
    const offset = options.mod ?? 0;
    result = Math.round((result - offset) / step) * step + offset;
  } else if (options.round) {
    result = Math.round((result + Number.EPSILON) / options.round) * options.round;
  }
  return result;
}

function drawVhsNumber(ctx, node, widgetWidth, y, height) {
  const margin = 15;
  const showText = LiteGraph.vueNodesMode || app.canvas.ds.scale >= (app.canvas.low_quality_zoom_threshold ?? 0.5);
  ctx.strokeStyle = LiteGraph.WIDGET_OUTLINE_COLOR;
  ctx.fillStyle = LiteGraph.WIDGET_BGCOLOR;
  ctx.beginPath();
  if (showText) ctx.roundRect(margin, y, widgetWidth - margin * 2, height, [height * 0.5]);
  else ctx.rect(margin, y, widgetWidth - margin * 2, height);
  ctx.fill();
  if (!showText) return;
  if (!this.disabled) ctx.stroke();
  ctx.fillStyle = LiteGraph.WIDGET_TEXT_COLOR;
  if (!this.disabled) {
    ctx.beginPath();
    ctx.moveTo(margin + 16, y + 5);
    ctx.lineTo(margin + 6, y + height * 0.5);
    ctx.lineTo(margin + 16, y + height - 5);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(widgetWidth - margin - 16, y + 5);
    ctx.lineTo(widgetWidth - margin - 6, y + height * 0.5);
    ctx.lineTo(widgetWidth - margin - 16, y + height - 5);
    ctx.fill();
  }
  ctx.textAlign = "left";
  ctx.fillStyle = LiteGraph.WIDGET_SECONDARY_TEXT_COLOR;
  ctx.fillText(this.label || this.name, margin * 2 + 5, y + height * 0.7);
  ctx.textAlign = "right";
  ctx.fillStyle = LiteGraph.WIDGET_TEXT_COLOR;
  ctx.fillText(this.displayValue(), widgetWidth - margin * 2 - 20, y + height * 0.7);
}

function setVhsNumberValue(widget, node, value) {
  widget.callback(value);
  node.graph?.setDirtyCanvas(true);
}

function mouseVhsNumber(event, [x], node) {
  const widgetWidth = this.width || node.size[0];
  const margin = 15;
  const step = this.options.step || 1;
  let direction = 0;
  if (x > margin + 6 && x < margin + 16) direction = -1;
  else if (x > widgetWidth - margin - 16 && x < widgetWidth - margin - 6) direction = 1;
  if (event.type === "pointermove" && event.deltaX) {
    setVhsNumberValue(this, node, this.value + event.deltaX * step);
  } else if (event.type === "pointerdown" && direction) {
    setVhsNumberValue(this, node, this.value + direction * step);
  } else if (event.type === "pointerup" && event.click_time < 200 && !direction) {
    const dialog = app.canvas.prompt("Value", this.value, (value) => setVhsNumberValue(this, node, value), event);
    const input = dialog?.querySelector?.(".value");
    input?.addEventListener("keydown", (keyEvent) => {
      if (keyEvent.key !== "Tab") return;
      keyEvent.preventDefault();
      setVhsNumberValue(this, node, input.value);
      dialog.close();
    });
  }
  return true;
}

function createVhsNumberWidget(node, inputName, inputData, integer) {
  const options = Object.assign({}, inputData?.[1] ?? {});
  const widget = {
    name: inputName,
    type: "VHS.ANNOTATED",
    value: options.default ?? 0,
    options,
    config: inputData,
    draw: drawVhsNumber,
    mouse: mouseVhsNumber,
    computeSize(width) { return [width, 20]; },
    callback(value) { this.value = clampVhsNumber(value, this.options, integer); },
    displayValue() { return integer ? String(this.value | 0) : roundVhsNumber(this.value, this.options.precision ?? 3); },
  };
  (node.widgets ??= []).push(widget);
  return widget;
}

// Newer ComfyUI frontends migrate optional socketless inputs when a workflow
// is configured.  Older Video Combine V2 workflows can therefore arrive with
// the frame_rate widget omitted even though object_info still declares it.
// Restore it by name before the node is serialized again.  This is deliberately
// frontend-only: the backend default remains 8 fps and connected inputs still
// take precedence during execution.
function savedFrameRate(info) {
  const values = info?.widgets_values;
  if (!values) return undefined;
  if (!Array.isArray(values)) return values.frame_rate;
  const index = convDict[NODE_NAME]?.indexOf("frame_rate") ?? -1;
  return index >= 0 && index < values.length ? values[index] : undefined;
}

function ensureFrameRateWidget(node, info) {
  if (!node || node.type !== NODE_NAME) return;

  const nodeData = LiteGraph.getNodeType(node.type)?.nodeData;
  const source = nodeData?.input?.optional?.frame_rate?.[1] ?? {
    default: 8,
    min: 1,
    step: 1,
    socketless: false,
  };
  const config = ["FLOAT", {
    ...source,
    socketless: false,
    widgetType: `${WIDGET_PREFIX}FLOAT`,
  }];
  let widget = node.widgets?.find((item) => item.name === "frame_rate");
  if (!widget) {
    widget = createVhsNumberWidget(node, "frame_rate", config, false);
    const value = savedFrameRate(info);
    if (value !== undefined && value !== null) widget.callback(value);

    // Only insert a missing widget; do not reorder existing converted widgets.
    const appendedIndex = node.widgets.indexOf(widget);
    const loopIndex = node.widgets.findIndex((item) => item.name === "loop_count");
    const fallbackIndex = node.widgets.findIndex((item) => item.name === "filename_prefix");
    const targetIndex = loopIndex >= 0 ? loopIndex : (fallbackIndex >= 0 ? fallbackIndex : 0);
    if (appendedIndex !== targetIndex) {
      node.widgets.splice(appendedIndex, 1);
      node.widgets.splice(targetIndex, 0, widget);
    }
  }
  widget.config = config;
  widget.options ??= {};
  widget.options.socketless = false;
  // Old workflows store input slots and links by index. Keep every existing
  // slot in place and append only if an older socketless workflow has no FPS
  // input at all. Never remove/reinsert a linked input.
  let input = node.inputs?.find((item) => item.name === "frame_rate");
  if (!input) input = node.addInput("frame_rate", "FLOAT,INT", { widget: { name: "frame_rate" } });
  if (input) {
    input.type = "FLOAT,INT";
    input.widget ??= { name: "frame_rate" };
    setWidgetConfig(input, config);
  }
  node.setDirtyCanvas?.(true, true);
  fitHeight(node);
}

function useKVState(nodeType) {
  chainCallback(nodeType.prototype, "onNodeCreated", function () {
    chainCallback(this, "onConfigure", function (info) {
      if (!this.widgets || typeof info.widgets_values !== "object") return;
      let widgetDict = info.widgets_values;
      if (info.widgets_values.length) {
        const convList = convDict[this.type];
        if (convList && info.widgets_values.length >= convList.length) {
          widgetDict = {};
          for (let index = 0; index < convList.length; index++) {
            if (convList[index]) widgetDict[convList[index]] = info.widgets_values[index];
          }
        }
      }
      if (widgetDict.videopreview?.params?.force_size) delete widgetDict.videopreview.params.force_size;
      const inputs = {};
      for (const input of this.inputs) inputs[input.name] = input;
      if (widgetDict.length === undefined) {
        for (const widget of this.widgets) {
          if (widget.type === "button") continue;
          if (widget.name in widgetDict) {
            widget.value = widgetDict[widget.name];
            widget.callback?.(widget.value);
          } else {
            const nodeInputs = LiteGraph.getNodeType(this.type).nodeData.input;
            let initialValue = null;
            if (nodeInputs?.required?.hasOwnProperty(widget.name)) {
              if (nodeInputs.required[widget.name][1]?.hasOwnProperty("default")) initialValue = nodeInputs.required[widget.name][1].default;
              else if (nodeInputs.required[widget.name][0].length) initialValue = nodeInputs.required[widget.name][0][0];
            } else if (nodeInputs?.optional?.hasOwnProperty(widget.name)) {
              if (nodeInputs.optional[widget.name][1]?.hasOwnProperty("default")) initialValue = nodeInputs.optional[widget.name][1].default;
              else if (nodeInputs.optional[widget.name][0].length) initialValue = nodeInputs.optional[widget.name][0][0];
            }
            if (initialValue) {
              widget.value = initialValue;
              widget.callback?.(widget.value);
            }
          }
          if (widget.name in inputs && widget.config) setWidgetConfig(inputs[widget.name], widget.config);
        }
      } else if (info.widgets_values.length !== this.widgets.length) {
        app.ui.dialog.show(`Failed to restore node: ${this.title}\nPlease remove and re-add it.`);
        this.bgcolor = "#C00";
      }
    });
    chainCallback(this, "onSerialize", function (info) {
      info.widgets_values = {};
      if (!this.widgets) return;
      for (const widget of this.widgets) info.widgets_values[widget.name] = widget.value;
    });
  });
}

function useVhsNodeBehavior(nodeType, nodeData) {
  // This is the node-specific portion of VHS.core.js' shared VHS setup.  It
  // keeps the original Video Combine numeric widgets and dynamic-widget input
  // configuration instead of substituting ComfyUI defaults.
  // Also normalize cached pre-v2.10.5 schemas so the upgraded frontend can
  // show a widget AND a socket before the user's backend has restarted.
  const frameRate = nodeData.input?.optional?.frame_rate ?? nodeData.input?.required?.frame_rate;
  if (frameRate) {
    frameRate[1] ??= {};
    frameRate[1].socketless = false;
  }
  for (const input of Object.values({ ...nodeData.input?.required, ...nodeData.input?.optional })) {
    if (["INT", "FLOAT"].includes(input[0])) {
      input[1] ??= {};
      input[1].widgetType ??= `${WIDGET_PREFIX}${input[0]}`;
    }
  }
  chainCallback(nodeType.prototype, "onNodeCreated", function () {
    const originalAddInput = this.addInput;
    this.addInput = function (name, type, options) {
      if (options?.widget) {
        const widget = this.widgets.find((item) => item.name === name);
        if (widget?.config) {
          type = widget.config[0];
          if (type === "FLOAT") type = "FLOAT,INT";
          setWidgetConfig(options, widget.config);
        }
      }
      return originalAddInput.apply(this, [name, type, options]);
    };
  });
}

function fitHeight(node) {
  node.setSize([node.size[0], node.computeSize([node.size[0], node.size[1]])[1]]);
  node.graph?.setDirtyCanvas(true);
}

function startDraggingItems(node, pointer) {
  app.canvas.emitBeforeChange();
  app.canvas.graph?.beforeChange();
  pointer.finally = () => {
    app.canvas.isDragging = false;
    app.canvas.graph?.afterChange();
    app.canvas.emitAfterChange();
  };
  app.canvas.processSelect(node, pointer.eDown, true);
  app.canvas.isDragging = true;
}

function processDraggedItems(event) {
  if (event.shiftKey || LiteGraph.alwaysSnapToGrid) app.canvas?.graph?.snapToGrid(app.canvas.selectedItems);
  app.canvas.dirty_canvas = true;
  app.canvas.dirty_bgcanvas = true;
  app.canvas.onNodeMoved?.(Object.values(app.canvas.selectedItems ?? {})[0]);
}

function allowDragFromWidget(widget) {
  widget.onPointerDown = function (pointer, node) {
    pointer.onDragStart = () => startDraggingItems(node, pointer);
    pointer.onDragEnd = processDraggedItems;
    app.canvas.dirty_canvas = true;
    return true;
  };
}

function addVAEInputToggle(nodeType) {
  chainCallback(nodeType.prototype, "onNodeCreated", function () {
    this.reject_ue_connection = (input) => input?.name === "vae";
  });
  chainCallback(nodeType.prototype, "onConnectionsChange", function (contype, slot, iscon, linkInfo) {
    if (contype !== LiteGraph.INPUT || slot !== 3 || this.inputs[3].type !== "VAE") return;
    if (iscon && linkInfo) {
      if (this.linkTimeout) {
        clearTimeout(this.linkTimeout);
        this.linkTimeout = false;
      } else if (this.inputs[0].type === "IMAGE") {
        this.linkTimeout = setTimeout(() => {
          if (this.inputs[0].type !== "IMAGE") return;
          this.linkTimeout = false;
          this.disconnectInput(0);
        }, 50);
      }
      this.inputs[0].type = "LATENT";
    } else {
      if (this.inputs[0].type === "LATENT") {
        this.linkTimeout = setTimeout(() => {
          this.linkTimeout = false;
          this.disconnectInput(0);
        }, 50);
      }
      this.inputs[0].type = "IMAGE";
    }
  });
}

function addDateFormatting(nodeType, field) {
  chainCallback(nodeType.prototype, "onNodeCreated", function () {
    const widget = this.widgets.find((item) => item.name === field);
    widget.serializeValue = () => applyTextReplacements(app, widget.value);
  });
}

function addVideoPreview(nodeType, isInput = true) {
  chainCallback(nodeType.prototype, "onNodeCreated", function () {
    const element = document.createElement("div");
    const previewNode = this;
    const previewWidget = this.addDOMWidget("videopreview", "preview", element, {
      serialize: false,
      hideOnZoom: false,
      getValue() { return element.value; },
      setValue(value) { element.value = value; },
    });
    allowDragFromWidget(previewWidget);
    previewWidget.computeSize = function (width) {
      if (this.aspectRatio && !this.parentEl.hidden) {
        let height = (previewNode.size[0] - 20) / this.aspectRatio + 10;
        if (!(height > 0)) height = 0;
        this.computedHeight = height + 10;
        return [width, height];
      }
      return [width, -4];
    };
    element.addEventListener("contextmenu", (event) => { event.preventDefault(); return app.canvas._mousedown_callback(event); }, true);
    element.addEventListener("pointerdown", (event) => { event.preventDefault(); return app.canvas._mousedown_callback(event); }, true);
    element.addEventListener("mousewheel", (event) => { event.preventDefault(); return app.canvas._mousewheel_callback(event); }, true);
    element.addEventListener("pointermove", (event) => { event.preventDefault(); return app.canvas._mousemove_callback(event); }, true);
    element.addEventListener("pointerup", (event) => { event.preventDefault(); return app.canvas._mouseup_callback(event); }, true);
    element.addEventListener("dragover", (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      app.dragOverNode = this;
    });

    previewWidget.value = { hidden: false, paused: false, params: {}, muted: app.ui.settings.getSettingValue("VHS.DefaultMute") };
    previewWidget.parentEl = document.createElement("div");
    previewWidget.parentEl.className = "vhs_preview";
    previewWidget.parentEl.style.width = "100%";
    element.appendChild(previewWidget.parentEl);
    previewWidget.videoEl = document.createElement("video");
    previewWidget.videoEl.controls = false;
    previewWidget.videoEl.loop = true;
    previewWidget.videoEl.muted = true;
    previewWidget.videoEl.style.width = "100%";
    previewWidget.videoEl.hidden = true; // an empty video still takes up space in Vue nodes
    previewWidget.videoEl.addEventListener("loadedmetadata", () => {
      previewWidget.aspectRatio = previewWidget.videoEl.videoWidth / previewWidget.videoEl.videoHeight;
      fitHeight(this);
    });
    previewWidget.videoEl.addEventListener("error", () => {
      previewWidget.parentEl.hidden = true;
      fitHeight(this);
    });
    previewWidget.videoEl.onmouseenter = () => { previewWidget.videoEl.muted = previewWidget.value.muted; };
    previewWidget.videoEl.onmouseleave = () => { previewWidget.videoEl.muted = true; };
    previewWidget.imgEl = document.createElement("img");
    previewWidget.imgEl.style.width = "100%";
    previewWidget.imgEl.hidden = true;
    previewWidget.imgEl.onload = () => {
      previewWidget.aspectRatio = previewWidget.imgEl.naturalWidth / previewWidget.imgEl.naturalHeight;
      fitHeight(this);
    };
    previewWidget.parentEl.appendChild(previewWidget.videoEl);
    previewWidget.parentEl.appendChild(previewWidget.imgEl);

    let timeout = null;
    this.updateParameters = (params, forceUpdate) => {
      if (!previewWidget.value.params) {
        if (typeof previewWidget.value !== "object") previewWidget.value = { hidden: false, paused: false };
        previewWidget.value.params = {};
      }
      if (!Object.entries(params).some(([key, value]) => previewWidget.value.params[key] !== value)) return;
      Object.assign(previewWidget.value.params, params);
      if (!forceUpdate && app.ui.settings.getSettingValue("VHS.AdvancedPreviews") === "Never") return;
      if (timeout) clearTimeout(timeout);
      if (forceUpdate) previewWidget.updateSource();
      else timeout = setTimeout(() => previewWidget.updateSource(), 100);
    };
    previewWidget.updateSource = function () {
      if (this.value.params === undefined) return;
      const params = { ...this.value.params, timestamp: Date.now() };
      let advancedPreviews = app.ui.settings.getSettingValue("VHS.AdvancedPreviews");
      if (advancedPreviews === "Never") advancedPreviews = false;
      else if (advancedPreviews === "Input Only") advancedPreviews = isInput;
      else advancedPreviews = true;
      this.parentEl.hidden = this.value.hidden;
      if (params.format?.split("/")[0] === "video" || advancedPreviews && params.format?.split("/")[1] === "gif" || params.format === "folder") {
        this.videoEl.autoplay = !this.value.paused && !this.value.hidden;
        if (!advancedPreviews) this.videoEl.src = api.apiURL(`/view?${new URLSearchParams(params)}`);
        else {
          let targetWidth = (previewNode.size[0] - 20) * 2 || 256;
          const minWidth = app.ui.settings.getSettingValue("VHS.AdvancedPreviewsMinWidth");
          if (targetWidth < minWidth) targetWidth = minWidth;
          if (!params.custom_width || !params.custom_height) params.force_size = `${targetWidth}x?`;
          else params.force_size = `${targetWidth}x${targetWidth / (params.custom_width / params.custom_height)}`;
          params.deadline = app.ui.settings.getSettingValue("VHS.AdvancedPreviewsDeadline");
          this.videoEl.src = api.apiURL(`/feihou-vhs/viewvideo?${new URLSearchParams(params)}`);
        }
        this.videoEl.hidden = false;
        this.imgEl.hidden = true;
      } else if (params.format?.split("/")[0] === "image") {
        this.imgEl.src = api.apiURL(`/view?${new URLSearchParams(params)}`);
        this.videoEl.hidden = true;
        this.imgEl.hidden = false;
      }
      delete previewNode.video_query;
      const doQuery = async () => {
        if (!previewWidget?.value?.params?.filename) return;
        try {
          const response = await fetch(api.apiURL(`/feihou-vhs/queryvideo?${new URLSearchParams(previewWidget.value.params)}`));
          previewNode.video_query = await response.json();
        } catch (_) { /* optional VHS video-information endpoint */ }
      };
      doQuery();
    };
    previewWidget.callback = previewWidget.updateSource;
  });
}

let copiedPath = undefined;
function addPreviewOptions(nodeType) {
  chainCallback(nodeType.prototype, "getExtraMenuOptions", function (_, options) {
    const previewWidget = this.widgets.find((widget) => widget.name === "videopreview");
    const newOptions = [];
    let url = null;
    if (previewWidget.videoEl?.hidden === false && previewWidget.videoEl.src) {
      if (["input", "output", "temp"].includes(previewWidget.value.params.type)) {
        url = api.apiURL(`/view?${new URLSearchParams(previewWidget.value.params)}`).replace("%2503d", "001");
      }
    } else if (previewWidget.imgEl?.hidden === false && previewWidget.imgEl.src) url = new URL(previewWidget.imgEl.src);
    if (this.video_query?.source) {
      const source = this.video_query.source;
      newOptions.push({ content: `${source.size.join("x")}@${source.fps}fps ${source.frames}frames`, disabled: true });
    }
    if (url) {
      newOptions.push({ content: "Open preview", callback: () => window.open(url, "_blank") });
      newOptions.push({ content: "Save preview", callback: () => {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.setAttribute("download", previewWidget.value.params.filename);
        document.body.append(anchor);
        anchor.click();
        requestAnimationFrame(() => anchor.remove());
      }});
      if (previewWidget.value.params.fullpath) {
        copiedPath = previewWidget.value.params.fullpath;
        newOptions.push({ content: "Copy output filepath", callback: async () => navigator.clipboard.writeText(previewWidget.value.params.fullpath) });
      }
      if (previewWidget.value.params.workflow) {
        const workflowParams = { ...previewWidget.value.params, filename: previewWidget.value.params.workflow };
        newOptions.push({ content: "Save workflow image", callback: () => {
          const anchor = document.createElement("a");
          anchor.href = api.apiURL(`/view?${new URLSearchParams(workflowParams)}`);
          anchor.setAttribute("download", previewWidget.value.params.workflow);
          document.body.append(anchor);
          anchor.click();
          requestAnimationFrame(() => anchor.remove());
        }});
      }
    }
    if (previewWidget.videoEl.hidden === false) {
      newOptions.push({ content: `${previewWidget.value.paused ? "Resume" : "Pause"} preview`, callback: () => {
        if (previewWidget.value.paused) previewWidget.videoEl.play(); else previewWidget.videoEl.pause();
        previewWidget.value.paused = !previewWidget.value.paused;
      }});
    }
    newOptions.push({ content: `${previewWidget.value.hidden ? "Show" : "Hide"} preview`, callback: () => {
      if (!previewWidget.videoEl.hidden && !previewWidget.value.hidden) previewWidget.videoEl.pause();
      else if (previewWidget.value.hidden && !previewWidget.videoEl.hidden && !previewWidget.value.paused) previewWidget.videoEl.play();
      previewWidget.value.hidden = !previewWidget.value.hidden;
      previewWidget.parentEl.hidden = previewWidget.value.hidden;
      fitHeight(this);
    }});
    newOptions.push({ content: "Sync preview", callback: () => {
      for (const preview of document.getElementsByClassName("vhs_preview")) {
        for (const child of preview.children) {
          if (child.tagName === "VIDEO") child.currentTime = 0;
          else if (child.tagName === "IMG") child.src = child.src;
        }
      }
    }});
    newOptions.push({ content: `${previewWidget.value.muted ? "Unmute" : "Mute"} Preview`, callback: () => { previewWidget.value.muted = !previewWidget.value.muted; } });
    if (options.length > 0 && options[0] !== null && newOptions.length > 0) newOptions.push(null);
    options.unshift(...newOptions);
  });
}

function addFormatWidgets(nodeType) {
  chainCallback(nodeType.prototype, "onNodeCreated", function () {
    let formatWidget = null;
    let formatWidgetIndex = -1;
    for (let index = 0; index < this.widgets.length; index++) {
      if (this.widgets[index].name === "format") {
        formatWidget = this.widgets[index];
        formatWidgetIndex = index + 1;
        break;
      }
    }
    let formatWidgetsCount = 0;
    chainCallback(formatWidget, "callback", (value) => {
      const nodeInputs = LiteGraph.registered_node_types[this.type]?.nodeData?.input;
      const formats = (nodeInputs?.required?.format ?? nodeInputs?.optional?.format)?.[1]?.formats;
      const newWidgets = [];
      if (formats?.[value]) {
        for (const definition of formats[value]) {
          let type = definition[2]?.widgetType ?? definition[1];
          if (Array.isArray(type)) type = "COMBO";
          app.widgets[type](this, definition[0], definition.slice(1), app);
          const widget = this.widgets.pop();
          widget.config = definition.slice(1);
          newWidgets.push(widget);
        }
      }
      const removed = this.widgets.splice(formatWidgetIndex, formatWidgetsCount, ...newWidgets);
      const newNames = new Set(newWidgets.map((widget) => widget.name));
      for (const widget of removed) {
        widget?.onRemove?.();
        if (newNames.has(widget.name)) continue;
        const slot = this.inputs.findIndex((input) => input.name === widget.name);
        if (slot >= 0) this.removeInput(slot);
      }
      for (const widget of newWidgets) {
        const existingInput = this.inputs.find((input) => input.name === widget.name);
        if (existingInput) setWidgetConfig(existingInput, widget.config);
        else this.addInput(widget.name, widget.config[0], { widget: { name: widget.name } });
      }
      fitHeight(this);
      formatWidgetsCount = newWidgets.length;
    });
  });
}

app.registerExtension({
  name: "FeiHou.VideoCombineV2",
  getCustomWidgets() {
    return {
      [`${WIDGET_PREFIX}FLOAT`](node, inputName, inputData) {
        return createVhsNumberWidget(node, inputName, inputData, false);
      },
      [`${WIDGET_PREFIX}INT`](node, inputName, inputData) {
        return createVhsNumberWidget(node, inputName, inputData, true);
      },
    };
  },
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_NAME) return;
    useKVState(nodeType);
    useVhsNodeBehavior(nodeType, nodeData);
    // Run after the normal configure callbacks so a missing legacy widget is
    // repaired before the workflow is displayed or saved again.
    chainCallback(nodeType.prototype, "onNodeCreated", function () {
      ensureFrameRateWidget(this);
      chainCallback(this, "onConfigure", function (info) {
        ensureFrameRateWidget(this, info);
      });
    });
    addDateFormatting(nodeType, "filename_prefix");
    chainCallback(nodeType.prototype, "onExecuted", function (message) {
      if (message?.gifs) this.updateParameters(message.gifs[0], true);
    });
    addVideoPreview(nodeType, false);
    addPreviewOptions(nodeType);
    addFormatWidgets(nodeType);
    addVAEInputToggle(nodeType);
  },
});
