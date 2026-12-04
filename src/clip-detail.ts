import { invoke } from "@tauri-apps/api/core";
import Viewer from "viewerjs";
import "viewerjs/dist/viewer.css";
import { icons } from "./icons";

export interface DetailClip {
  id: number;
  kind: string;
  preview: string;
}

let activeOverlay: HTMLDivElement | null = null;
let activeViewer: Viewer | null = null;
let previousFocus: HTMLElement | null = null;
let activeDetailCleanup: (() => void) | null = null;

export function isClipDetailOpen(): boolean {
  return activeOverlay !== null;
}

export function closeClipDetail() {
  if (!activeOverlay) return;
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => undefined);
  }
  activeDetailCleanup?.();
  activeDetailCleanup = null;
  activeViewer?.destroy();
  activeViewer = null;
  activeOverlay.remove();
  activeOverlay = null;
  if (previousFocus?.isConnected) previousFocus.focus();
  previousFocus = null;
}

/** 详情标题栏拖动；尺寸变化或主窗口缩放后，把详情重新钳制在可视区域内。 */
function enableDetailMove(
  box: HTMLElement,
  header: HTMLElement,
  onResize?: () => void,
): () => void {
  let dragging = false;
  let pointerId = -1;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;

  const clampPosition = () => {
    if (box.style.position !== "absolute") return;
    const rect = box.getBoundingClientRect();
    const maxLeft = Math.max(10, window.innerWidth - rect.width - 10);
    const maxTop = Math.max(10, window.innerHeight - rect.height - 10);
    const left = Math.min(maxLeft, Math.max(10, rect.left));
    const top = Math.min(maxTop, Math.max(10, rect.top));
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  };

  const resizeObserver = new ResizeObserver(() => {
    clampPosition();
    onResize?.();
  });
  resizeObserver.observe(box);
  window.addEventListener("resize", clampPosition);

  header.onpointerdown = (event) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    event.preventDefault();
    const rect = box.getBoundingClientRect();
    // 初始由 flex 居中；首次拖动时切换为绝对定位，之后保留用户摆放的位置
    box.style.position = "absolute";
    box.style.left = `${rect.left}px`;
    box.style.top = `${rect.top}px`;
    dragging = true;
    pointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    startLeft = rect.left;
    startTop = rect.top;
    header.setPointerCapture(pointerId);
  };
  header.onpointermove = (event) => {
    if (!dragging || event.pointerId !== pointerId) return;
    const maxLeft = Math.max(10, window.innerWidth - box.offsetWidth - 10);
    const maxTop = Math.max(10, window.innerHeight - box.offsetHeight - 10);
    box.style.left = `${Math.min(maxLeft, Math.max(10, startLeft + event.clientX - startX))}px`;
    box.style.top = `${Math.min(maxTop, Math.max(10, startTop + event.clientY - startY))}px`;
  };
  const stopDrag = (event: PointerEvent) => {
    if (!dragging || event.pointerId !== pointerId) return;
    dragging = false;
    if (header.hasPointerCapture(pointerId)) header.releasePointerCapture(pointerId);
    pointerId = -1;
  };
  header.onpointerup = stopDrag;
  header.onpointercancel = stopDrag;

  return () => {
    resizeObserver.disconnect();
    window.removeEventListener("resize", clampPosition);
  };
}

/** 文字 / 剪贴板图片的应用内详情；文件仍由主面板调用系统默认应用打开。 */
export async function openClipDetail(clip: DetailClip, onSave: () => Promise<void>) {
  closeClipDetail();
  previousFocus = document.activeElement as HTMLElement | null;

  const overlay = document.createElement("div");
  overlay.className = "clip-detail-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", clip.kind === "image" ? "图片详情" : "文字详情");
  activeOverlay = overlay;

  const box = document.createElement("section");
  box.className = `clip-detail-box ${clip.kind === "image" ? "image" : "text"}`;

  const header = document.createElement("header");
  header.className = "clip-detail-header";
  const title = document.createElement("strong");
  title.textContent = clip.kind === "image" ? "图片详情" : "文字详情";

  const actions = document.createElement("div");
  actions.className = "clip-detail-actions";
  const saveBtn = document.createElement("button");
  saveBtn.className = "btn small";
  saveBtn.classList.add("clip-detail-save");
  saveBtn.innerHTML = `${icons.download}<span>另存为</span>`;
  saveBtn.title = "另存为";
  saveBtn.onclick = async () => {
    saveBtn.disabled = true;
    try {
      await onSave();
    } finally {
      if (saveBtn.isConnected) saveBtn.disabled = false;
    }
  };

  const closeBtn = document.createElement("button");
  closeBtn.className = "icon-btn clip-detail-close";
  closeBtn.innerHTML = icons.x;
  closeBtn.title = "关闭详情";
  closeBtn.setAttribute("aria-label", "关闭详情");
  closeBtn.onclick = closeClipDetail;
  actions.append(saveBtn, closeBtn);
  header.append(title, actions);
  box.appendChild(header);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  header.title = "拖动移动详情窗口；拖动右下角调整大小";
  activeDetailCleanup = enableDetailMove(
    box,
    header,
    clip.kind === "image"
      ? () => window.dispatchEvent(new Event("resize"))
      : undefined,
  );

  overlay.onmousedown = (event) => {
    if (event.target === overlay) closeClipDetail();
  };

  try {
    if (clip.kind === "text") {
      const content = await invoke<string>("get_clip_text", { id: clip.id });
      if (overlay !== activeOverlay) return;
      const textarea = document.createElement("textarea");
      textarea.className = "clip-detail-text";
      textarea.value = content;
      textarea.readOnly = true;
      textarea.spellcheck = false;
      textarea.setAttribute("aria-label", "完整文字内容（只读）");
      box.appendChild(textarea);
      textarea.focus();
    } else if (clip.kind === "image") {
      const b64 = await invoke<string | null>("get_clip_image", { id: clip.id });
      if (overlay !== activeOverlay) return;
      if (!b64) throw new Error("图片数据为空");
      const stage = document.createElement("div");
      stage.className = "clip-image-stage";
      const image = document.createElement("img");
      image.src = `data:image/png;base64,${b64}`;
      image.alt = clip.preview;
      stage.appendChild(image);
      box.appendChild(stage);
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
    } else {
      throw new Error("该类型不支持应用内详情");
    }
  } catch (error) {
    if (overlay === activeOverlay) closeClipDetail();
    throw error;
  }
}
