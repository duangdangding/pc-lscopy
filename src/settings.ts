import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";
import { applyAppearance, applyWindowEffect, applyWindowBackground, AppConfig, BackgroundConfig, DEFAULT_HOTKEY, defaultBackground, formatHotkey, initEscClose, isMac, loadConfig, styleBgLayer, watchTabsFade } from "./config";
import { alertDialog, confirmDialog, choiceDialog } from "./confirm";
import { initLockGuard, getLockStatus, comboFromEvent, LockStatus } from "./lock";
import { autoCheckEnabled, checkUpdate, resetUpdateCache, setAutoCheckEnabled, UpdateInfo } from "./updater";

const $ = <T extends HTMLElement>(sel: string) =>
  document.querySelector<T>(sel)!;

const hotkeyEl = $<HTMLInputElement>("#hotkey");
const enabledEl = $<HTMLInputElement>("#enabled");
const autostartEl = $<HTMLInputElement>("#autostart");
const silentStartEl = $<HTMLInputElement>("#silent-start");
const rememberSizeEl = $<HTMLInputElement>("#remember-size");
const followCursorMonitorEl = $<HTMLInputElement>("#follow-cursor-monitor");
const settingsHotkeyActionEl = $<HTMLSelectElement>("#settings-hotkey-action");
const dbDirEl = $<HTMLInputElement>("#db-dir");
const themeEl = $<HTMLSelectElement>("#theme");
const windowEffectEl = $<HTMLSelectElement>("#window-effect");
const fontFamilyEl = $<HTMLInputElement>("#font-family");
const fontSizeEl = $<HTMLInputElement>("#font-size");
const highlightColorEl = $<HTMLInputElement>("#highlight-color");
const highlightFollowEl = $<HTMLInputElement>("#highlight-follow");
const hlPreviewMarkEl = $<HTMLElement>("#hl-preview-mark");
const maxItemsEl = $<HTMLInputElement>("#max-items");
const retentionValueEl = $<HTMLInputElement>("#retention-value");
const retentionUnitEl = $<HTMLSelectElement>("#retention-unit");
const excludeAppsEl = $<HTMLTextAreaElement>("#exclude-apps");
const saveMsgEl = $<HTMLSpanElement>("#save-msg");

let config: AppConfig;

// ---------- 标签页切换 ----------
watchTabsFade(document.querySelector<HTMLElement>(".tabs-wrap .tabs")!);
document.querySelectorAll<HTMLButtonElement>(".tabs .tab").forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll(".tabs .tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => ((p as HTMLElement).hidden = true));
    tab.classList.add("active");
    const panel = $(`#tab-${tab.dataset.tab}`);
    panel.hidden = false;
    if (tab.dataset.tab === "data") refreshDbInfo();
    if (tab.dataset.tab === "about") initAboutTab();
    if (tab.dataset.tab === "lock") refreshLockUi();
    // 「设备同步」页同时包含局域网与中继两块，两个轮询都开
    const onSync = tab.dataset.tab === "sync";
    setLanPolling(onSync);
    setRelayPolling(onSync);
    // 设备同步 / 安全锁定页的设置都即时生效，隐藏底部「保存设置」栏；关于页也不需要
    document.querySelector<HTMLElement>(".settings-footer")!.hidden =
      tab.dataset.tab === "sync" || tab.dataset.tab === "about" || tab.dataset.tab === "lock";
  };
});

// ---------- 快捷键录制 ----------
function keyName(e: KeyboardEvent): string | null {
  const k = e.key;
  if (["Control", "Shift", "Alt", "Meta"].includes(k)) return null;
  if (k === " ") return "Space";
  if (k === "`" || k === "~") return "`";
  if (/^arrow/i.test(k)) return k.replace(/^Arrow/, "");
  if (k === "Escape") return "Esc";
  if (k.length === 1) return k.toUpperCase();
  return k; // Enter / Tab / F1-F12 / Home / End ...
}

hotkeyEl.addEventListener("keydown", (e) => {
  e.preventDefault();
  const key = keyName(e);
  if (!key) return; // 只按了修饰键，继续等
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.shiftKey) parts.push("Shift");
  if (e.altKey) parts.push("Alt");
  if (e.metaKey) parts.push(isMac ? "Cmd" : "Win"); // mac 上 Meta 是 Command
  if (!parts.length) {
    hotkeyEl.value = isMac
      ? "请同时按住 ⌘ / ⌃ / ⌥ / ⇧ 中至少一个"
      : "请同时按住 Ctrl / Shift / Alt / Win 中至少一个";
    return;
  }
  parts.push(key);
  hotkeyEl.value = parts.join("+");
  markDirty();
});

$("#hotkey-reset").addEventListener("click", () => {
  hotkeyEl.value = DEFAULT_HOTKEY;
  markDirty();
});

// 按平台刷新快捷键相关文案（恢复默认按钮 + 说明文字）
{
  const resetBtn = $<HTMLButtonElement>("#hotkey-reset");
  resetBtn.textContent = `恢复默认 ${formatHotkey(DEFAULT_HOTKEY)}`;
  const descEl = $<HTMLParagraphElement>("#hotkey-desc");
  if (descEl) {
    descEl.textContent = isMac
      ? "用于呼出/隐藏剪贴板面板，需包含 ⌘ / ⌃ / ⌥ / ⇧ 中至少一个修饰键。"
      : "用于呼出/隐藏剪贴板面板，需包含 Ctrl / Shift / Alt / Win 中至少一个修饰键。";
  }
}

// ---------- 数据库目录 ----------
$("#db-browse").addEventListener("click", async () => {
  const dir = await open({ directory: true, title: "选择数据库所在目录" });
  if (typeof dir === "string") {
    dbDirEl.value = dir;
    markDirty();
  }
});
$("#db-default").addEventListener("click", () => {
  dbDirEl.value = "";
  markDirty();
});

// ---------- 配置文件目录 ----------
const configDirEl = $<HTMLInputElement>("#config-dir");
$("#config-dir-browse").addEventListener("click", async () => {
  const dir = await open({ directory: true, title: "选择配置文件所在目录" });
  if (typeof dir === "string") {
    configDirEl.value = dir;
    markDirty();
  }
});
$("#config-dir-default").addEventListener("click", () => {
  configDirEl.value = "";
  markDirty();
});

