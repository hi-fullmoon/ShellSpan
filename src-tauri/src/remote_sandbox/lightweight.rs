//! Lightweight remote Bubblewrap command builder, Unix-socket-bridged domain
//! allowlist proxy, and environment preflight probe.
//!
//! Runs under the regular SSH user without requiring root, `/etc/ssh/sshd_config`
//! edits, or a custom rootfs. The sandboxed command always executes under
//! `--unshare-net --unshare-pid --die-with-parent`. When domain allowlisting is
//! enabled, an ephemeral host-side Python 3 proxy listens on a private Unix
//! socket mounted into the sandbox and enforces exact + wildcard (`*.suffix`)
//! domain rules plus private/loopback/metadata IP SSRF blocks.

use std::time::Duration;

use serde::Deserialize;

use super::Policy;

pub(super) const BLOCKED_DOMAINS_SENTINEL_PREFIX: &str = "__SHELLSPAN_BLOCKED_DOMAINS_";

/// POSIX single-quote shell escaping.
pub(super) fn shell_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Builds a lightweight `bwrap` shell wrapper for offline execution (`--unshare-net`).
///
/// Uses POSIX positional parameters (`set --`) instead of `eval` or nested
/// heredocs so paths with spaces and arbitrary command content cannot break
/// quoting or bypass sensitive-directory masks.
pub(super) fn build_offline_bwrap_script(
    workspace: &str,
    command: &str,
    timeout: Duration,
) -> String {
    let ws = shell_quote(workspace);
    let cmd = shell_quote(command);
    let secs = timeout.as_secs().max(1);
    format!(
        "set -eu\n\
WS={ws}\n\
set -- bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --bind \"$WS\" \"$WS\"\n\
for p in \"$HOME/.ssh\" \"$HOME/.aws\" \"$HOME/.gnupg\" \"$HOME/.kube\" \"$HOME/.docker\"; do\n\
  if [ -d \"$p\" ]; then\n\
    set -- \"$@\" --tmpfs \"$p\"\n\
  fi\n\
done\n\
for f in /etc/shadow /etc/gshadow /etc/sudoers; do\n\
  if [ -r \"$f\" ]; then\n\
    set -- \"$@\" --ro-bind /dev/null \"$f\"\n\
  fi\n\
done\n\
set -- \"$@\" --unshare-pid --unshare-net --die-with-parent --chdir \"$WS\" -- /bin/sh -c {cmd}\n\
if command -v timeout >/dev/null 2>&1; then\n\
  exec timeout -k 3 {secs} \"$@\"\n\
else\n\
  exec \"$@\"\n\
fi\n"
    )
}

