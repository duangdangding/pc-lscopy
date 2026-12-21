import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { applyAppearance, applyWindowEffect, applyWindowBackground, AppConfig, DEFAULT_HOTKEY, formatHotkey, isMac, loadConfig, watchTabsFade } from "./config";
import { alertDialog, choiceDialog, confirmDialog } from "./confirm";
import { initLockGuard } from "./lock";
import { icons } from "./icons";
import { autoCheckEnabled, checkUpdate } from "./updater";
import { saveClipAs } from "./save-as";

// macOS 无边框窗口没有系统圆角（Windows 由 DWM 自动圆角）：给 <html> 加 .mac，
// styles.css 据此把面板裁成圆角（与后端 Vibrancy 的 10px 一致）
if (isMac) document.documentElement.classList.add("mac");

interface Clip {
  id: number;
  kind: string; // "text" | "image" | "file"
  category: string; // 后端分类："text" | "image" | "video" | "office" | "file"
  preview: string;
  text_preview: string | null; // 图文记录的文字预览；纯图片为 null
  image_b64: string | null;
  url: string | null;
  pinned: boolean;
  created_at: number; // 秒
  match_ranges: [number, number][]; // 搜索命中区间（码点索引，左闭右开），高亮用
}

const listEl = document.querySelector<HTMLDivElement>("#list")!;
const emptyEl = document.querySelector<HTMLDivElement>("#empty")!;
const searchEl = document.querySelector<HTMLInputElement>("#search")!;
const hintEl = document.querySelector<HTMLDivElement>("#hint")!;
const tabsEl = document.querySelector<HTMLElement>("#tabs")!;
const multiBarEl = document.querySelector<HTMLDivElement>("#multi-bar")!;
const multiCountEl = document.querySelector<HTMLSpanElement>("#multi-count")!;
const multiPinEl = document.querySelector<HTMLButtonElement>("#multi-pin")!;
// 标签过多溢出时，右侧渐变遮罩提示可横向滚动
watchTabsFade(tabsEl);

let keyword = "";
let searchTimer: number | undefined;
let clips: Clip[] = [];
let selected = 0; // 键盘 / 鼠标所在的当前条目
const checkedIds = new Set<number>(); // 多选条目；与当前条目 selected 相互独立
let config: AppConfig | null = null;

// 主面板始终在背景应用范围内（设置/互传文件窗口各有开关，见 config.ts）
const applyBackground = (bg: AppConfig["background"] | undefined) =>
  applyWindowBackground(bg, true);
// 上次渲染的内容签名（id + 置顶态）：唤起面板时若内容没变，直接渲染不播入场动画，避免闪一下
let lastRenderSig = "";
// 面板唤起时置位：下一次 refresh 且内容有变化才播交错入场
let animateOnNextRender = false;

// ---------- 类型标签页：全部 / 图片 / 视频 / 文字 / 办公 / 其他 ----------
// 分类由后端 category 字段给出："text" 纯文本 | "image" 图片 | "video" 视频 | "office" 办公/文本文件 | "file" 其他文件
type TabKey = "all" | "image" | "video" | "text" | "office" | "other";
const TAB_LIMITS: Record<TabKey, number> = {
  all: 500,
  image: 100,
  video: 100,
  text: 500,
  office: 100,
  other: 100,
};
let activeTab: TabKey = "all";

function matchTab(c: Clip): boolean {
  switch (activeTab) {
    case "image": return c.category === "image";
    case "text": return c.category === "text";
    case "office": return c.category === "office";
    case "video": return c.category === "video";
    case "other": return c.category === "file";
    default: return true;
  }
}

tabsEl.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
  btn.onclick = () => {
    if (btn.dataset.tab === activeTab) return;
    activeTab = (btn.dataset.tab as TabKey) || "all";
    checkedIds.clear(); // 切换筛选范围时取消多选，避免操作不可见记录
    tabsEl.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    btn.classList.add("active");
    refresh();
  };
});

// ---------- 标签页数量徽标：显示当前搜索条件下各类型可展示的条数（非数据库总数） ----------
function updateTabCounts(all: Clip[]) {
  const counts: Record<TabKey, number> = {
    all: Math.min(all.length, TAB_LIMITS.all),
    image: 0,
    video: 0,
    text: 0,
    office: 0,
    other: 0,
  };
  for (const c of all) {
    if (c.category === "image") counts.image++;
    else if (c.category === "video") counts.video++;
    else if (c.category === "text") counts.text++;
    else if (c.category === "office") counts.office++;
    else counts.other++;
  }
  tabsEl.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
    const key = (btn.dataset.tab as TabKey) || "all";
    const n = Math.min(counts[key] ?? 0, TAB_LIMITS[key]);
    let badge = btn.querySelector<HTMLSpanElement>(".tab-count");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "tab-count";
      btn.appendChild(badge);
    }
    badge.textContent = n > 0 ? String(n) : "";
  });
}