// ---------- 导入 / 导出 ----------
$("#btn-export").addEventListener("click", async () => {
  const path = await save({
    title: "导出剪贴板记录",
    defaultPath: "lscopy-backup.json",
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (!path) return;
  try {
    const n = await invoke<number>("export_clips", { path });
    alertDialog(`已导出 ${n} 条记录到:\n${path}`);
  } catch (e) {
    alertDialog(`导出失败: ${e}`);
  }
});

$("#btn-import").addEventListener("click", async () => {
  const path = await open({
    title: "导入剪贴板记录",
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (typeof path !== "string") return;
  try {
    const n = await invoke<number>("import_clips", { path });
    alertDialog(`已导入 ${n} 条记录`);
    refreshDbInfo();
  } catch (e) {
    alertDialog(`导入失败: ${e}`);
  }
});

// ---------- 删除管理 ----------
// 范围内有置顶记录时的三选一询问：连同置顶删 / 只删非置顶 / 取消
async function askPinnedChoice(pinnedCount: number, scope: string): Promise<boolean | null> {
  const choice = await choiceDialog(
    `该${scope}内有 ${pinnedCount} 条置顶记录。`,
    [
      { value: "cancel", text: "取消" },
      { value: "unpinned", text: "只删除非置顶" },
      { value: "all", text: "连同置顶一起删除", kind: "danger" },
    ]
  );
  if (choice === null || choice === "cancel") return null;
  return choice === "all";
}

// 预设范围批量删除：范围内有置顶记录时先询问
document.querySelectorAll<HTMLButtonElement>("[data-range]").forEach((btn) => {
  btn.onclick = async () => {
    const range = btn.dataset.range!;
    const pinnedCount = await invoke<number>("count_pinned_in_range", { range });
    let includePinned = false;
    if (pinnedCount > 0) {
      const choice = await askPinnedChoice(pinnedCount, "范围");
      if (choice === null) return; // 取消：什么都不删
      includePinned = choice;
    } else if (range === "all") {
      if (!(await confirmDialog("确定清空全部剪贴板记录？"))) return;
    }
    const n = await invoke<number>("delete_range", { range, includePinned });
    $("#del-result").textContent = `已删除 ${n} 条记录`;
    refreshDbInfo();
  };
});

// 自定义时间区间删除
$("#btn-del-between").addEventListener("click", async () => {
  const startVal = $<HTMLInputElement>("#del-start").value;
  const endVal = $<HTMLInputElement>("#del-end").value;
  if (!startVal || !endVal) {
    alertDialog("请选择开始和结束时间");
    return;
  }
  const start = Math.floor(new Date(startVal).getTime() / 1000);
  const end = Math.floor(new Date(endVal).getTime() / 1000);
  if (start > end) {
    alertDialog("开始时间不能晚于结束时间");
    return;
  }
  const pinnedCount = await invoke<number>("count_pinned_between", { start, end });
  let includePinned = false;
  if (pinnedCount > 0) {
    const choice = await askPinnedChoice(pinnedCount, "区间");
    if (choice === null) return; // 取消：什么都不删
    includePinned = choice;
  } else if (!(await confirmDialog("确定删除该时间区间内的所有记录？"))) {
    return;
  }
  const n = await invoke<number>("delete_between", { start, end, includePinned });
  $("#del-result").textContent = `已删除 ${n} 条记录`;
  refreshDbInfo();
});

// ---------- 局域网同步 ----------
interface LanDeviceDto {
  device_id: string;
  name: string;
  model: string | null;
  host: string | null;
  port: number;
  sharing: boolean;
  paired: boolean;
  online: boolean;
  last_sync: number; // 毫秒
  syncing: boolean;
  via: string; // "" 离线 | "lan" | "relay" | "lan+relay"
}

interface LanStateDto {
  device_id: string;
  device_name: string;
  pairing_token: string;
  server_port: number;
  actual_port: number;
  server_running: boolean;
  local_ip: string;
  discoverable: boolean;
  sharing: boolean;
  encrypt_transfer: boolean;
  auto_sync: boolean;
  auto_accept_pair: boolean;
  auto_sync_interval_secs: number;
  download_dir: string;
  max_file_mb: number;
  sync_text: boolean;
  sync_image: boolean;
  sync_media: boolean;
  sync_other: boolean;
  devices: LanDeviceDto[];
  blocked: { device_id: string; name: string; model: string | null }[];
}

const lanDiscoverableEl = $<HTMLInputElement>("#lan-discoverable");
const lanSharingEl = $<HTMLInputElement>("#lan-sharing");
const lanEncryptEl = $<HTMLInputElement>("#lan-encrypt");
const lanAutoSyncEl = $<HTMLInputElement>("#lan-auto-sync");
const lanAutoAcceptEl = $<HTMLInputElement>("#lan-auto-accept");
const lanNameEl = $<HTMLInputElement>("#lan-name");
const lanTokenEl = $<HTMLElement>("#lan-token");
const lanPortEl = $<HTMLInputElement>("#lan-port");
const lanDevicesEl = $<HTMLDivElement>("#lan-devices");

let lanTimer: number | undefined;
let lanLoaded = false;

// 开关即时生效（不走底部"保存设置"按钮）
function lanPatch(patch: Record<string, unknown>) {
  invoke("lan_update_settings", { patch }).catch((e) => alertDialog(`设置失败: ${e}`));
}

lanDiscoverableEl.onchange = () => lanPatch({ discoverable: lanDiscoverableEl.checked });
lanSharingEl.onchange = () => lanPatch({ sharing: lanSharingEl.checked });
lanEncryptEl.onchange = () => lanPatch({ encrypt_transfer: lanEncryptEl.checked });
lanAutoSyncEl.onchange = () => lanPatch({ auto_sync: lanAutoSyncEl.checked });
lanAutoAcceptEl.onchange = () => lanPatch({ auto_accept_pair: lanAutoAcceptEl.checked });

// 自动同步间隔（秒），失焦即生效
const lanSyncIntervalEl = $<HTMLInputElement>("#lan-sync-interval");
lanSyncIntervalEl.onchange = () => {
  const secs = Math.floor(Number(lanSyncIntervalEl.value));
  if (!Number.isFinite(secs) || secs < 5 || secs > 3600) {
    alertDialog("同步间隔范围 5–3600 秒");
    return;
  }
  lanPatch({ auto_sync_interval_secs: secs });
};

// ---------- 同步选项 ----------
const lanDlDirEl = $<HTMLInputElement>("#lan-dl-dir");
const lanMaxFileEl = $<HTMLInputElement>("#lan-max-file");
const lanSyncTextEl = $<HTMLInputElement>("#lan-sync-text");
const lanSyncImageEl = $<HTMLInputElement>("#lan-sync-image");
const lanSyncMediaEl = $<HTMLInputElement>("#lan-sync-media");
const lanSyncOtherEl = $<HTMLInputElement>("#lan-sync-other");

$("#lan-dl-dir-browse").addEventListener("click", async () => {
  const dir = await open({ directory: true, title: "选择同步文件存储目录" });
  if (typeof dir === "string") {
    lanDlDirEl.value = dir;
    lanPatch({ download_dir: dir });
  }
});
$("#lan-dl-dir-save").addEventListener("click", () => {
  lanPatch({ download_dir: lanDlDirEl.value.trim() });
});
$("#lan-dl-dir-clear").addEventListener("click", async () => {
  if (!(await confirmDialog("清空文件存储路径后，同步时将仅同步文字。确定清空？"))) return;
  lanDlDirEl.value = "";
  lanPatch({ download_dir: "" });
});
lanMaxFileEl.onchange = () => {
  const mb = Math.floor(Number(lanMaxFileEl.value));
  if (!Number.isFinite(mb) || mb < 1) {
    alertDialog("大小上限最小为 1 MB");
    return;
  }
  lanPatch({ max_file_mb: Math.min(mb, 1024) });
};
lanSyncTextEl.onchange = () => lanPatch({ sync_text: lanSyncTextEl.checked });
lanSyncImageEl.onchange = () => lanPatch({ sync_image: lanSyncImageEl.checked });
lanSyncMediaEl.onchange = () => lanPatch({ sync_media: lanSyncMediaEl.checked });
lanSyncOtherEl.onchange = () => lanPatch({ sync_other: lanSyncOtherEl.checked });

$("#lan-name-save").addEventListener("click", () => {
  const name = lanNameEl.value.trim();
  if (name) lanPatch({ device_name: name });
});

$("#lan-port-save").addEventListener("click", () => {
  const port = Number(lanPortEl.value) || 8765;
  if (port < 1024 || port > 65535) {
    alertDialog("端口范围 1024-65535");
    return;
  }
  lanPatch({ server_port: port });
  setTimeout(refreshLanState, 500);
});

$("#lan-token-regen").addEventListener("click", async () => {
  if (!(await confirmDialog("重新生成配对码后，已配对设备需要用新码重新配对。确定继续？"))) return;
  const t = await invoke<string>("lan_regenerate_token");
  lanTokenEl.textContent = t;
});

$("#lan-open-blocked").addEventListener("click", () => {
  invoke("open_blocked").catch(() => {});
});

$("#lan-open-transfer").addEventListener("click", () => {
  invoke("open_transfer").catch(() => {});
});

$("#lan-refresh").addEventListener("click", async () => {
  const btn = $<HTMLButtonElement>("#lan-refresh");
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = "刷新中…";
  await refreshLanState();
  btn.textContent = "✓ 已刷新";
  window.setTimeout(() => {
    btn.disabled = false;
    btn.textContent = "刷新";
  }, 1000);
});

$("#lan-sweep").addEventListener("click", async () => {
  const btn = $<HTMLButtonElement>("#lan-sweep");
  btn.disabled = true;
  btn.textContent = "扫描中…";
  try {
    await invoke("lan_sweep");
  } finally {
    btn.disabled = false;
    btn.textContent = "深度扫描";
    refreshLanState();
  }
});

$("#lan-add-ip").addEventListener("click", async () => {
  const ipEl = $<HTMLInputElement>("#lan-manual-ip");
  const ip = ipEl.value.trim();
  if (!ip) return;
  const ok = await invoke<boolean>("lan_add_device", { ip });
  if (ok) {
    ipEl.value = "";
    refreshLanState();
  } else {
    alertDialog("未找到设备：请确认对方应用已启动且开启了「可被发现」");
  }
});

function fmtTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function lanBtn(text: string, cls = ""): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = `btn small ${cls}`.trim();
  b.textContent = text;
  return b;
}

// 正在配对的设备 id 与已输入的配对码草稿：
// 列表每 2s 轮询会整体重建，靠这两个状态在重建后恢复配对表单
let pairingDeviceId: string | null = null;
let pairingDraft = "";
let lastDevices: LanDeviceDto[] = [];

// 配对按钮点击后变成"输入配对码 + 确定/取消"的内联表单
function pairForm(device: LanDeviceDto): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "lan-actions";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "对方配对码";
  input.maxLength = 6;
  input.style.width = "90px";
  input.value = pairingDraft;
  input.addEventListener("input", () => (pairingDraft = input.value));
  const ok = lanBtn("确定", "primary");
  const cancel = lanBtn("取消");
  ok.onclick = async () => {
    const token = input.value.trim();
    if (!token) return;
    ok.disabled = true;
    ok.textContent = "配对中…";
    try {
      await invoke("lan_pair", { deviceId: device.device_id, token });
      pairingDeviceId = null;
      pairingDraft = "";
      refreshLanState();
    } catch (e) {
      alertDialog(`配对失败: ${e}`);
      ok.disabled = false;
      ok.textContent = "确定";
    }
  };
  cancel.onclick = () => {
    pairingDeviceId = null;
    pairingDraft = "";
    renderLanDevices(lastDevices);
  };
  wrap.append(input, ok, cancel);
  // 表单展开后自动聚焦输入框
  window.setTimeout(() => input.focus(), 0);
  return wrap;
}

// ---------- 同步方式选择 ----------

type SyncModePayload =
  | { kind: "incremental" }
  | { kind: "recent"; count: number }
  | { kind: "day"; start_ms: number; end_ms: number }
  | { kind: "all" };

// 「同步」按钮弹窗：增量 / 最近N条 / 指定某天 / 全部；取消返回 null
function syncModeDialog(deviceName: string): Promise<SyncModePayload | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "confirm-overlay";

    const box = document.createElement("div");
    box.className = "confirm-box";

    const msg = document.createElement("div");
    msg.className = "confirm-msg";
    msg.textContent = `选择同步方式（${deviceName}）`;

    const opts = document.createElement("div");
    opts.className = "sync-opts";

    const mkRadio = (value: string, checked = false) => {
      const r = document.createElement("input");
      r.type = "radio";
      r.name = "sync-mode";
      r.value = value;
      r.checked = checked;
      return r;
    };

    // 增量（保持原有行为）
    const lInc = document.createElement("label");
    lInc.append(
      mkRadio("incremental", true),
      document.createTextNode("增量更新（从上次同步位置继续）")
    );

    // 最近 N 条
    const lRecent = document.createElement("label");
    const rRecent = mkRadio("recent");
    const num = document.createElement("input");
    num.type = "number";
    num.min = "1";
    num.max = "5000";
    num.value = "50";
    const checkRecent = () => (rRecent.checked = true);
    num.addEventListener("focus", checkRecent);
    num.addEventListener("click", checkRecent);
    lRecent.append(
      rRecent,
      document.createTextNode("最近"),
      num,
      document.createTextNode("条（按日期取最新）")
    );

    // 指定某天
    const lDay = document.createElement("label");
    const rDay = mkRadio("day");
    const date = document.createElement("input");
    date.type = "date";
    const t = new Date();
    const p2 = (n: number) => String(n).padStart(2, "0");
    date.value = `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}`;
    const checkDay = () => (rDay.checked = true);
    date.addEventListener("focus", checkDay);
    date.addEventListener("click", checkDay);
    lDay.append(rDay, document.createTextNode("指定日期"), date);

    // 全部
    const lAll = document.createElement("label");
    lAll.append(
      mkRadio("all"),
      document.createTextNode("全部（对方设备所有记录，可能较慢）")
    );

    opts.append(lInc, lRecent, lDay, lAll);

    const btns = document.createElement("div");
    btns.className = "confirm-btns";
    const cancel = document.createElement("button");
    cancel.className = "btn";
    cancel.textContent = "取消";
    const ok = document.createElement("button");
    ok.className = "btn primary";
    ok.textContent = "开始同步";

    const done = (v: SyncModePayload | null) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(v);
    };
    const buildPayload = (): SyncModePayload | null | undefined => {
      const v = opts.querySelector<HTMLInputElement>(
        "input[name=sync-mode]:checked"
      )!.value;
      if (v === "recent") {
        const n = Math.floor(Number(num.value));
        if (!Number.isFinite(n) || n < 1) {
          num.focus();
          return undefined; // 输入非法：不关闭弹窗
        }
        return { kind: "recent", count: Math.min(n, 5000) };
      }
      if (v === "day") {
        if (!date.value) {
          date.focus();
          return undefined;
        }
        // 按本地时区取当天 00:00:00.000 ~ 23:59:59.999
        const [y, m, dd] = date.value.split("-").map(Number);
        return {
          kind: "day",
          start_ms: new Date(y, m - 1, dd, 0, 0, 0, 0).getTime(),
          end_ms: new Date(y, m - 1, dd, 23, 59, 59, 999).getTime(),
        };
      }
      if (v === "all") return { kind: "all" };
      return { kind: "incremental" };
    };
    const confirm = () => {
      const payload = buildPayload();
      if (payload !== undefined) done(payload);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        done(null);
      } else if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "INPUT") {
        e.stopPropagation();
        e.preventDefault();
        confirm();
      }
    };
    cancel.onclick = () => done(null);
    ok.onclick = confirm;
    overlay.onclick = (e) => {
      if (e.target === overlay) done(null);
    };
    document.addEventListener("keydown", onKey, true);

    btns.append(cancel, ok);
    box.append(msg, opts, btns);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    ok.focus();
  });
}

