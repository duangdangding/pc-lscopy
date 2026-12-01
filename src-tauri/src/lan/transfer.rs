//! 局域网互传文件。
//!
//! 与剪贴板同步共用同一 HTTP 服务，新增一个端点：
//! - `POST /recv?name=<url编码文件名>&size=<字节数>`：接收文件，body 为文件内容（可加密）
//!
//! 设计要点：
//! - **免配对**：同一局域网设备可直接互发（扫描选择或手动输入 IP），不要求先配对；
//!   黑名单仍然生效（被拉黑设备的请求直接拒绝）
//! - **接收确认**：默认每次收到文件都弹窗手动确认（60 秒无操作自动拒绝）；
//!   开启「自动接收」（transfer_auto_accept）后直接收，不弹窗
//! - 接收文件保存到局域网同步的「文件存储路径」（download_dir）；未设置时回落系统下载目录
//! - 传输全程流式读写（64KB 块），不把文件载入内存；发送方持有对方配对码（已配对）
//!   且对端 /info 声明 xenc=1（支持解密）时用配对码做 XOR 流加密，否则明文发送
//!   （旧版安卓不支持解密，加密会让对方存下密文）；接收方按 X-Enc-Nonce 头判断是否解密
//! - 收发双方都会把结果写入 SQLite transfers 表（保留最近 200 条），并向前端发
//!   transfer-progress / transfer-changed / transfer-incoming 事件

use std::fs::File;
use std::io::{Read, Write};

use super::*;

/// 流式传输块大小（必须是 8 的倍数，保证 XOR 密钥流的 8 字节块对齐）
const TRANSFER_CHUNK: usize = 64 * 1024;
/// 传输记录最多保留条数
const HISTORY_KEEP: i64 = 200;
/// 进度事件节流间隔
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
/// 接收确认等待超时（秒）
const CONFIRM_TIMEOUT_SECS: u64 = 60;
/// 「本批都接收」临时免确认时长（秒，滑动续期：每自动接收一个文件重新计时）
const TRUST_BATCH_SECS: u64 = 600;
/// 批量清单确认等待超时（秒）：用户要逐个勾选文件，给足两分钟
const BATCH_CONFIRM_TIMEOUT_SECS: u64 = 120;
/// 批量清单请求体上限（文件名清单，1MB 足够数百个文件）
const BATCH_MANIFEST_CAP: u64 = 1024 * 1024;
/// 已勾选批次的保留时长（秒）：清单确认后文件传输最长可间隔这么久
const BATCH_KEEP_SECS: u64 = 1800;
/// 单个批次最大文件数（防超大清单耗尽内存）
const BATCH_MAX_FILES: usize = 500;
/// 拒绝接收时排空请求体的上限（防止对端虚报超大 Content-Length 导致一直读）
const DRAIN_CAP: u64 = 64 * 1024 * 1024;

// ---------- 进度事件 ----------

#[derive(Serialize, Clone)]
struct TransferProgress {
    direction: String, // "send" | "recv"
    peer: String,
    name: String,
    index: usize, // 当前第几个文件（1 起）
    count: usize,
    sent: u64, // 当前文件已传输字节
    total: u64,
}

/// 节流发送进度事件（完成帧强制发送）
fn emit_progress(app: &AppHandle, last: &mut Instant, p: &TransferProgress, force: bool) {
    if !force && last.elapsed() < PROGRESS_INTERVAL {
        return;
    }
    *last = Instant::now();
    let _ = app.emit("transfer-progress", p.clone());
}

// ---------- 传输记录 ----------

#[derive(Serialize)]
pub struct TransferDto {
    id: i64,
    direction: String,
    peer: String,
    file_name: String,
    path: Option<String>,
    size: i64,
    ok: bool,
    msg: Option<String>,
    created_at: i64,
}

#[allow(clippy::too_many_arguments)]
fn record_transfer(
    state: &AppState,
    direction: &str,
    peer: &str,
    file_name: &str,
    path: Option<&str>,
    size: u64,
    ok: bool,
    msg: Option<&str>,
) {
    let db = state.db.lock().unwrap();
    let _ = db.execute(
        "INSERT INTO transfers(direction, peer, file_name, path, size, ok, msg, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            direction,
            peer,
            file_name,
            path,
            size as i64,
            ok as i64,
            msg,
            now_secs()
        ],
    );
    let _ = db.execute(
        "DELETE FROM transfers WHERE id NOT IN (
            SELECT id FROM transfers ORDER BY id DESC LIMIT ?1
        )",
        params![HISTORY_KEEP],
    );
}

// ---------- 文件名 / 保存路径 ----------

/// 清洗远端传来的文件名：只取文件名部分，去掉 Windows 非法字符与控制字符（防目录穿越）
fn sanitize_file_name(name: &str) -> String {
    let base = name.rsplit(['\\', '/']).next().unwrap_or(name);
    let cleaned: String = base
        .chars()
        .filter(|c| !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|') && !c.is_control())
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').trim().to_string();
    if cleaned.is_empty() {
        format!("recv_{}", now_secs())
    } else {
        cleaned
    }
}

/// 目标文件已存在时自动追加 " (n)" 后缀
fn unique_path(dir: &std::path::Path, name: &str) -> PathBuf {
    let dest = dir.join(name);
    if !dest.exists() {
        return dest;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (name.to_string(), String::new()),
    };
    for n in 1..1000 {
        let candidate = dir.join(format!("{stem} ({n}){ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{stem}_{}{ext}", now_secs()))
}

/// 接收文件的保存目录：沿用局域网同步的「文件存储路径」，未设置时用系统下载目录
fn recv_dir(app: &AppHandle) -> Option<PathBuf> {
    let state = app.state::<AppState>();
    let configured = state
        .lan
        .settings
        .lock()
        .unwrap()
        .download_dir
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(PathBuf::from);
    configured.or_else(|| app.path().download_dir().ok())
}

// ---------- 接收端：POST /recv ----------

/// 等待用户确认期间监视对端连接：确认等待放到线程里，HTTP 线程用 peek 轮询
/// （peek 不消费数据——/recv 确认时 body 可能已在 socket 里等待，不能 read）。
/// 返回 None = 对端在等待期间断开（取消发送/断网）；Some(r) = 确认结果（r 为 None 表示超时）
fn await_with_peer_watch<T: Send + 'static>(
    stream: &TcpStream,
    wait: impl FnOnce() -> Option<T> + Send + 'static,
) -> Option<Option<T>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(wait());
    });
    // 短读超时兼作轮询间隔：peek 每次最多阻塞这么久
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let mut buf = [0u8; 1];
    loop {
        match rx.try_recv() {
            Ok(r) => return Some(r),
            Err(mpsc::TryRecvError::Empty) => {}
            // 等待线程异常退出（不应发生），按无答复处理
            Err(mpsc::TryRecvError::Disconnected) => return Some(None),
        }
        match stream.peek(&mut buf) {
            Ok(0) => return None, // 对端关闭了连接
            Ok(_) => {}           // 有数据在途（body 正在发来），对端存活
            Err(e) => match e.kind() {
                // 无数据且未断开：对端还在等我们答复
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut => {}
                // 连接被重置等异常：对端已走
                _ => return None,
            },
        }
    }
}