// ---------- 图片缩略图懒加载：进入可视区域才取回数据，带缓存 ----------
const imageCache = new Map<number, string>();

async function loadThumb(el: HTMLElement, id: number) {
  let b64 = imageCache.get(id);
  if (!b64) {
    b64 = (await invoke<string | null>("get_clip_image", { id })) ?? undefined;
    if (b64) {
      if (imageCache.size > 50) imageCache.clear(); // 简单上限，防止无限增长
      imageCache.set(id, b64);
    }
  }
  if (!b64 || !el.isConnected) return;
  const img = document.createElement("img");
  img.src = `data:image/png;base64,${b64}`;
  img.className = "clip-thumb";
  el.replaceWith(img);
}

const imgObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      imgObserver.unobserve(e.target);
      const el = e.target as HTMLElement;
      loadThumb(el, Number(el.dataset.imgId));
    }
  },
  { root: listEl, rootMargin: "200px" } // 提前 200px 预加载
);

function fmtTime(ts: number): string {
  const d = new Date(ts * 1000);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

// 渲染预览文本：有搜索命中区间时把命中片段包进 <mark> 高亮（区间是码点索引，用 Array.from 对齐）
function renderPreview(el: HTMLElement, c: Clip, text = c.preview) {
  const ranges = c.match_ranges;
  if (!ranges || !ranges.length) {
    el.textContent = text;
    return;
  }
  const chars = Array.from(text);
  let cur = 0;
  for (const [s, e] of ranges) {
    if (s > cur) el.append(document.createTextNode(chars.slice(cur, s).join("")));
    const mark = document.createElement("mark");
    mark.textContent = chars.slice(s, e).join("");
    el.append(mark);
    cur = Math.max(cur, e);
  }
  if (cur < chars.length) {
    el.append(document.createTextNode(chars.slice(cur).join("")));
  }
}

function updateHint() {
  const hk = formatHotkey(config?.hotkey || DEFAULT_HOTKEY);
  if (checkedIds.size) {
    hintEl.textContent = `已选 ${checkedIds.size} 条 · 空格 选择/取消 · Enter 合并粘贴 · Delete 删除 · Esc 取消多选`;
    return;
  }
  hintEl.textContent = panelPinned
    ? `📌 已钉住 · ↑↓ 选择 · 空格 多选 · Enter 粘贴 · Esc 关闭 · ${hk} 呼出/隐藏`
    : `↑↓ 选择 · 空格 多选 · Enter 粘贴 · Esc 清空/关闭 · 右键仅复制 · ${hk} 呼出/隐藏`;
}

function updateMultiBar() {
  const selectedClips = clips.filter((c) => checkedIds.has(c.id));
  multiBarEl.hidden = selectedClips.length === 0;
  multiCountEl.textContent = `已选 ${selectedClips.length} 条`;
  const allPinned = selectedClips.length > 0 && selectedClips.every((c) => c.pinned);
  multiPinEl.textContent = allPinned ? "取消置顶" : "置顶";
  multiPinEl.title = allPinned ? "取消选中记录的置顶" : "将选中记录全部置顶";
  updateHint();
}

function clearChecked() {
  if (!checkedIds.size) return;
  checkedIds.clear();
  applySelection();
}

function toggleChecked(c: Clip) {
  if (checkedIds.has(c.id)) checkedIds.delete(c.id);
  else checkedIds.add(c.id);
  applySelection();
}

function checkedClips(): Clip[] {
  // 合并顺序与当前列表一致（置顶优先，其次按时间倒序），不是勾选先后顺序
  return clips.filter((c) => checkedIds.has(c.id));
}

// 空列表提示：无搜索词时引导复制（快捷键按平台显示，mac 为 ⌘C），有搜索词时提示无匹配
function updateEmpty() {
  const kw = keyword.trim();
  emptyEl.classList.toggle("search-empty", !!kw);
  emptyEl.textContent = kw
    ? `没有找到包含「${kw}」的记录`
    : `暂无记录，复制点什么试试 (${isMac ? "⌘C" : "Ctrl+C"})`;
}

// ---------- 面板钉住：钉住后失焦/粘贴都不自动隐藏 ----------
const pinBtn = document.querySelector<HTMLButtonElement>("#btn-pin")!;
let panelPinned = false;

function applyPinState() {
  pinBtn.classList.toggle("active", panelPinned);
  pinBtn.title = panelPinned
    ? "取消钉住（恢复失焦自动隐藏）"
    : "钉在桌面上（失焦不自动隐藏）";
  updateHint();
}

pinBtn.onclick = async () => {
  panelPinned = !panelPinned;
  await invoke("set_panel_pinned", { pinned: panelPinned });
  applyPinState();
};

// ---------- 无边框窗口拖动：工具栏/底栏空白处按住左键拖动 ----------
function enableDrag(el: HTMLElement) {
  el.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    // 输入框、按钮、开关等交互元素上不触发拖动
    if (t.closest("input, button, label, select, textarea, a")) return;
    e.preventDefault();
    // 走后端命令：拖动期间置 dragging 标记，防止瞬时失焦把面板隐藏
    invoke("start_drag");
  });
}
enableDrag(document.querySelector<HTMLElement>(".toolbar")!);
enableDrag(document.querySelector<HTMLElement>(".footer")!);