/// Builds a lightweight `bwrap` runner with a host-side Python 3 Unix-socket
/// filtering proxy and an in-sandbox loopback bridge (`--unshare-net` enforced).
///
/// The runner prints a final sentinel line on stderr carrying any blocked
/// domains as JSON so the caller can strip it before displaying stderr and
/// surface one-click allowlist actions.
pub(super) fn build_allowlist_bwrap_script(
    workspace: &str,
    command: &str,
    allowed_domains: &[String],
    timeout: Duration,
    sentinel_nonce: &str,
) -> String {
    let payload = serde_json::json!({
        "workspace": workspace,
        "command": command,
        "allowedDomains": allowed_domains,
        "timeoutSecs": timeout.as_secs().max(1),
        "sentinel": format!("{BLOCKED_DOMAINS_SENTINEL_PREFIX}{sentinel_nonce}:"),
    });
    let payload_json = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    let payload_q = shell_quote(&payload_json);

    format!(
        "python3 - {payload_q} <<'SHELLSPAN_LIGHTWEIGHT_PROXY_PY'\n\
import base64, ipaddress, json, os, selectors, shutil, signal, socket, subprocess, sys, tempfile, threading\n\
\n\
cfg = json.loads(sys.argv[1])\n\
workspace = cfg['workspace']\n\
command = cfg['command']\n\
rules = [r.strip().lower().rstrip('.') for r in cfg.get('allowedDomains', []) if r.strip()]\n\
timeout_secs = max(1, int(cfg.get('timeoutSecs', 60)))\n\
sentinel = cfg['sentinel']\n\
\n\
def matches_rule(rule, host):\n\
    if rule.startswith('*.'):\n\
        suffix = rule[2:]\n\
        return len(host) > len(suffix) + 1 and host.endswith('.' + suffix)\n\
    return rule == host\n\
\n\
def host_allowed(host):\n\
    h = host.strip().lower().rstrip('.')\n\
    if not h:\n\
        return False\n\
    try:\n\
        ipaddress.ip_address(h)\n\
        return False\n\
    except ValueError:\n\
        pass\n\
    return any(matches_rule(r, h) for r in rules)\n\
\n\
CGNAT_NET = ipaddress.ip_network('100.64.0.0/10')\n\
THIS_NET = ipaddress.ip_network('0.0.0.0/8')\n\
def ip_blocked(ip_str):\n\
    ip = ipaddress.ip_address(ip_str)\n\
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:\n\
        ip = ip.ipv4_mapped\n\
    if isinstance(ip, ipaddress.IPv4Address) and (ip in CGNAT_NET or ip in THIS_NET):\n\
        return True\n\
    return (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast\n\
            or ip.is_reserved or ip.is_unspecified)\n\
\n\
blocked = []\n\
blocked_lock = threading.Lock()\n\
def record_blocked(h):\n\
    h = h.strip().lower().rstrip('.')\n\
    if not h:\n\
        return\n\
    with blocked_lock:\n\
        if h not in blocked and len(blocked) < 32:\n\
            blocked.append(h)\n\
\n\
def parse_host_port(authority, default_port):\n\
    if not authority or authority.startswith('['):\n\
        return None, None\n\
    if ':' in authority:\n\
        h, p = authority.rsplit(':', 1)\n\
        try:\n\
            return h.strip().lower().rstrip('.'), int(p)\n\
        except ValueError:\n\
            return None, None\n\
    return authority.strip().lower().rstrip('.'), default_port\n\
\n\
def relay(a, b):\n\
    sel = selectors.DefaultSelector()\n\
    sel.register(a, selectors.EVENT_READ, b)\n\
    sel.register(b, selectors.EVENT_READ, a)\n\
    try:\n\
        while True:\n\
            events = sel.select(timeout=30)\n\
            if not events:\n\
                break\n\
            for key, _ in events:\n\
                src = key.fileobj\n\
                dst = key.data\n\
                data = src.recv(16384)\n\
                if not data:\n\
                    return\n\
                dst.sendall(data)\n\
    except OSError:\n\
        pass\n\
    finally:\n\
        sel.close()\n\
\n\
def handle_client(conn):\n\
    try:\n\
        conn.settimeout(15)\n\
        buf = b''\n\
        while b'\\r\\n\\r\\n' not in buf and len(buf) < 16384:\n\
            chunk = conn.recv(4096)\n\
            if not chunk:\n\
                return\n\
            buf += chunk\n\
        head, _, rest = buf.partition(b'\\r\\n\\r\\n')\n\
        lines = head.decode('latin-1').split('\\r\\n')\n\
        if not lines:\n\
            return\n\
        parts = lines[0].split(' ', 2)\n\
        if len(parts) < 3:\n\
            return\n\
        method, target, version = parts\n\
        if method.upper() == 'CONNECT':\n\
            host, port = parse_host_port(target, 443)\n\
        else:\n\
            if target.startswith('http://'):\n\
                rem = target[7:]\n\
                auth, _, path = rem.partition('/')\n\
                host, port = parse_host_port(auth, 80)\n\
                req_path = '/' + path\n\
            else:\n\
                conn.sendall(b'HTTP/1.1 400 Bad Request\\r\\nConnection: close\\r\\n\\r\\n')\n\
                return\n\
        if not host or port not in (80, 443):\n\
            conn.sendall(b'HTTP/1.1 403 Forbidden\\r\\nConnection: close\\r\\n\\r\\nBlocked by ShellSpan sandbox proxy')\n\
            return\n\
        if not host_allowed(host):\n\
            record_blocked(host)\n\
            conn.sendall(b'HTTP/1.1 403 Forbidden\\r\\nConnection: close\\r\\n\\r\\nDomain blocked by ShellSpan sandbox proxy')\n\
            return\n\
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)\n\
        if not infos or any(ip_blocked(sa[0]) for _, _, _, _, sa in infos):\n\
            record_blocked(host)\n\
            conn.sendall(b'HTTP/1.1 403 Forbidden\\r\\nConnection: close\\r\\n\\r\\nPrivate address blocked')\n\
            return\n\
        chosen = (infos[0][0], infos[0][1], infos[0][2], infos[0][4])\n\
        upstream = socket.socket(chosen[0], chosen[1], chosen[2])\n\
        upstream.settimeout(15)\n\
        upstream.connect(chosen[3])\n\
        try:\n\
            if method.upper() == 'CONNECT':\n\
                conn.sendall(b'HTTP/1.1 200 Connection Established\\r\\n\\r\\n')\n\
                if rest:\n\
                    upstream.sendall(rest)\n\
            else:\n\
                hdrs = [l for l in lines[1:] if not l.lower().startswith('proxy-')]\n\
                req = f'{{method}} {{req_path}} {{version}}\\r\\n' + '\\r\\n'.join(hdrs) + '\\r\\n\\r\\n'\n\
                upstream.sendall(req.encode('latin-1') + rest)\n\
            relay(conn, upstream)\n\
        finally:\n\
            upstream.close()\n\
    except Exception:\n\
        try:\n\
            conn.sendall(b'HTTP/1.1 502 Bad Gateway\\r\\nConnection: close\\r\\n\\r\\n')\n\
        except OSError:\n\
            pass\n\
    finally:\n\
        conn.close()\n\
\n\
tmpdir = tempfile.mkdtemp(prefix='ss-bwrap-')\n\
sock_path = os.path.join(tmpdir, 'proxy.sock')\n\
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n\
srv.bind(sock_path)\n\
os.chmod(sock_path, 0o600)\n\
srv.listen(64)\n\
srv.settimeout(0.5)\n\
stop_evt = threading.Event()\n\
\n\
def serve():\n\
    while not stop_evt.is_set():\n\
        try:\n\
            c, _ = srv.accept()\n\
        except socket.timeout:\n\
            continue\n\
        except OSError:\n\
            break\n\
        threading.Thread(target=handle_client, args=(c,), daemon=True).start()\n\
\n\
t = threading.Thread(target=serve, daemon=True)\n\
t.start()\n\
\n\
inner_bridge = r'''\n\
import os, selectors, socket, subprocess, sys, threading\n\
sock_path, cmd = sys.argv[1], sys.argv[2]\n\
ls = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n\
ls.bind(('127.0.0.1', 0))\n\
port = ls.getsockname()[1]\n\
ls.listen(64)\n\
ls.settimeout(0.5)\n\
stop = threading.Event()\n\
def pump(a, b):\n\
    sel = selectors.DefaultSelector()\n\
    sel.register(a, selectors.EVENT_READ, b)\n\
    sel.register(b, selectors.EVENT_READ, a)\n\
    try:\n\
        while True:\n\
            ev = sel.select(timeout=30)\n\
            if not ev:\n\
                break\n\
            for k, _ in ev:\n\
                d = k.fileobj.recv(16384)\n\
                if not d:\n\
                    return\n\
                k.data.sendall(d)\n\
    except OSError:\n\
        pass\n\
    finally:\n\
        sel.close()\n\
        a.close()\n\
        b.close()\n\
def accept_loop():\n\
    while not stop.is_set():\n\
        try:\n\
            c, _ = ls.accept()\n\
        except socket.timeout:\n\
            continue\n\
        except OSError:\n\
            break\n\
        try:\n\
            u = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n\
            u.connect(sock_path)\n\
            threading.Thread(target=pump, args=(c, u), daemon=True).start()\n\
        except OSError:\n\
            c.close()\n\
threading.Thread(target=accept_loop, daemon=True).start()\n\
env = dict(os.environ)\n\
purl = f'http://127.0.0.1:{{port}}'\n\
for k in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'):\n\
    env[k] = purl\n\
env['NO_PROXY'] = 'localhost,127.0.0.1'\n\
proc = subprocess.run(['/bin/sh', '-c', cmd], env=env)\n\
stop.set()\n\
ls.close()\n\
sys.exit(proc.returncode)\n\
'''\n\
\n\
bwrap_args = [\n\
    'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',\n\
    '--bind', workspace, workspace,\n\
    '--bind', sock_path, '/tmp/.ss-proxy.sock',\n\
]\n\
home = os.path.expanduser('~')\n\
for name in ('.ssh', '.aws', '.gnupg', '.kube', '.docker'):\n\
    p = os.path.join(home, name)\n\
    if os.path.isdir(p):\n\
        bwrap_args.extend(['--tmpfs', p])\n\
for secret_file in ('/etc/shadow', '/etc/gshadow', '/etc/sudoers'):\n\
    if os.access(secret_file, os.R_OK):\n\
        bwrap_args.extend(['--ro-bind', '/dev/null', secret_file])\n\
bwrap_args.extend([\n\
    '--unshare-pid', '--unshare-net', '--die-with-parent', '--chdir', workspace,\n\
    '--', 'python3', '-c', inner_bridge, '/tmp/.ss-proxy.sock', command,\n\
])\n\
\n\
exit_code = 1\n\
try:\n\
    proc = subprocess.run(bwrap_args, timeout=timeout_secs)\n\
    exit_code = proc.returncode\n\
except subprocess.TimeoutExpired:\n\
    exit_code = 124\n\
finally:\n\
    stop_evt.set()\n\
    srv.close()\n\
    shutil.rmtree(tmpdir, ignore_errors=True)\n\
    if blocked:\n\
        sys.stderr.write('\\n' + sentinel + json.dumps(blocked) + '\\n')\n\
        sys.stderr.flush()\n\
sys.exit(exit_code)\n\
SHELLSPAN_LIGHTWEIGHT_PROXY_PY\n"
    )
}

