# ShellSpan Remote Helper Protocol (`v1`)

`shellspan-helper` is an optional, zero-remote-dependency static Rust binary pushed locally over an existing SSH channel (`Builtin ssh2` or `System OpenSSH`). It runs on-demand over `stdin`/`stdout` (`shellspan-helper stdio`) without opening listening sockets or requiring outbound internet access on the remote host.

## 1. Transport & Framing

All messages on `stdin` (client -> helper) and `stdout` (helper -> client) use big-endian length-prefixed UTF-8 JSON frames:

```text
+-----------------------+------------------------------+
| length: u32 (BE)      | UTF-8 JSON payload (N bytes) |
+-----------------------+------------------------------+
```

- Maximum single frame size: `16 MiB` (`16 * 1024 * 1024` bytes). Frames exceeding this limit are rejected immediately.
- `stderr` is reserved exclusively for diagnostic logs and must never carry protocol frames.

## 2. Message Envelope

Every frame is a JSON object tagged by `"type"`:

### Request (Client -> Helper)
```json
{
  "type": "request",
  "id": 1,
  "method": "fs.search",
  "params": { "root": "/srv/app", "query": "listen" }
}
```

### Cancel (Client -> Helper)
```json
{
  "type": "cancel",
  "targetId": 1
}
```

### Response (Helper -> Client)
```json
{
  "type": "response",
  "id": 1,
  "ok": true,
  "result": { ... }
}
```
On failure:
```json
{
  "type": "response",
  "id": 1,
  "ok": false,
  "error": {
    "code": "INVALID_PATH",
    "message": "path must be absolute"
  }
}
```

### Event (Helper -> Client)
```json
{
  "type": "event",
  "topic": "proc.listen_ports",
  "payload": { "ports": [ ... ] }
}
```

## 3. Standard Error Codes

- `INVALID_PARAMS` — malformed or missing parameters
- `INVALID_PATH` — non-absolute path, NUL byte, or invalid traversal
- `NOT_FOUND` — target file or directory does not exist
- `PERMISSION_DENIED` — OS denied access
- `CONFLICT` — `expectedSha256` precondition failed on atomic write
- `LIMIT_EXCEEDED` — file size, match count, or frame limit exceeded
- `CANCELLED` — request cancelled by client
- `UNSUPPORTED` — capability unavailable on current OS/kernel
- `INTERNAL` — unexpected I/O or system failure

## 4. v1 Methods

| Method | Purpose |
| :--- | :--- |
| `hello` | Protocol & capability handshake (`protocolVersion = 1`) |
| `ping` | Liveness check returning monotonic/wall timestamp |
| `shutdown` | Gracefully stops subscriptions and exits `stdio` loop |
| `fs.stat` | Stat a path (optional `followSymlinks`, optional `includeSha256`) |
| `fs.list` | Bounded directory listing with entry metadata |
| `fs.read` | Bounded UTF-8/base64 file read with optional line slicing and SHA-256 |
| `fs.search` | Bounded recursive literal/regex text search skipping binaries and common build/VCS directories |
| `fs.write_atomic` | Atomic temp-file + rename write with optional `expectedSha256` optimistic concurrency check |
| `proc.listen_ports` | One-shot Linux `/proc/net/tcp{,6}` listening port snapshot with best-effort process names |
| `proc.subscribe_ports` | Push `proc.listen_ports` events whenever listening ports change |
| `proc.unsubscribe_ports` | Stop listening port subscription |
| `proc.health_snapshot` | Zero-fork `/proc` + `statvfs` system health snapshot |
| `transfer.read_zstd` | Chunked `zstd`-compressed file read with per-chunk SHA-256 verification |
| `transfer.write_zstd` | Atomic `zstd`-compressed file upload with raw SHA-256 integrity verification |

## 5. Optional Persistent PTY Daemon (`pty-daemon` / `pty-attach`)

When a profile enables both **Remote Helper** and **Persistent Session**, ShellSpan launches a 3-tier progressive session bootstrap:

1. `shellspan-helper pty-attach --name ss-<hex> [--cwd <dir>]`: connects to `~/.shellspan[-dev]-server/helper/run/pty.sock` (`0600`), spawning `shellspan-helper pty-daemon` on demand. Maintains a `256 KiB` scrollback ring buffer per session, preserves processes across network drops, forwards `SIGWINCH` resizes, and exits automatically 60 seconds after the last PTY exits.
2. Fallback to managed `tmux` (`ss-<hex>`) if `shellspan-helper` is not installed yet.
3. Fallback to standard login shell (`exec "${SHELL:-/bin/sh}" -l`) if neither is installed.

## 6. Deployment & Integrity

- Default remote install root: `$HOME/.shellspan-server/helper/<version>-<sha256_prefix12>/shellspan-helper` (development builds use `$HOME/.shellspan-dev-server/helper/...`; `0700` dir & executable).
- Binaries are written to a sibling `.tmp` file, SHA-256 verified against the local manifest, `chmod 0700`, atomically renamed, and validated via `shellspan-helper self-check`.
- Never installs to world-writable `/tmp`. If `$HOME` is mounted `noexec`, deployment fails closed (or uses an owner-only `0700` `$XDG_RUNTIME_DIR` fallback when permitted).