// ---------- 窗口缩放：拖右缘/下缘/右下角调整长宽 ----------
document.querySelectorAll<HTMLElement>(".resize-handle").forEach((el) => {
  el.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const dir = (el.dataset.dir || "SouthEast") as
      | "East"
      | "South"
      | "SouthEast";
    getCurrentWindow().startResizeDragging(dir);
  });
});

function applySelection() {
  const items = listEl.querySelectorAll<HTMLDivElement>(".clip-item");
  items.forEach((el, i) => {
    const c = clips[i];
    const checked = !!c && checkedIds.has(c.id);
    el.classList.toggle("selected", i === selected);
    el.classList.toggle("multi-selected", checked);
    const checkbox = el.querySelector<HTMLInputElement>(".clip-check input");
    if (checkbox) checkbox.checked = checked;
    if (i === selected) el.scrollIntoView({ block: "nearest" });
  });
  updateMultiBar();
}

async function refresh(keepSelection = false) {
  const all = await invoke<Clip[]>("list_clips", {
    keyword: keyword.trim() || null,
  });
  clips = all.filter(matchTab).slice(0, TAB_LIMITS[activeTab]);
  // 删除 / 同步等外部刷新后剔除已不存在的多选项，绝不对不可见记录做批量操作
  const visibleIds = new Set(clips.map((c) => c.id));
  for (const id of checkedIds) {
    if (!visibleIds.has(id)) checkedIds.delete(id);
  }
  updateTabCounts(all);
  emptyEl.style.display = clips.length ? "none" : "block";
  updateEmpty();
  listEl.innerHTML = "";
  // 内容没变不播动画；有变化才在本次渲染播交错入场
  const sig = clips.map((c) => `${c.id}:${c.pinned ? 1 : 0}`).join(",");
  const animate = animateOnNextRender && sig !== lastRenderSig && clips.length > 0;
  animateOnNextRender = false;
  lastRenderSig = sig;
  if (!keepSelection) selected = 0;
  if (selected >= clips.length) selected = Math.max(0, clips.length - 1);

  clips.forEach((c, idx) => {
    const item = document.createElement("div");
    item.className = "clip-item" + (c.pinned ? " pinned" : "");
    item.dataset.clipId = String(c.id);

    const checkLabel = document.createElement("label");
    checkLabel.className = "clip-check";
    checkLabel.title = "多选（空格）";
    checkLabel.onclick = (e) => e.stopPropagation();
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = checkedIds.has(c.id);
    checkbox.setAttribute("aria-label", `选择第 ${idx + 1} 条记录`);
    checkbox.onchange = () => {
      selected = idx;
      toggleChecked(c);
      listEl.focus({ preventScroll: true });
    };
    checkLabel.appendChild(checkbox);

    const content = document.createElement("div");
    content.className = "clip-content";

    const body = document.createElement("div");
    body.className = "clip-body";
    if (c.kind === "image") {
      // 图片懒加载占位，滚动到可视区域时再取回数据
      const ph = document.createElement("div");
      ph.className = "clip-thumb-placeholder";
      ph.textContent = c.preview;
      ph.dataset.imgId = String(c.id);
      body.appendChild(ph);
      imgObserver.observe(ph);
      if (c.text_preview) {
        const p = document.createElement("div");
        p.className = "clip-text clip-rich-text";
        renderPreview(p, c, c.text_preview);
        body.appendChild(p);
      }
    } else {
      const p = document.createElement("div");
      p.className = "clip-text";
      renderPreview(p, c);
      body.appendChild(p);
    }

    const meta = document.createElement("div");
    meta.className = "clip-meta";

    const left = document.createElement("span");
    left.className = "clip-meta-left";
    const time = document.createElement("span");
    time.textContent = fmtTime(c.created_at);
    left.appendChild(time);
    if (c.pinned) {
      const tag = document.createElement("span");
      tag.className = "pin-tag";
      tag.textContent = "置顶";
      left.appendChild(tag);
    }

    const actions = document.createElement("span");
    actions.className = "clip-actions";

    // 内容含网址时显示浏览器按钮，点击打开第一个网址
    if (c.url) {
      const web = document.createElement("button");
      web.className = "clip-web";
      web.innerHTML = icons.globe;
      web.title = `用默认浏览器打开: ${c.url}`;
      web.onclick = async (e) => {
        e.stopPropagation();
        try {
          await openUrl(c.url!);
        } catch (err) {
          alertDialog(`打开网址失败: ${err}`);
        }
      };
      actions.appendChild(web);
    }

    // 文件条目：点击/回车 = 粘贴文件（文件本身进剪贴板，聊天发送框发文件、
    // 资源管理器/访达复制进文件夹；目标不支持文件时双格式自动落到路径文本）。
    // 额外的「粘贴地址」按钮：纯文本完整路径进输入框
    if (c.kind === "file") {
      const pa = document.createElement("button");
      pa.className = "clip-filepaste";
      pa.innerHTML = icons.link;
      pa.title = "粘贴地址（完整路径文本）";
      pa.onclick = async (e) => {
        e.stopPropagation();
        try {
          await invoke("paste_clip", { id: c.id });
        } catch (err) {
          alertDialog(`粘贴地址失败: ${err}`);
        }
      };
      actions.appendChild(pa);
      item.title = "点击粘贴文件（不支持时自动粘贴地址）";
    }

    const view = document.createElement("button");
    view.className = "clip-view";
    view.innerHTML = icons.eye;
    view.title =
      c.kind === "image"
        ? "查看图片（缩放 / 旋转 / 全屏）"
        : c.kind === "file"
          ? "用系统默认应用打开"
          : "查看全文";
    view.onclick = async (e) => {
      e.stopPropagation();
      try {
        if (c.kind === "file") {
          await invoke("open_clip_with_system", { id: c.id });
        } else {
          await invoke("open_clip_detail", { id: c.id });
        }
      } catch (err) {
        alertDialog(`打开失败: ${err}`);
      }
    };

    const saveAs = document.createElement("button");
    saveAs.className = "clip-save";
    saveAs.innerHTML = icons.download;
    saveAs.title = c.kind === "file" ? "文件另存为" : c.kind === "image" ? "图片另存为 PNG" : "文字另存为 TXT";
    saveAs.onclick = async (e) => {
      e.stopPropagation();
      await saveClipAs(c);
    };

    const pin = document.createElement("button");
    pin.className = "clip-pin" + (c.pinned ? " active" : "");
    pin.innerHTML = icons.pin;
    pin.title = c.pinned ? "取消置顶" : "置顶（排到最前）";
    pin.onclick = async (e) => {
      e.stopPropagation();
      await invoke("toggle_pin", { id: c.id });
      refresh(true);
    };

    const del = document.createElement("button");
    del.className = "clip-del";
    del.innerHTML = icons.x;
    del.title = "删除此条";
    del.onclick = async (e) => {
      e.stopPropagation();
      // 置顶内容删除前确认
      if (c.pinned && !(await confirmDialog("该记录已置顶，确定一并删除吗？"))) return;
      await invoke("delete_clip", { id: c.id });
      refresh(true);
    };

    actions.appendChild(view);
    actions.appendChild(saveAs);
    actions.appendChild(pin);
    actions.appendChild(del);
    meta.appendChild(left);
    meta.appendChild(actions);

    content.appendChild(body);
    content.appendChild(meta);
    item.appendChild(checkLabel);
    item.appendChild(content);

    // 点击粘贴：文件条目默认「粘贴文件」，其余类型粘贴文本/图片
    item.onclick = () => {
      listEl.focus({ preventScroll: true });
      if (c.kind === "file") {
        invoke("paste_clip_file", { id: c.id }).catch((err) =>
          alertDialog(`粘贴文件失败: ${err}`)
        );
      } else {
        invoke("paste_clip", { id: c.id });
      }
    };
    item.oncontextmenu = (e) => {
      e.preventDefault();
      invoke("copy_clip", { id: c.id });
    };
    item.onmousemove = () => {
      if (selected !== idx) {
        selected = idx;
        applySelection();
      }
    };

    listEl.appendChild(item);
  });

  // 交错入场动画只作用于本次渲染，播完即移除，不影响后续增量刷新
  if (animate) {
    listEl.classList.add("animate-in");
    window.setTimeout(() => listEl.classList.remove("animate-in"), 600);
  }

  applySelection();
}

