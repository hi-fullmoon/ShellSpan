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
if [ ! -d \"$WS\" ]; then\n\
  printf 'SANDBOX_WORKSPACE_MISSING: remote sandbox workspace %s does not exist on this host. Create it or update the connection sandbox settings.\\n' \"$WS\" >&2\n\
  exit 2\n\
fi\n\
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

const LIGHTWEIGHT_PROXY_SCRIPT: &str = r#"import base64, ipaddress, json, os, selectors, shutil, signal, socket, subprocess, sys, tempfile, threading

cfg = json.loads(sys.argv[1])
workspace = cfg['workspace']
command = cfg['command']
rules = [r.strip().lower().rstrip('.') for r in cfg.get('allowedDomains', []) if r.strip()]
timeout_secs = max(1, int(cfg.get('timeoutSecs', 60)))
sentinel = cfg['sentinel']

if not os.path.isdir(workspace):
    sys.stderr.write(
        f"SANDBOX_WORKSPACE_MISSING: remote sandbox workspace '{workspace}' does not exist on this host. Create it or update the connection sandbox settings.\n"
    )
    sys.stderr.flush()
    sys.exit(2)

def matches_rule(rule, host):
    if rule.startswith('*.'):
        suffix = rule[2:]
        return len(host) > len(suffix) + 1 and host.endswith('.' + suffix)
    return rule == host

def host_allowed(host):
    h = host.strip().lower().rstrip('.')
    if not h:
        return False
    try:
        ipaddress.ip_address(h)
        return False
    except ValueError:
        pass
    return any(matches_rule(r, h) for r in rules)

CGNAT_NET = ipaddress.ip_network('100.64.0.0/10')
THIS_NET = ipaddress.ip_network('0.0.0.0/8')
def ip_blocked(ip_str):
    ip = ipaddress.ip_address(ip_str)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if isinstance(ip, ipaddress.IPv4Address) and (ip in CGNAT_NET or ip in THIS_NET):
        return True
    return (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast
            or ip.is_reserved or ip.is_unspecified)

blocked = []
blocked_lock = threading.Lock()
def record_blocked(h):
    h = h.strip().lower().rstrip('.')
    if not h:
        return
    with blocked_lock:
        if h not in blocked and len(blocked) < 32:
            blocked.append(h)

def parse_host_port(authority, default_port):
    if not authority or authority.startswith('['):
        return None, None
    if ':' in authority:
        h, p = authority.rsplit(':', 1)
        try:
            return h.strip().lower().rstrip('.'), int(p)
        except ValueError:
            return None, None
    return authority.strip().lower().rstrip('.'), default_port

def relay(a, b):
    sel = selectors.DefaultSelector()
    sel.register(a, selectors.EVENT_READ, b)
    sel.register(b, selectors.EVENT_READ, a)
    try:
        while True:
            events = sel.select(timeout=30)
            if not events:
                break
            for key, _ in events:
                src = key.fileobj
                dst = key.data
                data = src.recv(16384)
                if not data:
                    return
                dst.sendall(data)
    except OSError:
        pass
    finally:
        sel.close()

def handle_client(conn):
    try:
        conn.settimeout(15)
        buf = b''
        while b'\r\n\r\n' not in buf and len(buf) < 16384:
            chunk = conn.recv(4096)
            if not chunk:
                return
            buf += chunk
        head, _, rest = buf.partition(b'\r\n\r\n')
        lines = head.decode('latin-1').split('\r\n')
        if not lines:
            return
        parts = lines[0].split(' ', 2)
        if len(parts) < 3:
            return
        method, target, version = parts
        if method.upper() == 'CONNECT':
            host, port = parse_host_port(target, 443)
        else:
            if target.startswith('http://'):
                rem = target[7:]
                auth, _, path = rem.partition('/')
                host, port = parse_host_port(auth, 80)
                req_path = '/' + path
            else:
                conn.sendall(b'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
                return
        if not host or port not in (80, 443):
            conn.sendall(b'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nBlocked by ShellSpan sandbox proxy')
            return
        if not host_allowed(host):
            record_blocked(host)
            conn.sendall(b'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nDomain blocked by ShellSpan sandbox proxy')
            return
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        if not infos or any(ip_blocked(sa[0]) for _, _, _, _, sa in infos):
            record_blocked(host)
            conn.sendall(b'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nPrivate address blocked')
            return
        chosen = (infos[0][0], infos[0][1], infos[0][2], infos[0][4])
        upstream = socket.socket(chosen[0], chosen[1], chosen[2])
        upstream.settimeout(15)
        upstream.connect(chosen[3])
        try:
            if method.upper() == 'CONNECT':
                conn.sendall(b'HTTP/1.1 200 Connection Established\r\n\r\n')
                if rest:
                    upstream.sendall(rest)
            else:
                hdrs = [l for l in lines[1:] if not l.lower().startswith('proxy-')]
                req = f'{method} {req_path} {version}\r\n' + '\r\n'.join(hdrs) + '\r\n\r\n'
                upstream.sendall(req.encode('latin-1') + rest)
            relay(conn, upstream)
        finally:
            upstream.close()
    except Exception:
        try:
            conn.sendall(b'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        except OSError:
            pass
    finally:
        conn.close()

tmpdir = tempfile.mkdtemp(prefix='ss-bwrap-')
sock_path = os.path.join(tmpdir, 'proxy.sock')
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
os.chmod(sock_path, 0o600)
srv.listen(64)
srv.settimeout(0.5)
stop_evt = threading.Event()

def serve():
    while not stop_evt.is_set():
        try:
            c, _ = srv.accept()
        except socket.timeout:
            continue
        except OSError:
            break
        threading.Thread(target=handle_client, args=(c,), daemon=True).start()

t = threading.Thread(target=serve, daemon=True)
t.start()

inner_bridge = r'''
import os, selectors, socket, subprocess, sys, threading
sock_path, cmd = sys.argv[1], sys.argv[2]
ls = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
ls.bind(('127.0.0.1', 0))
port = ls.getsockname()[1]
ls.listen(64)
ls.settimeout(0.5)
stop = threading.Event()
def pump(a, b):
    sel = selectors.DefaultSelector()
    sel.register(a, selectors.EVENT_READ, b)
    sel.register(b, selectors.EVENT_READ, a)
    try:
        while True:
            ev = sel.select(timeout=30)
            if not ev:
                break
            for k, _ in ev:
                d = k.fileobj.recv(16384)
                if not d:
                    return
                k.data.sendall(d)
    except OSError:
        pass
    finally:
        sel.close()
        a.close()
        b.close()
def accept_loop():
    while not stop.is_set():
        try:
            c, _ = ls.accept()
        except socket.timeout:
            continue
        except OSError:
            break
        try:
            u = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            u.connect(sock_path)
            threading.Thread(target=pump, args=(c, u), daemon=True).start()
        except OSError:
            c.close()
threading.Thread(target=accept_loop, daemon=True).start()
env = dict(os.environ)
purl = f'http://127.0.0.1:{port}'
for k in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
    env[k] = purl
env['NO_PROXY'] = 'localhost,127.0.0.1'
proc = subprocess.run(['/bin/sh', '-c', cmd], env=env)
stop.set()
ls.close()
sys.exit(proc.returncode)
'''

bwrap_args = [
    'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--bind', workspace, workspace,
    '--bind', sock_path, '/tmp/.ss-proxy.sock',
]
home = os.path.expanduser('~')
for name in ('.ssh', '.aws', '.gnupg', '.kube', '.docker'):
    p = os.path.join(home, name)
    if os.path.isdir(p):
        bwrap_args.extend(['--tmpfs', p])
for secret_file in ('/etc/shadow', '/etc/gshadow', '/etc/sudoers'):
    if os.access(secret_file, os.R_OK):
        bwrap_args.extend(['--ro-bind', '/dev/null', secret_file])
bwrap_args.extend([
    '--unshare-pid', '--unshare-net', '--die-with-parent', '--chdir', workspace,
    '--', 'python3', '-c', inner_bridge, '/tmp/.ss-proxy.sock', command,
])

exit_code = 1
try:
    proc = subprocess.run(bwrap_args, timeout=timeout_secs)
    exit_code = proc.returncode
except subprocess.TimeoutExpired:
    exit_code = 124
finally:
    stop_evt.set()
    srv.close()
    shutil.rmtree(tmpdir, ignore_errors=True)
    if blocked:
        sys.stderr.write('\n' + sentinel + json.dumps(blocked) + '\n')
        sys.stderr.flush()
sys.exit(exit_code)
"#;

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
        "python3 - {payload_q} <<'SHELLSPAN_LIGHTWEIGHT_PROXY_PY'\n{LIGHTWEIGHT_PROXY_SCRIPT}SHELLSPAN_LIGHTWEIGHT_PROXY_PY\n"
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
    #[serde(default)]
    pub(super) start_reason: Option<String>,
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
START=0; START_REASON='null'\n\
if [ \"$BWRAP\" = '1' ]; then\n\
  BWRAP_ERR=$(bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --unshare-pid --unshare-net -- /bin/sh -c 'true' 2>&1) && START=1 || {{\n\
    case \"$BWRAP_ERR\" in\n\
      *\"creating new namespace\"*|*\"Operation not permitted\"*|*\"Permission denied\"*|*\"userns\"*|*\"EPERM\"*|*\"setgroups\"*)\n\
        START_REASON='\"userNamespaceUnavailable\"' ;;\n\
      *)\n\
        START_REASON='\"sandboxLaunchFailed\"' ;;\n\
    esac\n\
  }}\n\
fi\n\
WREAD=0; [ -d {ws} ] && [ -r {ws} ] && WREAD=1\n\
WWRITE=0; [ -d {ws} ] && [ -w {ws} ] && WWRITE=1\n\
PY3=0; command -v python3 >/dev/null 2>&1 && PY3=1\n\
PKG=''\n\
for m in apt-get dnf zypper pacman apk; do\n\
  if command -v \"$m\" >/dev/null 2>&1; then PKG=\"$m\"; break; fi\n\
done\n\
printf '{{\"linux\":%s,\"bubblewrap\":%s,\"sandboxStart\":%s,\"startReason\":%s,\"workspaceRead\":%s,\"workspaceWrite\":%s,\"python3\":%s,\"packageManager\":%s}}\\n' \\\n\
  \"$([ \"$LINUX\" = 1 ] && echo true || echo false)\" \\\n\
  \"$([ \"$BWRAP\" = 1 ] && echo true || echo false)\" \\\n\
  \"$([ \"$START\" = 1 ] && echo true || echo false)\" \\\n\
  \"$START_REASON\" \\\n\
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
        assert!(parsed.start_reason.is_none());
        assert!(parsed.workspace_read && parsed.workspace_write && parsed.python3);
        assert_eq!(parsed.package_manager.as_deref(), Some("apt-get"));

        let start_failed = parse_lightweight_probe_output(
            "{\"linux\":true,\"bubblewrap\":true,\"sandboxStart\":false,\"startReason\":\"userNamespaceUnavailable\",\"workspaceRead\":true,\"workspaceWrite\":true,\"python3\":true,\"packageManager\":\"dnf\"}\n",
        )
        .unwrap();
        assert!(!start_failed.sandbox_start);
        assert_eq!(
            start_failed.start_reason.as_deref(),
            Some("userNamespaceUnavailable")
        );

        let probe_script = build_lightweight_probe_script(&Policy {
            mode: super::super::Mode::WorkspaceWrite,
            workspace: "/opt/apps/api".into(),
            strict_l3: Some(false),
            network: None,
        });
        assert!(probe_script.contains("userNamespaceUnavailable"));
        assert!(probe_script.contains("\"startReason\":%s"));

        let offline =
            build_offline_bwrap_script("/opt/apps/api", "pytest", Duration::from_secs(30));
        assert!(offline.contains("--unshare-net"));
        assert!(offline.contains("/opt/apps/api"));
        assert!(offline.contains("SANDBOX_WORKSPACE_MISSING"));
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
        assert!(
            proxied.contains("def matches_rule(rule, host):\n    if rule.startswith('*.'):\n"),
            "allowlist proxy script must preserve Python indentation"
        );
        assert!(
            proxied.contains("req = f'{method} {req_path} {version}\\r\\n'"),
            "allowlist proxy HTTP request format must keep single Python f-string braces"
        );
        assert!(
            proxied.contains("purl = f'http://127.0.0.1:{port}'"),
            "inner_bridge proxy URL must keep single Python f-string braces"
        );
    }

    #[test]
    fn allowlist_bwrap_script_and_inner_bridge_parse_as_valid_python() {
        use std::io::Write;
        use std::process::{Command, Stdio};

        let script = build_allowlist_bwrap_script(
            "/opt/apps/api",
            "echo hello",
            &["pypi.org".into(), "*.npmmirror.com".into()],
            Duration::from_secs(30),
            "nonce2",
        );
        let start = script
            .find("<<'SHELLSPAN_LIGHTWEIGHT_PROXY_PY'\n")
            .expect("heredoc start")
            + "<<'SHELLSPAN_LIGHTWEIGHT_PROXY_PY'\n".len();
        let end = script
            .rfind("\nSHELLSPAN_LIGHTWEIGHT_PROXY_PY\n")
            .expect("heredoc end");
        let py_source = &script[start..=end];

        let validator = r#"
import ast, sys
src = sys.stdin.read()
tree = ast.parse(src, filename='<allowlist-proxy>')
bridges = [
    ast.literal_eval(node.value)
    for node in tree.body
    if isinstance(node, ast.Assign)
    and any(isinstance(t, ast.Name) and t.id == 'inner_bridge' for t in node.targets)
]
assert len(bridges) == 1, f'expected 1 inner_bridge, found {len(bridges)}'
ast.parse(bridges[0], filename='<inner-bridge>')
"#;
        let mut child = Command::new("python3")
            .args(["-c", validator])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("python3 required to validate allowlist proxy syntax");
        child
            .stdin
            .take()
            .unwrap()
            .write_all(py_source.as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "Python syntax validation failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let missing = tempfile::tempdir().unwrap().path().join("does-not-exist");
        let missing_str = missing.to_str().unwrap();
        let payload = serde_json::json!({
            "workspace": missing_str,
            "command": "echo hello",
            "allowedDomains": ["pypi.org"],
            "timeoutSecs": 5,
            "sentinel": "__SHELLSPAN_BLOCKED_DOMAINS_test:",
        })
        .to_string();
        let mut run = Command::new("python3")
            .args(["-", &payload])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("python3 required");
        run.stdin
            .take()
            .unwrap()
            .write_all(py_source.as_bytes())
            .unwrap();
        let missing_out = run.wait_with_output().unwrap();
        assert_eq!(missing_out.status.code(), Some(2));
        let stderr = String::from_utf8_lossy(&missing_out.stderr);
        assert!(
            stderr.contains("SANDBOX_WORKSPACE_MISSING"),
            "expected SANDBOX_WORKSPACE_MISSING, got: {stderr}"
        );
    }
}
