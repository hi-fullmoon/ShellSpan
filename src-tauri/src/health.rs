use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;
use sysinfo::{Disks, Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::{AppHandle, Manager, State};

/// Managed state: a persistent `System` instance so CPU usage deltas are
/// accurate across polls. `sysinfo` needs >= ~200ms between refreshes for
/// `cpu_usage()`; the 2s monitor polling satisfies this.
pub(crate) struct HealthState(pub(crate) Mutex<System>);

impl Default for HealthState {
    fn default() -> Self {
        Self(Mutex::new(System::new()))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AppProcessRole {
    Main,
    WebContent,
    Gpu,
    Networking,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AppMemoryMetric {
    Footprint,
    Rss,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppProcessDetail {
    pub(crate) pid: u32,
    pub(crate) role: AppProcessRole,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    pub(crate) rss_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) footprint_bytes: Option<u64>,
    pub(crate) vsz_bytes: u64,
    pub(crate) cpu_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) threads: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppProcessInfo {
    pub(crate) pid: u32,
    pub(crate) rss_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) footprint_bytes: Option<u64>,
    pub(crate) memory_metric: AppMemoryMetric,
    pub(crate) vsz_bytes: u64,
    pub(crate) cpu_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) threads: Option<usize>,
    pub(crate) uptime_secs: u64,
    pub(crate) main_rss_bytes: u64,
    pub(crate) webview_rss_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) main_footprint_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) webview_footprint_bytes: Option<u64>,
    pub(crate) processes: Vec<AppProcessDetail>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemInfo {
    pub(crate) total_memory_bytes: u64,
    pub(crate) used_memory_bytes: u64,
    pub(crate) free_memory_bytes: u64,
    pub(crate) memory_usage_percent: f64,
    pub(crate) total_swap_bytes: u64,
    pub(crate) used_swap_bytes: u64,
    pub(crate) free_swap_bytes: u64,
    pub(crate) cpu_percent: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiskInfo {
    pub(crate) total_bytes: u64,
    pub(crate) used_bytes: u64,
    pub(crate) free_bytes: u64,
    pub(crate) usage_percent: f64,
    pub(crate) mount_point: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppInfo {
    pub(crate) version: String,
    pub(crate) platform: String,
    pub(crate) arch: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemHealth {
    pub(crate) app: AppProcessInfo,
    pub(crate) system: SystemInfo,
    pub(crate) disk: DiskInfo,
    pub(crate) app_info: AppInfo,
}

fn usage_percent(used: u64, total: u64) -> f64 {
    if total == 0 {
        0.0
    } else {
        (used as f64 / total as f64) * 100.0
    }
}

/// Collects current process + system resource usage. Runs on the IPC handling
/// thread (not the main thread), so the brief work every 2s does not jank the UI.
#[tauri::command]
pub(crate) fn get_system_health(
    app: AppHandle,
    state: State<'_, HealthState>,
) -> Result<SystemHealth, String> {
    let pid = std::process::id();
    let sys_pid = Pid::from_u32(pid);

    #[cfg(target_os = "macos")]
    let app_webview_helpers = discover_macos_webview_pids_from_app(&app);

    let mut sys = state
        .0
        .lock()
        .map_err(|e| format!("health state poisoned: {e}"))?;

    // CPU usage is a delta between refreshes; reusing the managed System makes
    // the first sample 0 and every later sample accurate.
    sys.refresh_cpu_usage();
    sys.refresh_memory();
    let mut helper_targets = discover_webview_helpers(&mut sys, pid);
    #[cfg(target_os = "macos")]
    merge_helper_targets(&mut helper_targets, app_webview_helpers, pid);
    helper_targets.retain(|(helper_pid, _, _)| *helper_pid != pid);

    let mut pids_to_refresh = Vec::with_capacity(1 + helper_targets.len());
    pids_to_refresh.push(sys_pid);
    for (helper_pid, _, _) in &helper_targets {
        pids_to_refresh.push(Pid::from_u32(*helper_pid));
    }

    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&pids_to_refresh),
        true,
        ProcessRefreshKind::everything(),
    );

    let app_proc = build_app_process_info(&sys, pid, &helper_targets);

    let total_mem = sys.total_memory();
    let used_mem = sys.used_memory();
    let total_swap = sys.total_swap();
    let used_swap = sys.used_swap();

    let system = SystemInfo {
        total_memory_bytes: total_mem,
        used_memory_bytes: used_mem,
        free_memory_bytes: sys.free_memory(),
        memory_usage_percent: usage_percent(used_mem, total_mem),
        total_swap_bytes: total_swap,
        used_swap_bytes: used_swap,
        free_swap_bytes: sys.free_swap(),
        cpu_percent: sys.global_cpu_usage() as f64,
    };

    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    let app_data_dir = crate::shellspan_data_dir(&home);
    let disk = disk_info(&app_data_dir);

    let app_info = AppInfo {
        version: app.package_info().version.to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
    };

    Ok(SystemHealth {
        app: app_proc,
        system,
        disk,
        app_info,
    })
}

fn build_app_process_info(
    sys: &System,
    main_pid: u32,
    helper_targets: &[(u32, AppProcessRole, Option<String>)],
) -> AppProcessInfo {
    let mut main_rss_bytes = 0u64;
    let mut webview_rss_bytes = 0u64;
    let mut main_footprint_bytes: Option<u64> = None;
    let mut any_footprint = false;
    let mut total_vsz_bytes = 0u64;
    let mut total_cpu_percent = 0.0f64;
    let mut total_threads: Option<usize> = None;
    let mut uptime_secs = 0u64;
    let mut processes = Vec::with_capacity(1 + helper_targets.len());

    if let Some(proc) = sys.process(Pid::from_u32(main_pid)) {
        let rss = proc.memory();
        let footprint = process_memory_footprint(main_pid);
        let vsz = proc.virtual_memory();
        let cpu = proc.cpu_usage() as f64;
        let threads = process_thread_count(main_pid);
        let name = proc.name().to_string_lossy().into_owned();

        main_rss_bytes = rss;
        main_footprint_bytes = footprint;
        if footprint.is_some() {
            any_footprint = true;
        }
        total_vsz_bytes = total_vsz_bytes.saturating_add(vsz);
        total_cpu_percent += cpu;
        if let Some(n) = threads {
            total_threads = Some(total_threads.unwrap_or(0).saturating_add(n));
        }
        uptime_secs = proc.run_time();
        processes.push(AppProcessDetail {
            pid: main_pid,
            role: AppProcessRole::Main,
            name: if name.is_empty() { None } else { Some(name) },
            rss_bytes: rss,
            footprint_bytes: footprint,
            vsz_bytes: vsz,
            cpu_percent: cpu,
            threads,
        });
    }

    let mut helpers = Vec::with_capacity(helper_targets.len());
    for (helper_pid, role, fallback_name) in helper_targets {
        let Some(proc) = sys.process(Pid::from_u32(*helper_pid)) else {
            continue;
        };
        let rss = proc.memory();
        let footprint = process_memory_footprint(*helper_pid);
        if footprint.is_some() {
            any_footprint = true;
        }
        let vsz = proc.virtual_memory();
        let cpu = proc.cpu_usage() as f64;
        let threads = process_thread_count(*helper_pid);
        let proc_name = proc.name().to_string_lossy().into_owned();
        let name = fallback_name.clone().or({
            if proc_name.is_empty() {
                None
            } else {
                Some(proc_name)
            }
        });

        webview_rss_bytes = webview_rss_bytes.saturating_add(rss);
        total_vsz_bytes = total_vsz_bytes.saturating_add(vsz);
        total_cpu_percent += cpu;
        if let Some(n) = threads {
            total_threads = Some(total_threads.unwrap_or(0).saturating_add(n));
        }
        helpers.push(AppProcessDetail {
            pid: *helper_pid,
            role: *role,
            name,
            rss_bytes: rss,
            footprint_bytes: footprint,
            vsz_bytes: vsz,
            cpu_percent: cpu,
            threads,
        });
    }

    helpers.sort_by(|a, b| {
        let a_primary = a.footprint_bytes.unwrap_or(a.rss_bytes);
        let b_primary = b.footprint_bytes.unwrap_or(b.rss_bytes);
        b_primary
            .cmp(&a_primary)
            .then_with(|| b.rss_bytes.cmp(&a.rss_bytes))
            .then_with(|| a.pid.cmp(&b.pid))
    });

    let (memory_metric, footprint_bytes, resolved_main_footprint, resolved_webview_footprint) =
        if any_footprint {
            let main_fp = main_footprint_bytes.unwrap_or(main_rss_bytes);
            let webview_fp = helpers.iter().fold(0u64, |acc, item| {
                acc.saturating_add(item.footprint_bytes.unwrap_or(item.rss_bytes))
            });
            (
                AppMemoryMetric::Footprint,
                Some(main_fp.saturating_add(webview_fp)),
                Some(main_fp),
                Some(webview_fp),
            )
        } else {
            (AppMemoryMetric::Rss, None, None, None)
        };

    processes.extend(helpers);

    AppProcessInfo {
        pid: main_pid,
        rss_bytes: main_rss_bytes.saturating_add(webview_rss_bytes),
        footprint_bytes,
        memory_metric,
        vsz_bytes: total_vsz_bytes,
        cpu_percent: total_cpu_percent,
        threads: total_threads,
        uptime_secs,
        main_rss_bytes,
        webview_rss_bytes,
        main_footprint_bytes: resolved_main_footprint,
        webview_footprint_bytes: resolved_webview_footprint,
        processes,
    }
}

#[allow(dead_code)]
fn classify_macos_webkit_role(path_or_name: &str) -> Option<AppProcessRole> {
    if !path_or_name.contains("com.apple.WebKit.") {
        return None;
    }
    if path_or_name.contains("com.apple.WebKit.WebContent") {
        Some(AppProcessRole::WebContent)
    } else if path_or_name.contains("com.apple.WebKit.GPU") {
        Some(AppProcessRole::Gpu)
    } else if path_or_name.contains("com.apple.WebKit.Networking") {
        Some(AppProcessRole::Networking)
    } else {
        Some(AppProcessRole::Other)
    }
}

#[allow(dead_code)]
fn classify_linux_webkit_role(name: &str) -> Option<AppProcessRole> {
    let lower = name.to_ascii_lowercase();
    if lower.contains("webkitwebprocess") {
        Some(AppProcessRole::WebContent)
    } else if lower.contains("webkitgpuprocess") {
        Some(AppProcessRole::Gpu)
    } else if lower.contains("webkitnetworkprocess") {
        Some(AppProcessRole::Networking)
    } else {
        None
    }
}

#[allow(dead_code)]
fn classify_windows_webview_role(name: &str, args: &[String]) -> Option<AppProcessRole> {
    if !name.eq_ignore_ascii_case("msedgewebview2.exe") {
        return None;
    }
    for arg in args {
        let lower = arg.to_ascii_lowercase();
        if let Some(kind) = lower.strip_prefix("--type=") {
            return Some(match kind {
                "renderer" => AppProcessRole::WebContent,
                "gpu-process" => AppProcessRole::Gpu,
                "utility" => {
                    let is_network = args
                        .iter()
                        .any(|item| item.to_ascii_lowercase().contains("network.mojom"));
                    if is_network {
                        AppProcessRole::Networking
                    } else {
                        AppProcessRole::Other
                    }
                }
                _ => AppProcessRole::Other,
            });
        }
    }
    Some(AppProcessRole::Other)
}

#[cfg(target_os = "macos")]
fn macos_proc_basename(pid: u32) -> Option<String> {
    use std::os::raw::{c_int, c_void};

    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;

    #[link(name = "proc", kind = "dylib")]
    extern "C" {
        fn proc_pidpath(pid: c_int, buffer: *mut c_void, buffersize: u32) -> c_int;
    }

    let mut path_buf = [0u8; PROC_PIDPATHINFO_MAXSIZE];
    // SAFETY: `path_buf` holds `PROC_PIDPATHINFO_MAXSIZE` bytes.
    let path_len = unsafe {
        proc_pidpath(
            pid as c_int,
            path_buf.as_mut_ptr() as *mut c_void,
            PROC_PIDPATHINFO_MAXSIZE as u32,
        )
    };
    if path_len <= 0 {
        return None;
    }
    let path_bytes = &path_buf[..(path_len as usize).min(PROC_PIDPATHINFO_MAXSIZE)];
    let path = String::from_utf8_lossy(path_bytes);
    Path::new(path.as_ref())
        .file_name()
        .and_then(|value| value.to_str())
        .map(str::to_string)
}

#[cfg(target_os = "macos")]
fn merge_helper_targets(
    existing: &mut Vec<(u32, AppProcessRole, Option<String>)>,
    extra: Vec<(u32, AppProcessRole, Option<String>)>,
    main_pid: u32,
) {
    use std::collections::HashSet;

    let mut seen: HashSet<u32> = existing.iter().map(|(pid, _, _)| *pid).collect();
    seen.insert(main_pid);
    for (pid, role, name) in extra {
        if seen.insert(pid) {
            existing.push((pid, role, name));
        }
    }
}

/// Directly asks each Tauri `WKWebView` for its WebContent / GPU / Networking
/// helper PIDs. Works identically in dev mode (where launch responsibility is
/// inherited by the parent terminal app) and in standalone `.app` bundles,
/// without attributing helpers owned by other apps sharing the same terminal.
#[cfg(target_os = "macos")]
fn discover_macos_webview_pids_from_app(
    app: &AppHandle,
) -> Vec<(u32, AppProcessRole, Option<String>)> {
    use objc2::runtime::AnyObject;
    use objc2::{msg_send, sel};
    use std::collections::HashSet;
    use std::sync::mpsc;
    use std::time::Duration;

    let mut seen = HashSet::new();
    let mut results = Vec::new();

    for window in app.webview_windows().into_values() {
        let (tx, rx) = mpsc::channel::<Vec<(u32, AppProcessRole)>>();
        let scheduled = window.with_webview(move |platform_webview| {
            let mut found = Vec::new();
            let wk_webview = platform_webview.inner() as *const AnyObject;
            if !wk_webview.is_null() {
                // SAFETY: `platform_webview.inner()` is the live `WKWebView*`
                // on the main thread; every private selector is guarded with
                // `respondsToSelector:` before invocation.
                unsafe {
                    let web_sel = sel!(_webProcessIdentifier);
                    let has_web: bool = msg_send![wk_webview, respondsToSelector: web_sel];
                    if has_web {
                        let pid: i32 = msg_send![wk_webview, _webProcessIdentifier];
                        if pid > 0 {
                            found.push((pid as u32, AppProcessRole::WebContent));
                        }
                    }

                    let provisional_sel = sel!(_provisionalWebProcessIdentifier);
                    let has_provisional: bool =
                        msg_send![wk_webview, respondsToSelector: provisional_sel];
                    if has_provisional {
                        let pid: i32 = msg_send![wk_webview, _provisionalWebProcessIdentifier];
                        if pid > 0 {
                            found.push((pid as u32, AppProcessRole::WebContent));
                        }
                    }

                    let gpu_sel = sel!(_gpuProcessIdentifier);
                    let has_gpu: bool = msg_send![wk_webview, respondsToSelector: gpu_sel];
                    if has_gpu {
                        let pid: i32 = msg_send![wk_webview, _gpuProcessIdentifier];
                        if pid > 0 {
                            found.push((pid as u32, AppProcessRole::Gpu));
                        }
                    }

                    let net_sel = sel!(_networkProcessIdentifier);
                    let has_net: bool = msg_send![wk_webview, respondsToSelector: net_sel];
                    if has_net {
                        let pid: i32 = msg_send![wk_webview, _networkProcessIdentifier];
                        if pid > 0 {
                            found.push((pid as u32, AppProcessRole::Networking));
                        }
                    }
                }
            }
            let _ = tx.send(found);
        });

        if scheduled.is_err() {
            continue;
        }
        if let Ok(found) = rx.recv_timeout(Duration::from_millis(250)) {
            for (pid, role) in found {
                if seen.insert(pid) {
                    results.push((pid, role, macos_proc_basename(pid)));
                }
            }
        }
    }

    results
}

#[cfg(target_os = "macos")]
fn discover_webview_helpers(
    _sys: &mut System,
    main_pid: u32,
) -> Vec<(u32, AppProcessRole, Option<String>)> {
    use std::os::raw::{c_char, c_int, c_void};
    use std::sync::OnceLock;

    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;

    #[link(name = "proc", kind = "dylib")]
    extern "C" {
        fn proc_listallpids(buffer: *mut c_void, buffersize: c_int) -> c_int;
        fn proc_pidpath(pid: c_int, buffer: *mut c_void, buffersize: u32) -> c_int;
    }

    type ResponsibilityFn = unsafe extern "C" fn(c_int) -> c_int;

    fn responsible_pid_fn() -> Option<ResponsibilityFn> {
        static FN: OnceLock<Option<ResponsibilityFn>> = OnceLock::new();
        *FN.get_or_init(|| {
            let lib_path = b"/usr/lib/system/libquarantine.dylib\0";
            let sym_name = b"responsibility_get_pid_responsible_for_pid\0";
            // SAFETY: dynamically looks up the system library symbol once and
            // retains the handle for the process lifetime.
            unsafe {
                let handle = libc::dlopen(
                    lib_path.as_ptr() as *const c_char,
                    libc::RTLD_LAZY | libc::RTLD_LOCAL,
                );
                if handle.is_null() {
                    return None;
                }
                let sym = libc::dlsym(handle, sym_name.as_ptr() as *const c_char);
                if sym.is_null() {
                    return None;
                }
                Some(std::mem::transmute::<*mut c_void, ResponsibilityFn>(sym))
            }
        })
    }

    let Some(get_responsible_pid) = responsible_pid_fn() else {
        return Vec::new();
    };

    // Skip the full process scan when launched under a parent host such as a
    // terminal (dev mode): responsibility-based ownership cannot match `main_pid`.
    // SAFETY: `main_pid` is the current process ID.
    if unsafe { get_responsible_pid(main_pid as c_int) } != main_pid as c_int {
        return Vec::new();
    }

    // Query required count, then allocate with headroom for concurrent spawns.
    // SAFETY: passing NULL/0 requests the current number of PIDs.
    let estimated = unsafe { proc_listallpids(std::ptr::null_mut(), 0) };
    if estimated <= 0 {
        return Vec::new();
    }
    let capacity = (estimated as usize).saturating_add(64);
    let mut pids = vec![0 as c_int; capacity];
    let byte_len = (pids.len() * std::mem::size_of::<c_int>()) as c_int;
    // SAFETY: `pids` buffer has exact capacity `byte_len`.
    let count = unsafe { proc_listallpids(pids.as_mut_ptr() as *mut c_void, byte_len) };
    if count <= 0 {
        return Vec::new();
    }

    let mut path_buf = [0u8; PROC_PIDPATHINFO_MAXSIZE];
    let mut helpers = Vec::new();
    for raw_pid in pids.into_iter().take(count as usize) {
        if raw_pid <= 0 || raw_pid as u32 == main_pid {
            continue;
        }
        // SAFETY: `path_buf` holds `PROC_PIDPATHINFO_MAXSIZE` bytes.
        let path_len = unsafe {
            proc_pidpath(
                raw_pid,
                path_buf.as_mut_ptr() as *mut c_void,
                PROC_PIDPATHINFO_MAXSIZE as u32,
            )
        };
        if path_len <= 0 {
            continue;
        }
        let path_bytes = &path_buf[..(path_len as usize).min(PROC_PIDPATHINFO_MAXSIZE)];
        let path = String::from_utf8_lossy(path_bytes);
        let Some(role) = classify_macos_webkit_role(&path) else {
            continue;
        };
        // SAFETY: `raw_pid` is a positive PID returned by `proc_listallpids`.
        let owner_pid = unsafe { get_responsible_pid(raw_pid) };
        if owner_pid != main_pid as c_int {
            continue;
        }
        let short_name = Path::new(path.as_ref())
            .file_name()
            .and_then(|value| value.to_str())
            .map(str::to_string);
        helpers.push((raw_pid as u32, role, short_name));
    }

    helpers
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn discover_webview_helpers(
    sys: &mut System,
    main_pid: u32,
) -> Vec<(u32, AppProcessRole, Option<String>)> {
    use std::collections::{HashMap, HashSet, VecDeque};

    #[cfg(target_os = "windows")]
    let refresh_kind = ProcessRefreshKind::nothing().with_cmd(sysinfo::UpdateKind::OnlyIfNotSet);
    #[cfg(target_os = "linux")]
    let refresh_kind = ProcessRefreshKind::nothing();

    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, refresh_kind);

    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, proc) in sys.processes() {
        if let Some(parent) = proc.parent() {
            children
                .entry(parent.as_u32())
                .or_default()
                .push(pid.as_u32());
        }
    }

    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    visited.insert(main_pid);
    queue.push_back(main_pid);

    let mut helpers = Vec::new();
    while let Some(current) = queue.pop_front() {
        let Some(kids) = children.get(&current) else {
            continue;
        };
        for &kid in kids {
            if !visited.insert(kid) {
                continue;
            }
            queue.push_back(kid);
            let Some(proc) = sys.process(Pid::from_u32(kid)) else {
                continue;
            };
            let name = proc.name().to_string_lossy().into_owned();
            #[cfg(target_os = "linux")]
            let role = classify_linux_webkit_role(&name);
            #[cfg(target_os = "windows")]
            let role = {
                let args: Vec<String> = proc
                    .cmd()
                    .iter()
                    .map(|arg| arg.to_string_lossy().into_owned())
                    .collect();
                classify_windows_webview_role(&name, &args)
            };
            if let Some(role) = role {
                helpers.push((kid, role, if name.is_empty() { None } else { Some(name) }));
            }
        }
    }

    helpers
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn discover_webview_helpers(
    _sys: &mut System,
    _main_pid: u32,
) -> Vec<(u32, AppProcessRole, Option<String>)> {
    Vec::new()
}

/// Disk usage of the volume hosting the app data directory (longest mount-point
/// prefix match).
fn disk_info(app_data_dir: &Path) -> DiskInfo {
    let disks = Disks::new_with_refreshed_list();
    let mut best: Option<(String, u64, u64, String)> = None;
    let mut best_len = 0usize;
    for disk in disks.list() {
        let mount = disk.mount_point().to_string_lossy().into_owned();
        if app_data_dir.starts_with(&mount) && mount.len() > best_len {
            best_len = mount.len();
            best = Some((
                mount,
                disk.total_space(),
                disk.available_space(),
                disk.name().to_string_lossy().into_owned(),
            ));
        }
    }
    let (mount, total, free, name) = best.unwrap_or_else(|| ("/".to_string(), 0, 0, String::new()));
    let used = total.saturating_sub(free);
    DiskInfo {
        total_bytes: total,
        used_bytes: used,
        free_bytes: free,
        usage_percent: usage_percent(used, total),
        mount_point: mount,
        name: if name.is_empty() { None } else { Some(name) },
    }
}

/// Best-effort thread count for the current process. Returns `None` when the
/// platform has no cheap way to read it (the frontend then shows "—").
#[cfg(target_os = "linux")]
fn process_thread_count(pid: u32) -> Option<usize> {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    status.lines().find_map(|line| {
        line.strip_prefix("Threads:")
            .and_then(|value| value.trim().parse::<usize>().ok())
    })
}

#[cfg(target_os = "macos")]
fn process_thread_count(pid: u32) -> Option<usize> {
    use std::os::raw::c_int;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct ProcTaskInfo {
        pti_virtual_size: u64,
        pti_resident_size: u64,
        pti_total_user: u64,
        pti_total_system: u64,
        pti_threads_user: u64,
        pti_threads_system: u64,
        pti_policy: c_int,
        pti_faults: i32,
        pti_pageins: i32,
        pti_cow_faults: i32,
        pti_messages_sent: i32,
        pti_messages_received: i32,
        pti_syscalls_mach: i32,
        pti_syscalls_unix: i32,
        pti_csw: i32,
        pti_threadnum: i32,
        pti_numrunning: i32,
        pti_priority: i32,
    }

    const PROC_PIDTASKINFO: c_int = 4;

    #[link(name = "proc", kind = "dylib")]
    extern "C" {
        fn proc_pidinfo(
            pid: c_int,
            flavor: c_int,
            arg: u64,
            buffer: *mut std::ffi::c_void,
            buffersize: c_int,
        ) -> c_int;
    }

    let mut info = ProcTaskInfo::default();
    let size = std::mem::size_of::<ProcTaskInfo>() as c_int;
    // SAFETY: `proc_pidinfo` writes at most `size` bytes into `info`.
    let ret = unsafe {
        proc_pidinfo(
            pid as c_int,
            PROC_PIDTASKINFO,
            0,
            &mut info as *mut _ as *mut std::ffi::c_void,
            size,
        )
    };
    if ret == size {
        Some(info.pti_threadnum.max(0) as usize)
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn process_thread_count(pid: u32) -> Option<usize> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };

    // SAFETY: standard Toolhelp snapshot walk; entry is zero-initialized with
    // `dwSize` set before first use.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry = THREADENTRY32 {
            dwSize: std::mem::size_of::<THREADENTRY32>() as u32,
            ..std::mem::zeroed()
        };
        let mut count = 0usize;
        let mut found = Thread32First(snapshot, &mut entry) != 0;
        while found {
            if entry.th32OwnerProcessID == pid {
                count += 1;
            }
            found = Thread32Next(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        Some(count)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn process_thread_count(_pid: u32) -> Option<usize> {
    None
}

/// Returns the macOS physical memory footprint (`ri_phys_footprint`, matching
/// Activity Monitor's "Memory" column, including compressed and swapped dirty
/// pages). Falls back to `None` if the process cannot be queried.
#[cfg(target_os = "macos")]
fn process_memory_footprint(pid: u32) -> Option<u64> {
    // SAFETY: `rusage_info_v4` is a plain-old-data C struct zero-initialized
    // before passing to `proc_pid_rusage` with `RUSAGE_INFO_V4`.
    unsafe {
        let mut info: libc::rusage_info_v4 = std::mem::zeroed();
        let ret = libc::proc_pid_rusage(
            pid as libc::c_int,
            libc::RUSAGE_INFO_V4,
            (&mut info as *mut libc::rusage_info_v4).cast::<libc::rusage_info_t>(),
        );
        if ret == 0 {
            Some(info.ri_phys_footprint)
        } else {
            None
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn process_memory_footprint(_pid: u32) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_percent_zeroes_out_on_empty_total() {
        assert_eq!(usage_percent(10, 0), 0.0);
        assert_eq!(usage_percent(0, 0), 0.0);
    }

    #[test]
    fn usage_percent_calculates_ratio() {
        assert_eq!(usage_percent(50, 100), 50.0);
        assert!((usage_percent(1, 3) - 33.3333).abs() < 0.001);
    }

    #[test]
    fn thread_count_is_positive_for_current_process() {
        // Exercises the platform thread-count helper (incl. the macOS FFI path),
        // validating the proc_taskinfo struct layout on this machine.
        let count = process_thread_count(std::process::id());
        assert!(count.is_some_and(|n| n >= 1), "thread count was {count:?}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_memory_footprint_is_positive_for_current_process() {
        let footprint = process_memory_footprint(std::process::id());
        assert!(
            footprint.is_some_and(|bytes| bytes > 0),
            "expected positive macOS phys_footprint, got {footprint:?}"
        );
    }

    #[test]
    fn disk_info_finds_a_real_volume() {
        let home = std::env::home_dir().expect("home dir should resolve");
        let info = disk_info(&home);
        assert!(info.total_bytes > 0, "expected a real volume, got {info:?}");
        assert!((0.0..=100.0).contains(&info.usage_percent));
        assert!(!info.mount_point.is_empty());
    }

    #[test]
    fn classifies_platform_webview_roles() {
        assert_eq!(
            classify_macos_webkit_role(
                "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.EnhancedSecurity.xpc/Contents/MacOS/com.apple.WebKit.WebContent.EnhancedSecurity"
            ),
            Some(AppProcessRole::WebContent)
        );
        assert_eq!(
            classify_macos_webkit_role("com.apple.WebKit.GPU"),
            Some(AppProcessRole::Gpu)
        );
        assert_eq!(
            classify_macos_webkit_role("com.apple.WebKit.Networking"),
            Some(AppProcessRole::Networking)
        );
        assert_eq!(classify_macos_webkit_role("/bin/zsh"), None);

        assert_eq!(
            classify_linux_webkit_role("WebKitWebProcess"),
            Some(AppProcessRole::WebContent)
        );
        assert_eq!(
            classify_linux_webkit_role("WebKitNetworkProcess"),
            Some(AppProcessRole::Networking)
        );
        assert_eq!(classify_linux_webkit_role("bash"), None);

        assert_eq!(
            classify_windows_webview_role("msedgewebview2.exe", &["--type=renderer".to_string()]),
            Some(AppProcessRole::WebContent)
        );
        assert_eq!(
            classify_windows_webview_role(
                "msedgewebview2.exe",
                &["--type=gpu-process".to_string()]
            ),
            Some(AppProcessRole::Gpu)
        );
        assert_eq!(
            classify_windows_webview_role(
                "msedgewebview2.exe",
                &[
                    "--type=utility".to_string(),
                    "--utility-sub-type=network.mojom.NetworkService".to_string(),
                ]
            ),
            Some(AppProcessRole::Networking)
        );
        assert_eq!(classify_windows_webview_role("powershell.exe", &[]), None);
    }

    #[test]
    fn build_app_process_info_includes_main_process_entry() {
        let pid = std::process::id();
        let sys_pid = Pid::from_u32(pid);
        let mut sys = System::new();
        sys.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[sys_pid]),
            true,
            ProcessRefreshKind::everything(),
        );
        let info = build_app_process_info(&sys, pid, &[]);
        assert_eq!(info.pid, pid);
        assert_eq!(info.rss_bytes, info.main_rss_bytes);
        assert_eq!(info.webview_rss_bytes, 0);
        assert_eq!(info.processes.len(), 1);
        assert_eq!(info.processes[0].role, AppProcessRole::Main);
        assert_eq!(info.processes[0].pid, pid);
        #[cfg(target_os = "macos")]
        {
            assert_eq!(info.memory_metric, AppMemoryMetric::Footprint);
            assert!(info.footprint_bytes.is_some_and(|bytes| bytes > 0));
            assert_eq!(info.footprint_bytes, info.main_footprint_bytes);
            assert_eq!(info.webview_footprint_bytes, Some(0));
            assert!(info.processes[0]
                .footprint_bytes
                .is_some_and(|bytes| bytes > 0));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_helper_discovery_does_not_include_self() {
        let pid = std::process::id();
        let mut sys = System::new();
        let helpers = discover_webview_helpers(&mut sys, pid);
        assert!(helpers.iter().all(|(helper_pid, _, _)| *helper_pid != pid));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn merge_helper_targets_deduplicates_and_excludes_main_pid() {
        let mut targets = vec![(
            200,
            AppProcessRole::WebContent,
            Some("com.apple.WebKit.WebContent".to_string()),
        )];
        merge_helper_targets(
            &mut targets,
            vec![
                (100, AppProcessRole::Main, Some("ShellSpan".to_string())),
                (
                    200,
                    AppProcessRole::WebContent,
                    Some("duplicate".to_string()),
                ),
                (
                    201,
                    AppProcessRole::Gpu,
                    Some("com.apple.WebKit.GPU".to_string()),
                ),
            ],
            100,
        );
        assert_eq!(targets.len(), 2);
        assert_eq!(targets[0].0, 200);
        assert_eq!(targets[1].0, 201);
        assert_eq!(targets[1].1, AppProcessRole::Gpu);
    }
}
