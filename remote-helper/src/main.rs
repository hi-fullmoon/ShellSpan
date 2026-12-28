mod fs;
mod proc_info;
mod protocol;
mod pty;
mod transfer;

use std::collections::HashMap;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::protocol::{
    read_frame, write_frame, IncomingFrame, OutgoingFrame, RpcError, PROTOCOL_VERSION,
};

const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");

fn main() {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("version") => {
            println!("{HELPER_VERSION}");
        }
        Some("self-check") => {
            println!(
                "{}",
                json!({
                    "ok": true,
                    "protocolVersion": PROTOCOL_VERSION,
                    "helperVersion": HELPER_VERSION,
                    "os": std::env::consts::OS,
                    "arch": std::env::consts::ARCH,
                })
            );
        }
        Some("stdio") => {
            if let Err(err) = run_stdio_loop() {
                eprintln!("shellspan-helper stdio error: {err}");
                std::process::exit(1);
            }
        }
        Some("pty-daemon") => {
            let mut socket = None;
            while let Some(arg) = args.next() {
                if arg == "--socket" {
                    socket = args.next().map(PathBuf::from);
                }
            }
            if let Err(err) = pty::run_daemon(socket) {
                eprintln!("shellspan-helper pty-daemon error: {err}");
                std::process::exit(1);
            }
        }
        Some("pty-attach") => {
            let mut name = None;
            let mut cwd = None;
            let mut socket = None;
            while let Some(arg) = args.next() {
                match arg.as_str() {
                    "--name" => name = args.next(),
                    "--cwd" => cwd = args.next(),
                    "--socket" => socket = args.next().map(PathBuf::from),
                    _ => {}
                }
            }
            let Some(session_name) = name else {
                eprintln!("usage: shellspan-helper pty-attach --name <session-name> [--cwd <dir>] [--socket <path>]");
                std::process::exit(2);
            };
            match pty::run_attach(session_name, cwd, socket) {
                Ok(code) => std::process::exit(code),
                Err(err) => {
                    eprintln!("shellspan-helper pty-attach error: {err}");
                    std::process::exit(1);
                }
            }
        }
        _ => {
            eprintln!("usage: shellspan-helper <version|self-check|stdio|pty-daemon|pty-attach>");
            std::process::exit(2);
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubscribePortsParams {
    #[serde(default)]
    interval_ms: Option<u64>,
}

fn run_stdio_loop() -> io::Result<()> {
    let mut stdin = io::stdin().lock();
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let cancellations: Arc<Mutex<HashMap<u64, Arc<AtomicBool>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let port_sub_stop: Arc<Mutex<Option<Arc<AtomicBool>>>> = Arc::new(Mutex::new(None));

    while let Some(frame) = read_frame(&mut stdin)? {
        match frame {
            IncomingFrame::Cancel { target_id } => {
                if let Ok(guard) = cancellations.lock() {
                    if let Some(flag) = guard.get(&target_id) {
                        flag.store(true, Ordering::SeqCst);
                    }
                }
            }
            IncomingFrame::Request { id, method, params } => {
                if method == "shutdown" {
                    stop_port_subscription(&port_sub_stop);
                    let mut out = stdout.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = write_frame(&mut *out, &OutgoingFrame::ok(id, json!({ "ok": true })));
                    break;
                }
                if method == "proc.subscribe_ports" {
                    let parsed: SubscribePortsParams =
                        serde_json::from_value(params).unwrap_or_default();
                    let interval_ms = parsed.interval_ms.unwrap_or(2000).clamp(500, 30_000);
                    start_port_subscription(&port_sub_stop, stdout.clone(), interval_ms);
                    let mut out = stdout.lock().unwrap_or_else(|e| e.into_inner());
                    write_frame(
                        &mut *out,
                        &OutgoingFrame::ok(
                            id,
                            json!({ "subscribed": true, "intervalMs": interval_ms }),
                        ),
                    )?;
                    continue;
                }
                if method == "proc.unsubscribe_ports" {
                    stop_port_subscription(&port_sub_stop);
                    let mut out = stdout.lock().unwrap_or_else(|e| e.into_inner());
                    write_frame(
                        &mut *out,
                        &OutgoingFrame::ok(id, json!({ "subscribed": false })),
                    )?;
                    continue;
                }

                let cancel_flag = Arc::new(AtomicBool::new(false));
                if let Ok(mut guard) = cancellations.lock() {
                    guard.insert(id, cancel_flag.clone());
                }
                let cancellations_ref = cancellations.clone();
                let stdout_ref = stdout.clone();
                std::thread::spawn(move || {
                    let response = dispatch_request(id, &method, params, &cancel_flag);
                    if let Ok(mut guard) = cancellations_ref.lock() {
                        guard.remove(&id);
                    }
                    let mut out = stdout_ref.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = write_frame(&mut *out, &response);
                });
            }
        }
    }

    stop_port_subscription(&port_sub_stop);
    Ok(())
}

fn stop_port_subscription(slot: &Arc<Mutex<Option<Arc<AtomicBool>>>>) {
    if let Ok(mut guard) = slot.lock() {
        if let Some(flag) = guard.take() {
            flag.store(true, Ordering::SeqCst);
        }
    }
}

fn start_port_subscription(
    slot: &Arc<Mutex<Option<Arc<AtomicBool>>>>,
    stdout: Arc<Mutex<io::Stdout>>,
    interval_ms: u64,
) {
    stop_port_subscription(slot);
    let stop = Arc::new(AtomicBool::new(false));
    if let Ok(mut guard) = slot.lock() {
        *guard = Some(stop.clone());
    }
    std::thread::spawn(move || {
        let mut last_snapshot: Option<Vec<proc_info::ListenPortEntry>> = None;
        while !stop.load(Ordering::Relaxed) {
            if let Ok(current) = proc_info::collect_listen_ports() {
                let changed = last_snapshot.as_ref() != Some(&current.ports);
                if changed {
                    last_snapshot = Some(current.ports.clone());
                    let event = OutgoingFrame::event(
                        "proc.listen_ports",
                        serde_json::to_value(&current).unwrap_or_else(|_| json!({ "ports": [] })),
                    );
                    let mut out = stdout.lock().unwrap_or_else(|e| e.into_inner());
                    if write_frame(&mut *out, &event).is_err() {
                        break;
                    }
                }
            }
            let steps = (interval_ms / 100).max(1);
            for _ in 0..steps {
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    });
}

fn dispatch_request(id: u64, method: &str, params: Value, cancel: &AtomicBool) -> OutgoingFrame {
    let result: Result<Value, RpcError> = match method {
        "hello" => Ok(json!({
            "protocolVersion": PROTOCOL_VERSION,
            "helperVersion": HELPER_VERSION,
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "uid": unsafe { libc::geteuid() },
            "capabilities": [
                "fs.stat",
                "fs.list",
                "fs.read",
                "fs.search",
                "fs.write_atomic",
                "proc.listen_ports",
                "proc.health_snapshot",
                "pty.daemon",
                "transfer.zstd"
            ]
        })),
        "ping" => {
            let ts_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            Ok(json!({ "tsMs": ts_ms }))
        }
        "fs.stat" => serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(e.to_string()))
            .and_then(fs::handle_stat)
            .and_then(|v| serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))),
        "fs.list" => serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(e.to_string()))
            .and_then(|p| fs::handle_list(p, cancel))
            .and_then(|v| serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))),
        "fs.read" => serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(e.to_string()))
            .and_then(|p| fs::handle_read(p, cancel))
            .and_then(|v| serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))),
        "fs.search" => serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(e.to_string()))
            .and_then(|p| fs::handle_search(p, cancel))
            .and_then(|v| serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))),
        "fs.write_atomic" => serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(e.to_string()))
            .and_then(fs::handle_write_atomic)
            .and_then(|v| serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))),
        "proc.listen_ports" => proc_info::collect_listen_ports()
            .and_then(|v| serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))),
        "proc.health_snapshot" => proc_info::collect_health_snapshot()
            .and_then(|v| serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))),
        "transfer.read_zstd" => serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(e.to_string()))
            .and_then(|p| transfer::handle_read_compressed_chunk(p, cancel))
            .and_then(|v| serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))),
        "transfer.write_zstd" => serde_json::from_value(params)
            .map_err(|e| RpcError::invalid_params(e.to_string()))
            .and_then(|p| transfer::handle_write_compressed_file(p, cancel))
            .and_then(|v| serde_json::to_value(v).map_err(|e| RpcError::internal(e.to_string()))),
        _ => Err(RpcError::unsupported(format!("unknown method: {method}"))),
    };

    match result {
        Ok(val) => OutgoingFrame::ok(id, val),
        Err(err) => OutgoingFrame::err(id, err),
    }
}