function renderLanDevices(devices: LanDeviceDto[]) {
  lanDevicesEl.innerHTML = "";
  if (!devices.length) {
    const p = document.createElement("p");
    p.className = "desc";
    p.textContent = "未发现设备。请确认对方已开启「可被发现」，或手动添加 IP。";
    lanDevicesEl.appendChild(p);
    return;
  }
  for (const d of devices) {
    const row = document.createElement("div");
    row.className = "lan-device";

    const dot = document.createElement("span");
    dot.className = "lan-dot" + (d.online ? " online" : "");

    const meta = document.createElement("div");
    meta.className = "lan-meta";
    const title = document.createElement("div");
    title.className = "lan-title";
    title.textContent = d.name || "未知设备";
    const badge = document.createElement("span");
    badge.className = "lan-badge" + (d.sharing ? "" : " off");
    badge.textContent = d.sharing ? "共享中" : "未共享";
    title.appendChild(badge);
    if (d.paired) {
      const pb = document.createElement("span");
      pb.className = "lan-badge";
      pb.textContent = "已配对";
      title.appendChild(pb);
    }
    // 通道徽标：中继参与的设备标注（LAN 优先显示；纯局域网设备不标注）
    if (d.via === "lan+relay" || d.via === "relay") {
      const vb = document.createElement("span");
      vb.className = "lan-badge";
      vb.textContent = d.via === "lan+relay" ? "局域网+云端" : "云端";
      title.appendChild(vb);
    }
    const sub = document.createElement("div");
    sub.className = "lan-sub";
    sub.textContent =
      [d.model, d.host ? `${d.host}:${d.port}` : null, d.online ? "在线" : "离线"]
        .filter(Boolean)
        .join(" · ") + (d.last_sync ? ` · 上次同步 ${fmtTime(d.last_sync)}` : "");
    meta.append(title, sub);

    // 仅云端可达的设备（未局域网配对）：不显示配对/同步/拉黑等局域网操作
    if (!d.paired && d.via === "relay") {
      row.append(dot, meta);
      lanDevicesEl.appendChild(row);
      continue;
    }

    const actions = document.createElement("div");
    actions.className = "lan-actions";
    if (d.syncing) {
      const s = lanBtn("同步中…");
      s.disabled = true;
      actions.appendChild(s);
    } else if (!d.paired) {
      if (pairingDeviceId === d.device_id) {
        // 该设备正在配对：直接渲染表单（轮询重建后恢复）
        row.append(dot, meta, pairForm(d));
        lanDevicesEl.appendChild(row);
        continue;
      }
      const pair = lanBtn("配对", "primary");
      pair.onclick = async () => {
        // 对方开启「自动同意配对」时免码直接配对；需要配对码时才展开输入框
        pair.disabled = true;
        pair.textContent = "配对中…";
        try {
          await invoke("lan_pair", { deviceId: d.device_id, token: "" });
          refreshLanState();
        } catch (e) {
          pair.disabled = false;
          pair.textContent = "配对";
          if (String(e).includes("__need_token__")) {
            pairingDeviceId = d.device_id;
            pairingDraft = "";
            renderLanDevices(lastDevices);
          } else {
            alertDialog(`配对失败: ${e}`);
          }
        }
      };
      actions.appendChild(pair);
    } else {
      // 手动「同步」走局域网 HTTP（/clips）；仅云端可达的设备由中继自动推送，不提供该按钮
      if (d.via !== "relay") {
        const sync = lanBtn("同步");
        sync.onclick = async () => {
          const mode = await syncModeDialog(d.name || "未知设备");
          if (!mode) return;
          sync.disabled = true;
          try {
            const msg = await invoke<string>("lan_sync_now", { deviceId: d.device_id, mode });
            alertDialog(msg);
          } catch (e) {
            alertDialog(`同步失败: ${e}`);
          }
          refreshLanState();
        };
        actions.appendChild(sync);
      }
      const unpair = lanBtn("解除配对");
      unpair.onclick = async () => {
        const choice = await choiceDialog(
          `确定解除与「${d.name}」的配对？\n请选择如何处理已从该设备同步的记录（置顶记录始终保留）。`,
          [
            { value: "cancel", text: "取消" },
            { value: "keep", text: "解除配对，保留记录", kind: "primary" },
            { value: "delete", text: "解除配对，删除记录及同步文件", kind: "danger" },
          ]
        );
        if (!choice || choice === "cancel") return;
        await invoke("lan_unpair", {
          deviceId: d.device_id,
          deleteClips: choice === "delete",
        });
        refreshLanState();
      };
      actions.append(unpair);
      // 离线残留记录（对方换 IP/重装后旧记录还在）：允许手动删除，仅清理本机，不通知对方
      if (!d.online) {
        const forget = lanBtn("删除记录", "danger");
        forget.onclick = async () => {
          const choice = await choiceDialog(
            `确定删除「${d.name}」的本地配对记录？\n仅清理本机残留记录，不会通知对方；对方在线时请改用「解除配对」。\n请选择如何处理已从该设备同步的记录（置顶记录始终保留）。`,
            [
              { value: "cancel", text: "取消" },
              { value: "keep", text: "删除配对记录，保留同步内容" },
              { value: "delete", text: "删除配对记录及同步内容", kind: "danger" },
            ]
          );
          if (!choice || choice === "cancel") return;
          await invoke("lan_forget_device", {
            deviceId: d.device_id,
            deleteClips: choice === "delete",
          });
          refreshLanState();
        };
        actions.appendChild(forget);
      }
    }
    const block = lanBtn("拉黑", "danger");
    block.onclick = async () => {
      if (
        !(await confirmDialog(
          `拉黑「${d.name}」后将互相不可见、无法同步。可在本页黑名单中恢复。确定？`
        ))
      )
        return;
      await invoke("lan_block", { deviceId: d.device_id });
      refreshLanState();
    };
    actions.appendChild(block);

    row.append(dot, meta, actions);
    lanDevicesEl.appendChild(row);
  }
}

async function refreshLanState() {
  try {
    const s = await invoke<LanStateDto>("lan_get_state");
    lanDiscoverableEl.checked = s.discoverable;
    lanSharingEl.checked = s.sharing;
    lanEncryptEl.checked = s.encrypt_transfer;
    lanAutoSyncEl.checked = s.auto_sync;
    lanAutoAcceptEl.checked = s.auto_accept_pair;
    if (!lanLoaded || document.activeElement !== lanSyncIntervalEl)
      lanSyncIntervalEl.value = String(s.auto_sync_interval_secs);
    if (!lanLoaded || document.activeElement !== lanDlDirEl) lanDlDirEl.value = s.download_dir;
    if (!lanLoaded || document.activeElement !== lanMaxFileEl)
      lanMaxFileEl.value = String(s.max_file_mb);
    lanSyncTextEl.checked = s.sync_text;
    lanSyncImageEl.checked = s.sync_image;
    lanSyncMediaEl.checked = s.sync_media;
    lanSyncOtherEl.checked = s.sync_other;
    if (!lanLoaded || document.activeElement !== lanNameEl) lanNameEl.value = s.device_name;
    if (!lanLoaded || document.activeElement !== lanPortEl) lanPortEl.value = String(s.server_port);
    lanTokenEl.textContent = s.pairing_token;
    $("#lan-ip").textContent = s.local_ip || "未联网";
    $("#lan-server-status").textContent = s.server_running
      ? `🟢 运行中 · 端口 ${s.actual_port}${s.actual_port !== s.server_port ? "（配置端口被占用）" : ""}`
      : "⚪ 未运行（开启「可被发现」或「共享剪贴板」后自动启动）";
    lastDevices = s.devices;
    // 配对表单展开期间不重建设备列表（避免输入框被轮询刷新掉、丢失焦点）
    if (!pairingDeviceId) renderLanDevices(s.devices);
    lanLoaded = true;
  } catch {
    /* 后端未就绪时静默 */
  }
}