// ---------- 多选：合并粘贴 / 批量置顶 / 批量删除 ----------
async function pasteChecked() {
  const chosen = checkedClips();
  if (!chosen.length) return;
  try {
    await invoke("paste_clips_text", { ids: chosen.map((c) => c.id) });
  } catch (err) {
    await alertDialog(`合并粘贴失败: ${err}`);
  }
}

async function pinChecked() {
  const chosen = checkedClips();
  if (!chosen.length) return;
  const pinned = !chosen.every((c) => c.pinned);
  try {
    await invoke("set_clips_pinned", {
      ids: chosen.map((c) => c.id),
      pinned,
    });
    await refresh(true);
  } catch (err) {
    await alertDialog(`${pinned ? "置顶" : "取消置顶"}失败: ${err}`);
  }
}

async function deleteChecked() {
  const chosen = checkedClips();
  if (!chosen.length) return;
  const pinnedCount = chosen.filter((c) => c.pinned).length;
  let targets = chosen;
  let includePinned = false;

  if (pinnedCount > 0) {
    // 范围内有置顶记录时必须保留「取消」独立语义，并允许只删非置顶
    const choice = await choiceDialog(
      `选中的 ${chosen.length} 条记录中有 ${pinnedCount} 条已置顶，如何删除？`,
      [
        { value: "cancel", text: "取消" },
        { value: "nonpinned", text: "只删非置顶" },
        { value: "all", text: "连同置顶删除", kind: "danger" },
      ]
    );
    if (!choice || choice === "cancel") return;
    includePinned = choice === "all";
    if (!includePinned) targets = chosen.filter((c) => !c.pinned);
  } else if (!(await confirmDialog(`确定删除选中的 ${chosen.length} 条记录吗？`, { okText: "删除", okKind: "danger" }))) {
    return;
  }

  if (!targets.length) return;
  try {
    await invoke("delete_clips", {
      ids: targets.map((c) => c.id),
      includePinned,
    });
    await refresh(true); // 保留未删除的置顶项多选状态
  } catch (err) {
    await alertDialog(`批量删除失败: ${err}`);
  }
}