/// 接收确认：互传窗口「待接收」列表等待用户答复（最多 CONFIRM_TIMEOUT_SECS 秒），无人应答返回 None。
/// 外层 None 表示等待期间对端取消了发送（连接已断开，无需回复/排空）
fn ask_recv_approval(
    app: &AppHandle,
    stream: &TcpStream,
    peer: &str,
    name: &str,
    size: u64,
    host: &str,
    dev_key: &str,
) -> Option<Option<bool>> {
    // 收到文件请求时自动弹出互传窗口，否则窗口关着时请求只会等到超时
    crate::present_window(app, "transfer");
    // macOS 整个 App 可能被隐藏（NSApplication.hide），需要先唤回
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let req_id = format!("{:016x}", rand_u64());
    let (tx, rx) = mpsc::channel();
    app.state::<AppState>()
        .lan
        .pending_recvs
        .lock()
        .unwrap()
        .insert(req_id.clone(), (dev_key.to_string(), tx));
    let _ = app.emit(
        "transfer-incoming",
        json!({
            "request_id": req_id,
            "peer": peer,
            "name": name,
            "size": size,
            "host": host,
            "device_key": dev_key,
        }),
    );
    // 等待答复的同时监视对端连接：对方取消发送时立即收兵，不再干等倒计时
    let r = await_with_peer_watch(stream, move || {
        rx.recv_timeout(Duration::from_secs(CONFIRM_TIMEOUT_SECS)).ok()
    });
    app.state::<AppState>()
        .lan
        .pending_recvs
        .lock()
        .unwrap()
        .remove(&req_id);
    if r.is_none() {
        // 对端在等待确认期间取消发送：通知前端移除待接收行并提示
        let _ = app.emit(
            "transfer-recv-cancel",
            json!({ "request_id": req_id, "peer": peer, "name": name }),
        );
    }
    r
}

/// 拒绝接收后排空请求体（最多 DRAIN_CAP 字节），让发送方能读到我们的错误响应而不是写失败
fn drain_body(stream: &mut TcpStream, already: usize, total: u64) {
    let mut remaining = total.saturating_sub(already as u64).min(DRAIN_CAP);
    let mut tmp = [0u8; 8192];
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    while remaining > 0 {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => remaining = remaining.saturating_sub(n as u64),
            Err(_) => break,
        }
    }
}