function setLanPolling(on: boolean) {
  if (on && lanTimer === undefined) {
    refreshLanState();
    lanTimer = window.setInterval(refreshLanState, 2000);
  } else if (!on && lanTimer !== undefined) {
    window.clearInterval(lanTimer);
    lanTimer = undefined;
  }
}

// 对方发起配对请求：弹窗确认（30 秒无人答复则自动按"需确认"失败）
// 后端收到请求会先自动弹出设置窗口，这里切到「设备同步」页提供上下文
listen<{ device_id: string; name: string; model: string | null; host: string | null }>(
  "lan-pair-request",
  async (e) => {
    document.querySelector<HTMLButtonElement>('.tabs .tab[data-tab="sync"]')?.click();
    const d = e.payload;
    const accept = await confirmDialog(
      `设备「${d.name}」${d.model ? `（${d.model}）` : ""}${d.host ? `\n来自 ${d.host}` : ""}\n请求与本机配对并同步剪贴板。是否同意？`
    );
    await invoke("lan_respond_pair", { deviceId: d.device_id, accept });
    refreshLanState();
  }
);

listen("lan-state-changed", () => {
  if (lanTimer !== undefined) refreshLanState();
});

// ---------- 云端中继 ----------
interface RelayStateDto {
  enabled: boolean;
  server_url: string;
  group_id: string;
  access_key: string;
  group_key: string;
  sync_image: boolean;
  status: string;
  peers: { device_id: string; name: string }[];
}

const relayEnabledEl = $<HTMLInputElement>("#relay-enabled");
const relayUrlEl = $<HTMLInputElement>("#relay-url");
const relayGroupEl = $<HTMLInputElement>("#relay-group");
const relayKeyEl = $<HTMLInputElement>("#relay-key");
const relayGkeyEl = $<HTMLInputElement>("#relay-gkey");
const relayImageEl = $<HTMLInputElement>("#relay-image");
const relayStatusEl = $<HTMLSpanElement>("#relay-status");

let relayTimer: number | undefined;
let relayLoaded = false;
// 用户正在编辑/编辑过未保存的字段：轮询一律不覆盖（比 activeElement 更可靠，
// 覆盖 IME 组合、窗口失焦后 activeElement 漂移到 body 等边界情况）
const relayDirty = new Set<string>();
const markRelayDirty = (el: HTMLInputElement, key: string) =>
  el.addEventListener("input", () => relayDirty.add(key));
markRelayDirty(relayUrlEl, "url");
markRelayDirty(relayGroupEl, "group");
markRelayDirty(relayKeyEl, "key");
markRelayDirty(relayGkeyEl, "gkey");

function relayPatch(patch: Record<string, unknown>) {
  invoke("relay_update_settings", { patch }).catch((e) => alertDialog(`设置失败: ${e}`));
}

// 开关即时生效；地址/分组/密钥走「保存并连接」一次提交
relayEnabledEl.onchange = () => relayPatch({ enabled: relayEnabledEl.checked });
relayImageEl.onchange = () => relayPatch({ sync_image: relayImageEl.checked });

$("#relay-save").addEventListener("click", () => {
  relayPatch({
    server_url: relayUrlEl.value,
    group_id: relayGroupEl.value,
    access_key: relayKeyEl.value,
    group_key: relayGkeyEl.value,
  });
  relayDirty.clear();
});

async function refreshRelayState() {
  try {
    const s = await invoke<RelayStateDto>("relay_get_state");
    relayEnabledEl.checked = s.enabled;
    relayImageEl.checked = s.sync_image;
    // 用户碰过的输入框（未保存）一律不覆盖；首次加载或未被编辑时才回填
    if (!relayDirty.has("url") && (!relayLoaded || document.activeElement !== relayUrlEl))
      relayUrlEl.value = s.server_url;
    if (!relayDirty.has("group") && (!relayLoaded || document.activeElement !== relayGroupEl))
      relayGroupEl.value = s.group_id;
    if (!relayDirty.has("key") && (!relayLoaded || document.activeElement !== relayKeyEl))
      relayKeyEl.value = s.access_key;
    if (!relayDirty.has("gkey") && (!relayLoaded || document.activeElement !== relayGkeyEl))
      relayGkeyEl.value = s.group_key;
    relayStatusEl.textContent = s.status;
    relayLoaded = true;
  } catch {
    /* 后端未就绪时静默 */
  }
}

function setRelayPolling(on: boolean) {
  if (on && relayTimer === undefined) {
    refreshRelayState();
    relayTimer = window.setInterval(refreshRelayState, 2000);
  } else if (!on && relayTimer !== undefined) {
    window.clearInterval(relayTimer);
    relayTimer = undefined;
  }
}

listen("relay-state-changed", () => {
  if (relayTimer !== undefined) refreshRelayState();
});

// ---------- 数据库信息 ----------
function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

async function refreshDbInfo() {
  const info = await invoke<{
    path: string;
    file_size: number;
    total: number;
    text_count: number;
    image_count: number;
    pinned_count: number;
    max_items: number;
  }>("get_db_info");
  $("#db-info").innerHTML = `
    <div>文件位置：<code>${info.path}</code></div>
    <div>文件大小：${fmtSize(info.file_size)}</div>
    <div>总记录数：${info.total} 条（文字 ${info.text_count} · 图片 ${info.image_count} · 置顶 ${info.pinned_count}）</div>
    <div>保留上限：${info.max_items > 0 ? `${info.max_items} 条（不含置顶）` : "无限制"}</div>
  `;
}
$("#db-info-refresh").addEventListener("click", refreshDbInfo);

// ---------- 安全锁定 ----------
// 本页设置全部即时生效（独立命令，不走底部「保存设置」），与「设备同步」页一致
const lockPasswordArea = $<HTMLDivElement>("#lock-password-area");
const lockShortcutArea = $<HTMLDivElement>("#lock-shortcut-area");
const lockDisableArea = $<HTMLDivElement>("#lock-disable-area");
const lockOldPasswordRow = $<HTMLDivElement>("#lock-old-password-row");
const lockOldPasswordRow2 = $<HTMLDivElement>("#lock-old-password-row2");
const lockOldPasswordEl = $<HTMLInputElement>("#lock-old-password");
const lockOldPasswordScEl = $<HTMLInputElement>("#lock-old-password-sc");
const lockNewPasswordEl = $<HTMLInputElement>("#lock-new-password");
const lockNewPassword2El = $<HTMLInputElement>("#lock-new-password2");
const lockPasswordSaveBtn = $<HTMLButtonElement>("#lock-password-save");
const lockShortcutEl = $<HTMLInputElement>("#lock-shortcut");
const lockDisablePasswordRow = $<HTMLDivElement>("#lock-disable-password-row");
const lockDisableShortcutRow = $<HTMLDivElement>("#lock-disable-shortcut-row");
const lockDisablePasswordEl = $<HTMLInputElement>("#lock-disable-password");
const lockDisableShortcutEl = $<HTMLInputElement>("#lock-disable-shortcut");
const lockAutoMinutesEl = $<HTMLInputElement>("#lock-auto-minutes");

let lockStatus: LockStatus | null = null;

function lockModeRadios(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>('input[name="lock-mode"]'));
}

function selectedLockMode(): string {
  return lockModeRadios().find((r) => r.checked)?.value ?? "off";
}

// 按当前选中的方式显示对应设置区
function syncLockAreas() {
  const sel = selectedLockMode();
  const hasPassword = !!lockStatus?.has_password;
  const fromPassword = !!lockStatus?.enabled && lockStatus.mode === "password" && hasPassword;
  lockPasswordArea.hidden = sel !== "password";
  lockShortcutArea.hidden = sel !== "shortcut";
  lockDisableArea.hidden = !(sel === "off" && lockStatus?.enabled);
  // 已有密码时修改密码需验证旧密码；从密码模式切到快捷键也需验证当前密码
  lockOldPasswordRow.hidden = !hasPassword;
  lockOldPasswordRow2.hidden = !fromPassword;
  lockPasswordSaveBtn.textContent = hasPassword ? "修改密码" : "设置密码";
  // 关闭锁定：按当前模式验证密码或组合键
  const shortcutMode = lockStatus?.mode === "shortcut";
  lockDisablePasswordRow.hidden = !!shortcutMode;
  lockDisableShortcutRow.hidden = !shortcutMode;
  lockDisablePasswordEl.value = "";
  lockDisableShortcutEl.value = "";
  delete lockDisableShortcutEl.dataset.combo;
}

async function refreshLockUi() {
  try {
    lockStatus = await getLockStatus();
  } catch {
    return;
  }
  const mode = lockStatus.enabled ? lockStatus.mode : "off";
  lockModeRadios().forEach((r) => (r.checked = r.value === mode));
  lockAutoMinutesEl.value = String(lockStatus.auto_lock_minutes ?? 0);
  if (lockStatus.shortcut) lockShortcutEl.value = formatHotkey(lockStatus.shortcut);
  syncLockAreas();
}

lockModeRadios().forEach((r) => r.addEventListener("change", syncLockAreas));

// 密码区：设置 / 修改密码
lockPasswordSaveBtn.addEventListener("click", async () => {
  const newPw = lockNewPasswordEl.value;
  if (newPw.length < 4) {
    alertDialog("密码至少 4 位");
    return;
  }
  if (newPw !== lockNewPassword2El.value) {
    alertDialog("两次输入的新密码不一致");
    return;
  }
  const old = lockOldPasswordRow.hidden ? null : lockOldPasswordEl.value || null;
  try {
    await invoke("lock_set_password", { old, new: newPw });
  } catch (e) {
    alertDialog(`设置失败：${e}`);
    return;
  }
  lockOldPasswordEl.value = "";
  lockNewPasswordEl.value = "";
  lockNewPassword2El.value = "";
  await alertDialog("密码已设置，锁定功能已启用");
  refreshLockUi();
});

