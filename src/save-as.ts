import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { alertDialog } from "./confirm";

interface SaveClip {
  id: number;
  kind: string;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || `clip_${Date.now()}`;
}

/** 文字 / 图片 / 文件统一另存为；多文件记录选择目录批量保存。 */
export async function saveClipAs(clip: SaveClip, protectMainPanel = true) {
  // 主面板内打开系统文件对话框时，临时钉住防止失焦隐藏；独立详情窗口无需此保护。
  const wasPinned = protectMainPanel
    ? await invoke<boolean>("get_panel_pinned")
    : null;
  if (protectMainPanel) await invoke("set_panel_pinned", { pinned: true });
  let successMessage = "";
  try {
    let target: string | null;
    let multiple = false;
    if (clip.kind === "file") {
      const paths = await invoke<string[]>("get_clip_file_paths", { id: clip.id });
      multiple = paths.length > 1;
      target = multiple
        ? await open({ title: "选择多文件另存为目录", directory: true })
        : await save({ title: "文件另存为", defaultPath: fileName(paths[0]) });
    } else if (clip.kind === "image") {
      target = await save({
        title: "图片另存为",
        defaultPath: `clip_${clip.id}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
    } else {
      target = await save({
        title: "文字另存为",
        defaultPath: `clip_${clip.id}.txt`,
        filters: [{ name: "文本文件", extensions: ["txt"] }],
      });
    }
    if (!target) return;
    const count = await invoke<number>("save_clip_as", {
      id: clip.id,
      target,
    });
    successMessage = multiple
      ? `已保存 ${count} 个文件到：\n${target}\n重名文件已自动追加序号。`
      : `已保存到：\n${target}`;
  } catch (error) {
    await alertDialog(`另存为失败：${error}`);
    return;
  } finally {
    if (wasPinned !== null) {
      await invoke("set_panel_pinned", { pinned: wasPinned });
    }
  }
  await alertDialog(successMessage);
}