document.querySelector<HTMLButtonElement>("#multi-paste")!.onclick = pasteChecked;
document.querySelector<HTMLButtonElement>("#multi-delete")!.onclick = deleteChecked;
document.querySelector<HTMLButtonElement>("#multi-clear")!.onclick = () => {
  clearChecked();
  listEl.focus({ preventScroll: true });
};
multiPinEl.onclick = pinChecked;

// ---------- 键盘导航：↑↓ 选择，空格多选，Enter 粘贴/合并，Delete 批量删除，Esc 关闭 ----------
document.addEventListener("keydown", async (e) => {
  if (e.defaultPrevented || document.querySelector(".confirm-overlay")) return;
  const lock = document.querySelector<HTMLElement>(".lock-overlay");
  if (lock && !lock.hidden) return;
  const target = e.target as HTMLElement | null;
  const onButton = !!target?.closest("button");
  const onEditable = !!target?.closest("textarea, [contenteditable='true']");

  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!clips.length) return;
    selected =
      e.key === "ArrowDown"
        ? Math.min(selected + 1, clips.length - 1)
        : Math.max(selected - 1, 0);
    applySelection();
    // 搜索后按方向键即进入列表键盘模式，随后空格用于多选而不是输入关键词
    listEl.focus({ preventScroll: true });
  } else if (e.key === " " || e.code === "Space") {
    // 按钮 / 复选框保留原生空格行为；搜索框已有内容时允许输入含空格的关键词。
    // 搜索框为空时直接多选，保证面板刚唤起就能只用键盘完成操作。
    if (onButton || onEditable) return;
    if (target instanceof HTMLInputElement && (target !== searchEl || searchEl.value.length > 0)) return;
    e.preventDefault();
    const c = clips[selected];
    if (!c) return;
    toggleChecked(c);
    listEl.focus({ preventScroll: true });
  } else if (e.key === "Enter") {
    if (onButton) return; // 焦点在按钮上时只触发按钮本身，避免重复粘贴 / 删除
    e.preventDefault();
    if (checkedIds.size) {
      await pasteChecked();
      return;
    }
    const c = clips[selected];
    if (!c) return;
    // 与点击一致：文件条目回车 = 粘贴文件
    if (c.kind === "file") {
      try {
        await invoke("paste_clip_file", { id: c.id });
      } catch (err) {
        alertDialog(`粘贴文件失败: ${err}`);
      }
    } else {
      await invoke("paste_clip", { id: c.id });
    }
  } else if (e.key === "Delete" && checkedIds.size) {
    if (onEditable || target instanceof HTMLInputElement) return;
    e.preventDefault();
    await deleteChecked();
  } else if (e.key === "Escape") {
    e.preventDefault();
    if (checkedIds.size) {
      clearChecked();
      return;
    }
    // 有搜索词时第一次 Esc 只清空搜索，再按才关闭面板
    if (searchEl.value) {
      searchEl.value = "";
      keyword = "";
      refresh();
      return;
    }
    // 走后端隐藏：mac 上需要顺带把焦点还给之前的 App（NSApplication.hide）
    await invoke("hide_panel");
  }
});

