import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import Viewer from "viewerjs";
import "viewerjs/dist/viewer.css";
import { alertDialog } from "./confirm";
import { applyAppearance, AppConfig, loadConfig } from "./config";
import { icons } from "./icons";
import { initLockGuard } from "./lock";
import { saveClipAs } from "./save-as";

interface DetailRequest {
  id: number;
  kind: string;
}

const titleEl = document.querySelector<HTMLElement>("#detail-title")!;
const contentEl = document.querySelector<HTMLElement>("#detail-content")!;
const saveBtn = document.querySelector<HTMLButtonElement>("#detail-save")!;
const closeBtn = document.querySelector<HTMLButtonElement>("#detail-close")!;
const currentWindow = getCurrentWindow();

let currentRequest: DetailRequest | null = null;
let activeViewer: Viewer | null = null;
let renderGeneration = 0;

saveBtn.innerHTML = `${icons.download}<span>另存为</span>`;
closeBtn.innerHTML = icons.x;
closeBtn.onclick = () => currentWindow.close();

saveBtn.onclick = async () => {
  if (!currentRequest) return;
  saveBtn.disabled = true;
  try {
    // 独立窗口打开系统对话框无需临时钉住主面板
    await saveClipAs(currentRequest, false);
  } finally {
    if (saveBtn.isConnected) saveBtn.disabled = false;
  }
};

async function renderDetail(request: DetailRequest) {
  const generation = ++renderGeneration;
  currentRequest = request;
  activeViewer?.destroy();
  activeViewer = null;
  contentEl.innerHTML = "";
  contentEl.className = request.kind === "image" ? "detail-content image" : "detail-content text";
  const title = request.kind === "image" ? "图片详情" : "文字详情";
  titleEl.textContent = title;
  saveBtn.disabled = false;

  try {
    if (request.kind === "text") {
      const content = await invoke<string>("get_clip_text", { id: request.id });
      if (generation !== renderGeneration) return;
      const textarea = document.createElement("textarea");
      textarea.className = "clip-detail-text";
      textarea.value = content;
      textarea.readOnly = true;
      textarea.spellcheck = false;
      textarea.setAttribute("aria-label", "完整文字内容（只读）");
      contentEl.appendChild(textarea);
      textarea.focus();
    } else if (request.kind === "image") {
      const b64 = await invoke<string | null>("get_clip_image", { id: request.id });
      if (generation !== renderGeneration) return;
      if (!b64) throw new Error("图片数据为空");
      const stage = document.createElement("div");
      stage.className = "clip-image-stage";
      const image = document.createElement("img");
      image.src = `data:image/png;base64,${b64}`;
      image.alt = "剪贴板图片";
      stage.appendChild(image);
      contentEl.appendChild(stage);
      activeViewer = new Viewer(image, {
        inline: true,
        button: false,
        navbar: false,
        title: false,
        fullscreen: true,
        keyboard: true,
        movable: true,
        zoomable: true,
        rotatable: true,
        scalable: true,
        zoomOnWheel: true,
        initialCoverage: 0.9,
        minZoomRatio: 0.1,
        maxZoomRatio: 20,
        toolbar: {
          zoomIn: "medium",
          zoomOut: "medium",
          oneToOne: "medium",
          reset: "medium",
          rotateLeft: "medium",
          rotateRight: "medium",
          flipHorizontal: "medium",
          flipVertical: "medium",
        },
      });
      closeBtn.focus();
    }
  } catch (error) {
    if (generation !== renderGeneration) return;
    contentEl.className = "detail-content empty";
    contentEl.textContent = `加载详情失败：${error}`;
  }
}

// ESC：图片全屏时先退出全屏，否则关闭（后端统一改为隐藏）独立详情窗口
document.addEventListener("keydown", async (event) => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const lock = document.querySelector<HTMLElement>(".lock-overlay");
  if ((lock && !lock.hidden) || document.querySelector(".confirm-overlay")) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (document.fullscreenElement) {
    await document.exitFullscreen().catch(() => undefined);
  } else {
    await currentWindow.close();
  }
});

(async () => {
  const config = await loadConfig();
  applyAppearance(config);
  listen<AppConfig>("config-changed", (event) => applyAppearance(event.payload));
  await initLockGuard();
  await listen<DetailRequest>("open-detail", (event) => renderDetail(event.payload));
  const initial = await invoke<DetailRequest | null>("get_clip_detail_request");
  if (initial) await renderDetail(initial);
})().catch((error) => {
  contentEl.className = "detail-content empty";
  contentEl.textContent = `初始化详情窗口失败：${error}`;
  alertDialog(`初始化详情窗口失败：${error}`);
});