pub fn handle_recv(
    app: &AppHandle,
    stream: &mut TcpStream,
    headers: &HashMap<String, String>,
    query: &HashMap<String, String>,
    client_ip: &str,
    body_start: Vec<u8>,
) {
    // 黑名单设备直接拒绝（不读 body，对方写失败也无所谓）
    if reject_if_blocked(app, stream, headers) {
        return;
    }

    let raw_name = query.get("name").map(String::as_str).unwrap_or("");
    let name = sanitize_file_name(raw_name);
    let total: u64 = match headers
        .get("content-length")
        .and_then(|v| v.parse::<u64>().ok())
    {
        Some(v) => v,
        None => {
            respond_json(stream, 400, r#"{"error":"bad_request"}"#);
            return;
        }
    };
    // 发送方仅在持有本机配对码（已配对）时加密；密钥 = 本机配对码
    let enc_nonce = headers
        .get("x-enc-nonce")
        .and_then(|v| u64::from_str_radix(v, 16).ok());
    let (my_token, auto_accept) = {
        let state = app.state::<AppState>();
        let s = state.lan.settings.lock().unwrap();
        (s.pairing_token.clone(), s.transfer_auto_accept)
    };

    // 对端显示名：请求头设备名 → 配对记录名 → IP
    let peer = {
        let state = app.state::<AppState>();
        let s = state.lan.settings.lock().unwrap();
        headers
            .get("x-device-name")
            .map(|n| url_decode(n))
            .filter(|n| !n.is_empty())
            .or_else(|| {
                headers
                    .get("x-device-id")
                    .and_then(|id| s.paired.get(id))
                    .map(|d| d.name.clone())
            })
            .unwrap_or_else(|| client_ip.to_string())
    };

    // 「本批都接收」临时免确认：同一设备 10 分钟内的后续文件直接收（每收一个重新计时）
    let dev_key = headers
        .get("x-device-id")
        .filter(|s| !s.is_empty())
        .cloned()
        .unwrap_or_else(|| client_ip.to_string());
    let batch_trusted = {
        let state = app.state::<AppState>();
        let mut m = state.lan.transfer_trusted.lock().unwrap();
        match m.get_mut(&dev_key) {
            Some(t) if t.elapsed() < Duration::from_secs(TRUST_BATCH_SECS) => {
                *t = Instant::now();
                true
            }
            _ => {
                m.remove(&dev_key);
                false
            }
        }
    };

    // 批量清单命中：该文件在对方已勾选的批次内，免确认直接收
    let batch_hit = headers
        .get("x-batch-id")
        .map(|bid| consume_batch_accept(app, bid, &name, total))
        .unwrap_or(false);

    // 默认手动确认：待接收列表等待用户答复（开启「自动接收」/「本批都接收」临时免确认/批量清单已勾选则跳过）
    if !auto_accept && !batch_trusted && !batch_hit {
        let (accepted, err_code) =
            match ask_recv_approval(app, stream, &peer, &name, total, client_ip, &dev_key) {
            Some(Some(true)) => (true, 0),
            Some(Some(false)) => (false, 403),
            Some(None) => (false, 409),
            // 等待确认期间对端已取消发送：连接断开，直接收兵（不回复、不排空）
            None => return,
        };
        if !accepted {
            let body = match err_code {
                403 => r#"{"error":"rejected"}"#.to_string(),
                _ => r#"{"error":"confirm_timeout"}"#.to_string(),
            };
            respond_json(stream, err_code, &body);
            // 排空请求体，让发送方完整发出后读到上面的错误响应
            drain_body(stream, body_start.len(), total);
            // 拒绝/超时不入传输记录（记录只保留接收成功的条目）
            return;
        }
    }

    let Some(dir) = recv_dir(app) else {
        respond_json(stream, 500, r#"{"error":"no_dir"}"#);
        drain_body(stream, body_start.len(), total);
        return;
    };
    if let Err(e) = std::fs::create_dir_all(&dir) {
        let body = format!(r#"{{"error":"{e}"}}"#);
        respond_json(stream, 500, &body);
        drain_body(stream, body_start.len(), total);
        return;
    }
    let dest = unique_path(&dir, &name);
    let saved_name = dest
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| name.clone());

    // 大文件流式接收：放宽读写超时（两次 IO 之间的间隔，不是总时长）
    let _ = stream.set_read_timeout(Some(Duration::from_secs(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(120)));

    let progress = |sent: u64, last: &mut Instant, force: bool| {
        emit_progress(
            app,
            last,
            &TransferProgress {
                direction: "recv".into(),
                peer: peer.clone(),
                name: saved_name.clone(),
                index: 1,
                count: 1,
                sent,
                total,
            },
            force,
        );
    };

    let mut last_emit = Instant::now() - PROGRESS_INTERVAL;
    let result = recv_body(
        stream, body_start, total, enc_nonce.as_ref(), &my_token, &dest, &progress, &mut last_emit,
    );
    match result {
        Ok(written) => {
            let state = app.state::<AppState>();
            record_transfer(
                &state,
                "recv",
                &peer,
                &saved_name,
                Some(&dest.to_string_lossy()),
                written,
                true,
                None,
            );
            let _ = app.emit("transfer-changed", ());
            let body = json!({ "result": "ok", "savedAs": saved_name }).to_string();
            respond_json(stream, 200, &body);
        }
        Err(e) => {
            let _ = std::fs::remove_file(&dest);
            // 通知前端清除接收进度条并提示中断（对方取消发送/网络断开），否则会一直停在接收状态
            let _ = app.emit(
                "transfer-recv-abort",
                json!({ "peer": peer, "name": saved_name, "msg": e }),
            );
            // 接收失败不入传输记录（记录只保留接收成功的条目）
            let body = format!(r#"{{"error":"{e}"}}"#);
            respond_json(stream, 500, &body);
        }
    }
}

// ---------- 批量清单：POST /batch ----------

/// 批量清单命中：该文件在已勾选的批次内则消耗一条并免确认；批次清空/过期后移除
fn consume_batch_accept(app: &AppHandle, batch_id: &str, name: &str, size: u64) -> bool {
    let state = app.state::<AppState>();
    let mut m = state.lan.transfer_batches.lock().unwrap();
    let Some((created, entries)) = m.get_mut(batch_id) else {
        return false;
    };
    if created.elapsed() > Duration::from_secs(BATCH_KEEP_SECS) {
        m.remove(batch_id);
        return false;
    }
    if let Some(pos) = entries.iter().position(|(n, s)| n == name && *s == size) {
        entries.remove(pos);
        if entries.is_empty() {
            m.remove(batch_id);
        }
        return true;
    }
    false
}

/// 读完整的小请求体（清单 JSON；body_start 是读请求头时已带出的开头）
fn read_small_body(
    stream: &mut TcpStream,
    mut body: Vec<u8>,
    total: u64,
) -> Result<Vec<u8>, String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    while (body.len() as u64) < total {
        let mut tmp = [0u8; 8192];
        let n = stream
            .read(&mut tmp)
            .map_err(|e| format!("读取清单失败: {e}"))?;
        if n == 0 {
            return Err("连接提前关闭".into());
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(total as usize);
    Ok(body)
}

/// 批量接收请求：发送方先交文件清单，用户在待接收列表逐个勾选后只接收所选文件。
/// 响应 200 {"accepted":[序号...]}；旧版无此端点返回 404，发送方回退逐文件发送
pub fn handle_batch(
    app: &AppHandle,
    stream: &mut TcpStream,
    headers: &HashMap<String, String>,
    client_ip: &str,
    body_start: Vec<u8>,
) {
    // 黑名单设备直接拒绝
    if reject_if_blocked(app, stream, headers) {
        return;
    }
    let total: u64 = match headers
        .get("content-length")
        .and_then(|v| v.parse::<u64>().ok())
    {
        Some(v) if v <= BATCH_MANIFEST_CAP => v,
        _ => {
            respond_json(stream, 400, r#"{"error":"bad_request"}"#);
            return;
        }
    };
    let body = match read_small_body(stream, body_start, total) {
        Ok(b) => b,
        Err(e) => {
            respond_json(stream, 400, &format!(r#"{{"error":"{e}"}}"#));
            return;
        }
    };
    let manifest: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            respond_json(stream, 400, r#"{"error":"bad_json"}"#);
            return;
        }
    };
    let batch_id = manifest
        .get("batchId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut files: Vec<(String, u64)> = Vec::new();
    if let Some(arr) = manifest.get("files").and_then(|v| v.as_array()) {
        for f in arr.iter().take(BATCH_MAX_FILES) {
            let name = sanitize_file_name(f.get("name").and_then(|v| v.as_str()).unwrap_or(""));
            let size = f.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            files.push((name, size));
        }
    }
    if batch_id.is_empty() || files.is_empty() {
        respond_json(stream, 400, r#"{"error":"bad_manifest"}"#);
        return;
    }

    // 对端显示名与设备标识（与 /recv 同口径）
    let state = app.state::<AppState>();
    let (peer, auto_accept) = {
        let s = state.lan.settings.lock().unwrap();
        let peer = headers
            .get("x-device-name")
            .map(|n| url_decode(n))
            .filter(|n| !n.is_empty())
            .or_else(|| {
                headers
                    .get("x-device-id")
                    .and_then(|id| s.paired.get(id))
                    .map(|d| d.name.clone())
            })
            .unwrap_or_else(|| client_ip.to_string());
        (peer, s.transfer_auto_accept)
    };
    let dev_key = headers
        .get("x-device-id")
        .filter(|s| !s.is_empty())
        .cloned()
        .unwrap_or_else(|| client_ip.to_string());

    // 「自动接收」/「本批都接收」临时免确认：整批直接收（命中时续期）
    let trusted = {
        let mut m = state.lan.transfer_trusted.lock().unwrap();
        match m.get_mut(&dev_key) {
            Some(t) if t.elapsed() < Duration::from_secs(TRUST_BATCH_SECS) => {
                *t = Instant::now();
                true
            }
            _ => {
                m.remove(&dev_key);
                false
            }
        }
    };

    let accepted: Vec<usize> = if auto_accept || trusted {
        (0..files.len()).collect()
    } else {
        // 弹出互传窗口，等待用户在待接收列表勾选（超时按全部拒绝）
        crate::present_window(app, "transfer");
        #[cfg(target_os = "macos")]
        let _ = app.show();
        let req_id = format!("{:016x}", rand_u64());
        let (tx, rx) = mpsc::channel();
        state
            .lan
            .pending_batches
            .lock()
            .unwrap()
            .insert(req_id.clone(), tx);
        let _ = app.emit(
            "transfer-batch-incoming",
            json!({
                "request_id": req_id,
                "peer": peer,
                "host": client_ip,
                "device_key": dev_key,
                "files": files.iter().map(|(n, s)| json!({"name": n, "size": s})).collect::<Vec<_>>(),
            }),
        );
        // 等待勾选答复的同时监视对端连接：对方取消发送时立即收兵，不再干等倒计时
        let r = await_with_peer_watch(stream, move || {
            rx.recv_timeout(Duration::from_secs(BATCH_CONFIRM_TIMEOUT_SECS)).ok()
        });
        state.lan.pending_batches.lock().unwrap().remove(&req_id);
        match r {
            Some(Some(mut idx)) => {
                idx.retain(|i| *i < files.len());
                idx.sort_unstable();
                idx.dedup();
                idx
            }
            Some(None) => {
                respond_json(stream, 409, r#"{"error":"confirm_timeout"}"#);
                return;
            }
            // 等待确认期间对端已取消发送：通知前端移除待接收行并提示（连接已断开，不回复）
            None => {
                let _ = app.emit(
                    "transfer-recv-cancel",
                    json!({ "request_id": req_id, "peer": peer }),
                );
                return;
            }
        }
    };

    if accepted.is_empty() {
        respond_json(stream, 200, r#"{"result":"ok","accepted":[]}"#);
        return;
    }
    // 登记已勾选的文件，后续带 X-Batch-Id 的文件传输免确认
    let entries: Vec<(String, u64)> = accepted.iter().map(|i| files[*i].clone()).collect();
    state
        .lan
        .transfer_batches
        .lock()
        .unwrap()
        .insert(batch_id, (Instant::now(), entries));
    let body = json!({ "result": "ok", "accepted": accepted }).to_string();
    respond_json(stream, 200, &body);
}

/// 把请求体流式解密落盘；pending 缓冲保证每次解密都从 8 字节对齐的全局偏移开始
#[allow(clippy::too_many_arguments)]
fn recv_body(
    stream: &mut TcpStream,
    body_start: Vec<u8>,
    total: u64,
    enc_nonce: Option<&u64>,
    token: &str,
    dest: &std::path::Path,
    progress: &dyn Fn(u64, &mut Instant, bool),
    last_emit: &mut Instant,
) -> Result<u64, String> {
    let mut file = File::create(dest).map_err(|e| format!("创建文件失败: {e}"))?;
    let mut pending = body_start;
    let mut written: u64 = 0; // 已写盘字节数
    let mut chunk_base: usize = 0; // 下一个待解密字节的全局 8 字节块序号
    let mut tmp = [0u8; TRANSFER_CHUNK];
    loop {
        let buffered = written + pending.len() as u64;
        if buffered < total {
            let n = stream
                .read(&mut tmp)
                .map_err(|e| format!("连接中断: {e}"))?;
            if n == 0 {
                return Err("连接提前关闭，文件不完整".into());
            }
            pending.extend_from_slice(&tmp[..n]);
        }
        let buffered = written + pending.len() as u64;
        let complete = buffered >= total;
        // 未到末尾时只处理 8 对齐部分，余下不足 8 字节的留给下一轮
        let mut process = if complete {
            pending.len()
        } else {
            pending.len() & !7
        };
        // 写盘总量不超过声明的 Content-Length（对端多发时截断）
        process = process.min((total - written) as usize);
        if process > 0 {
            let mut chunk: Vec<u8> = pending.drain(..process).collect();
            if let Some(nonce) = enc_nonce {
                xor_crypt_at(token, *nonce, chunk_base, &mut chunk);
            }
            file.write_all(&chunk)
                .map_err(|e| format!("写入文件失败: {e}"))?;
            chunk_base += process / 8;
            written += process as u64;
            progress(written, last_emit, complete && written >= total);
        }
        if complete && written >= total {
            break;
        }
    }
    file.flush().map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(written)
}

// ---------- 发送端 ----------

/// 发送目标：主机 + 端口 + 显示名 + 可选配对码 + 对端是否支持 X-Enc 解密
/// （配对码与 xenc 同时满足才加密传输；旧版安卓不支持解密，必须回退明文）
struct SendTarget {
    host: String,
    port: u16,
    name: String,
    token: Option<String>,
    xenc: bool,
}

/// 按设备 id 解析目标：在线发现的最新地址优先，配对记录兜底地址与配对码
fn resolve_by_id(app: &AppHandle, device_id: &str) -> Result<SendTarget, String> {
    let state = app.state::<AppState>();
    {
        let s = state.lan.settings.lock().unwrap();
        if s.blocked.contains_key(device_id) || s.blocked_by.contains(device_id) {
            return Err("该设备在黑名单中".to_string());
        }
    }
    let (host, port, name, token) = {
        let discovered = state.lan.discovered.lock().unwrap();
        let s = state.lan.settings.lock().unwrap();
        let d = discovered
            .get(device_id)
            .map(|d| d.device.clone())
            .or_else(|| s.paired.get(device_id).cloned())
            .ok_or_else(|| "设备不在线".to_string())?;
        let host = d.host.ok_or_else(|| "设备离线".to_string())?;
        let token = s.paired.get(device_id).and_then(|p| p.token.clone());
        (host, d.port, d.name, token)
    };
    // 探测对端是否支持 X-Enc 解密（/info 带 xenc=1）；探测失败按不支持处理：
    // 回退明文保证可用——旧版安卓收到密文会原样落盘，文件直接报废
    let xenc = fetch_info(&host, port, Duration::from_secs(2))
        .ok()
        .and_then(|info| info.get("xenc").and_then(|v| v.as_i64()))
        == Some(1);
    Ok(SendTarget {
        host,
        port,
        name,
        token,
        xenc,
    })
}

/// 按手动输入的 IP 解析目标：依次探测配置端口与默认端口的 /info
fn resolve_by_ip(app: &AppHandle, ip: &str) -> Result<SendTarget, String> {
    let state = app.state::<AppState>();
    let port = state.lan.settings.lock().unwrap().server_port;
    let ports: Vec<u16> = vec![port, DEFAULT_PORT]
        .into_iter()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    for p in ports {
        match fetch_info(ip, p, Duration::from_secs(2)) {
            Ok(info) => {
                let device_id = info
                    .get("deviceId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let s = state.lan.settings.lock().unwrap();
                if !device_id.is_empty() {
                    if device_id == s.device_id {
                        return Err("不能发送给本机".to_string());
                    }
                    if s.blocked.contains_key(&device_id) {
                        return Err("该设备在黑名单中".to_string());
                    }
                }
                // 对方恰好是已配对设备时带上配对码（对端支持解密时加密传输）
                let token = s.paired.get(&device_id).and_then(|d| d.token.clone());
                // 对端 /info 声明 xenc=1 才认为它支持 X-Enc 解密
                let xenc = info.get("xenc").and_then(|v| v.as_i64()) == Some(1);
                let name = info
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|n| !n.is_empty())
                    .unwrap_or(ip)
                    .to_string();
                return Ok(SendTarget {
                    host: ip.to_string(),
                    port: p,
                    name,
                    token,
                    xenc,
                });
            }
            Err(LanErr::Blocked(_)) => return Err("你已被对方拉黑，无法发送".to_string()),
            Err(_) => continue,
        }
    }
    Err("未找到设备：请确认 IP 正确且对方应用已启动".to_string())
}

/// 读取响应的一小段；短读超时用于轮询取消标记，整体等待仍受原读写超时约束
fn read_response_chunk(
    stream: &mut TcpStream,
    tmp: &mut [u8],
    started: Instant,
    timeout: Option<Duration>,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<usize, LanErr> {
    loop {
        if is_cancelled() {
            return Err(LanErr::Net("已取消发送".into()));
        }
        match stream.read(tmp) {
            Ok(n) => return Ok(n),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                if timeout.is_some_and(|t| started.elapsed() >= t) {
                    return Err(LanErr::Net("等待对方响应超时".into()));
                }
            }
            Err(e) => return Err(LanErr::Net(e.to_string())),
        }
    }
}

/// 发送方读取响应（响应体很小）；有 Content-Length 时收满即返回，不再空等对方关闭连接
fn read_simple_response(
    stream: &mut TcpStream,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<HttpResp, LanErr> {
    let timeout = stream.read_timeout().ok().flatten();
    let started = Instant::now();
    // shutdown 通常能立即打断阻塞读；短超时轮询再兜底，避免个别平台上取消迟迟不生效
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 2048];
    let head_end = loop {
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 64 * 1024 {
            return Err(LanErr::Net("响应头过大".into()));
        }
        let n = read_response_chunk(stream, &mut tmp, started, timeout, is_cancelled)?;
        if n == 0 {
            return Err(LanErr::Net("连接被关闭".into()));
        }
        buf.extend_from_slice(&tmp[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut body = buf.split_off(head_end + 4);
    let mut lines = head.split("\r\n");
    let status = lines.next().unwrap_or("");
    let code: u16 = status
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .unwrap_or(0);
    let content_length = lines.find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if name.trim().eq_ignore_ascii_case("content-length") {
            value.trim().parse::<usize>().ok()
        } else {
            None
        }
    });
    // 没有 Content-Length 时保持旧协议兼容，读到连接关闭为止
    loop {
        if let Some(len) = content_length {
            if body.len() >= len {
                body.truncate(len);
                break;
            }
        }
        match read_response_chunk(stream, &mut tmp, started, timeout, is_cancelled) {
            Ok(0) => break,
            Ok(n) => body.extend_from_slice(&tmp[..n]),
            Err(e) if content_length.is_none() && e.to_string().contains("已取消") => return Err(e),
            Err(_) if content_length.is_none() => break,
            Err(e) => return Err(e),
        }
        if body.len() > 1024 * 1024 {
            break;
        }
    }
    Ok(HttpResp {
        code,
        body,
        enc_nonce: None,
    })
}

/// 发送单个文件；返回发送的字节数。batch_id 非空时带 X-Batch-Id 头（批量清单已勾选，对方免确认）
fn send_one(
    app: &AppHandle,
    target: &SendTarget,
    file_path: &std::path::Path,
    name: &str,
    index: usize,
    count: usize,
    batch_id: Option<&str>,
) -> Result<u64, LanErr> {
    let mut file = File::open(file_path).map_err(|e| LanErr::Net(format!("打开文件失败: {e}")))?;
    let total = file.metadata().map(|m| m.len()).unwrap_or(0);

    let addr = format!("{}:{}", target.host, target.port)
        .as_str()
        .to_socket_addrs()
        .map_err(|e| LanErr::Net(e.to_string()))?
        .next()
        .ok_or_else(|| LanErr::Net("地址解析失败".into()))?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
        .map_err(|e| LanErr::Net(e.to_string()))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(300)));

    // 注册活动连接（函数结束自动注销）：取消命令可 shutdown 它，中断阻塞中的写/读
    {
        let state = app.state::<AppState>();
        *state.lan.transfer_active.lock().unwrap() = stream.try_clone().ok();
    }
    struct ActiveGuard<'a>(&'a AppHandle);
    impl Drop for ActiveGuard<'_> {
        fn drop(&mut self) {
            *self.0.state::<AppState>().lan.transfer_active.lock().unwrap() = None;
        }
    }
    let _guard = ActiveGuard(app);

    // 取消标记：每块检查一次；连接被 shutdown 导致的 IO 错误也归并为「已取消」
    let is_cancelled =
        |app: &AppHandle| app.state::<AppState>().lan.transfer_cancel.load(Ordering::SeqCst);

    let (my_id, my_name) = {
        let state = app.state::<AppState>();
        let s = state.lan.settings.lock().unwrap();
        (s.device_id.clone(), s.device_name.clone())
    };
    // 已配对（持有对方配对码）且对端声明支持 X-Enc 解密（xenc=1）时加密传输；
    // 未配对/手动 IP/对端不支持解密（旧版安卓）时明文
    let nonce = if target.xenc {
        target.token.as_deref().map(gen_nonce)
    } else {
        None
    };
    let mut req = format!(
        "POST /recv?name={}&size={total} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\nContent-Type: application/octet-stream\r\nContent-Length: {total}\r\nX-Device-Id: {my_id}\r\nX-Device-Name: {}\r\nX-Device-Model: {}\r\n",
        url_encode(name),
        target.host,
        target.port,
        url_encode(&my_name),
        url_encode(&device_model()),
    );
    if let Some(n) = nonce {
        req.push_str(&format!("X-Enc: 1\r\nX-Enc-Nonce: {n:016x}\r\n"));
    }
    if let Some(b) = batch_id {
        req.push_str(&format!("X-Batch-Id: {b}\r\n"));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| LanErr::Net(e.to_string()))?;

    // 流式发送（需要时加密；块大小是 8 的倍数，密钥流全局对齐）
    let mut sent: u64 = 0;
    let mut chunk_base: usize = 0;
    let mut last_emit = Instant::now() - PROGRESS_INTERVAL;
    let mut buf = vec![0u8; TRANSFER_CHUNK];
    loop {
        if is_cancelled(app) {
            return Err(LanErr::Net("已取消发送".into()));
        }
        let n = file.read(&mut buf).map_err(|e| LanErr::Net(e.to_string()))?;
        if n == 0 {
            break;
        }
        let chunk = &mut buf[..n];
        if let (Some(t), Some(nn)) = (target.token.as_deref(), nonce) {
            xor_crypt_at(t, nn, chunk_base, chunk);
        }
        if let Err(e) = stream.write_all(chunk) {
            if is_cancelled(app) {
                return Err(LanErr::Net("已取消发送".into()));
            }
            return Err(LanErr::Net(e.to_string()));
        }
        chunk_base += n / 8;
        sent += n as u64;
        emit_progress(
            app,
            &mut last_emit,
            &TransferProgress {
                direction: "send".into(),
                peer: target.name.clone(),
                name: name.to_string(),
                index,
                count,
                sent,
                total,
            },
            sent >= total,
        );
    }
    let _ = stream.flush();

    // 等待对方响应（含手动确认窗口期）：shutdown + 短超时轮询保证取消及时生效
    let resp = match read_simple_response(&mut stream, &|| is_cancelled(app)) {
        Ok(r) => r,
        Err(e) => {
            if is_cancelled(app) {
                return Err(LanErr::Net("已取消发送".into()));
            }
            return Err(e);
        }
    };
    // 取消可能与对方的 409 超时响应同时到达；用户主动取消优先，不能误报确认超时
    if is_cancelled(app) {
        return Err(LanErr::Net("已取消发送".into()));
    }
    match resp.code {
        200 => Ok(sent),
        // 对方是旧版 lscopy 或安卓端（没有 /recv 端点）
        404 => Err(LanErr::Net("对方应用版本过旧，不支持接收文件".into())),
        409 => Err(LanErr::Net("等待对方确认超时".into())),
        403 => {
            let err = serde_json::from_slice::<Value>(&resp.body)
                .ok()
                .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from));
            match err.as_deref() {
                Some("rejected") => Err(LanErr::Net("对方拒绝了接收".into())),
                Some("blocked") | Some("unpaired") => {
                    Err(LanErr::Net("对方拒绝接收（可能已被对方拉黑）".into()))
                }
                _ => Err(LanErr::Net("对方拒绝接收".into())),
            }
        }
        c => {
            let msg = serde_json::from_slice::<Value>(&resp.body)
                .ok()
                .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
                .unwrap_or_else(|| format!("HTTP {c}"));
            Err(LanErr::Net(format!("发送失败: {msg}")))
        }
    }
}

/// 批量清单提议结果
enum BatchProposal {
    /// 对方支持批量协议：返回其勾选的文件序号（空 = 全部拒绝）
    Accepted(Vec<usize>),
    /// 对方是旧版（无 /batch 端点）：回退逐文件发送
    NotSupported,
    /// 出错（连接失败 / 被拉黑 / 超时等）
    Failed(String),
}

/// 先发送批量清单：对方在待接收列表勾选后返回接受的文件序号
fn propose_batch(
    app: &AppHandle,
    target: &SendTarget,
    batch_id: &str,
    files: &[(PathBuf, String, u64)],
) -> BatchProposal {
    let addr = match format!("{}:{}", target.host, target.port)
        .as_str()
        .to_socket_addrs()
        .ok()
        .and_then(|mut it| it.next())
    {
        Some(a) => a,
        None => return BatchProposal::Failed("地址解析失败".into()),
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_secs(5)) {
        Ok(s) => s,
        Err(e) => return BatchProposal::Failed(format!("连接失败: {e}")),
    };
    // 清单确认最多 BATCH_CONFIRM_TIMEOUT_SECS 秒，读超时留足余量；写超时只保护小包写出
    let _ = stream.set_read_timeout(Some(Duration::from_secs(BATCH_CONFIRM_TIMEOUT_SECS + 30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    // 注册活动连接：取消命令可 shutdown 它，中断等待确认的阻塞读
    {
        let state = app.state::<AppState>();
        *state.lan.transfer_active.lock().unwrap() = stream.try_clone().ok();
    }

    let manifest = json!({
        "batchId": batch_id,
        "files": files.iter().map(|(_, n, s)| json!({"name": n, "size": s})).collect::<Vec<_>>(),
    })
    .to_string();
    let (my_id, my_name) = {
        let state = app.state::<AppState>();
        let s = state.lan.settings.lock().unwrap();
        (s.device_id.clone(), s.device_name.clone())
    };
    let req = format!(
        "POST /batch HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-Device-Id: {my_id}\r\nX-Device-Name: {}\r\nX-Device-Model: {}\r\n\r\n",
        target.host,
        target.port,
        manifest.len(),
        url_encode(&my_name),
        url_encode(&device_model()),
    );
    let is_cancelled =
        || app.state::<AppState>().lan.transfer_cancel.load(Ordering::SeqCst);
    let result = (|| {
        if stream
            .write_all(req.as_bytes())
            .and_then(|_| stream.write_all(manifest.as_bytes()))
            .is_err()
        {
            return BatchProposal::Failed(if is_cancelled() {
                "已取消发送".into()
            } else {
                "发送清单失败".into()
            });
        }
        if is_cancelled() {
            return BatchProposal::Failed("已取消发送".into());
        }
        let resp = match read_simple_response(&mut stream, &is_cancelled) {
            Ok(r) => r,
            Err(e) => {
                if is_cancelled() {
                    return BatchProposal::Failed("已取消发送".into());
                }
                return BatchProposal::Failed(e.to_string());
            }
        };
        // 对方超时响应与用户取消可能同时发生，取消优先
        if is_cancelled() {
            return BatchProposal::Failed("已取消发送".into());
        }
        match resp.code {
            200 => {
                let v: Value = serde_json::from_slice(&resp.body).unwrap_or(Value::Null);
                let acc = v
                    .get("accepted")
                    .and_then(|a| a.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_u64().map(|i| i as usize))
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                BatchProposal::Accepted(acc)
            }
            // 旧版对端（含旧版安卓）无 /batch 端点
            404 => BatchProposal::NotSupported,
            409 => BatchProposal::Failed("等待对方确认超时".into()),
            403 => BatchProposal::Failed("对方拒绝接收（可能已被对方拉黑）".into()),
            c => BatchProposal::Failed(format!("批量请求失败: HTTP {c}")),
        }
    })();
    *app.state::<AppState>().lan.transfer_active.lock().unwrap() = None;
    result
}

/// 向目标发送一批文件：先交清单给对方勾选（新版协议），对方是旧版时回退逐文件发送。
/// 单个失败不中断后续；发送不写传输记录：记录只保留「接收成功」的条目（发送结果通过弹窗/进度反馈）
fn send_paths_to(app: &AppHandle, target: &SendTarget, paths: Vec<String>) -> String {
    // 汇总文件清单：文件夹不支持发送
    let mut files: Vec<(PathBuf, String, u64)> = Vec::new();
    let mut failures: Vec<String> = Vec::new();
    for p in &paths {
        let path = PathBuf::from(p);
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| p.clone());
        if path.is_dir() {
            failures.push(format!("{name}：暂不支持发送文件夹"));
            continue;
        }
        let size = path.metadata().map(|m| m.len()).unwrap_or(0);
        files.push((path, name, size));
    }
    if files.is_empty() {
        return if failures.is_empty() {
            "未选择文件".to_string()
        } else {
            failures.join("\n")
        };
    }

    // 先交批量清单（对方勾选要收的文件）；旧版对端回退逐文件发送（逐个确认）
    let batch_id = format!("{:016x}", rand_u64());
    let plan: Vec<(usize, Option<String>)> = match propose_batch(app, target, &batch_id, &files) {
        BatchProposal::Accepted(acc) if acc.is_empty() => {
            return format!("对方拒收了全部 {} 个文件", files.len());
        }
        BatchProposal::Accepted(acc) => {
            let rejected = files.len() - acc.len();
            if rejected > 0 {
                failures.push(format!("对方拒收 {rejected} 个文件"));
            }
            acc.into_iter().map(|i| (i, Some(batch_id.clone()))).collect()
        }
        BatchProposal::NotSupported => (0..files.len()).map(|i| (i, None)).collect(),
        BatchProposal::Failed(msg) => return msg,
    };

    let count = plan.len();
    let mut ok_count = 0usize;
    let mut cancelled = false;
    for (seq, (idx, bid)) in plan.iter().enumerate() {
        // 用户取消：当前文件已在 send_one 内中断，剩余文件直接跳过
        if app
            .state::<AppState>()
            .lan
            .transfer_cancel
            .load(Ordering::SeqCst)
        {
            cancelled = true;
            break;
        }
        let (path, name, _) = &files[*idx];
        match send_one(app, target, path, name, seq + 1, count, bid.as_deref()) {
            Ok(_) => ok_count += 1,
            Err(e) => {
                let msg = e.to_string();
                if msg.contains("已取消") {
                    cancelled = true;
                    break;
                }
                failures.push(format!("{name}：{e}"));
            }
        }
    }
    if cancelled {
        return format!("已取消（成功 {ok_count}/{count} 个）");
    }
    if failures.is_empty() {
        format!("已发送 {ok_count} 个文件到「{}」", target.name)
    } else {
        format!("成功 {ok_count}/{count} 个：\n{}", failures.join("\n"))
    }
}

// ---------- 命令 ----------

/// 向扫描到的设备发送文件（免配对；已配对设备自动加密）
#[tauri::command]
pub async fn transfer_send(
    app: AppHandle,
    device_id: String,
    paths: Vec<String>,
) -> Result<String, String> {
    // 新一批发送前复位取消标记
    app.state::<AppState>()
        .lan
        .transfer_cancel
        .store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        if paths.is_empty() {
            return Err("未选择文件".to_string());
        }
        let target = resolve_by_id(&app, &device_id)?;
        Ok(send_paths_to(&app, &target, paths))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 向手动输入的 IP 发送文件（自动探测端口，免配对）
#[tauri::command]
pub async fn transfer_send_ip(
    app: AppHandle,
    ip: String,
    paths: Vec<String>,
) -> Result<String, String> {
    app.state::<AppState>()
        .lan
        .transfer_cancel
        .store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        if paths.is_empty() {
            return Err("未选择文件".to_string());
        }
        let ip = ip.trim().to_string();
        if ip.is_empty() {
            return Err("请输入对方 IP".to_string());
        }
        let target = resolve_by_ip(&app, &ip)?;
        Ok(send_paths_to(&app, &target, paths))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 取消当前发送批次：中断阻塞中的传输连接，剩余文件跳过
#[tauri::command]
pub fn transfer_cancel(state: State<AppState>) {
    state.lan.transfer_cancel.store(true, Ordering::SeqCst);
    if let Some(s) = state.lan.transfer_active.lock().unwrap().as_ref() {
        let _ = s.shutdown(std::net::Shutdown::Both);
    }
}

/// 待接收列表的答复；remember=true（「本批都接收」）时临时免确认同一设备的后续文件
#[tauri::command]
pub fn transfer_respond_recv(
    state: State<AppState>,
    request_id: String,
    accept: bool,
    remember: Option<bool>,
) {
    if let Some((key, tx)) = state
        .lan
        .pending_recvs
        .lock()
        .unwrap()
        .remove(&request_id)
    {
        if accept && remember.unwrap_or(false) {
            state
                .lan
                .transfer_trusted
                .lock()
                .unwrap()
                .insert(key, Instant::now());
        }
        let _ = tx.send(accept);
    }
}

/// 批量接收请求的答复：accepted 为用户勾选的文件序号（空数组 = 全部拒绝）
#[tauri::command]
pub fn transfer_respond_batch(state: State<AppState>, request_id: String, accepted: Vec<usize>) {
    if let Some(tx) = state
        .lan
        .pending_batches
        .lock()
        .unwrap()
        .remove(&request_id)
    {
        let _ = tx.send(accepted);
    }
}

/// 传输记录（最近 100 条，新的在前；只保留接收成功的条目）
#[tauri::command]
pub fn transfer_history(state: State<AppState>) -> Vec<TransferDto> {
    let db = state.db.lock().unwrap();
    let mut stmt = match db.prepare(
        "SELECT id, direction, peer, file_name, path, size, ok, msg, created_at
         FROM transfers WHERE direction='recv' AND ok=1 ORDER BY id DESC LIMIT 100",
    ) {
        Ok(s) => s,
        Err(_) => return vec![],
    };
    let rows = stmt.query_map([], |r| {
        Ok(TransferDto {
            id: r.get(0)?,
            direction: r.get(1)?,
            peer: r.get(2)?,
            file_name: r.get(3)?,
            path: r.get(4)?,
            size: r.get(5)?,
            ok: r.get::<_, i64>(6)? != 0,
            msg: r.get(7)?,
            created_at: r.get(8)?,
        })
    });
    match rows {
        Ok(mapped) => mapped.filter_map(|r| r.ok()).collect(),
        Err(_) => vec![],
    }
}

/// 只删除「接收保存」的文件：发送记录里的路径是用户源文件，绝不能碰
fn remove_recv_file(direction: &str, path: Option<&str>) {
    if direction != "recv" {
        return;
    }
    if let Some(p) = path {
        let _ = std::fs::remove_file(p);
    }
}

/// 删除单条传输记录；delete_file 为 true 时连同已接收的文件一起删除
#[tauri::command]
pub fn transfer_delete(state: State<AppState>, id: i64, delete_file: bool) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    if delete_file {
        if let Ok((direction, path)) = db.query_row(
            "SELECT direction, path FROM transfers WHERE id=?1",
            params![id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
        ) {
            remove_recv_file(&direction, path.as_deref());
        }
    }
    db.execute("DELETE FROM transfers WHERE id=?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 清空传输记录；delete_file 为 true 时连同所有已接收的文件一起删除
#[tauri::command]
pub fn transfer_clear_history(state: State<AppState>, delete_file: bool) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    if delete_file {
        let rows: Vec<(String, Option<String>)> = db
            .prepare("SELECT direction, path FROM transfers")
            .and_then(|mut s| {
                let mapped = s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
                Ok(mapped.filter_map(|r| r.ok()).collect())
            })
            .unwrap_or_default();
        for (direction, path) in rows {
            remove_recv_file(&direction, path.as_deref());
        }
    }
    db.execute("DELETE FROM transfers", [])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 在系统文件管理器中定位文件（Windows 选中文件；macOS 访达中显示）；传入目录时直接打开该目录
#[tauri::command]
pub fn transfer_reveal(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err("文件不存在（可能已被移动或删除）".to_string());
    }
    let is_dir = p.is_dir();
    #[cfg(target_family = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer");
        if is_dir {
            cmd.arg(&path);
        } else {
            cmd.arg(format!("/select,{path}"));
        }
        cmd.spawn().map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if !is_dir {
            cmd.arg("-R");
        }
        cmd.arg(&path).spawn().map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[allow(unreachable_code)]
    Err("当前平台不支持".to_string())
}

/// 打开接收文件的保存目录（「文件存储路径」，未设置时为系统下载目录）
#[tauri::command]
pub fn transfer_open_dir(app: AppHandle) -> Result<(), String> {
    let dir = recv_dir(&app).ok_or("无法确定保存目录")?;
    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    transfer_reveal(dir.to_string_lossy().to_string())
}