// 快捷键区：录制组合键（至少两个修饰键 + 一个普通键）
lockShortcutEl.addEventListener("keydown", (e) => {
  e.preventDefault();
  const combo = comboFromEvent(e);
  if (!combo) return; // 只按了修饰键，继续等
  const modCount = combo.split("+").length - 1;
  if (modCount < 2) {
    lockShortcutEl.value = "";
    delete lockShortcutEl.dataset.combo;
    alertDialog(
      isMac
        ? "请同时按住 ⌘ / ⌃ / ⌥ / ⇧ 中至少两个修饰键"
        : "请同时按住 Ctrl / Shift / Alt / Win 中至少两个修饰键"
    );
    return;
  }
  lockShortcutEl.dataset.combo = combo;
  lockShortcutEl.value = formatHotkey(combo);
});

$("#lock-shortcut-save").addEventListener("click", async () => {
  const shortcut = lockShortcutEl.dataset.combo;
  if (!shortcut) {
    alertDialog("请先点击输入框，按下解锁组合键");
    return;
  }
  const old = lockOldPasswordRow2.hidden ? null : lockOldPasswordScEl.value || null;
  try {
    await invoke("lock_set_shortcut", { old, shortcut });
  } catch (e) {
    alertDialog(`设置失败：${e}`);
    return;
  }
  lockOldPasswordScEl.value = "";
  await alertDialog("解锁快捷键已设置，锁定功能已启用");
  refreshLockUi();
});

// 关闭锁定：验证当前密码 / 组合键
lockDisableShortcutEl.addEventListener("keydown", (e) => {
  e.preventDefault();
  const combo = comboFromEvent(e);
  if (!combo) return;
  lockDisableShortcutEl.dataset.combo = combo;
  lockDisableShortcutEl.value = formatHotkey(combo);
});

$("#lock-disable-confirm").addEventListener("click", async () => {
  const credential =
    lockStatus?.mode === "shortcut"
      ? lockDisableShortcutEl.dataset.combo || ""
      : lockDisablePasswordEl.value;
  if (!credential) {
    alertDialog(lockStatus?.mode === "shortcut" ? "请先按下当前解锁组合键" : "请输入当前密码");
    return;
  }
  try {
    await invoke("lock_disable", { credential });
  } catch (e) {
    alertDialog(`验证失败：${e}`);
    return;
  }
  await alertDialog("锁定已关闭");
  refreshLockUi();
});

// 自动锁定分钟数：保存即生效
$("#lock-auto-save").addEventListener("click", async () => {
  const minutes = Math.floor(Number(lockAutoMinutesEl.value) || 0);
  if (minutes < 0 || minutes > 1440) {
    alertDialog("自动锁定时间范围 0–1440 分钟（0 = 不自动锁定）");
    return;
  }
  lockAutoMinutesEl.value = String(minutes);
  try {
    await invoke("lock_set_auto_lock", { minutes });
  } catch (e) {
    alertDialog(`保存失败：${e}`);
    return;
  }
  const btn = $<HTMLButtonElement>("#lock-auto-save");
  btn.textContent = "✓ 已保存";
  window.setTimeout(() => (btn.textContent = "保存"), 1000);
});

// 手动立即锁定
$("#lock-now").addEventListener("click", async () => {
  if (!lockStatus?.enabled) {
    alertDialog("尚未启用锁定：请先选择「密码锁定」或「快捷键锁定」并完成设置");
    return;
  }
  await invoke("lock_now");
});

// ---------- 保存 ----------
// 脏状态跟踪：以下字段都走「保存设置」一次提交，有改动才点亮按钮并提示
const saveBtn = $<HTMLButtonElement>("#btn-save");

function markDirty() {
  saveBtn.disabled = false;
  saveMsgEl.classList.add("dirty");
  saveMsgEl.textContent = "● 有未保存的修改";
}

[
  hotkeyEl, enabledEl, autostartEl, silentStartEl, rememberSizeEl,
  followCursorMonitorEl, settingsHotkeyActionEl, dbDirEl, configDirEl, themeEl, fontFamilyEl,
  fontSizeEl, maxItemsEl, retentionValueEl, retentionUnitEl, excludeAppsEl,
  highlightColorEl, highlightFollowEl,
].forEach((el) => {
  el.addEventListener("input", markDirty);
  el.addEventListener("change", markDirty);
});
// 初始无改动，按钮不可用
saveBtn.disabled = true;

// 「跟随主题强调色」勾选时禁用取色器（保留颜色值，取消勾选即恢复）
highlightFollowEl.addEventListener("change", () => {
  highlightColorEl.disabled = highlightFollowEl.checked;
});

// 高亮颜色实时预览：只写预览 mark 的局部变量，不影响未保存的全局外观
function updateHlPreview() {
  if (highlightFollowEl.checked) {
    hlPreviewMarkEl.style.removeProperty("--hl-preview");
  } else {
    hlPreviewMarkEl.style.setProperty("--hl-preview", highlightColorEl.value);
  }
}
highlightColorEl.addEventListener("input", updateHlPreview);
highlightFollowEl.addEventListener("change", updateHlPreview);

$("#btn-save").addEventListener("click", async () => {
  const nextConfigDir = configDirEl.value.trim() || null;
  // 配置目录有变化时，询问原位置的配置文件如何处理
  // keep = 迁移并保留旧副本；move = 迁移并删除旧文件；
  // reset = 不迁移：删掉旧文件，新目录已有配置则直接采用，没有则生成默认配置
  type ConfigDirAction = "keep" | "move" | "reset";
  let configDirAction: ConfigDirAction = "keep";
  if (nextConfigDir !== (config.config_dir ?? null)) {
    const choice = await choiceDialog(
      "配置文件目录已修改，原位置的配置文件如何处理？",
      [
        { value: "cancel", text: "取消" },
        { value: "keep", text: "保留旧配置副本" },
        { value: "move", text: "迁移并删除旧文件" },
        { value: "reset", text: "删除旧文件（不迁移）", kind: "danger" },
      ]
    );
    if (choice === null || choice === "cancel") return; // 取消：放弃本次保存
    configDirAction = choice as ConfigDirAction;
  }
  const next: AppConfig = {
    hotkey: hotkeyEl.value.trim() || DEFAULT_HOTKEY,
    enabled: enabledEl.checked,
    autostart: autostartEl.checked,
    silent_start: silentStartEl.checked,
    db_dir: dbDirEl.value.trim() || null,
    config_dir: nextConfigDir,
    theme: themeEl.value,
    // 窗口效果走独立命令即时生效并即时落盘，这里带上当前值避免被整表保存覆盖
    window_effect: config.window_effect,
    // 背景图同理：走「应用背景」独立落盘，整表保存带上当前值避免覆盖
    background: config.background,
    font_family: fontFamilyEl.value.trim(),
    font_size: Math.max(10, Math.min(24, Number(fontSizeEl.value) || 14)),
    // 勾选「跟随主题强调色」时存空串，主面板回退到 --accent
    highlight_color: highlightFollowEl.checked ? "" : highlightColorEl.value,
    exclude_apps: excludeAppsEl.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
    max_items: Math.max(0, Number(maxItemsEl.value) || 0),
    retention_value: Math.max(0, Number(retentionValueEl.value) || 0),
    retention_unit: retentionUnitEl.value,
    remember_size: rememberSizeEl.checked,
    // 尺寸由后端在开启时抓取当前实际值，这里带上已有值兜底
    window_width: config.window_width,
    window_height: config.window_height,
    follow_cursor_monitor: followCursorMonitorEl.checked,
    settings_hotkey_action: settingsHotkeyActionEl.value === "close" ? "close" : "front",
  };
  try {
    await invoke("save_config", { config: next, configDirAction });
    // 「删除旧文件（不迁移）」会改用新目录里的配置，表单内容可能整体变化，重新加载设置页
    if (configDirAction === "reset") {
      saveMsgEl.classList.remove("dirty");
      saveMsgEl.textContent = "✓ 已切换到新目录的配置";
      window.setTimeout(() => window.location.reload(), 600);
      return;
    }
    config = next;
    saveBtn.disabled = true;
    saveMsgEl.classList.remove("dirty");
    saveMsgEl.textContent = "✓ 已保存";
    // 2s 后清除，但若期间又有新改动（dirty 重新置位）则保留提示
    window.setTimeout(() => {
      if (!saveMsgEl.classList.contains("dirty")) saveMsgEl.textContent = "";
    }, 2000);
    refreshDbInfo();
  } catch (e) {
    saveMsgEl.textContent = "";
    alertDialog(`保存失败: ${e}`);
  }
});

// ---------- 字体选择器：只读输入框 + 面板内搜索 ----------
const fontDropdownEl = $<HTMLDivElement>("#font-dropdown");
const fontSearchEl = $<HTMLInputElement>("#font-search");
const fontListEl = $<HTMLDivElement>("#font-list");
const fontPickerEl = document.querySelector<HTMLDivElement>(".font-picker")!;
let allFonts: string[] = [];

function renderFontList(filter: string) {
  const q = filter.trim().toLowerCase();
  const matched = allFonts.filter((f) => f.toLowerCase().includes(q)).slice(0, 200);
  fontListEl.innerHTML = "";
  for (const f of matched) {
    const div = document.createElement("div");
    div.className = "font-option" + (f === fontFamilyEl.value ? " active" : "");
    div.textContent = f;
    div.style.fontFamily = f;
    div.title = f;
    div.onclick = () => {
      fontFamilyEl.value = f;
      markDirty();
      closeFontDropdown();
    };
    fontListEl.appendChild(div);
  }
}

function openFontDropdown() {
  renderFontList("");
  fontSearchEl.value = "";
  fontDropdownEl.style.display = "block";
  window.setTimeout(() => fontSearchEl.focus(), 0);
}

function closeFontDropdown() {
  fontDropdownEl.style.display = "none";
}