/// Extracts and strips the trailing blocked-domains sentinel line emitted by
/// `build_allowlist_bwrap_script`.
pub(super) fn extract_blocked_domains(stderr: &str, sentinel_nonce: &str) -> (String, Vec<String>) {
    let prefix = format!("{BLOCKED_DOMAINS_SENTINEL_PREFIX}{sentinel_nonce}:");
    let mut kept_lines = Vec::new();
    let mut blocked = Vec::new();
    for line in stderr.lines() {
        if let Some(json_part) = line.strip_prefix(&prefix) {
            if let Ok(items) = serde_json::from_str::<Vec<String>>(json_part.trim()) {
                for item in items {
                    if let Some(norm) = crate::agent_runtime::normalize_domain_rule(&item) {
                        if !blocked.contains(&norm) {
                            blocked.push(norm);
                        }
                    } else {
                        let cleaned = item.trim().to_ascii_lowercase();
                        if !cleaned.is_empty() && !blocked.contains(&cleaned) {
                            blocked.push(cleaned);
                        }
                    }
                }
            }
        } else {
            kept_lines.push(line);
        }
    }
    (kept_lines.join("\n").trim_end().to_string(), blocked)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LightweightProbeReport {
    pub(super) linux: bool,
    pub(super) bubblewrap: bool,
    pub(super) sandbox_start: bool,
    pub(super) workspace_read: bool,
    pub(super) workspace_write: bool,
    pub(super) python3: bool,
    pub(super) package_manager: Option<String>,
}

pub(super) fn build_lightweight_probe_script(policy: &Policy) -> String {
    let ws = shell_quote(&policy.workspace);
    format!(
        "LINUX=0; [ \"$(uname -s 2>/dev/null)\" = 'Linux' ] && LINUX=1\n\
BWRAP=0; command -v bwrap >/dev/null 2>&1 && BWRAP=1\n\
START=0; if [ \"$BWRAP\" = '1' ]; then bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --unshare-pid --unshare-net -- /bin/sh -c 'true' >/dev/null 2>&1 && START=1; fi\n\
WREAD=0; [ -d {ws} ] && [ -r {ws} ] && WREAD=1\n\
WWRITE=0; [ -d {ws} ] && [ -w {ws} ] && WWRITE=1\n\
PY3=0; command -v python3 >/dev/null 2>&1 && PY3=1\n\
PKG=''\n\
for m in apt-get dnf zypper pacman apk; do\n\
  if command -v \"$m\" >/dev/null 2>&1; then PKG=\"$m\"; break; fi\n\
done\n\
printf '{{\"linux\":%s,\"bubblewrap\":%s,\"sandboxStart\":%s,\"workspaceRead\":%s,\"workspaceWrite\":%s,\"python3\":%s,\"packageManager\":%s}}\\n' \\\n\
  \"$([ \"$LINUX\" = 1 ] && echo true || echo false)\" \\\n\
  \"$([ \"$BWRAP\" = 1 ] && echo true || echo false)\" \\\n\
  \"$([ \"$START\" = 1 ] && echo true || echo false)\" \\\n\
  \"$([ \"$WREAD\" = 1 ] && echo true || echo false)\" \\\n\
  \"$([ \"$WWRITE\" = 1 ] && echo true || echo false)\" \\\n\
  \"$([ \"$PY3\" = 1 ] && echo true || echo false)\" \\\n\
  \"$([ -n \"$PKG\" ] && printf '\"%s\"' \"$PKG\" || echo null)\"\n"
    )
}

pub(super) fn parse_lightweight_probe_output(output: &str) -> Option<LightweightProbeReport> {
    output
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<LightweightProbeReport>(line.trim()).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_and_strips_blocked_domains_sentinel_from_stderr() {
        let stderr = "ERROR: HTTP 403 Forbidden\n__SHELLSPAN_BLOCKED_DOMAINS_abc123:[\"Mirrors.Aliyun.com\",\"pypi.org\"]\n";
        let (cleaned, domains) = extract_blocked_domains(stderr, "abc123");
        assert_eq!(cleaned, "ERROR: HTTP 403 Forbidden");
        assert_eq!(domains, vec!["mirrors.aliyun.com", "pypi.org"]);
    }

    #[test]
    fn parses_lightweight_probe_json_and_builds_bwrap_scripts() {
        let parsed = parse_lightweight_probe_output(
            "banner\n{\"linux\":true,\"bubblewrap\":true,\"sandboxStart\":true,\"workspaceRead\":true,\"workspaceWrite\":true,\"python3\":true,\"packageManager\":\"apt-get\"}\n",
        )
        .unwrap();
        assert!(parsed.linux && parsed.bubblewrap && parsed.sandbox_start);
        assert!(parsed.workspace_read && parsed.workspace_write && parsed.python3);
        assert_eq!(parsed.package_manager.as_deref(), Some("apt-get"));

        let offline =
            build_offline_bwrap_script("/opt/apps/api", "pytest", Duration::from_secs(30));
        assert!(offline.contains("--unshare-net"));
        assert!(offline.contains("/opt/apps/api"));
        assert!(offline.contains("exec timeout -k 3 30 \"$@\""));
        assert!(!offline.contains("eval"));
        assert!(!offline.contains("SS_INNER_EOF"));

        let proxied = build_allowlist_bwrap_script(
            "/opt/apps/api",
            "pip install stripe",
            &["pypi.org".into(), "*.npmmirror.com".into()],
            Duration::from_secs(60),
            "nonce1",
        );
        assert!(proxied.contains("pypi.org"));
        assert!(proxied.contains("--unshare-net"));
        assert!(proxied.contains("/tmp/.ss-proxy.sock"));
        assert!(proxied.contains("100.64.0.0/10"));
        assert!(proxied.contains("os.access(secret_file, os.R_OK)"));
    }
}
