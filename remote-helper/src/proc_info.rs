#[cfg(target_os = "linux")]
use std::collections::{BTreeMap, HashMap};
#[cfg(target_os = "linux")]
use std::fs;
#[cfg(target_os = "linux")]
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::protocol::RpcError;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ListenPortEntry {
    pub port: u16,
    pub bind_addr: String,
    pub protocol: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenPortsResult {
    pub ports: Vec<ListenPortEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthSnapshotResult {
    pub collected_at_ms: u64,
    pub platform: String,
    pub hostname: String,
    pub uptime_seconds: u64,
    pub load_average: [f64; 3],
    pub cpu_usage_percent: f64,
    pub memory_total_bytes: u64,
    pub memory_used_bytes: u64,
    pub memory_available_bytes: u64,
    pub disk_mount: String,
    pub disk_total_bytes: u64,
    pub disk_used_bytes: u64,
    pub disk_available_bytes: u64,
    pub network_rx_bytes: u64,
    pub network_tx_bytes: u64,
}

pub fn collect_listen_ports() -> Result<ListenPortsResult, RpcError> {
    #[cfg(target_os = "linux")]
    {
        let tcp4 = fs::read_to_string("/proc/net/tcp").unwrap_or_default();
        let tcp6 = fs::read_to_string("/proc/net/tcp6").unwrap_or_default();
        let inode_map = scan_proc_socket_inodes();
        let mut by_port: BTreeMap<(u16, String), ListenPortEntry> = BTreeMap::new();
        for (port, bind_addr, inode) in parse_proc_net_tcp(&tcp4, false) {
            if port == 22 || port == 0 {
                continue;
            }
            let (pid, process_name) = inode_map
                .get(&inode)
                .map(|(p, n)| (Some(*p), Some(n.clone())))
                .unwrap_or((None, None));
            by_port
                .entry((port, "tcp".to_string()))
                .or_insert(ListenPortEntry {
                    port,
                    bind_addr,
                    protocol: "tcp".to_string(),
                    pid,
                    process_name,
                });
        }
        for (port, bind_addr, inode) in parse_proc_net_tcp(&tcp6, true) {
            if port == 22 || port == 0 {
                continue;
            }
            let (pid, process_name) = inode_map
                .get(&inode)
                .map(|(p, n)| (Some(*p), Some(n.clone())))
                .unwrap_or((None, None));
            by_port
                .entry((port, "tcp".to_string()))
                .or_insert(ListenPortEntry {
                    port,
                    bind_addr,
                    protocol: "tcp6".to_string(),
                    pid,
                    process_name,
                });
        }
        Ok(ListenPortsResult {
            ports: by_port.into_values().collect(),
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        Err(RpcError::unsupported(
            "proc.listen_ports is only supported on Linux",
        ))
    }
}

/// Parses `/proc/net/tcp` or `/proc/net/tcp6` and returns `(port, bind_addr, inode)`
/// for all entries in TCP_LISTEN state (`0A`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_proc_net_tcp(content: &str, ipv6: bool) -> Vec<(u16, String, u64)> {
    let mut results = Vec::new();
    for line in content.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 10 {
            continue;
        }
        // Column 3 is connection state; 0A = TCP_LISTEN.
        if !cols[3].eq_ignore_ascii_case("0A") {
            continue;
        }
        let Some((addr_hex, port_hex)) = cols[1].split_once(':') else {
            continue;
        };
        let Ok(port) = u16::from_str_radix(port_hex, 16) else {
            continue;
        };
        let inode = cols[9].parse::<u64>().unwrap_or(0);
        let bind_addr = decode_proc_addr(addr_hex, ipv6);
        results.push((port, bind_addr, inode));
    }
    results
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn decode_proc_addr(hex_str: &str, ipv6: bool) -> String {
    if !ipv6 {
        if let Ok(raw) = u32::from_str_radix(hex_str, 16) {
            let bytes = raw.to_ne_bytes();
            return format!("{}.{}.{}.{}", bytes[0], bytes[1], bytes[2], bytes[3]);
        }
        return "0.0.0.0".to_string();
    }
    if hex_str == "00000000000000000000000000000000" {
        "::".to_string()
    } else if hex_str == "00000000000000000000000001000000" {
        "::1".to_string()
    } else {
        "::".to_string()
    }
}

#[cfg(target_os = "linux")]
fn scan_proc_socket_inodes() -> HashMap<u64, (u32, String)> {
    let mut map = HashMap::new();
    let Ok(proc_entries) = fs::read_dir("/proc") else {
        return map;
    };
    for entry in proc_entries.flatten() {
        let name = entry.file_name();
        let Some(pid_str) = name.to_str() else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        let fd_dir = entry.path().join("fd");
        let Ok(fds) = fs::read_dir(&fd_dir) else {
            continue;
        };
        let mut comm_cache: Option<String> = None;
        for fd in fds.flatten() {
            let Ok(link) = fs::read_link(fd.path()) else {
                continue;
            };
            let target = link.to_string_lossy();
            if let Some(rest) = target.strip_prefix("socket:[") {
                if let Some(inode_str) = rest.strip_suffix(']') {
                    if let Ok(inode) = inode_str.parse::<u64>() {
                        let comm = comm_cache.get_or_insert_with(|| {
                            fs::read_to_string(entry.path().join("comm"))
                                .map(|s| s.trim().to_string())
                                .unwrap_or_default()
                        });
                        if !comm.is_empty() {
                            map.entry(inode).or_insert_with(|| (pid, comm.clone()));
                        }
                    }
                }
            }
        }
    }
    map
}

pub fn collect_health_snapshot() -> Result<HealthSnapshotResult, RpcError> {
    #[cfg(target_os = "linux")]
    {
        let collected_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let hostname = fs::read_to_string("/proc/sys/kernel/hostname")
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| "linux".to_string());
        let uptime_seconds = fs::read_to_string("/proc/uptime")
            .ok()
            .and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok())
            .map(|v| v.max(0.0) as u64)
            .unwrap_or(0);
        let load_average = parse_loadavg(&fs::read_to_string("/proc/loadavg").unwrap_or_default());
        let (memory_total_bytes, memory_available_bytes, memory_used_bytes) =
            parse_meminfo(&fs::read_to_string("/proc/meminfo").unwrap_or_default());
        let cpu_usage_percent = sample_cpu_percent();
        let (disk_total_bytes, disk_available_bytes, disk_used_bytes) = sample_statvfs_root();
        let (network_rx_bytes, network_tx_bytes) =
            parse_net_dev(&fs::read_to_string("/proc/net/dev").unwrap_or_default());
        Ok(HealthSnapshotResult {
            collected_at_ms,
            platform: "Linux".to_string(),
            hostname,
            uptime_seconds,
            load_average,
            cpu_usage_percent,
            memory_total_bytes,
            memory_used_bytes,
            memory_available_bytes,
            disk_mount: "/".to_string(),
            disk_total_bytes,
            disk_used_bytes,
            disk_available_bytes,
            network_rx_bytes,
            network_tx_bytes,
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        Err(RpcError::unsupported(
            "proc.health_snapshot is only supported on Linux",
        ))
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_loadavg(content: &str) -> [f64; 3] {
    let mut vals = [0.0_f64; 3];
    for (idx, token) in content.split_whitespace().take(3).enumerate() {
        vals[idx] = token.parse::<f64>().unwrap_or(0.0);
    }
    vals
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_meminfo(content: &str) -> (u64, u64, u64) {
    let mut total_kb = 0_u64;
    let mut avail_kb = 0_u64;
    let mut free_kb = 0_u64;
    for line in content.lines() {
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let Some(val_str) = parts.next() else {
            continue;
        };
        let val = val_str.parse::<u64>().unwrap_or(0);
        match key {
            "MemTotal:" => total_kb = val,
            "MemAvailable:" => avail_kb = val,
            "MemFree:" => free_kb = val,
            _ => {}
        }
    }
    let avail = if avail_kb > 0 { avail_kb } else { free_kb };
    let total_bytes = total_kb.saturating_mul(1024);
    let avail_bytes = avail.saturating_mul(1024).min(total_bytes);
    let used_bytes = total_bytes.saturating_sub(avail_bytes);
    (total_bytes, avail_bytes, used_bytes)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_net_dev(content: &str) -> (u64, u64) {
    let mut rx = 0_u64;
    let mut tx = 0_u64;
    for line in content.lines().skip(2) {
        let Some((iface, rest)) = line.split_once(':') else {
            continue;
        };
        if iface.trim() == "lo" {
            continue;
        }
        let cols: Vec<&str> = rest.split_whitespace().collect();
        if cols.len() >= 9 {
            rx = rx.saturating_add(cols[0].parse::<u64>().unwrap_or(0));
            tx = tx.saturating_add(cols[8].parse::<u64>().unwrap_or(0));
        }
    }
    (rx, tx)
}

#[cfg(target_os = "linux")]
fn read_cpu_totals() -> Option<(u64, u64)> {
    let stat = fs::read_to_string("/proc/stat").ok()?;
    let first = stat.lines().next()?;
    let nums: Vec<u64> = first
        .split_whitespace()
        .skip(1)
        .filter_map(|s| s.parse::<u64>().ok())
        .collect();
    if nums.len() < 4 {
        return None;
    }
    let idle = nums[3].saturating_add(*nums.get(4).unwrap_or(&0));
    let total: u64 = nums.iter().copied().sum();
    Some((idle, total))
}

#[cfg(target_os = "linux")]
fn sample_cpu_percent() -> f64 {
    let Some((idle1, total1)) = read_cpu_totals() else {
        return 0.0;
    };
    std::thread::sleep(std::time::Duration::from_millis(80));
    let Some((idle2, total2)) = read_cpu_totals() else {
        return 0.0;
    };
    let d_total = total2.saturating_sub(total1);
    let d_idle = idle2.saturating_sub(idle1);
    if d_total == 0 {
        return 0.0;
    }
    (((d_total.saturating_sub(d_idle)) as f64 / d_total as f64) * 100.0).clamp(0.0, 100.0)
}

#[cfg(target_os = "linux")]
fn sample_statvfs_root() -> (u64, u64, u64) {
    let mut vfs: libc::statvfs = unsafe { std::mem::zeroed() };
    let path = b"/\0";
    let rc = unsafe { libc::statvfs(path.as_ptr() as *const libc::c_char, &mut vfs) };
    if rc != 0 {
        return (0, 0, 0);
    }
    let frsize = if vfs.f_frsize > 0 {
        vfs.f_frsize as u64
    } else {
        vfs.f_bsize as u64
    };
    let total = (vfs.f_blocks as u64).saturating_mul(frsize);
    let avail = (vfs.f_bavail as u64).saturating_mul(frsize).min(total);
    let used = total.saturating_sub(avail);
    (total, avail, used)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_net_tcp_listen_entries_only() {
        let sample = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000 100 0 0 10 0
   1: 00000000:0BB8 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 99999 1 0000 100 0 0 10 0
   2: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 54321 1 0000 100 0 0 10 0
";
        let ports = parse_proc_net_tcp(sample, false);
        assert_eq!(ports.len(), 2);
        assert_eq!(ports[0].0, 0x1435); // 5173
        assert_eq!(ports[0].2, 12345);
        assert_eq!(ports[1].0, 0x1F90); // 8080
        assert_eq!(ports[1].2, 54321);
    }

    #[test]
    fn parses_meminfo_loadavg_and_net_dev() {
        let mem = "MemTotal:       16384000 kB\nMemFree:         2000000 kB\nMemAvailable:    8192000 kB\n";
        let (total, avail, used) = parse_meminfo(mem);
        assert_eq!(total, 16_384_000 * 1024);
        assert_eq!(avail, 8_192_000 * 1024);
        assert_eq!(used, 8_192_000 * 1024);

        let load = parse_loadavg("0.42 0.35 0.21 1/312 4821");
        assert!((load[0] - 0.42).abs() < 1e-6);
        assert!((load[2] - 0.21).abs() < 1e-6);

        let net = "\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: 5000 50 0 0 0 0 0 0 9000 90 0 0 0 0 0 0
";
        assert_eq!(parse_net_dev(net), (5000, 9000));
    }
}