function initFontPicker(fonts: string[]) {
  allFonts = fonts;
  fontFamilyEl.addEventListener("click", () => {
    if (fontDropdownEl.style.display === "block") {
      closeFontDropdown();
    } else {
      openFontDropdown();
    }
  });
  fontSearchEl.addEventListener("input", () => renderFontList(fontSearchEl.value));
  fontSearchEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      // 先收下拉，不关窗口（initEscClose 在 document 冒泡阶段，这里拦下）
      e.stopPropagation();
      closeFontDropdown();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const first = fontListEl.querySelector<HTMLDivElement>(".font-option");
      if (first) {
        fontFamilyEl.value = first.title;
        markDirty();
        closeFontDropdown();
      }
    }
  });
  // 点击选择器外部时关闭
  document.addEventListener("mousedown", (e) => {
    if (!fontPickerEl.contains(e.target as Node)) closeFontDropdown();
  });
}

// 窗口效果：不走「保存」按钮，选择后立即生效（后端即时应用材质并落盘），
// 同时把主面板显示出来做实时预览（alwaysOnTop，浮在设置窗口上方，不抢焦点）
windowEffectEl.addEventListener("change", async () => {
  const effect = windowEffectEl.value;
  try {
    await invoke("set_window_effect", { effect });
    config.window_effect = effect;
    await invoke("show_panel");
  } catch (e) {
    alertDialog(`设置窗口效果失败: ${e}`);
  }
});

listen<AppConfig>("config-changed", (e) => {
  applyAppearance(e.payload);
  applyWindowEffect(e.payload.window_effect);
  enabledEl.checked = e.payload.enabled;
  windowEffectEl.value = e.payload.window_effect || "default";
  config.window_effect = e.payload.window_effect;
  config.background = e.payload.background;
  // 设置窗口背景以当前草稿为准（草稿在 应用/清除/初始化 时与已保存值对齐）
  applyBgDraftToSelfWindow();
});

// ---------- 关于 / 版本更新 ----------
const curVersionEl = $<HTMLSpanElement>("#cur-version");
const latestVersionEl = $<HTMLSpanElement>("#latest-version");
const updateStatusEl = $<HTMLParagraphElement>("#update-status");
const updateNotesEl = $<HTMLParagraphElement>("#update-notes");
const checkUpdateBtn = $<HTMLButtonElement>("#btn-check-update");
const doUpdateBtn = $<HTMLButtonElement>("#btn-do-update");
const doUpdateDirBtn = $<HTMLButtonElement>("#btn-do-update-dir");
const relaunchBtn = $<HTMLButtonElement>("#btn-relaunch");
const updateProgressEl = $<HTMLDivElement>("#update-progress");
const updateProgressBarEl = $<HTMLDivElement>("#update-progress-bar");
const autoCheckEl = $<HTMLInputElement>("#auto-check-update");
const installKindEl = $<HTMLParagraphElement>("#install-kind");

let pendingUpdate: UpdateInfo | null = null;
// 安装方式：installed = NSIS 安装版（走官方 updater，装回原目录）；
// portable = 绿色便携版（就地替换 exe，配置/记录保留在同目录）
let installKind = "installed";

function showUpdateResult(info: UpdateInfo | null) {
  pendingUpdate = info;
  if (info) {
    latestVersionEl.textContent = `v${info.version}`;
    updateStatusEl.textContent = "发现新版本，可直接下载安装。";
    if (info.notes) {
      updateNotesEl.hidden = false;
      updateNotesEl.textContent = info.notes;
    }
    doUpdateBtn.hidden = false;
    // 便携版额外提供「下载到其他目录」（只下载不安装，用户自行替换/运行）
    doUpdateDirBtn.hidden = installKind !== "portable";
  } else {
    latestVersionEl.textContent = "已是最新";
    updateStatusEl.textContent = "当前已是最新版本。";
  }
}

async function runCheck(manual: boolean) {
  if (manual) resetUpdateCache();
  checkUpdateBtn.disabled = true;
  updateStatusEl.textContent = "正在检查更新…";
  const info = await checkUpdate();
  checkUpdateBtn.disabled = false;
  showUpdateResult(info);
}

checkUpdateBtn.addEventListener("click", () => runCheck(true));

// 便携版更新：下载便携版 exe 到程序所在目录（或用户指定目录），
// 与 Release 的 sha256sums 比对后，退出并由辅助脚本替换旧 exe 自动重启
async function portableUpdate(toOtherDir: boolean) {
  if (!pendingUpdate) return;
  let targetDir: string | null = null;
  if (toOtherDir) {
    targetDir = await open({ directory: true, title: "选择新版本保存目录" });
    if (!targetDir) return;
  }
  const ver = pendingUpdate.version;
  const base = `https://github.com/duangdangding/pc-lscopy/releases/download/v${ver}`;
  doUpdateBtn.hidden = true;
  doUpdateDirBtn.hidden = true;
  checkUpdateBtn.disabled = true;
  updateProgressEl.hidden = false;
  const unlisten = await listen<{ sent: number; total: number }>(
    "portable-update-progress",
    (e) => {
      const { sent, total } = e.payload;
      if (total > 0) {
        const pct = Math.min(100, Math.round((sent / total) * 100));
        updateProgressBarEl.style.width = `${pct}%`;
        updateStatusEl.textContent = `下载中… ${pct}%`;
      }
    }
  );
  try {
    const path = await invoke<string>("portable_update_begin", { targetDir });
    updateStatusEl.textContent = "开始下载更新包…";
    await invoke("portable_update_download", {
      url: `${base}/lscopy_v${ver}_x64_portable.exe`,
      path,
    });
    updateProgressBarEl.style.width = "100%";

    // SHA-256 校验（校验文件取不到时跳过并提示，不阻断更新）
    updateStatusEl.textContent = "校验文件完整性…";
    try {
      const sums = await invoke<string>("http_get_text", {
        url: `${base}/sha256sums-windows.txt`,
      });
      const line = sums.split("\n").find((l) => l.includes("_x64_portable.exe"));
      const expected = line?.trim().split(/\s+/)[0] || "";
      if (expected) {
        const ok = await invoke<boolean>("portable_update_verify", {
          path,
          expectedSha256: expected,
        });
        if (!ok) throw new Error("SHA-256 校验不一致，文件可能损坏，请重试");
      }
    } catch (e) {
      if (String(e).includes("校验不一致")) throw e;
      updateStatusEl.textContent = "未能获取校验文件，跳过完整性校验。";
    }

    if (toOtherDir) {
      updateStatusEl.textContent = `已下载到 ${path}，关闭本软件后运行它即可。`;
      await invoke("transfer_reveal", { path });
    } else {
      updateStatusEl.textContent = "下载完成，正在替换并重启…";
      await invoke("portable_update_apply", { newPath: path });
    }
  } catch (e) {
    updateStatusEl.textContent = `更新失败：${e}`;
    checkUpdateBtn.disabled = false;
    doUpdateBtn.hidden = false;
    doUpdateDirBtn.hidden = installKind !== "portable";
  } finally {
    unlisten();
  }
}

// 安装版更新（Windows NSIS）：安装包流式下载到系统「下载」目录（好找、可留档），
// 与 Release 的 sha256sums 比对后询问是否立即运行安装程序（NSIS 装回原目录并重启新版）
async function installedUpdate() {
  if (!pendingUpdate) return;
  const ver = pendingUpdate.version;
  const base = `https://github.com/duangdangding/pc-lscopy/releases/download/v${ver}`;
  const filename = `lscopy_${ver}_x64-setup.exe`;
  doUpdateBtn.hidden = true;
  checkUpdateBtn.disabled = true;
  updateProgressEl.hidden = false;
  const unlisten = await listen<{ sent: number; total: number }>(
    "portable-update-progress",
    (e) => {
      const { sent, total } = e.payload;
      if (total > 0) {
        const pct = Math.min(100, Math.round((sent / total) * 100));
        updateProgressBarEl.style.width = `${pct}%`;
        updateStatusEl.textContent = `下载中… ${pct}%`;
      }
    }
  );
  try {
    const path = await invoke<string>("installer_update_path", { filename });
    updateStatusEl.textContent = "开始下载更新包…";
    await invoke("portable_update_download", {
      url: `${base}/${filename}`,
      path,
    });
    updateProgressBarEl.style.width = "100%";

    // SHA-256 校验（校验文件取不到时跳过并提示，不阻断更新）
    updateStatusEl.textContent = "校验文件完整性…";
    try {
      const sums = await invoke<string>("http_get_text", {
        url: `${base}/sha256sums-windows.txt`,
      });
      const line = sums.split("\n").find((l) => l.includes("_x64-setup.exe"));
      const expected = line?.trim().split(/\s+/)[0] || "";
      if (expected) {
        const ok = await invoke<boolean>("portable_update_verify", {
          path,
          expectedSha256: expected,
        });
        if (!ok) throw new Error("SHA-256 校验不一致，文件可能损坏，请重试");
      }
    } catch (e) {
      if (String(e).includes("校验不一致")) throw e;
      updateStatusEl.textContent = "未能获取校验文件，跳过完整性校验。";
    }

    const runNow = await confirmDialog(
      `已下载到 ${path}\n\n现在运行安装程序吗？（本软件将退出，安装程序会装回原目录并启动新版）`,
      { okText: "现在安装", cancelText: "稍后手动安装" }
    );
    if (runNow) {
      await invoke("installer_update_run", { path });
    } else {
      await invoke("transfer_reveal", { path });
      updateStatusEl.textContent = `已下载到 ${path}，双击运行即可安装。`;
      checkUpdateBtn.disabled = false;
      doUpdateBtn.hidden = false;
    }
  } catch (e) {
    updateStatusEl.textContent = `更新失败：${e}`;
    checkUpdateBtn.disabled = false;
    doUpdateBtn.hidden = false;
  } finally {
    unlisten();
  }
}