searchEl.addEventListener("input", () => {
  keyword = searchEl.value;
  clearChecked(); // 搜索会改变可见范围，先取消多选，避免误操作不可见记录
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => refresh(), 200);
});

document.querySelector<HTMLButtonElement>("#btn-sync")!.onclick = async () => {
  await invoke("open_settings");
  await emit("open-sync-tab");
};

document.querySelector<HTMLButtonElement>("#btn-transfer")!.onclick = () =>
  invoke("open_transfer");

document.querySelector<HTMLButtonElement>("#btn-settings")!.onclick = () =>
  invoke("open_settings");

// 记录开关：三处（托盘/弹窗/设置页）通过 config-changed 事件保持同步
const toggleEnabledEl = document.querySelector<HTMLInputElement>("#toggle-enabled")!;
toggleEnabledEl.addEventListener("change", () => {
  invoke("set_enabled", { enabled: toggleEnabledEl.checked });
});

// 后端新增记录 / 面板显示时自动刷新
listen("clip-added", () => refresh(true));
listen("panel-shown", () => {
  searchEl.value = "";
  keyword = "";
  checkedIds.clear(); // 每次唤起都是新的操作上下文，不沿用上次多选
  // 标记下一次刷新可播入场动画；refresh 里会比对内容签名，没变则不播
  animateOnNextRender = true;
  refresh();
  searchEl.focus();
});
listen<AppConfig>("config-changed", (e) => {
  config = e.payload;
  applyAppearance(config);
  applyWindowEffect(config.window_effect);
  applyBackground(config.background);
  updateHint();
  toggleEnabledEl.checked = config.enabled;
});

// ---------- 更新提示：启动时静默检查，有新版则在面板顶部显示横幅 ----------
const updateBannerEl = document.querySelector<HTMLDivElement>("#update-banner")!;
const updateBannerTextEl = document.querySelector<HTMLSpanElement>("#update-banner-text")!;
document.querySelector<HTMLButtonElement>("#update-banner-btn")!.onclick = async () => {
  // 打开设置并切到「关于」页（设置窗口随应用启动已加载，直接发事件即可）
  await invoke("open_settings");
  await emit("open-update-tab");
};

(async () => {
  config = await loadConfig();
  applyAppearance(config);
  applyWindowEffect(config.window_effect);
  applyBackground(config.background);
  // 锁定守卫：锁定时面板被锁定遮罩覆盖，解锁后聚焦搜索框并刷新
  initLockGuard(() => {
    refresh(true);
    searchEl.focus();
  });
  panelPinned = await invoke<boolean>("get_panel_pinned");
  applyPinState();
  toggleEnabledEl.checked = config.enabled;
  refresh();

  if (autoCheckEnabled()) {
    checkUpdate().then((info) => {
      if (info) {
        updateBannerTextEl.textContent = `发现新版本 v${info.version}`;
        updateBannerEl.hidden = false;
      }
    });
  }
})();