doUpdateBtn.addEventListener("click", async () => {
  if (!pendingUpdate) return;
  if (installKind === "portable") return portableUpdate(false);
  // Windows 安装版：安装包先下载到系统「下载」目录（好找、可留档），确认后再运行；
  // macOS 保持官方 updater 流程（静默替换 .app）
  if (!isMac) return installedUpdate();

  doUpdateBtn.hidden = true;
  checkUpdateBtn.disabled = true;
  updateProgressEl.hidden = false;
  let total = 0;
  let downloaded = 0;
  try {
    await pendingUpdate.update.downloadAndInstall((ev) => {
      if (ev.event === "Started") {
        total = ev.data.contentLength ?? 0;
        updateStatusEl.textContent = "开始下载更新包…";
      } else if (ev.event === "Progress") {
        downloaded += ev.data.chunkLength;
        if (total > 0) {
          const pct = Math.min(100, Math.round((downloaded / total) * 100));
          updateProgressBarEl.style.width = `${pct}%`;
          updateStatusEl.textContent = `下载中… ${pct}%`;
        }
      } else if (ev.event === "Finished") {
        updateProgressBarEl.style.width = "100%";
        updateStatusEl.textContent = "下载完成，正在安装…";
      }
    });
    // Windows 下安装程序会自动重启应用；macOS 需要手动重启生效
    updateStatusEl.textContent = "安装完成，重启后生效。";
    relaunchBtn.hidden = false;
  } catch (e) {
    updateStatusEl.textContent = `更新失败：${e}`;
    checkUpdateBtn.disabled = false;
    doUpdateBtn.hidden = false;
  }
});

doUpdateDirBtn.addEventListener("click", () => portableUpdate(true));

relaunchBtn.addEventListener("click", () => relaunch());

autoCheckEl.checked = autoCheckEnabled();
autoCheckEl.addEventListener("change", () => setAutoCheckEnabled(autoCheckEl.checked));

$("#btn-open-repo").addEventListener("click", () =>
  openUrl("https://github.com/duangdangding/pc-lscopy")
);
$("#btn-open-repo-android").addEventListener("click", () =>
  openUrl("https://github.com/duangdangding/android-copy")
);
$("#btn-open-star").addEventListener("click", () =>
  openUrl("https://github.com/duangdangding/pc-lscopy")
);

async function initAboutTab() {
  curVersionEl.textContent = `v${await getVersion()}`;
  // 安装方式提示：便携版说明就地替换逻辑（配置/记录保留在同目录）
  try {
    installKind = await invoke<string>("update_install_kind");
    if (installKind === "portable") {
      installKindEl.hidden = false;
      installKindEl.textContent =
        "当前为绿色便携版：更新会下载到本程序所在目录，替换旧文件后自动重启，配置和剪贴板记录都保留在原目录。";
    } else if (!isMac) {
      installKindEl.hidden = false;
      installKindEl.textContent =
        "当前为安装版：更新包会下载到系统「下载」目录，运行安装程序即装回原目录，配置和剪贴板记录不受影响。";
    }
  } catch {
    /* 检测失败按安装版处理 */
  }
  // 首次切到该页时自动检查一次（之后手动点「检查更新」刷新）
  if (latestVersionEl.textContent === "尚未检查") runCheck(false);
}

// 主面板「剪贴板同步」入口：切到设备同步页
listen("open-sync-tab", () => {
  document.querySelector<HTMLButtonElement>('.tabs .tab[data-tab="sync"]')?.click();
});

// 主面板「去更新」横幅跳转：切到关于页
listen("open-update-tab", () => {
  document.querySelector<HTMLButtonElement>('.tabs .tab[data-tab="about"]')?.click();
});

// ---------- 面板背景：选图 + 预览（拉伸 / 平铺 / 选区 / 透明度 / 旋转） ----------
const bgEnabledEl = $<HTMLInputElement>("#bg-enabled");
const bgPickBtn = $<HTMLButtonElement>("#bg-pick");
const bgClearBtn = $<HTMLButtonElement>("#bg-clear");
const bgApplySettingsEl = $<HTMLInputElement>("#bg-apply-settings");
const bgApplyTransferEl = $<HTMLInputElement>("#bg-apply-transfer");
const bgEditorEl = $<HTMLDivElement>("#bg-editor");
const bgPreviewLayerEl = $<HTMLDivElement>("#bg-preview-layer");
const bgModeEl = $<HTMLSelectElement>("#bg-mode");
const bgOpacityEl = $<HTMLInputElement>("#bg-opacity");
const bgOpacityValEl = $<HTMLSpanElement>("#bg-opacity-val");
const bgScaleWEl = $<HTMLInputElement>("#bg-scale-w");
const bgScaleWValEl = $<HTMLSpanElement>("#bg-scale-w-val");
const bgScaleHEl = $<HTMLInputElement>("#bg-scale-h");
const bgScaleHValEl = $<HTMLSpanElement>("#bg-scale-h-val");
const bgRegionToggleBtn = $<HTMLButtonElement>("#bg-region-toggle");
const bgRegionResetBtn = $<HTMLButtonElement>("#bg-region-reset");
const bgRegionWrapEl = $<HTMLDivElement>("#bg-region-wrap");
const bgRegionBoxEl = $<HTMLDivElement>("#bg-region-box");
const bgRegionImgEl = $<HTMLImageElement>("#bg-region-img");
const bgRegionRectEl = $<HTMLDivElement>("#bg-region-rect");
const bgApplyBtn = $<HTMLButtonElement>("#bg-apply");

let bgDraft: BackgroundConfig = defaultBackground(); // 编辑中的选项（点「应用背景」才落盘）
let bgSrcImg: HTMLImageElement | null = null; // 源图（原始方向）

/** 烘焙背景图：旋转 → 按选区裁剪 → 限制最大边长，输出 canvas */
function bakeBackground(maxDim: number): HTMLCanvasElement | null {
  const img = bgSrcImg;
  if (!img) return null;
  const rot = ((bgDraft.rotation % 360) + 360) % 360;
  const swap = rot === 90 || rot === 270;
  const rw = swap ? img.naturalHeight : img.naturalWidth;
  const rh = swap ? img.naturalWidth : img.naturalHeight;
  // 先旋转到正向画布
  const rotC = document.createElement("canvas");
  rotC.width = rw;
  rotC.height = rh;
  const rctx = rotC.getContext("2d")!;
  rctx.translate(rw / 2, rh / 2);
  rctx.rotate((rot * Math.PI) / 180);
  rctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  // 选区是归一化坐标，基于旋转后的图
  const rg = bgDraft.region;
  const sx = rg ? rg.x * rw : 0;
  const sy = rg ? rg.y * rh : 0;
  const sw = rg ? rg.w * rw : rw;
  const sh = rg ? rg.h * rh : rh;
  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(sw * scale));
  out.height = Math.max(1, Math.round(sh * scale));
  out.getContext("2d")!.drawImage(rotC, sx, sy, sw, sh, 0, 0, out.width, out.height);
  return out;
}

/** 预览：烘焙结果缓存，只有旋转/选区/换图才重烘；模式/透明度变化只改 CSS */
let bgPreviewB64: string | null = null;

function rebakeBgPreview() {
  const c = bakeBackground(1600);
  bgPreviewB64 = c ? c.toDataURL("image/png").split(",")[1] : null;
  applyBgPreviewStyle();
}

function applyBgPreviewStyle() {
  if (bgPreviewB64) styleBgLayer(bgPreviewLayerEl, bgDraft, bgPreviewB64);
  applyBgDraftToSelfWindow();
}

/** 草稿实时应用到设置窗口自身（勾选「同时应用到设置窗口」时整窗可见） */
function applyBgDraftToSelfWindow() {
  applyWindowBackground(bgDraft, bgDraft.apply_settings, bgPreviewB64 ?? undefined);
}

/** 选区编辑器里的图片：旋转后的整图（不含选区裁剪） */
function refreshRotatedSource() {
  if (!bgSrcImg) return;
  const keep = bgDraft.region;
  bgDraft.region = null;
  const c = bakeBackground(800);
  bgDraft.region = keep;
  if (c) bgRegionImgEl.src = c.toDataURL("image/png");
}

/** 把 draft.region 画成选区框（百分比定位，随图片缩放自适应） */
function renderRegionRect() {
  const rg = bgDraft.region;
  if (!rg || rg.w <= 0 || rg.h <= 0) {
    bgRegionRectEl.style.display = "none";
    return;
  }
  bgRegionRectEl.style.display = "block";
  bgRegionRectEl.style.left = `${rg.x * 100}%`;
  bgRegionRectEl.style.top = `${rg.y * 100}%`;
  bgRegionRectEl.style.width = `${rg.w * 100}%`;
  bgRegionRectEl.style.height = `${rg.h * 100}%`;
}

/** 控件 ↔ bgDraft 双向同步（控件侧） */
function syncBgControls() {
  bgEnabledEl.checked = bgDraft.enabled;
  bgApplySettingsEl.checked = bgDraft.apply_settings;
  bgApplyTransferEl.checked = bgDraft.apply_transfer;
  bgModeEl.value = bgDraft.mode === "tile" ? "tile" : "stretch";
  const pct = Math.round(Math.max(0.05, Math.min(1, bgDraft.opacity)) * 100);
  bgOpacityEl.value = String(pct);
  bgOpacityValEl.textContent = `${pct}%`;
  const clampScale = (v: number) => Math.round(Math.max(5, Math.min(300, v || 100)));
  bgScaleWEl.value = String(clampScale(bgDraft.scale_w));
  bgScaleWValEl.textContent = `${bgScaleWEl.value}%`;
  bgScaleHEl.value = String(clampScale(bgDraft.scale_h));
  bgScaleHValEl.textContent = `${bgScaleHEl.value}%`;
  document.querySelectorAll<HTMLButtonElement>(".bg-rot").forEach((b) =>
    b.classList.toggle("active", Number(b.dataset.rot) === bgDraft.rotation)
  );
  bgClearBtn.disabled = !bgDraft.has_image;
  bgEditorEl.hidden = !bgDraft.has_image;
  bgRegionResetBtn.disabled = !bgDraft.region;
  renderRegionRect();
}

async function loadBgSource(): Promise<boolean> {
  const data = await invoke<{ b64: string; mime: string } | null>("read_background_source");
  if (!data) {
    bgSrcImg = null;
    return false;
  }
  const img = new Image();
  img.src = `data:${data.mime};base64,${data.b64}`;
  await img.decode();
  bgSrcImg = img;
  return true;
}

bgEnabledEl.addEventListener("change", async () => {
  bgDraft.enabled = bgEnabledEl.checked;
  applyBgDraftToSelfWindow();
  // 启用/关闭即时落盘并广播 config-changed：主面板/互传文件窗口实时跟随，
  // 无需点「应用背景」。只合并 enabled 位到已保存配置，草稿中未应用的编辑
  // （旋转/选区/透明度等）不受影响，仍由「应用背景」统一落盘
  try {
    const bg: BackgroundConfig = {
      ...(config.background || defaultBackground()),
      enabled: bgEnabledEl.checked,
    };
    await invoke("set_background_config", { bg });
    config.background = bg;
    // 弹出主面板看实际效果（alwaysOnTop 浮于设置窗口上方，不抢焦点）
    await invoke("show_panel");
  } catch (e) {
    alertDialog(`切换背景开关失败: ${e}`);
  }
});

// 应用范围开关：设置窗口立即整窗预览；互传文件窗口在「应用背景」落盘后随 config-changed 生效
bgApplySettingsEl.addEventListener("change", () => {
  bgDraft.apply_settings = bgApplySettingsEl.checked;
  applyBgDraftToSelfWindow();
});
bgApplyTransferEl.addEventListener("change", () => {
  bgDraft.apply_transfer = bgApplyTransferEl.checked;
});

bgPickBtn.addEventListener("click", async () => {
  const path = await open({
    title: "选择背景图片",
    filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "bmp", "gif"] }],
  });
  if (typeof path !== "string") return;
  try {
    await invoke("import_background_source", { path });
    await loadBgSource();
    // 换图后回到正向整图，保留填充方式/透明度偏好
    bgDraft = { ...bgDraft, enabled: true, has_image: true, rotation: 0, region: null };
    refreshRotatedSource();
    syncBgControls();
    rebakeBgPreview();
  } catch (e) {
    alertDialog(`选择背景图失败: ${e}`);
  }
});

bgClearBtn.addEventListener("click", async () => {
  if (!(await confirmDialog("确定清除面板背景图？"))) return;
  try {
    await invoke("clear_background_image");
    bgDraft = defaultBackground();
    bgSrcImg = null;
    bgPreviewB64 = null;
    bgPreviewLayerEl.style.backgroundImage = "none";
    bgRegionWrapEl.hidden = true;
    syncBgControls();
    applyBgDraftToSelfWindow();
  } catch (e) {
    alertDialog(`清除背景失败: ${e}`);
  }
});

bgModeEl.addEventListener("change", () => {
  bgDraft.mode = bgModeEl.value;
  applyBgPreviewStyle();
});

bgOpacityEl.addEventListener("input", () => {
  bgDraft.opacity = Number(bgOpacityEl.value) / 100;
  bgOpacityValEl.textContent = `${bgOpacityEl.value}%`;
  applyBgPreviewStyle();
});

// 宽高百分比：纯 CSS background-size 调整，无需重烘焙
bgScaleWEl.addEventListener("input", () => {
  bgDraft.scale_w = Number(bgScaleWEl.value);
  bgScaleWValEl.textContent = `${bgScaleWEl.value}%`;
  applyBgPreviewStyle();
});
bgScaleHEl.addEventListener("input", () => {
  bgDraft.scale_h = Number(bgScaleHEl.value);
  bgScaleHValEl.textContent = `${bgScaleHEl.value}%`;
  applyBgPreviewStyle();
});

// 旋转：选区是相对旋转后图的，旋转变化后旧选区失效，重置为整图
document.querySelectorAll<HTMLButtonElement>(".bg-rot").forEach((btn) => {
  btn.addEventListener("click", () => {
    const rot = Number(btn.dataset.rot) || 0;
    if (rot === bgDraft.rotation) return;
    bgDraft.rotation = rot;
    bgDraft.region = null;
    refreshRotatedSource();
    syncBgControls();
    rebakeBgPreview();
  });
});

bgRegionToggleBtn.addEventListener("click", () => {
  bgRegionWrapEl.hidden = !bgRegionWrapEl.hidden;
  if (!bgRegionWrapEl.hidden) refreshRotatedSource();
});

bgRegionResetBtn.addEventListener("click", () => {
  bgDraft.region = null;
  syncBgControls();
  rebakeBgPreview();
});

// 选区框选：在（旋转后的）源图上按住拖动出矩形，归一化存储
let bgDragging = false;
let bgDragStart = { x: 0, y: 0 };

function bgRelPos(e: MouseEvent) {
  const r = bgRegionImgEl.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
    y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
  };
}

bgRegionBoxEl.addEventListener("mousedown", (e) => {
  if (e.button !== 0 || !bgSrcImg) return;
  e.preventDefault();
  bgDragging = true;
  bgDragStart = bgRelPos(e);
  bgDraft.region = { x: bgDragStart.x, y: bgDragStart.y, w: 0, h: 0 };
  renderRegionRect();
});
window.addEventListener("mousemove", (e) => {
  if (!bgDragging) return;
  const p = bgRelPos(e);
  bgDraft.region = {
    x: Math.min(bgDragStart.x, p.x),
    y: Math.min(bgDragStart.y, p.y),
    w: Math.abs(p.x - bgDragStart.x),
    h: Math.abs(p.y - bgDragStart.y),
  };
  renderRegionRect();
});
window.addEventListener("mouseup", () => {
  if (!bgDragging) return;
  bgDragging = false;
  // 太小的框按误触处理：恢复整图
  if (bgDraft.region && (bgDraft.region.w < 0.03 || bgDraft.region.h < 0.03)) {
    bgDraft.region = null;
  }
  syncBgControls();
  rebakeBgPreview();
});

// 应用：烘焙成品图（≤1600px）存到配置目录，设置落盘并弹出主面板看实际效果
bgApplyBtn.addEventListener("click", async () => {
  const c = bakeBackground(1600);
  if (!c) {
    alertDialog("请先选择图片");
    return;
  }
  bgApplyBtn.disabled = true;
  try {
    const b64 = c.toDataURL("image/png").split(",")[1];
    await invoke("save_background_cache", { b64 });
    const bg: BackgroundConfig = { ...bgDraft, has_image: true };
    await invoke("set_background_config", { bg });
    config.background = bg;
    bgDraft = { ...bg, region: bg.region ? { ...bg.region } : null };
    syncBgControls();
    await invoke("show_panel");
  } catch (e) {
    alertDialog(`应用背景失败: ${e}`);
  } finally {
    bgApplyBtn.disabled = false;
  }
});

// 初始化：回填已保存的背景设置；源图还在则重建预览
async function initBackground() {
  const saved = config.background || defaultBackground();
  bgDraft = { ...defaultBackground(), ...saved, region: saved.region ? { ...saved.region } : null };
  if (bgDraft.has_image) {
    if (await loadBgSource()) {
      refreshRotatedSource();
      rebakeBgPreview();
    } else {
      // 源图丢失（如配置目录被换过）：按无图处理，等用户重新选择
      bgDraft.has_image = false;
    }
  }
  syncBgControls();
  // 设置窗口自身的背景（按已保存设置的 apply_settings 决定）
  applyBgDraftToSelfWindow();
}

(async () => {
  config = await loadConfig();
  applyAppearance(config);
  applyWindowEffect(config.window_effect);
  // 锁定守卫：锁定时遮罩覆盖设置窗口
  initLockGuard();
  // ESC 关闭设置窗口（确认弹窗 / 锁定遮罩 / 热键录制 / 字体下拉打开时不关）
  initEscClose();
  // 锁定设置被其他窗口（如锁定遮罩的「忘记密码」重置）改动时同步本页
  listen("lock-state", () => {
    if (!$<HTMLDivElement>("#tab-lock").hidden) refreshLockUi();
  });

  // 默认数据目录按平台区分：Windows 便携模式 = 程序所在目录；
  // macOS 更新会整体替换 .app，默认在 Application Support
  const isMac = navigator.userAgent.includes("Mac OS X");
  const dirHint = isMac ? "默认：Application Support 目录" : "默认：程序所在目录";
  dbDirEl.placeholder = dirHint;
  configDirEl.placeholder = dirHint;

  hotkeyEl.value = config.hotkey;
  enabledEl.checked = config.enabled;
  autostartEl.checked = config.autostart;
  silentStartEl.checked = config.silent_start;
  rememberSizeEl.checked = config.remember_size ?? false;
  followCursorMonitorEl.checked = config.follow_cursor_monitor ?? true;
  settingsHotkeyActionEl.value = config.settings_hotkey_action === "close" ? "close" : "front";
  dbDirEl.value = config.db_dir || "";
  configDirEl.value = config.config_dir || "";
  themeEl.value = config.theme;
  windowEffectEl.value = config.window_effect || "default";
  // 搜索高亮颜色：空 = 跟随主题强调色（勾选框勾上、取色器禁用但保留上次颜色）
  const hl = (config.highlight_color || "").trim();
  highlightFollowEl.checked = !hl;
  highlightColorEl.value = /^#[0-9a-fA-F]{6}$/.test(hl) ? hl : "#89b4fa";
  highlightColorEl.disabled = !hl;
  updateHlPreview();
  fontFamilyEl.value = config.font_family;
  fontSizeEl.value = String(config.font_size || 14);
  maxItemsEl.value = String(config.max_items);
  retentionValueEl.value = String(config.retention_value ?? 0);
  retentionUnitEl.value = config.retention_unit || "days";
  excludeAppsEl.value = (config.exclude_apps || []).join("\n");

  initBackground().catch(() => {
    /* 背景源图读取失败不影响设置页其余功能 */
  });

  // 加载系统字体列表：可搜索下拉框，每项用自身字体预览
  try {
    const fonts = await invoke<string[]>("list_system_fonts");
    if (config.font_family && !fonts.includes(config.font_family)) {
      fonts.unshift(config.font_family);
    }
    initFontPicker(fonts);
  } catch {
    /* 获取失败时保持手动输入 */
  }

  refreshDbInfo();
})();
