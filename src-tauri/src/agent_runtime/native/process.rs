use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use libssh2_sys::LIBSSH2_ERROR_EAGAIN;
use serde::{Deserialize, Serialize};
use ssh2::ErrorCode;
use uuid::Uuid;

use crate::agent_runtime::{AgentExecutionChannelNative, ProcessSignalNative};
use crate::execution::{
    known_connection_secret_values, open_ssh_execution_session, redact_known_secrets,
};
use crate::models::RemoteConnectionRequest;

const PROCESS_POLL_INTERVAL: Duration = Duration::from_millis(20);
const STDOUT_CAPTURE_BYTES: usize = 768 * 1024;
const STDERR_CAPTURE_BYTES: usize = 256 * 1024;
const MAX_TRACKED_PROCESSES: usize = 256;
const REMOTE_READS_PER_POLL: usize = 8;
const STDIN_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg(unix)]
type LocalChildStdin = tokio::net::unix::pipe::Sender;
#[cfg(windows)]
type LocalChildStdin = tokio::process::ChildStdin;

fn asynchronous_stdin(stdin: std::process::ChildStdin) -> std::io::Result<LocalChildStdin> {
    #[cfg(unix)]
    {
        // Only pipe readiness is needed; do not introduce a process reaper or
        // change global process-signal handling for the native shell runtime.
        LocalChildStdin::from_owned_fd(stdin.into())
    }
    #[cfg(windows)]
    {
        LocalChildStdin::from_std(stdin)
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProcessLifecycleNative {
    #[serde(alias = "Running")]
    Running,
    #[serde(alias = "Exited")]
    Exited,
    #[serde(alias = "Cancelled")]
    Cancelled,
    #[serde(alias = "TimedOut")]
    TimedOut,
    #[serde(alias = "Failed")]
    Failed,
}

impl ProcessLifecycleNative {
    pub(crate) fn is_terminal(self) -> bool {
        self != Self::Running
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RemoteProcessReceiptNative {
    pub(crate) pid_file: String,
    pub(crate) exit_file: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RemoteReceiptOptions {
    pub(crate) detach_hup: bool,
}

pub(crate) fn remote_exit_file_for_pid_file(pid_file: &str) -> String {
    if let Some(prefix) = pid_file.strip_suffix(".pid") {
        format!("{prefix}.exit")
    } else {
        format!("{pid_file}.exit")
    }
}

pub(crate) fn wrap_posix_remote_receipt_command(
    command: &str,
    pid_file: &str,
    exit_file: &str,
    detach_hup: bool,
) -> String {
    let hup = if detach_hup { "trap '' HUP\n" } else { "" };
    format!(
        "printf '%s\\n' \"$$\" > '{pid_file}' 2>/dev/null || true\n{hup}(\n{command}\n)\nrc=$?\nprintf '%s\\n' \"$rc\" > '{exit_file}' 2>/dev/null || true\nexit \"$rc\""
    )
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProcessSnapshotNative {
    pub(crate) process_handle: String,
    pub(crate) target_id: String,
    pub(crate) owner_target_id: String,
    pub(crate) task_id: String,
    pub(crate) request_id: String,
    pub(crate) channel: AgentExecutionChannelNative,
    pub(crate) state: ProcessLifecycleNative,
    pub(crate) exit_code: Option<i32>,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    pub(crate) stdout_bytes_read: u64,
    pub(crate) stderr_bytes_read: u64,
    pub(crate) stdout_truncated: bool,
    pub(crate) stderr_truncated: bool,
    pub(crate) termination_confirmed: bool,
    pub(crate) started_at_unix_ms: u64,
    pub(crate) completed_at_unix_ms: Option<u64>,
    pub(crate) error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) remote_receipt: Option<RemoteProcessReceiptNative>,
}

#[derive(Debug)]
struct CaptureBufferNative {
    limit: usize,
    head_limit: usize,
    tail_limit: usize,
    head: Vec<u8>,
    tail: Vec<u8>,
    bytes_read: u64,
}

impl CaptureBufferNative {
    fn new(limit: usize) -> Self {
        let head_limit = limit.saturating_mul(3) / 4;
        Self {
            limit,
            head_limit,
            tail_limit: limit - head_limit,
            head: Vec::with_capacity(head_limit),
            tail: Vec::with_capacity(limit - head_limit),
            bytes_read: 0,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        self.bytes_read = self.bytes_read.saturating_add(bytes.len() as u64);
        let head_count = (self.head_limit - self.head.len()).min(bytes.len());
        self.head.extend_from_slice(&bytes[..head_count]);
        let tail_bytes = &bytes[head_count..];
        if self.tail_limit == 0 || tail_bytes.is_empty() {
            return;
        }
        if tail_bytes.len() >= self.tail_limit {
            self.tail.clear();
            self.tail
                .extend_from_slice(&tail_bytes[tail_bytes.len() - self.tail_limit..]);
            return;
        }
        let excess = self
            .tail
            .len()
            .saturating_add(tail_bytes.len())
            .saturating_sub(self.tail_limit);
        if excess > 0 {
            self.tail.drain(..excess);
        }
        self.tail.extend_from_slice(tail_bytes);
    }

    fn text(&self, secrets: &[String]) -> String {
        let mut bytes = self.head.clone();
        bytes.extend_from_slice(&self.tail);
        redact_known_secrets(&String::from_utf8_lossy(&bytes), secrets)
    }

    fn json_text(&self, secrets: &[String]) -> String {
        if self.truncated() {
            return String::new();
        }
        let mut bytes = self.head.clone();
        bytes.extend_from_slice(&self.tail);
        // Incomplete/invalid JSON never falls back to unsanitized text. The
        // diagnostic caller reports invalid output once the process completes.
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            return String::new();
        };
        let value = crate::execution::redact_known_json_values(&value, secrets);
        serde_json::to_string(&crate::redaction::redact_json_value(&value)).unwrap_or_default()
    }

    fn tail_bytes(&self, max_bytes: usize) -> Vec<u8> {
        let total = self.head.len().saturating_add(self.tail.len());
        if total <= max_bytes {
            let mut bytes = Vec::with_capacity(total);
            bytes.extend_from_slice(&self.head);
            bytes.extend_from_slice(&self.tail);
            return bytes;
        }
        if self.tail.len() >= max_bytes {
            return self.tail[self.tail.len() - max_bytes..].to_vec();
        }
        let from_head = max_bytes - self.tail.len();
        let mut bytes = Vec::with_capacity(max_bytes);
        bytes.extend_from_slice(&self.head[self.head.len() - from_head..]);
        bytes.extend_from_slice(&self.tail);
        bytes
    }

    fn truncated(&self) -> bool {
        self.bytes_read > self.limit as u64
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ProcessMetadataNative {
    pub(crate) target_id: String,
    pub(crate) owner_target_id: String,
    pub(crate) task_id: String,
    pub(crate) request_id: String,
    pub(crate) state: ProcessLifecycleNative,
    pub(crate) exit_code: Option<i32>,
    pub(crate) termination_confirmed: bool,
}

#[derive(Debug)]
struct ProcessStateNative {
    lifecycle: ProcessLifecycleNative,
    exit_code: Option<i32>,
    stdout: CaptureBufferNative,
    stderr: CaptureBufferNative,
    termination_confirmed: bool,
    completed_at_unix_ms: Option<u64>,
    error: Option<String>,
    remote_receipt: Option<RemoteProcessReceiptNative>,
}

enum ProcessControlNative {
    Write {
        input: String,
        close: bool,
        response: mpsc::SyncSender<Result<usize, String>>,
        deadline: Instant,
    },
    Kill {
        signal: ProcessSignalNative,
    },
}

enum ProcessOutputNative {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    StdoutClosed,
    StderrClosed,
}

pub(crate) struct ManagedProcessNative {
    process_handle: String,
    target_id: String,
    owner_target_id: String,
    task_id: String,
    request_id: String,
    channel: AgentExecutionChannelNative,
    started_at_unix_ms: u64,
    secrets: Vec<String>,
    json_stdout: bool,
    io_cancellation: Option<tokio_util::sync::CancellationToken>,
    state: Mutex<ProcessStateNative>,
    changed: Condvar,
    controls: mpsc::Sender<ProcessControlNative>,
}

impl ManagedProcessNative {
    fn new(
        task_id: String,
        request_id: String,
        owner_target_id: String,
        channel: AgentExecutionChannelNative,
        secrets: Vec<String>,
        controls: mpsc::Sender<ProcessControlNative>,
    ) -> Arc<Self> {
        let process_handle = format!("proc-{}", Uuid::new_v4().simple());
        let target_id = format!("process-{process_handle}");
        Arc::new(Self {
            process_handle,
            target_id,
            owner_target_id,
            task_id,
            request_id,
            channel,
            started_at_unix_ms: current_unix_ms(),
            secrets,
            json_stdout: false,
            io_cancellation: None,
            state: Mutex::new(ProcessStateNative {
                lifecycle: ProcessLifecycleNative::Running,
                exit_code: None,
                stdout: CaptureBufferNative::new(STDOUT_CAPTURE_BYTES),
                stderr: CaptureBufferNative::new(STDERR_CAPTURE_BYTES),
                termination_confirmed: false,
                completed_at_unix_ms: None,
                error: None,
                remote_receipt: None,
            }),
            changed: Condvar::new(),
            controls,
        })
    }

    fn push_output(&self, output: ProcessOutputNative) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if state.lifecycle.is_terminal() {
            return;
        }
        match output {
            ProcessOutputNative::Stdout(bytes) => state.stdout.push(&bytes),
            ProcessOutputNative::Stderr(bytes) => state.stderr.push(&bytes),
            ProcessOutputNative::StdoutClosed | ProcessOutputNative::StderrClosed => {}
        }
        self.changed.notify_all();
    }

    fn finish(
        &self,
        lifecycle: ProcessLifecycleNative,
        exit_code: Option<i32>,
        termination_confirmed: bool,
        error: Option<String>,
    ) {
        self.finish_with_remote_receipt(lifecycle, exit_code, termination_confirmed, error, None);
    }

    fn finish_with_remote_receipt(
        &self,
        lifecycle: ProcessLifecycleNative,
        exit_code: Option<i32>,
        termination_confirmed: bool,
        error: Option<String>,
        remote_receipt: Option<RemoteProcessReceiptNative>,
    ) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if state.lifecycle.is_terminal() {
            return;
        }
        state.lifecycle = lifecycle;
        state.exit_code = exit_code;
        state.termination_confirmed = termination_confirmed;
        state.completed_at_unix_ms = Some(current_unix_ms());
        state.error = error.map(|value| redact_known_secrets(&value, &self.secrets));
        state.remote_receipt = remote_receipt;
        self.changed.notify_all();
    }

    pub(crate) fn lifecycle(&self) -> Result<ProcessLifecycleNative, String> {
        Ok(self
            .state
            .lock()
            .map_err(|_| "Process state is unavailable".to_string())?
            .lifecycle)
    }

    pub(crate) fn metadata(&self) -> Result<ProcessMetadataNative, String> {
        let state = self
            .state
            .lock()
            .map_err(|_| "Process state is unavailable".to_string())?;
        Ok(ProcessMetadataNative {
            target_id: self.target_id.clone(),
            owner_target_id: self.owner_target_id.clone(),
            task_id: self.task_id.clone(),
            request_id: self.request_id.clone(),
            state: state.lifecycle,
            exit_code: state.exit_code,
            termination_confirmed: state.termination_confirmed,
        })
    }

    pub(crate) fn snapshot(&self) -> Result<ProcessSnapshotNative, String> {
        let state = self
            .state
            .lock()
            .map_err(|_| "Process state is unavailable".to_string())?;
        Ok(ProcessSnapshotNative {
            process_handle: self.process_handle.clone(),
            target_id: self.target_id.clone(),
            owner_target_id: self.owner_target_id.clone(),
            task_id: self.task_id.clone(),
            request_id: self.request_id.clone(),
            channel: self.channel,
            state: state.lifecycle,
            exit_code: state.exit_code,
            stdout: self.stdout_text(&state),
            stderr: state.stderr.text(&self.secrets),
            stdout_bytes_read: state.stdout.bytes_read,
            stderr_bytes_read: state.stderr.bytes_read,
            stdout_truncated: state.stdout.truncated(),
            stderr_truncated: state.stderr.truncated(),
            termination_confirmed: state.termination_confirmed,
            started_at_unix_ms: self.started_at_unix_ms,
            completed_at_unix_ms: state.completed_at_unix_ms,
            error: state.error.clone(),
            remote_receipt: state.remote_receipt.clone(),
        })
    }

    pub(crate) fn wait(&self, timeout: Duration) -> Result<ProcessSnapshotNative, String> {
        let state = self
            .state
            .lock()
            .map_err(|_| "Process state is unavailable".to_string())?;
        let (state, _) = self
            .changed
            .wait_timeout_while(state, timeout, |state| !state.lifecycle.is_terminal())
            .map_err(|_| "Process state is unavailable".to_string())?;
        Ok(self.snapshot_from_state(&state))
    }

    pub(crate) fn wait_with_progress<F>(
        &self,
        timeout: Duration,
        poll_interval: Duration,
        mut on_progress: F,
    ) -> Result<ProcessSnapshotNative, String>
    where
        F: FnMut(&str, &str, u64, bool),
    {
        let deadline = Instant::now() + timeout;
        let throttle = poll_interval.max(Duration::from_millis(20));
        let mut last_bytes: (u64, u64) = (0, 0);
        let mut last_sample_at: Option<Instant> = None;
        loop {
            let progress_sample = {
                let state = self
                    .state
                    .lock()
                    .map_err(|_| "Process state is unavailable".to_string())?;
                let now = Instant::now();
                if state.lifecycle.is_terminal() || now >= deadline {
                    return Ok(self.snapshot_from_state(&state));
                }
                let remaining = deadline.saturating_duration_since(now);
                let cooldown = last_sample_at
                    .map(|at| throttle.saturating_sub(now.saturating_duration_since(at)))
                    .unwrap_or(Duration::ZERO);
                let (state, _) = if !cooldown.is_zero() {
                    // During the throttle window, sleep until the cooldown elapses or the process finishes.
                    self.changed
                        .wait_timeout_while(state, remaining.min(cooldown), |state| {
                            !state.lifecycle.is_terminal()
                        })
                        .map_err(|_| "Process state is unavailable".to_string())?
                } else {
                    self.changed
                        .wait_timeout_while(state, remaining, |state| {
                            !state.lifecycle.is_terminal()
                                && (state.stdout.bytes_read, state.stderr.bytes_read) == last_bytes
                        })
                        .map_err(|_| "Process state is unavailable".to_string())?
                };
                if state.lifecycle.is_terminal() || Instant::now() >= deadline {
                    return Ok(self.snapshot_from_state(&state));
                }
                const PROGRESS_TAIL_SLICE_BYTES: usize = 32 * 1024;
                let current_bytes = (state.stdout.bytes_read, state.stderr.bytes_read);
                if current_bytes != last_bytes {
                    last_bytes = current_bytes;
                    last_sample_at = Some(Instant::now());
                    // Copy only a bounded tail slice while holding the mutex,
                    // then run UTF-8 conversion and secret redaction outside the lock.
                    let stdout_raw = if self.json_stdout {
                        Vec::new()
                    } else {
                        state.stdout.tail_bytes(PROGRESS_TAIL_SLICE_BYTES)
                    };
                    let stderr_raw = state.stderr.tail_bytes(PROGRESS_TAIL_SLICE_BYTES);
                    let json_stdout_text = self.json_stdout.then(|| self.stdout_text(&state));
                    Some((
                        stdout_raw,
                        stderr_raw,
                        json_stdout_text,
                        current_bytes.0.saturating_add(current_bytes.1),
                        state.stdout.truncated() || state.stderr.truncated(),
                    ))
                } else {
                    None
                }
            };
            if let Some((stdout_raw, stderr_raw, json_stdout_text, total_bytes, truncated)) =
                progress_sample
            {
                let stdout = json_stdout_text.unwrap_or_else(|| {
                    redact_known_secrets(&String::from_utf8_lossy(&stdout_raw), &self.secrets)
                });
                let stderr =
                    redact_known_secrets(&String::from_utf8_lossy(&stderr_raw), &self.secrets);
                on_progress(&stdout, &stderr, total_bytes, truncated);
            }
        }
    }

    fn snapshot_from_state(&self, state: &ProcessStateNative) -> ProcessSnapshotNative {
        ProcessSnapshotNative {
            process_handle: self.process_handle.clone(),
            target_id: self.target_id.clone(),
            owner_target_id: self.owner_target_id.clone(),
            task_id: self.task_id.clone(),
            request_id: self.request_id.clone(),
            channel: self.channel,
            state: state.lifecycle,
            exit_code: state.exit_code,
            stdout: self.stdout_text(state),
            stderr: state.stderr.text(&self.secrets),
            stdout_bytes_read: state.stdout.bytes_read,
            stderr_bytes_read: state.stderr.bytes_read,
            stdout_truncated: state.stdout.truncated(),
            stderr_truncated: state.stderr.truncated(),
            termination_confirmed: state.termination_confirmed,
            started_at_unix_ms: self.started_at_unix_ms,
            completed_at_unix_ms: state.completed_at_unix_ms,
            error: state.error.clone(),
            remote_receipt: state.remote_receipt.clone(),
        }
    }

    fn stdout_text(&self, state: &ProcessStateNative) -> String {
        if self.json_stdout {
            state.stdout.json_text(&self.secrets)
        } else {
            state.stdout.text(&self.secrets)
        }
    }

    pub(crate) fn write_stdin(&self, input: String, close: bool) -> Result<usize, String> {
        if self.lifecycle()?.is_terminal() {
            return Err("Process is no longer running".into());
        }
        let (sender, receiver) = mpsc::sync_channel(1);
        self.controls
            .send(ProcessControlNative::Write {
                input,
                close,
                response: sender,
                deadline: Instant::now() + STDIN_WRITE_TIMEOUT,
            })
            .map_err(|_| "Process input channel is unavailable".to_string())?;
        receiver
            .recv_timeout(STDIN_WRITE_TIMEOUT + Duration::from_secs(3))
            .map_err(|_| "Process input acknowledgement timed out".to_string())?
    }

    pub(crate) fn kill(
        &self,
        signal: ProcessSignalNative,
        timeout: Duration,
    ) -> Result<ProcessSnapshotNative, String> {
        if self.lifecycle()?.is_terminal() {
            return self.snapshot();
        }
        self.controls
            .send(ProcessControlNative::Kill { signal })
            .map_err(|_| "Process control channel is unavailable".to_string())?;
        if let Some(cancellation) = &self.io_cancellation {
            cancellation.cancel();
        }
        self.wait(timeout)
    }
}

#[derive(Clone, Default)]
pub(crate) struct ProcessRegistryNative {
    processes: Arc<Mutex<HashMap<String, Arc<ManagedProcessNative>>>>,
}

const TERMINAL_PROCESS_RETENTION_MS: u64 = 5 * 60 * 1_000;

impl ProcessRegistryNative {
    fn reap_terminal_locked(
        processes: &mut HashMap<String, Arc<ManagedProcessNative>>,
        make_room: bool,
    ) {
        let now = current_unix_ms();
        processes.retain(|_, process| {
            let Ok(state) = process.state.lock() else {
                return true;
            };
            if !state.lifecycle.is_terminal() {
                return true;
            }
            state.completed_at_unix_ms.is_none_or(|completed| {
                now.saturating_sub(completed) < TERMINAL_PROCESS_RETENTION_MS
            })
        });
        if !make_room || processes.len() < MAX_TRACKED_PROCESSES {
            return;
        }
        let mut terminal_entries = processes
            .iter()
            .filter_map(|(handle, process)| {
                let state = process.state.lock().ok()?;
                state
                    .lifecycle
                    .is_terminal()
                    .then_some((state.completed_at_unix_ms.unwrap_or(0), handle.clone()))
            })
            .collect::<Vec<_>>();
        terminal_entries.sort_by_key(|(completed, _)| *completed);
        for (_, handle) in terminal_entries {
            if processes.len() < MAX_TRACKED_PROCESSES {
                break;
            }
            processes.remove(&handle);
        }
    }

    pub(crate) fn ensure_capacity(&self) -> Result<(), String> {
        let mut processes = self
            .processes
            .lock()
            .map_err(|_| "Process registry is unavailable".to_string())?;
        Self::reap_terminal_locked(&mut processes, true);
        if processes.len() >= MAX_TRACKED_PROCESSES {
            return Err("Native process registry reached its bounded capacity".into());
        }
        Ok(())
    }

    pub(crate) fn insert(&self, process: Arc<ManagedProcessNative>) -> Result<(), String> {
        let mut processes = self
            .processes
            .lock()
            .map_err(|_| "Process registry is unavailable".to_string())?;
        Self::reap_terminal_locked(&mut processes, true);
        if processes.len() >= MAX_TRACKED_PROCESSES {
            return Err("Native process registry reached its bounded capacity".into());
        }
        if processes
            .insert(process.process_handle.clone(), process)
            .is_some()
        {
            return Err("Duplicate process handle".into());
        }
        Ok(())
    }

    pub(crate) fn get(&self, handle: &str) -> Result<Arc<ManagedProcessNative>, String> {
        self.processes
            .lock()
            .map_err(|_| "Process registry is unavailable".to_string())?
            .get(handle)
            .cloned()
            .ok_or_else(|| "Process handle was not found".to_string())
    }

    pub(crate) fn running_count(&self) -> Result<usize, String> {
        let processes = self
            .processes
            .lock()
            .map_err(|_| "Process registry is unavailable".to_string())?;
        let mut running = 0;
        for process in processes.values() {
            if process.lifecycle()? == ProcessLifecycleNative::Running {
                running += 1;
            }
        }
        Ok(running)
    }

    pub(crate) fn remove_terminal(
        &self,
        process_handle: &str,
        state: ProcessLifecycleNative,
    ) -> Result<(), String> {
        if state.is_terminal() {
            self.processes
                .lock()
                .map_err(|_| "Process registry is unavailable".to_string())?
                .remove(process_handle);
        }
        Ok(())
    }

    pub(crate) fn cancel_task(&self, task_id: &str) -> Result<(), String> {
        let processes = self
            .processes
            .lock()
            .map_err(|_| "Process registry is unavailable".to_string())?
            .values()
            .filter(|process| process.task_id == task_id)
            .cloned()
            .collect::<Vec<_>>();
        let mut errors = Vec::new();
        for process in processes {
            match process.kill(ProcessSignalNative::Kill, Duration::from_secs(3)) {
                Ok(snapshot) if snapshot.state.is_terminal() => {
                    self.remove_terminal(&process.process_handle, snapshot.state)?;
                }
                Ok(_) => errors.push(format!(
                    "Process {} is still running after cancellation; its handle was retained",
                    process.process_handle
                )),
                Err(error) => errors.push(error),
            }
        }
        if !errors.is_empty() {
            return Err(errors.join("; "));
        }
        Ok(())
    }

    pub(crate) fn task_processes(
        &self,
        task_id: &str,
    ) -> Result<Vec<Arc<ManagedProcessNative>>, String> {
        Ok(self
            .processes
            .lock()
            .map_err(|_| "Process registry is unavailable")?
            .values()
            .filter(|process| process.task_id == task_id)
            .cloned()
            .collect())
    }

    pub(crate) fn owner_task_ids(&self) -> Result<Vec<String>, String> {
        let processes = self
            .processes
            .lock()
            .map_err(|_| "Process registry is unavailable".to_string())?;
        let mut task_ids = processes
            .values()
            .map(|process| process.task_id.clone())
            .collect::<Vec<_>>();
        task_ids.sort();
        task_ids.dedup();
        Ok(task_ids)
    }
}

pub(crate) fn spawn_local_process_native(
    task_id: String,
    request_id: String,
    owner_target_id: String,
    command: &str,
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<Arc<ManagedProcessNative>, String> {
    spawn_local_process_with_scope_native(
        task_id,
        request_id,
        owner_target_id,
        command,
        cwd,
        timeout,
        LocalFilesystemScopeNative::Unrestricted,
    )
}

// The scoped launcher currently serves the sandbox contract tests only.
#[cfg(test)]
fn spawn_workspace_scoped_local_process_native(
    task_id: String,
    request_id: String,
    owner_target_id: String,
    command: &str,
    workspace_root: &Path,
    timeout: Duration,
) -> Result<Arc<ManagedProcessNative>, String> {
    spawn_local_process_with_scope_native(
        task_id,
        request_id,
        owner_target_id,
        command,
        Some(workspace_root),
        timeout,
        LocalFilesystemScopeNative::WorkspaceOnly,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocalFilesystemScopeNative {
    Unrestricted,
    #[cfg(test)]
    WorkspaceOnly,
}

fn spawn_local_process_with_scope_native(
    task_id: String,
    request_id: String,
    owner_target_id: String,
    command: &str,
    cwd: Option<&Path>,
    timeout: Duration,
    filesystem_scope: LocalFilesystemScopeNative,
) -> Result<Arc<ManagedProcessNative>, String> {
    let (mut child, sandbox_temp): (Command, Option<tempfile::TempDir>) = match filesystem_scope {
        LocalFilesystemScopeNative::Unrestricted => (local_shell_command(command), None),
        #[cfg(test)]
        LocalFilesystemScopeNative::WorkspaceOnly => {
            let root = cwd.ok_or_else(|| {
                "Operator execution requires a frozen local workspace root".to_string()
            })?;
            let (command, temp) = workspace_scoped_local_shell_command(command, root)?;
            (command, Some(temp))
        }
    };
    if let Some(cwd) = cwd {
        child.current_dir(cwd);
    }
    child.stdin(Stdio::piped());
    spawn_local_child_native(
        task_id,
        request_id,
        owner_target_id,
        child,
        sandbox_temp,
        timeout,
    )
}

/// Application-owned collectors use argv directly and never source a login shell.
pub(super) fn spawn_fixed_local_process_native(
    task_id: String,
    request_id: String,
    owner_target_id: String,
    mut command: Command,
    timeout: Duration,
) -> Result<Arc<ManagedProcessNative>, String> {
    command.stdin(Stdio::null());
    spawn_local_child_native(task_id, request_id, owner_target_id, command, None, timeout)
}

pub(crate) fn spawn_reviewed_local_process_native(
    task_id: String,
    request_id: String,
    owner_target_id: String,
    plan: &super::ReviewedReadCommand,
    timeout: Duration,
) -> Result<Arc<ManagedProcessNative>, String> {
    // No shell, caller PATH, startup scripts or fallback to unrestricted execution.
    let child = plan.command()?;
    spawn_local_child_native(task_id, request_id, owner_target_id, child, None, timeout)
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn spawn_sandbox_acceptance_process(
    request: &crate::agent_runtime::AgentRequestNative,
    target_id: &str,
    command: &str,
    workspace: &Path,
    launcher: &Path,
    node: &Path,
    timeout: Duration,
) -> Result<Arc<ManagedProcessNative>, String> {
    let temporary = sandbox_temp_native()?;
    let shell = local_shell_command(command);
    let mut child = Command::new(launcher);
    child
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", workspace)
        .env("TMPDIR", temporary.path())
        .env("SHELLSPAN_ACCEPTANCE_NODE", node)
        .current_dir(workspace)
        .stdin(Stdio::piped())
        .arg("--seccomp-network")
        .arg("--read-file")
        .arg(node)
        .arg(workspace)
        .arg(temporary.path())
        .arg("--")
        .arg(shell.get_program())
        .args(shell.get_args());
    spawn_local_child_native(
        request.task_id.clone(),
        request.request_id.clone(),
        target_id.into(),
        child,
        Some(temporary),
        timeout,
    )
}

fn spawn_local_child_native(
    task_id: String,
    request_id: String,
    owner_target_id: String,
    mut child: Command,
    sandbox_temp: Option<tempfile::TempDir>,
    timeout: Duration,
) -> Result<Arc<ManagedProcessNative>, String> {
    let child = spawn_local_child_command(&mut child)?;
    manage_local_child_native(
        task_id,
        request_id,
        owner_target_id,
        child,
        sandbox_temp,
        timeout,
        false,
    )
}

#[cfg(windows)]
pub(super) fn run_windows_sandbox_process(
    registry: &ProcessRegistryNative,
    request: &crate::agent_runtime::AgentRequestNative,
    target_id: &str,
    mut child: super::windows_sandbox::Suspended,
    timeout: Duration,
    cancellation: tokio_util::sync::CancellationToken,
    start: impl FnOnce(&super::windows_sandbox::Suspended) -> Result<(), String>,
) -> Result<Arc<ManagedProcessNative>, String> {
    let (control_tx, control_rx) = mpsc::channel();
    let process = ManagedProcessNative::new(
        request.task_id.clone(),
        request.request_id.clone(),
        target_id.into(),
        AgentExecutionChannelNative::Direct,
        Vec::new(),
        control_tx,
    );
    registry.insert(Arc::clone(&process))?;
    if let Err(error) = start(&child) {
        // The suspended process never ran. Dropping the job terminates it.
        process.finish(
            ProcessLifecycleNative::Failed,
            None,
            false,
            Some(error.clone()),
        );
        registry.remove_terminal(&process.process_handle, ProcessLifecycleNative::Failed)?;
        return Err(error);
    }
    let worker = Arc::clone(&process);
    let (stdout, stderr) = child.take_output();
    thread::spawn(move || {
        let (output_tx, output_rx) = mpsc::sync_channel(32);
        spawn_reader(stdout, output_tx.clone(), true);
        spawn_reader(stderr, output_tx, false);
        let deadline = Instant::now() + timeout;
        let outcome = (|| -> std::io::Result<_> {
            loop {
                let mut cancelled = cancellation.is_cancelled();
                while let Ok(control) = control_rx.try_recv() {
                    match control {
                        ProcessControlNative::Kill { .. } => cancelled = true,
                        ProcessControlNative::Write { response, .. } => {
                            let _ = response.send(Err("Sandbox foreground stdin is closed".into()));
                        }
                    }
                }
                for output in output_rx.try_iter().take(32) {
                    worker.push_output(output);
                }
                let exit_code = child.exit_code()?;
                let state = if cancelled {
                    ProcessLifecycleNative::Cancelled
                } else if let Some(code) = exit_code {
                    if child.empty()? {
                        return Ok((ProcessLifecycleNative::Exited, Some(code)));
                    }
                    ProcessLifecycleNative::Exited
                } else if Instant::now() >= deadline {
                    ProcessLifecycleNative::TimedOut
                } else {
                    thread::sleep(PROCESS_POLL_INTERVAL);
                    continue;
                };
                child.terminate()?;
                child.wait_empty()?;
                return Ok((state, exit_code));
            }
        })();
        drain_process_output(&worker, &output_rx);
        match outcome {
            Ok((state, code)) => worker.finish(state, code, true, None),
            Err(error) => worker.finish(
                ProcessLifecycleNative::Failed,
                None,
                false,
                Some(error.to_string()),
            ),
        }
    });
    Ok(process)
}

#[cfg(windows)]
pub(super) fn configure_background_windows_command(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
}

#[cfg(all(test, windows))]
pub(super) fn assert_current_process_has_no_console_window(parent_pid: u32) {
    unsafe extern "system" {
        fn GetConsoleWindow() -> *mut std::ffi::c_void;
        fn GetConsoleProcessList(lpdw_process_list: *mut u32, dw_process_count: u32) -> u32;
    }

    // SAFETY: GetConsoleWindow takes no arguments and returns either NULL or an HWND.
    let hwnd = unsafe { GetConsoleWindow() };
    assert!(
        hwnd.is_null(),
        "background Windows child must not attach to or allocate a visible console window (hwnd={hwnd:?})"
    );

    let mut pids = [0_u32; 64];
    // SAFETY: `pids` is a valid writable buffer of `pids.len()` u32 elements.
    let count = unsafe { GetConsoleProcessList(pids.as_mut_ptr(), pids.len() as u32) };
    let attached_count = (count as usize).min(pids.len());
    let attached = &pids[..attached_count];
    assert!(
        !attached.contains(&parent_pid),
        "background Windows child inherited the parent console (parent_pid={parent_pid}, attached={attached:?})"
    );
}

fn spawn_local_child_command(child: &mut Command) -> Result<Child, String> {
    child.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        child.process_group(0);
    }
    #[cfg(windows)]
    configure_background_windows_command(child);
    child
        .spawn()
        .map_err(|error| format!("Failed to start local direct command: {error}"))
}

fn manage_local_child_native(
    task_id: String,
    request_id: String,
    owner_target_id: String,
    mut child: Child,
    sandbox_temp: Option<tempfile::TempDir>,
    timeout: Duration,
    wait_for_group: bool,
) -> Result<Arc<ManagedProcessNative>, String> {
    let containment = LocalProcessContainmentNative::attach(&mut child)?;
    let stdin = child.stdin.take();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Local command stdout was not captured".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Local command stderr was not captured".to_string())?;
    let (control_tx, control_rx) = mpsc::channel();
    let process = ManagedProcessNative::new(
        task_id,
        request_id,
        owner_target_id,
        AgentExecutionChannelNative::Direct,
        Vec::new(),
        control_tx,
    );
    let worker = Arc::clone(&process);
    let (ready, readiness) = mpsc::sync_channel(1);
    thread::spawn(move || {
        // Keep the per-process writable temporary root alive until the complete
        // subprocess tree has reached a terminal state.
        let _sandbox_temp = sandbox_temp;
        // Construct and drop this runtime on its own worker, including failures.
        // A caller may itself run inside an async runtime.
        let input_runtime = (|| {
            let io = tokio::runtime::Builder::new_current_thread()
                .enable_io()
                .enable_time()
                .build()
                .map_err(|error| format!("Failed to initialize process input runtime: {error}"))?;
            let stdin = {
                let _entered = io.enter();
                stdin
                    .map(asynchronous_stdin)
                    .transpose()
                    .map_err(|error| format!("Failed to initialize process input pipe: {error}"))?
            };
            Ok::<_, String>((io, stdin))
        })();
        let (io, stdin) = match input_runtime {
            Ok(input) => input,
            Err(error) => {
                let requested = containment.terminate(&mut child, ProcessSignalNative::Kill);
                let observed = child.wait().is_ok();
                worker.finish(
                    ProcessLifecycleNative::Failed,
                    None,
                    requested && observed,
                    Some(error.clone()),
                );
                let _ = ready.send(Err(error));
                return;
            }
        };
        let _ = ready.send(Ok(()));
        run_local_worker(
            worker,
            child,
            stdin,
            stdout,
            stderr,
            control_rx,
            timeout,
            containment,
            io,
            wait_for_group,
        )
    });
    readiness
        .recv()
        .map_err(|_| "Process input worker exited before initialization".to_string())??;
    Ok(process)
}

#[cfg(target_os = "macos")]
#[allow(clippy::too_many_arguments)]
pub(super) fn prepare_mac_sandbox_process(
    request: &crate::agent_runtime::AgentRequestNative,
    target_id: &str,
    command: &str,
    reviewed_command: Option<&super::ReviewedReadCommand>,
    workspace: &Path,
    launcher: &Path,
    timeout: Duration,
    lease: &mut super::mac_sandbox_workspace::Lease,
    proxy: Option<&super::sandbox_proxy::SandboxProxy>,
) -> Result<
    (
        Arc<ManagedProcessNative>,
        std::fs::File,
        std::os::unix::net::UnixStream,
    ),
    String,
> {
    prepare_mac_sandbox_process_with_writable(
        request,
        target_id,
        command,
        reviewed_command,
        workspace,
        launcher,
        timeout,
        lease,
        false,
        true,
        proxy,
    )
}

#[cfg(all(
    feature = "native-input-acceptance",
    debug_assertions,
    target_os = "macos",
    target_arch = "aarch64"
))]
#[allow(clippy::too_many_arguments)]
pub(super) fn prepare_mac_sandbox_acceptance_process(
    request: &crate::agent_runtime::AgentRequestNative,
    target_id: &str,
    command: &str,
    reviewed_command: Option<&super::ReviewedReadCommand>,
    workspace: &Path,
    launcher: &Path,
    timeout: Duration,
    lease: &mut super::mac_sandbox_workspace::Lease,
) -> Result<
    (
        Arc<ManagedProcessNative>,
        std::fs::File,
        std::os::unix::net::UnixStream,
    ),
    String,
> {
    let simulate_missing_temp =
        super::mac_sandbox_automated() && command.starts_with("printf init > init-");
    prepare_mac_sandbox_process_with_writable(
        request,
        target_id,
        command,
        reviewed_command,
        workspace,
        launcher,
        timeout,
        lease,
        simulate_missing_temp,
        false,
        None,
    )
}

#[cfg(target_os = "macos")]
pub(crate) fn mac_sandbox_readonly_toolchains() -> (Vec<PathBuf>, String) {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let is_safe_dir = |path: &Path| {
        std::fs::symlink_metadata(path).is_ok_and(|meta| {
            meta.is_dir()
                && !meta.file_type().is_symlink()
                && (meta.permissions().mode() & 0o002 == 0)
        })
    };
    let owner = unsafe { libc::geteuid() };
    let is_owned_safe_dir = |path: &Path| {
        std::fs::symlink_metadata(path).is_ok_and(|meta| {
            meta.is_dir()
                && !meta.file_type().is_symlink()
                && meta.uid() == owner
                && (meta.permissions().mode() & 0o022 == 0)
        })
    };
    let mut read_paths = Vec::new();
    let mut path_entries: Vec<String> = Vec::new();
    // Place root-owned CommandLineTools ahead of /usr/bin so tools like git and
    // python3 bypass macOS xcrun shims (which fail under Seatbelt without /var/select).
    let clt_root = Path::new("/Library/Developer/CommandLineTools");
    let clt_bin = Path::new("/Library/Developer/CommandLineTools/usr/bin");
    if is_safe_dir(clt_root) {
        read_paths.push(clt_root.to_path_buf());
        if is_safe_dir(clt_bin) {
            path_entries.push("/Library/Developer/CommandLineTools/usr/bin".into());
        }
    }
    path_entries.push("/usr/bin".into());
    path_entries.push("/bin".into());
    // Only expose read-only toolchain subdirectories under Homebrew / /usr/local,
    // deliberately excluding `etc` and `var` which may hold local service configs or data.
    const TOOLCHAIN_SUBDIRS: &[&str] = &[
        "bin",
        "lib",
        "Cellar",
        "opt",
        "share",
        "include",
        "Frameworks",
    ];
    for (root, bin) in [
        ("/opt/homebrew", "/opt/homebrew/bin"),
        ("/usr/local", "/usr/local/bin"),
    ] {
        let root_path = Path::new(root);
        if is_safe_dir(root_path) {
            for subdir in TOOLCHAIN_SUBDIRS {
                let candidate = root_path.join(subdir);
                if is_safe_dir(&candidate) {
                    read_paths.push(candidate);
                }
            }
            if is_safe_dir(Path::new(bin)) {
                path_entries.push(bin.into());
            }
        }
    }
    let go_root = Path::new("/usr/local/go");
    let go_bin = Path::new("/usr/local/go/bin");
    if is_safe_dir(go_root) && is_safe_dir(go_bin) {
        read_paths.push(go_root.to_path_buf());
        path_entries.push("/usr/local/go/bin".into());
    }
    if let Some(home) = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
    {
        // Expose only narrow read-only binary/toolchain directories under $HOME,
        // never parent directories that may hold credentials (such as ~/.cargo/credentials.toml).
        let cargo_bin = home.join(".cargo/bin");
        if is_owned_safe_dir(&cargo_bin) {
            if let Some(bin_str) = cargo_bin.to_str() {
                read_paths.push(cargo_bin.clone());
                path_entries.push(bin_str.to_string());
                let rustup_toolchains = home.join(".rustup/toolchains");
                if is_owned_safe_dir(&rustup_toolchains) {
                    read_paths.push(rustup_toolchains);
                }
            }
        }
        let volta_bin = home.join(".volta/bin");
        if is_owned_safe_dir(&volta_bin) {
            if let Some(bin_str) = volta_bin.to_str() {
                read_paths.push(volta_bin.clone());
                path_entries.push(bin_str.to_string());
                let volta_tools = home.join(".volta/tools");
                if is_owned_safe_dir(&volta_tools) {
                    read_paths.push(volta_tools);
                }
            }
        }
        let local_bin = home.join(".local/bin");
        if is_owned_safe_dir(&local_bin) {
            if let Some(bin_str) = local_bin.to_str() {
                read_paths.push(local_bin.clone());
                path_entries.push(bin_str.to_string());
            }
        }
        // Common user-installed version managers and language toolchains (read-only).
        let pick_latest_semver_child = |parent: &Path| -> Option<PathBuf> {
            if !is_owned_safe_dir(parent) {
                return None;
            }
            let parse_ver = |name: &str| -> (u32, u32, u32) {
                let trimmed = name.strip_prefix('v').unwrap_or(name);
                let mut parts = trimmed.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
                (
                    parts.next().unwrap_or(0),
                    parts.next().unwrap_or(0),
                    parts.next().unwrap_or(0),
                )
            };
            std::fs::read_dir(parent)
                .ok()?
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| is_owned_safe_dir(path))
                .max_by(|a, b| {
                    let va = a.file_name().and_then(|s| s.to_str()).map(parse_ver);
                    let vb = b.file_name().and_then(|s| s.to_str()).map(parse_ver);
                    va.cmp(&vb).then_with(|| a.file_name().cmp(&b.file_name()))
                })
        };
        let nvm_nodes = home.join(".nvm/versions/node");
        if let Some(node_root) = pick_latest_semver_child(&nvm_nodes) {
            let node_bin = node_root.join("bin");
            if is_owned_safe_dir(&node_bin) {
                if let Some(bin_str) = node_bin.to_str() {
                    read_paths.push(node_root);
                    path_entries.push(bin_str.to_string());
                }
            }
        }
        for fnm_versions in [
            home.join("Library/Application Support/fnm/node-versions"),
            home.join(".local/share/fnm/node-versions"),
            home.join(".fnm/node-versions"),
        ] {
            if let Some(node_root) = pick_latest_semver_child(&fnm_versions) {
                let node_bin = node_root.join("installation/bin");
                if is_owned_safe_dir(&node_bin) {
                    if let Some(bin_str) = node_bin.to_str() {
                        read_paths.push(node_root);
                        path_entries.push(bin_str.to_string());
                        break;
                    }
                }
            }
        }
        for (shims, backing) in [
            (
                home.join(".local/share/mise/shims"),
                home.join(".local/share/mise/installs"),
            ),
            (home.join(".asdf/shims"), home.join(".asdf/installs")),
            (home.join(".pyenv/shims"), home.join(".pyenv/versions")),
        ] {
            if is_owned_safe_dir(&shims) {
                if let Some(bin_str) = shims.to_str() {
                    read_paths.push(shims.clone());
                    path_entries.push(bin_str.to_string());
                    if is_owned_safe_dir(&backing) {
                        read_paths.push(backing);
                    }
                }
            }
        }
        let pyenv_libexec = home.join(".pyenv/libexec");
        if is_owned_safe_dir(&pyenv_libexec) {
            read_paths.push(pyenv_libexec);
        }
        for extra_bin in [
            home.join("Library/pnpm"),
            home.join(".bun/bin"),
            home.join("go/bin"),
        ] {
            if is_owned_safe_dir(&extra_bin) {
                if let Some(bin_str) = extra_bin.to_str() {
                    read_paths.push(extra_bin.clone());
                    path_entries.push(bin_str.to_string());
                }
            }
        }
    }
    (read_paths, path_entries.join(":"))
}

#[cfg(target_os = "macos")]
#[allow(clippy::too_many_arguments)]
fn prepare_mac_sandbox_process_with_writable(
    request: &crate::agent_runtime::AgentRequestNative,
    target_id: &str,
    command: &str,
    reviewed_command: Option<&super::ReviewedReadCommand>,
    workspace: &Path,
    launcher: &Path,
    timeout: Duration,
    lease: &mut super::mac_sandbox_workspace::Lease,
    simulate_missing_temp: bool,
    include_toolchains: bool,
    proxy: Option<&super::sandbox_proxy::SandboxProxy>,
) -> Result<
    (
        Arc<ManagedProcessNative>,
        std::fs::File,
        std::os::unix::net::UnixStream,
    ),
    String,
> {
    use std::os::unix::net::UnixStream;
    use std::os::{fd::AsRawFd, unix::process::CommandExt};

    let temporary_root = workspace
        .parent()
        .ok_or("Expected a managed sandbox workspace")?
        .join("temporary");
    if !std::fs::symlink_metadata(&temporary_root)
        .map_err(|error| error.to_string())?
        .is_dir()
    {
        return Err("Expected a real sandbox temporary directory".into());
    }
    let temporary = tempfile::tempdir_in(&temporary_root).map_err(|error| error.to_string())?;
    let receipt = tempfile::tempfile().map_err(|error| error.to_string())?;
    let fd = receipt.as_raw_fd();
    let (gate_reader, gate_writer) = UnixStream::pair().map_err(|error| error.to_string())?;
    let gate_fd = gate_reader.as_raw_fd();
    let writable = if simulate_missing_temp {
        temporary.path().join("absent")
    } else {
        temporary.path().to_path_buf()
    };
    let (readonly_paths, sandbox_path_env) = if include_toolchains {
        mac_sandbox_readonly_toolchains()
    } else {
        (Vec::new(), "/usr/bin:/bin".to_string())
    };
    let launcher_command = |program: &std::ffi::OsStr, inherit_cwd: bool| {
        let mut child = Command::new(launcher);
        child
            .arg("--receipt-fd")
            .arg(fd.to_string())
            .arg("--gate-fd")
            .arg(gate_fd.to_string());
        if inherit_cwd {
            child.arg("--inherit-cwd");
        }
        for path in &readonly_paths {
            child.arg("--read-path").arg(path);
        }
        if let Some(proxy) = proxy {
            child.arg("--proxy-port").arg(proxy.port().to_string());
        }
        child.arg(workspace).arg(&writable).arg("--").arg(program);
        child
    };
    let mut child = if let Some(plan) = reviewed_command {
        plan.command_with(|program| launcher_command(std::ffi::OsStr::new(program), true))?
    } else {
        let shell = local_shell_command(command);
        let mut child = launcher_command(shell.get_program(), false);
        child
            .args(shell.get_args())
            .env_clear()
            .env("PATH", &sandbox_path_env)
            .env("HOME", workspace)
            .env("TMPDIR", temporary.path())
            .current_dir(workspace)
            .stdin(Stdio::piped());
        if let Some(proxy) = proxy {
            let proxy_url = proxy.proxy_url();
            child
                .env("HTTP_PROXY", &proxy_url)
                .env("HTTPS_PROXY", &proxy_url)
                .env("ALL_PROXY", &proxy_url)
                .env("http_proxy", &proxy_url)
                .env("https_proxy", &proxy_url)
                .env("all_proxy", &proxy_url)
                .env("NO_PROXY", "localhost,127.0.0.1")
                .env("no_proxy", "localhost,127.0.0.1");
        }
        child
    };
    // Pass the private descriptor to the launcher. The launcher marks it
    // close-on-exec before starting the sandboxed command.
    unsafe {
        child.pre_exec(move || {
            if libc::fcntl(fd, libc::F_SETFD, 0) < 0 || libc::fcntl(gate_fd, libc::F_SETFD, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = spawn_local_child_command(&mut child)?;
    drop(gate_reader);
    if let Err(error) = lease.record_group(child.id()) {
        drop(gate_writer);
        let _ = child.wait();
        return Err(error.to_string());
    }
    let process = manage_local_child_native(
        request.task_id.clone(),
        request.request_id.clone(),
        target_id.into(),
        child,
        Some(temporary),
        timeout,
        true,
    )?;
    Ok((process, receipt, gate_writer))
}

#[cfg(test)]
fn canonical_workspace_root_native(root: &Path) -> Result<PathBuf, String> {
    let metadata = std::fs::symlink_metadata(root)
        .map_err(|error| format!("Failed to inspect operator workspace root: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("Operator workspace root must be a real directory".into());
    }
    let canonical = std::fs::canonicalize(root)
        .map_err(|error| format!("Failed to canonicalize operator workspace root: {error}"))?;
    if canonical.parent().is_none() {
        return Err("Filesystem roots cannot be operator workspaces".into());
    }
    Ok(canonical)
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
fn sandbox_temp_native() -> Result<tempfile::TempDir, String> {
    tempfile::Builder::new()
        .prefix("shellspan-agent-")
        .tempdir()
        .map_err(|error| format!("Failed to create Agent sandbox temp directory: {error}"))
}

#[cfg(target_os = "macos")]
#[cfg(test)]
fn workspace_scoped_local_shell_command(
    command: &str,
    root: &Path,
) -> Result<(Command, tempfile::TempDir), String> {
    let root = canonical_workspace_root_native(root)?;
    let temp = sandbox_temp_native()?;
    let temp_root = std::fs::canonicalize(temp.path())
        .map_err(|error| format!("Failed to canonicalize Agent sandbox temp directory: {error}"))?;
    let root = seatbelt_string_native(&root)?;
    let temp_path = seatbelt_string_native(&temp_root)?;
    let profile = format!(
        "(version 1)\n(deny default)\n(import \"system.sb\")\n(deny network*)\n(deny file-write* (subpath \"/cores\"))\n(allow process*)\n(allow file-read*)\n(allow file-write* (subpath \"{root}\") (subpath \"{temp_path}\"))"
    );
    let mut process = Command::new("/usr/bin/sandbox-exec");
    process.args(["-p", &profile, "/bin/sh", "-lc", command]);
    process.env("TMPDIR", &temp_root);
    process.env("TMP", &temp_root);
    process.env("TEMP", &temp_root);
    Ok((process, temp))
}

#[cfg(target_os = "macos")]
#[cfg(test)]
fn seatbelt_string_native(path: &Path) -> Result<String, String> {
    let value = path
        .to_str()
        .ok_or_else(|| "Operator workspace path is not valid UTF-8".to_string())?;
    if value.chars().any(char::is_control) {
        return Err("Operator workspace path contains control characters".into());
    }
    Ok(value.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg(target_os = "linux")]
#[cfg(test)]
fn workspace_scoped_local_shell_command(
    command: &str,
    root: &Path,
) -> Result<(Command, tempfile::TempDir), String> {
    let root = canonical_workspace_root_native(root)?;
    let temp = sandbox_temp_native()?;
    let temp_root = std::fs::canonicalize(temp.path())
        .map_err(|error| format!("Failed to canonicalize Agent sandbox temp directory: {error}"))?;
    let mut process = Command::new("bwrap");
    process.args([
        "--die-with-parent",
        "--new-session",
        "--unshare-net",
        "--ro-bind",
        "/",
        "/",
        "--bind",
    ]);
    process.arg(&root).arg(&root);
    process.arg("--bind").arg(&temp_root).arg(&temp_root);
    process.arg("--chdir").arg(&root);
    process.args(["/bin/sh", "-lc", command]);
    process.env("TMPDIR", &temp_root);
    process.env("TMP", &temp_root);
    process.env("TEMP", &temp_root);
    Ok((process, temp))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
#[cfg(test)]
fn workspace_scoped_local_shell_command(
    _command: &str,
    _root: &Path,
) -> Result<(Command, tempfile::TempDir), String> {
    Err("Operator workspace sandbox is unavailable on this platform".into())
}

pub(crate) struct RemoteProcessStartNative {
    pub(crate) task_id: String,
    pub(crate) request_id: String,
    pub(crate) owner_target_id: String,
    pub(crate) command: String,
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) known_hosts_path: PathBuf,
    pub(crate) timeout: Duration,
}

#[cfg(test)]
pub(crate) fn spawn_remote_process_native(
    start: RemoteProcessStartNative,
    database: crate::db::Database,
    binding: crate::remote_sandbox::Binding,
) -> Result<Arc<ManagedProcessNative>, String> {
    spawn_remote_process_with_io(start, None, None, Some((database, binding)))
}

pub(crate) fn spawn_remote_process_with_receipt_native(
    start: RemoteProcessStartNative,
    receipt: Option<RemoteReceiptOptions>,
    database: crate::db::Database,
    binding: crate::remote_sandbox::Binding,
) -> Result<Arc<ManagedProcessNative>, String> {
    spawn_remote_process_with_io(start, receipt, None, Some((database, binding)))
}

struct DiagnosticProcessIo {
    cancellation: tokio_util::sync::CancellationToken,
    deadline: Instant,
    runtime: tokio::runtime::Handle,
    phase: Arc<Mutex<&'static str>>,
}

pub(super) fn spawn_remote_diagnostic_process_native(
    start: RemoteProcessStartNative,
    cancellation: &tokio_util::sync::CancellationToken,
    deadline: Instant,
    phase: Arc<Mutex<&'static str>>,
) -> Result<Arc<ManagedProcessNative>, String> {
    let io = DiagnosticProcessIo {
        cancellation: cancellation.child_token(),
        deadline,
        phase,
        runtime: tokio::runtime::Handle::try_current()
            .map_err(|_| "Remote diagnostics require the native async runtime")?,
    };
    spawn_remote_process_with_io(start, None, Some(io), None)
}

fn spawn_remote_process_with_io(
    start: RemoteProcessStartNative,
    receipt: Option<RemoteReceiptOptions>,
    io: Option<DiagnosticProcessIo>,
    dispatch: Option<(crate::db::Database, crate::remote_sandbox::Binding)>,
) -> Result<Arc<ManagedProcessNative>, String> {
    let secrets = known_connection_secret_values(&start.connection);
    let (control_tx, control_rx) = mpsc::channel();
    let mut process = ManagedProcessNative::new(
        start.task_id.clone(),
        start.request_id.clone(),
        start.owner_target_id.clone(),
        AgentExecutionChannelNative::Direct,
        secrets,
        control_tx,
    );
    if let Some(io) = &io {
        let process = Arc::get_mut(&mut process).expect("new unshared diagnostic process");
        process.json_stdout = true;
        process.io_cancellation = Some(io.cancellation.clone());
    }
    let worker = Arc::clone(&process);
    thread::spawn(move || {
        if let Some(io) = io {
            let _entered = io.runtime.enter();
            crate::connection::with_scoped_connection_io(
                io.cancellation.clone(),
                io.deadline,
                || run_remote_worker(worker, start, receipt, control_rx, Some(&io), dispatch),
            );
        } else {
            run_remote_worker(worker, start, receipt, control_rx, None, dispatch);
        }
    });
    Ok(process)
}

fn local_shell_command(command: &str) -> Command {
    #[cfg(target_os = "windows")]
    {
        let mut process = Command::new("powershell.exe");
        process.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            command,
        ]);
        process
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut process = Command::new("/bin/sh");
        process.args(["-lc", command]);
        process
    }
}

fn spawn_reader(
    mut reader: impl Read + Send + 'static,
    output: mpsc::SyncSender<ProcessOutputNative>,
    stdout: bool,
) {
    thread::spawn(move || {
        let mut buffer = [0_u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    let message = if stdout {
                        ProcessOutputNative::Stdout(buffer[..count].to_vec())
                    } else {
                        ProcessOutputNative::Stderr(buffer[..count].to_vec())
                    };
                    if output.send(message).is_err() {
                        return;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = output.send(if stdout {
            ProcessOutputNative::StdoutClosed
        } else {
            ProcessOutputNative::StderrClosed
        });
    });
}

#[cfg(not(target_os = "windows"))]
struct LocalProcessContainmentNative;

#[cfg(unix)]
pub(super) fn local_process_group_gone(group: i32) -> std::io::Result<bool> {
    if group <= 1 {
        return Err(std::io::Error::other("invalid recorded process group"));
    }
    if unsafe { libc::kill(-group, 0) } == 0 {
        return Ok(false);
    }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(libc::ESRCH) => Ok(true),
        Some(libc::EPERM) => Ok(false),
        _ => Err(std::io::Error::last_os_error()),
    }
}

#[cfg(not(target_os = "windows"))]
impl LocalProcessContainmentNative {
    fn attach(_child: &mut Child) -> Result<Self, String> {
        Ok(Self)
    }

    fn terminate(&self, child: &mut Child, signal: ProcessSignalNative) -> bool {
        #[cfg(unix)]
        // SAFETY: the child was created in its own process group above and
        // `-pid` therefore targets only that group.
        unsafe {
            let pid = child.id() as i32;
            let native = match signal {
                ProcessSignalNative::Interrupt => libc::SIGINT,
                ProcessSignalNative::Terminate => libc::SIGTERM,
                ProcessSignalNative::Kill => libc::SIGKILL,
            };
            libc::kill(-pid, native) == 0
        }
        #[cfg(not(unix))]
        {
            let _ = signal;
            child.kill().is_ok()
        }
    }
}

#[cfg(target_os = "windows")]
struct LocalProcessContainmentNative {
    job: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(target_os = "windows")]
// SAFETY: a Windows job HANDLE is an owned kernel handle. This wrapper moves
// it to exactly one worker thread and closes it in Drop.
unsafe impl Send for LocalProcessContainmentNative {}

#[cfg(target_os = "windows")]
impl LocalProcessContainmentNative {
    fn attach(child: &mut Child) -> Result<Self, String> {
        use std::mem::{size_of, zeroed};
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        // SAFETY: null security attributes/name create an unnamed job owned by
        // this process. Every failure path closes the returned handle.
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "Failed to create Windows process containment job: {}",
                std::io::Error::last_os_error()
            ));
        }
        // SAFETY: the structure is plain Win32 data and zero is the documented
        // base state before selecting KILL_ON_JOB_CLOSE.
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `limits` and its byte size match the selected information
        // class, and the process handle remains valid while Child is alive.
        let configured = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        let assigned = configured != 0
            // SAFETY: both kernel handles are valid for the duration of this call.
            && unsafe { AssignProcessToJobObject(job, child.as_raw_handle() as _) } != 0;
        if !assigned {
            let error = std::io::Error::last_os_error();
            // SAFETY: `job` was created above and has not been closed.
            unsafe { windows_sys::Win32::Foundation::CloseHandle(job) };
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "Failed to contain Windows process tree in a job: {error}"
            ));
        }
        Ok(Self { job })
    }

    fn terminate(&self, _child: &mut Child, _signal: ProcessSignalNative) -> bool {
        // Windows does not provide Unix signal parity here. Terminating the job
        // deterministically stops the complete process tree.
        // SAFETY: this wrapper owns a live job handle until Drop.
        unsafe { windows_sys::Win32::System::JobObjects::TerminateJobObject(self.job, 1) != 0 }
    }
}

#[cfg(target_os = "windows")]
impl Drop for LocalProcessContainmentNative {
    fn drop(&mut self) {
        // KILL_ON_JOB_CLOSE makes worker teardown a final containment boundary.
        // SAFETY: this wrapper uniquely owns the handle and closes it once.
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.job) };
    }
}

struct PendingLocalInput {
    input: String,
    written: usize,
    close: bool,
    response: mpsc::SyncSender<Result<usize, String>>,
    deadline: Instant,
}

impl PendingLocalInput {
    fn poll(
        &mut self,
        stdin: &mut Option<LocalChildStdin>,
        runtime: &tokio::runtime::Runtime,
    ) -> Result<Option<usize>, String> {
        use tokio::io::AsyncWriteExt;
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!(
                "Process stdin write timed out after accepting {} of {} bytes; inspect process state before retrying",
                self.written, self.input.len()
            ));
        }
        let writer = stdin.as_mut().ok_or("Process stdin is closed")?;
        runtime.block_on(async {
            // AsyncWriteExt::write is cancellation safe. Track every completed
            // partial write explicitly; never restart write_all after a poll.
            let poll = async {
                if self.written < self.input.len() {
                    let count = writer.write(&self.input.as_bytes()[self.written..]).await?;
                    if count == 0 {
                        return Err(std::io::Error::new(
                            ErrorKind::WriteZero,
                            "process stdin closed",
                        ));
                    }
                    self.written += count;
                }
                if self.written == self.input.len() {
                    writer.flush().await?;
                    Ok(Some(self.written))
                } else {
                    Ok(None)
                }
            };
            match tokio::time::timeout(remaining.min(PROCESS_POLL_INTERVAL), poll).await {
                Ok(result) => result.map_err(|error: std::io::Error| {
                    format!("Failed to write process stdin: {error}")
                }),
                Err(_) => Ok(None),
            }
        })
    }
}

#[allow(clippy::too_many_arguments)]
fn run_local_worker(
    process: Arc<ManagedProcessNative>,
    mut child: Child,
    mut stdin: Option<LocalChildStdin>,
    stdout: impl Read + Send + 'static,
    stderr: impl Read + Send + 'static,
    controls: mpsc::Receiver<ProcessControlNative>,
    timeout: Duration,
    containment: LocalProcessContainmentNative,
    io: tokio::runtime::Runtime,
    wait_for_group: bool,
) {
    let (output_tx, output_rx) = mpsc::sync_channel(32);
    spawn_reader(stdout, output_tx.clone(), true);
    spawn_reader(stderr, output_tx, false);
    let deadline = Instant::now() + timeout;
    let mut pending_input: Option<PendingLocalInput> = None;
    let mut leader_exit = None;
    let mut group_stop = None;
    let mut group_stop_started: Option<Instant> = None;
    let mut last_group_kill: Option<Instant> = None;
    const GROUP_KILL_RETRY_INTERVAL: Duration = Duration::from_millis(250);
    const GROUP_KILL_GRACE_LIMIT: Duration = Duration::from_secs(5);
    loop {
        while let Ok(control) = controls.try_recv() {
            match control {
                ProcessControlNative::Write {
                    input,
                    close,
                    response,
                    deadline,
                } => {
                    if pending_input.is_some() {
                        let _ = response.send(Err("Another process stdin write is pending".into()));
                    } else {
                        pending_input = Some(PendingLocalInput {
                            input,
                            written: 0,
                            close,
                            response,
                            deadline,
                        });
                    }
                }
                ProcessControlNative::Kill { signal } => {
                    if wait_for_group {
                        if group_stop.is_none() {
                            containment.terminate(&mut child, ProcessSignalNative::Kill);
                            group_stop = Some(ProcessLifecycleNative::Cancelled);
                            let now = Instant::now();
                            group_stop_started = Some(now);
                            last_group_kill = Some(now);
                        }
                        continue;
                    }
                    let requested = containment.terminate(&mut child, signal);
                    let settle_deadline = Instant::now() + Duration::from_secs(2);
                    let mut status = None;
                    while Instant::now() < settle_deadline {
                        match child.try_wait() {
                            Ok(Some(observed)) => {
                                status = Some(observed);
                                break;
                            }
                            Ok(None) => thread::sleep(PROCESS_POLL_INTERVAL),
                            Err(_) => break,
                        }
                    }
                    if status.is_none() {
                        let _ = containment.terminate(&mut child, ProcessSignalNative::Kill);
                        status = child.wait().ok();
                    }
                    drain_process_output(&process, &output_rx);
                    process.finish(
                        ProcessLifecycleNative::Cancelled,
                        status.and_then(|status| status.code()),
                        requested,
                        None,
                    );
                    return;
                }
            }
        }
        for output in output_rx.try_iter().take(32) {
            process.push_output(output);
        }
        if leader_exit.is_none() {
            match child.try_wait() {
                Ok(status) => leader_exit = status,
                Err(error) => {
                    process.finish(
                        ProcessLifecycleNative::Failed,
                        None,
                        false,
                        Some(format!("Failed to observe local command: {error}")),
                    );
                    return;
                }
            }
        }
        if let Some(status) = leader_exit {
            #[cfg(unix)]
            let group_gone =
                !wait_for_group || local_process_group_gone(child.id() as i32).unwrap_or(false);
            #[cfg(not(unix))]
            let group_gone = true;
            if group_gone {
                drain_process_output(&process, &output_rx);
                let lifecycle = group_stop.unwrap_or(ProcessLifecycleNative::Exited);
                let code = if lifecycle == ProcessLifecycleNative::TimedOut {
                    None
                } else {
                    status.code()
                };
                process.finish(lifecycle, code, true, None);
                return;
            }
            if group_stop.is_none() {
                // A foreground command owns its whole process group. Keep the
                // handle and temporary directory until remaining members exit.
                containment.terminate(&mut child, ProcessSignalNative::Kill);
                group_stop = Some(ProcessLifecycleNative::Exited);
                let now = Instant::now();
                group_stop_started = Some(now);
                last_group_kill = Some(now);
            } else if let Some(started) = group_stop_started {
                let now = Instant::now();
                if now.saturating_duration_since(started) >= GROUP_KILL_GRACE_LIMIT {
                    drain_process_output(&process, &output_rx);
                    let lifecycle = group_stop.unwrap_or(ProcessLifecycleNative::Exited);
                    let code = if lifecycle == ProcessLifecycleNative::TimedOut {
                        None
                    } else {
                        status.code()
                    };
                    process.finish(
                        lifecycle,
                        code,
                        false,
                        Some("Process group did not exit within kill grace period".into()),
                    );
                    return;
                }
                if last_group_kill.is_none_or(|last| {
                    now.saturating_duration_since(last) >= GROUP_KILL_RETRY_INTERVAL
                }) {
                    containment.terminate(&mut child, ProcessSignalNative::Kill);
                    last_group_kill = Some(now);
                }
            }
        }
        if Instant::now() >= deadline {
            if wait_for_group {
                if group_stop.is_none() {
                    containment.terminate(&mut child, ProcessSignalNative::Kill);
                    group_stop = Some(ProcessLifecycleNative::TimedOut);
                    let now = Instant::now();
                    group_stop_started = Some(now);
                    last_group_kill = Some(now);
                } else if let Some(started) = group_stop_started {
                    let now = Instant::now();
                    if now.saturating_duration_since(started) >= GROUP_KILL_GRACE_LIMIT {
                        drain_process_output(&process, &output_rx);
                        process.finish(
                            group_stop.unwrap_or(ProcessLifecycleNative::TimedOut),
                            None,
                            false,
                            Some("Process group did not exit within kill grace period".into()),
                        );
                        return;
                    }
                    if last_group_kill.is_none_or(|last| {
                        now.saturating_duration_since(last) >= GROUP_KILL_RETRY_INTERVAL
                    }) {
                        containment.terminate(&mut child, ProcessSignalNative::Kill);
                        last_group_kill = Some(now);
                    }
                }
            } else {
                let confirmed = containment.terminate(&mut child, ProcessSignalNative::Kill);
                let _ = child.wait();
                drain_process_output(&process, &output_rx);
                process.finish(ProcessLifecycleNative::TimedOut, None, confirmed, None);
                return;
            }
        }
        if let Some(input) = pending_input.as_mut() {
            let polled = input.poll(&mut stdin, &io);
            let expired = polled.is_err() && Instant::now() >= input.deadline;
            let completion = match polled {
                Ok(None) => None,
                Ok(Some(count)) => Some(Ok(count)),
                Err(error) => Some(Err(error)),
            };
            if let Some(result) = completion {
                let input = pending_input.take().expect("pending input was just polled");
                if expired {
                    // Windows child pipes use Tokio's blocking I/O pool. Stop
                    // the process tree before dropping that I/O so an expired
                    // request can never continue writing when the reader wakes.
                    let requested = containment.terminate(&mut child, ProcessSignalNative::Kill);
                    let observed = child.wait().is_ok();
                    stdin.take();
                    drain_process_output(&process, &output_rx);
                    process.finish(
                        ProcessLifecycleNative::Failed,
                        None,
                        requested && observed,
                        result.as_ref().err().cloned(),
                    );
                    let _ = input.response.send(result);
                    return;
                }
                if input.close {
                    stdin.take();
                }
                let _ = input.response.send(result);
            }
        }
        thread::sleep(PROCESS_POLL_INTERVAL);
    }
}

fn drain_process_output(
    process: &ManagedProcessNative,
    output: &mpsc::Receiver<ProcessOutputNative>,
) {
    let until = Instant::now() + Duration::from_millis(100);
    while Instant::now() < until {
        match output.recv_timeout(Duration::from_millis(5)) {
            Ok(message) => process.push_output(message),
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}

fn read_remote_stream(
    reader: &mut impl Read,
    process: &ManagedProcessNative,
    stdout: bool,
) -> Result<usize, String> {
    let mut buffer = [0_u8; 8192];
    let mut total = 0_usize;
    // A busy remote stream must yield to cancellation and the task deadline.
    for _ in 0..REMOTE_READS_PER_POLL {
        match reader.read(&mut buffer) {
            Ok(0) => return Ok(total),
            Ok(count) => {
                total = total.saturating_add(count);
                process.push_output(if stdout {
                    ProcessOutputNative::Stdout(buffer[..count].to_vec())
                } else {
                    ProcessOutputNative::Stderr(buffer[..count].to_vec())
                });
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => return Ok(total),
            Err(error) => return Err(format!("Failed to read remote process output: {error}")),
        }
    }
    Ok(total)
}

fn drain_remote_channel_eof(
    channel: &mut ssh2::Channel,
    process: &ManagedProcessNative,
    deadline: Instant,
    io: Option<&DiagnosticProcessIo>,
) -> Result<(), String> {
    // `read_remote_stream` reads at most 64 KiB per poll; once EOF is observed,
    // keep draining buffered stdout/stderr so fast large outputs do not lose their tail.
    for _ in 0..256 {
        if Instant::now() >= deadline || remote_diagnostic_interrupted(process, io) {
            break;
        }
        let stdout_bytes = read_remote_stream(channel, process, true)?;
        let stderr_bytes = read_remote_stream(&mut channel.stderr(), process, false)?;
        if stdout_bytes == 0 && stderr_bytes == 0 {
            break;
        }
    }
    Ok(())
}

struct RemoteBlockingModeGuard<'a> {
    session: &'a ssh2::Session,
    was_blocking: bool,
}

impl<'a> RemoteBlockingModeGuard<'a> {
    fn nonblocking(session: &'a ssh2::Session) -> Self {
        let was_blocking = session.is_blocking();
        session.set_blocking(false);
        Self {
            session,
            was_blocking,
        }
    }
}

impl Drop for RemoteBlockingModeGuard<'_> {
    fn drop(&mut self) {
        self.session.set_blocking(self.was_blocking);
    }
}

fn run_remote_worker(
    process: Arc<ManagedProcessNative>,
    start: RemoteProcessStartNative,
    receipt: Option<RemoteReceiptOptions>,
    controls: mpsc::Receiver<ProcessControlNative>,
    io: Option<&DiagnosticProcessIo>,
    dispatch: Option<(crate::db::Database, crate::remote_sandbox::Binding)>,
) {
    let deadline = io.map_or_else(|| Instant::now() + start.timeout, |io| io.deadline);
    if remote_diagnostic_interrupted(&process, io)
        || remote_start_interrupted(&process, &controls, deadline, false)
    {
        return;
    }
    let session = match open_ssh_execution_session(&start.connection, &start.known_hosts_path) {
        Ok(session) => session,
        Err(error) => {
            if remote_diagnostic_interrupted(&process, io) {
                return;
            }
            process.finish(
                ProcessLifecycleNative::Failed,
                None,
                false,
                Some(error.message),
            );
            return;
        }
    };
    if remote_diagnostic_interrupted(&process, io)
        || remote_start_interrupted(&process, &controls, deadline, false)
    {
        return;
    }
    let (command, pid_file) = match receipt {
        Some(options) => {
            let proc_dir = crate::remote_runtime_dir::resolve_cached_proc_runtime_dir(
                &session.target,
                &start.connection,
            );
            let pid_file = proc_dir.pid_file_path(&uuid::Uuid::new_v4().simple().to_string());
            let exit_file = remote_exit_file_for_pid_file(&pid_file);
            let wrapped = wrap_posix_remote_receipt_command(
                &start.command,
                &pid_file,
                &exit_file,
                options.detach_hup,
            );
            let wrapped = if proc_dir.is_managed {
                format!(
                    "[ -d '{dir}' ] || (umask 077 && command mkdir -p '{dir}') 2>/dev/null || true\n{wrapped}",
                    dir = proc_dir.path
                )
            } else {
                wrapped
            };
            (wrapped, Some(pid_file))
        }
        None => (start.command, None),
    };
    if remote_diagnostic_interrupted(&process, io)
        || remote_start_interrupted(&process, &controls, deadline, false)
    {
        return;
    }
    set_diagnostic_phase(io, "channelSetup");
    let mut channel = match session.target.channel_session() {
        Ok(channel) => channel,
        Err(error) => {
            if remote_diagnostic_interrupted(&process, io) {
                return;
            }
            process.finish(
                ProcessLifecycleNative::Failed,
                None,
                false,
                Some(format!("Failed to open remote process channel: {error}")),
            );
            return;
        }
    };
    if remote_diagnostic_interrupted(&process, io)
        || remote_start_interrupted(&process, &controls, deadline, false)
    {
        return;
    }
    set_diagnostic_phase(io, "dispatch");
    let outcome = if let Some((database, binding)) = dispatch {
        let _blocking_mode = RemoteBlockingModeGuard::nonblocking(&session.target);
        let mut awaiting_reply = false;
        loop {
            if remote_start_interrupted(&process, &controls, deadline, awaiting_reply) {
                return;
            }
            let start_exec = binding.write(&database, &start.known_hosts_path, || {
                crate::execution::start_ssh_exec_channel(&mut channel, &command)
            });
            match start_exec {
                Ok(Ok(())) => break Ok(()),
                Ok(Err(error)) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_EAGAIN) => {
                    awaiting_reply = true;
                    thread::sleep(PROCESS_POLL_INTERVAL);
                }
                Ok(Err(error)) => break Err(format!("Failed to start remote process: {error}")),
                Err(error) if awaiting_reply => {
                    break Err(format!("EXECUTION_OUTCOME_UNKNOWN: {error}"));
                }
                Err(error) => break Err(error),
            }
        }
    } else {
        crate::execution::start_ssh_exec_channel(&mut channel, &command)
            .map_err(|error| format!("Failed to start remote process: {error}"))
    };
    if let Err(error) = outcome {
        if remote_diagnostic_interrupted(&process, io) {
            return;
        }
        if error.starts_with("EXECUTION_OUTCOME_UNKNOWN:") {
            finish_remote_stream_disconnect(&process, pid_file.as_deref(), error);
        } else {
            process.finish(ProcessLifecycleNative::Failed, None, false, Some(error));
        }
        return;
    }
    // Restore blocking mode before the channel is freed on every exit path.
    let _blocking_mode = RemoteBlockingModeGuard::nonblocking(&session.target);
    set_diagnostic_phase(io, "collection");
    loop {
        if remote_diagnostic_interrupted(&process, io) {
            let _ = channel.close();
            return;
        }
        while let Ok(control) = controls.try_recv() {
            match control {
                ProcessControlNative::Write {
                    input,
                    close,
                    response,
                    deadline: write_deadline,
                } => {
                    let result = if Instant::now() >= write_deadline {
                        Err("Process stdin write expired before execution".into())
                    } else {
                        write_remote_input(&mut channel, input.as_bytes(), close)
                    };
                    let _ = response.send(result);
                }
                ProcessControlNative::Kill { signal } => {
                    terminate_remote_channel(
                        &session.target,
                        &process,
                        &mut channel,
                        pid_file.as_deref(),
                        signal,
                        ProcessLifecycleNative::Cancelled,
                    );
                    return;
                }
            }
        }
        if Instant::now() >= deadline {
            terminate_remote_channel(
                &session.target,
                &process,
                &mut channel,
                pid_file.as_deref(),
                ProcessSignalNative::Kill,
                ProcessLifecycleNative::TimedOut,
            );
            return;
        }
        if let Err(error) = read_remote_stream(&mut channel, &process, true) {
            if remote_diagnostic_interrupted(&process, io) {
                return;
            }
            finish_remote_stream_disconnect(&process, pid_file.as_deref(), error);
            return;
        }
        if let Err(error) = read_remote_stream(&mut channel.stderr(), &process, false) {
            if remote_diagnostic_interrupted(&process, io) {
                return;
            }
            finish_remote_stream_disconnect(&process, pid_file.as_deref(), error);
            return;
        }
        if channel.eof() {
            if let Err(error) = drain_remote_channel_eof(&mut channel, &process, deadline, io) {
                if remote_diagnostic_interrupted(&process, io) {
                    return;
                }
                finish_remote_stream_disconnect(&process, pid_file.as_deref(), error);
                return;
            }
            set_diagnostic_phase(io, "finalization");
            let confirmed = finish_remote_channel(
                &process,
                &mut channel,
                &controls,
                deadline,
                io,
                pid_file.as_deref(),
            );
            if confirmed {
                if let Some(pid_file) = pid_file.as_deref() {
                    run_remote_auxiliary_command(
                        &session.target,
                        &remote_cleanup_receipt_command(pid_file),
                    );
                }
            }
            return;
        }
        if Instant::now() >= deadline {
            terminate_remote_channel(
                &session.target,
                &process,
                &mut channel,
                pid_file.as_deref(),
                ProcessSignalNative::Kill,
                ProcessLifecycleNative::TimedOut,
            );
            return;
        }
        thread::sleep(PROCESS_POLL_INTERVAL);
    }
}

fn remote_signal_name(signal: ProcessSignalNative) -> &'static str {
    match signal {
        ProcessSignalNative::Interrupt => "INT",
        ProcessSignalNative::Terminate => "TERM",
        ProcessSignalNative::Kill => "KILL",
    }
}

fn remote_signal_command(pid_file: &str, signal: ProcessSignalNative, cleanup: bool) -> String {
    let sig = remote_signal_name(signal);
    let tail = if cleanup {
        format!("; rm -f '{pid_file}' 2>/dev/null || true")
    } else {
        String::new()
    };
    format!(
        "p=$(cat '{pid_file}' 2>/dev/null); case \"$p\" in ''|*[!0-9]*) ;; *) pkill -{sig} -P \"$p\" 2>/dev/null || true; kill -{sig} \"$p\" 2>/dev/null || true ;; esac{tail}"
    )
}

#[cfg(test)]
fn remote_cleanup_pid_file_command(pid_file: &str) -> String {
    format!("rm -f '{pid_file}' 2>/dev/null || true")
}

fn remote_cleanup_receipt_command(pid_file: &str) -> String {
    let exit_file = remote_exit_file_for_pid_file(pid_file);
    format!("rm -f '{pid_file}' '{exit_file}' 2>/dev/null || true")
}

fn finish_remote_stream_disconnect(
    process: &ManagedProcessNative,
    pid_file: Option<&str>,
    error: String,
) {
    let receipt = pid_file.map(|pid| RemoteProcessReceiptNative {
        pid_file: pid.to_string(),
        exit_file: remote_exit_file_for_pid_file(pid),
    });
    let message = if error.starts_with("EXECUTION_OUTCOME_UNKNOWN:") {
        error
    } else {
        format!("EXECUTION_OUTCOME_UNKNOWN: {error}")
    };
    process.finish_with_remote_receipt(
        ProcessLifecycleNative::Failed,
        None,
        false,
        Some(message),
        receipt,
    );
}

fn run_remote_auxiliary_command(session: &ssh2::Session, command: &str) {
    let was_blocking = session.is_blocking();
    let prev_timeout = session.timeout();
    session.set_blocking(true);
    session.set_timeout(3_000);
    if let Ok(mut aux) = session.channel_session() {
        if aux.exec(command).is_ok() {
            let _ = aux.wait_eof();
            let _ = aux.wait_close();
        }
    }
    session.set_timeout(prev_timeout);
    session.set_blocking(was_blocking);
}

fn wait_remote_channel_eof(
    process: &ManagedProcessNative,
    channel: &mut ssh2::Channel,
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let _ = read_remote_stream(channel, process, true);
        let _ = read_remote_stream(&mut channel.stderr(), process, false);
        if channel.eof() {
            return true;
        }
        thread::sleep(PROCESS_POLL_INTERVAL);
    }
    channel.eof()
}

fn terminate_remote_channel(
    session: &ssh2::Session,
    process: &ManagedProcessNative,
    channel: &mut ssh2::Channel,
    pid_file: Option<&str>,
    signal: ProcessSignalNative,
    lifecycle: ProcessLifecycleNative,
) {
    let Some(pid_file) = pid_file else {
        let _ = channel.close();
        process.finish(lifecycle, None, false, None);
        return;
    };
    let mut exited = {
        run_remote_auxiliary_command(session, &remote_signal_command(pid_file, signal, false));
        wait_remote_channel_eof(process, channel, Duration::from_secs(2))
    };
    if !exited && signal != ProcessSignalNative::Kill {
        run_remote_auxiliary_command(
            session,
            &remote_signal_command(pid_file, ProcessSignalNative::Kill, true),
        );
        exited = wait_remote_channel_eof(process, channel, Duration::from_secs(2));
    }
    run_remote_auxiliary_command(session, &remote_cleanup_receipt_command(pid_file));
    if exited {
        let close_deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < close_deadline {
            match channel.wait_close() {
                Ok(()) => break,
                Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_EAGAIN) => {
                    thread::sleep(PROCESS_POLL_INTERVAL);
                }
                Err(_) => break,
            }
        }
        let exit_code = if channel
            .exit_signal()
            .ok()
            .and_then(|signal| signal.exit_signal)
            .is_some()
        {
            None
        } else {
            channel.exit_status().ok()
        };
        process.finish(lifecycle, exit_code, true, None);
        return;
    }
    let _ = channel.close();
    process.finish(lifecycle, None, false, None);
}

fn set_diagnostic_phase(io: Option<&DiagnosticProcessIo>, phase: &'static str) {
    if let Some(io) = io {
        if let Ok(mut current) = io.phase.lock() {
            *current = phase;
        }
    }
}

fn remote_diagnostic_interrupted(
    process: &ManagedProcessNative,
    io: Option<&DiagnosticProcessIo>,
) -> bool {
    let Some(io) = io else {
        return false;
    };
    let lifecycle = if io.cancellation.is_cancelled() {
        ProcessLifecycleNative::Cancelled
    } else if Instant::now() >= io.deadline {
        ProcessLifecycleNative::TimedOut
    } else {
        return false;
    };
    process.finish(lifecycle, None, false, None);
    true
}

fn remote_start_interrupted(
    process: &ManagedProcessNative,
    controls: &mpsc::Receiver<ProcessControlNative>,
    deadline: Instant,
    awaiting_reply: bool,
) -> bool {
    let unconfirmed = || {
        awaiting_reply.then(|| {
            "EXECUTION_OUTCOME_UNKNOWN: the SSH server did not confirm command startup".into()
        })
    };
    while let Ok(control) = controls.try_recv() {
        match control {
            ProcessControlNative::Kill { .. } => {
                process.finish(
                    ProcessLifecycleNative::Cancelled,
                    None,
                    false,
                    unconfirmed(),
                );
                return true;
            }
            ProcessControlNative::Write { response, .. } => {
                let _ = response.send(Err("Remote process has not started".into()));
            }
        }
    }
    if Instant::now() >= deadline {
        process.finish(ProcessLifecycleNative::TimedOut, None, false, unconfirmed());
        return true;
    }
    false
}

fn finish_remote_channel(
    process: &ManagedProcessNative,
    channel: &mut ssh2::Channel,
    controls: &mpsc::Receiver<ProcessControlNative>,
    deadline: Instant,
    io: Option<&DiagnosticProcessIo>,
    pid_file: Option<&str>,
) -> bool {
    loop {
        if remote_diagnostic_interrupted(process, io)
            || remote_finalization_interrupted(process, channel, controls, deadline)
        {
            return false;
        }
        match channel.wait_close() {
            Ok(()) => break,
            Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_EAGAIN) => {
                thread::sleep(PROCESS_POLL_INTERVAL);
            }
            Err(error) => {
                if remote_diagnostic_interrupted(process, io) {
                    return false;
                }
                finish_remote_stream_disconnect(
                    process,
                    pid_file,
                    format!("Failed to close remote process channel: {error}"),
                );
                return false;
            }
        }
    }
    loop {
        if remote_diagnostic_interrupted(process, io)
            || remote_finalization_interrupted(process, channel, controls, deadline)
        {
            return false;
        }
        match channel.exit_status() {
            Ok(code) => {
                process.finish(ProcessLifecycleNative::Exited, Some(code), true, None);
                return true;
            }
            Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_EAGAIN) => {
                thread::sleep(PROCESS_POLL_INTERVAL);
            }
            Err(error) => {
                if remote_diagnostic_interrupted(process, io) {
                    return false;
                }
                finish_remote_stream_disconnect(
                    process,
                    pid_file,
                    format!("Failed to read remote process exit status: {error}"),
                );
                return false;
            }
        }
    }
}

fn remote_finalization_interrupted(
    process: &ManagedProcessNative,
    channel: &mut ssh2::Channel,
    controls: &mpsc::Receiver<ProcessControlNative>,
    deadline: Instant,
) -> bool {
    while let Ok(control) = controls.try_recv() {
        match control {
            ProcessControlNative::Kill { .. } => {
                let _ = channel.close();
                process.finish(ProcessLifecycleNative::Cancelled, None, false, None);
                return true;
            }
            ProcessControlNative::Write { response, .. } => {
                let _ = response.send(Err("Remote process stdin is closed".into()));
            }
        }
    }
    if Instant::now() >= deadline {
        let _ = channel.close();
        process.finish(ProcessLifecycleNative::TimedOut, None, false, None);
        return true;
    }
    false
}

fn write_remote_input(
    channel: &mut ssh2::Channel,
    input: &[u8],
    close: bool,
) -> Result<usize, String> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut written = 0;
    while written < input.len() {
        match channel.write(&input[written..]) {
            Ok(0) => return Err("Remote process stdin closed before accepting input".into()),
            Ok(count) => written += count,
            Err(error) if error.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                thread::sleep(PROCESS_POLL_INTERVAL);
            }
            Err(error) => return Err(format!("Failed to write remote process stdin: {error}")),
        }
    }
    loop {
        match channel.flush() {
            Ok(()) => break,
            Err(error) if error.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                thread::sleep(PROCESS_POLL_INTERVAL);
            }
            Err(error) => return Err(format!("Failed to flush remote process stdin: {error}")),
        }
    }
    if close {
        channel
            .send_eof()
            .map_err(|error| format!("Failed to close remote process stdin: {error}"))?;
    }
    Ok(written)
}

fn current_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

#[cfg(test)]
#[path = "__tests__/diagnostic_transport.rs"]
mod diagnostic_transport_tests;

#[cfg(test)]
#[path = "__tests__/process_stdin.rs"]
mod stdin_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_stream_read_yields_after_a_bounded_batch() {
        let (controls, _) = mpsc::channel();
        let process = ManagedProcessNative::new(
            "task-stream".into(),
            "req-stream".into(),
            "remote-1".into(),
            AgentExecutionChannelNative::Direct,
            Vec::new(),
            controls,
        );
        let mut reader = std::io::repeat(b'x');
        read_remote_stream(&mut reader, &process, true).unwrap();
        let snapshot = process.snapshot().unwrap();
        assert_eq!(
            snapshot.stdout_bytes_read,
            (REMOTE_READS_PER_POLL * 8192) as u64
        );
        assert_eq!(snapshot.state, ProcessLifecycleNative::Running);
    }

    #[test]
    fn remote_start_does_not_dispatch_after_cancel_or_deadline() {
        let (controls, receiver) = mpsc::channel();
        let process = ManagedProcessNative::new(
            "task-cancel".into(),
            "req-cancel".into(),
            "remote-1".into(),
            AgentExecutionChannelNative::Direct,
            Vec::new(),
            controls.clone(),
        );
        controls
            .send(ProcessControlNative::Kill {
                signal: ProcessSignalNative::Kill,
            })
            .unwrap();
        assert!(remote_start_interrupted(
            &process,
            &receiver,
            Instant::now() + Duration::from_secs(1),
            false,
        ));
        assert_eq!(
            process.snapshot().unwrap().state,
            ProcessLifecycleNative::Cancelled
        );

        let (controls, receiver) = mpsc::channel();
        let process = ManagedProcessNative::new(
            "task-deadline".into(),
            "req-deadline".into(),
            "remote-1".into(),
            AgentExecutionChannelNative::Direct,
            Vec::new(),
            controls,
        );
        assert!(remote_start_interrupted(
            &process,
            &receiver,
            Instant::now() - Duration::from_millis(1),
            false,
        ));
        assert_eq!(
            process.snapshot().unwrap().state,
            ProcessLifecycleNative::TimedOut
        );
    }

    fn local_command(stdout: &str, stderr: &str, exit_code: i32) -> String {
        if cfg!(target_os = "windows") {
            format!(
                "[Console]::Out.Write('{}'); [Console]::Error.Write('{}'); exit {exit_code}",
                stdout.replace('`', "``").replace('\'', "''"),
                stderr.replace('`', "``").replace('\'', "''")
            )
        } else {
            format!(
                "printf '%s' '{}'; printf '%s' '{}' >&2; exit {exit_code}",
                stdout.replace('\'', "'\"'\"'"),
                stderr.replace('\'', "'\"'\"'")
            )
        }
    }

    #[test]
    fn local_direct_process_preserves_streams_exit_code_and_handle() {
        let process = spawn_local_process_native(
            "task-1".into(),
            "req-1".into(),
            "local-1".into(),
            &local_command("out", "err", 7),
            None,
            Duration::from_secs(10),
        )
        .unwrap();
        let snapshot = process.wait(Duration::from_secs(10)).unwrap();
        assert_eq!(snapshot.state, ProcessLifecycleNative::Exited);
        assert_eq!(snapshot.exit_code, Some(7));
        assert_eq!(snapshot.stdout, "out");
        assert_eq!(snapshot.stderr, "err");
        assert!(snapshot.process_handle.starts_with("proc-"));
        assert_eq!(
            process.write_stdin(String::new(), false).unwrap_err(),
            "Process is no longer running"
        );
    }

    #[cfg(unix)]
    #[test]
    fn direct_multiline_script_preserves_heredoc_cwd_and_exit_status() {
        let workspace = tempfile::tempdir().unwrap();
        let command = "cat <<'EOF' > result.txt\n界面\nliteral $HOME and $(pwd)\nEOF\ncat result.txt\nprintf diagnostic >&2\nexit 7";
        crate::agent_runtime::validate_tool_arguments_native("exec_command", &serde_json::json!({"command":command, "explanation":"check complete script", "channel":"direct"})).unwrap();
        let process = spawn_local_process_native(
            "script-task".into(),
            "script-request".into(),
            "script-target".into(),
            command,
            Some(workspace.path()),
            Duration::from_secs(10),
        )
        .unwrap();
        let snapshot = process.wait(Duration::from_secs(10)).unwrap();
        assert_eq!(snapshot.state, ProcessLifecycleNative::Exited);
        assert_eq!(snapshot.exit_code, Some(7));
        assert_eq!(snapshot.stdout, "界面\nliteral $HOME and $(pwd)\n");
        assert_eq!(snapshot.stderr, "diagnostic");
        assert_eq!(
            std::fs::read_to_string(workspace.path().join("result.txt")).unwrap(),
            snapshot.stdout
        );
    }

    #[test]
    fn local_background_process_accepts_stdin_and_has_one_terminal_state() {
        let command = if cfg!(target_os = "windows") {
            "$line=[Console]::In.ReadLine(); [Console]::Out.Write($line)"
        } else {
            "IFS= read -r line; printf '%s' \"$line\""
        };
        let process = spawn_local_process_native(
            "task-2".into(),
            "req-2".into(),
            "local-1".into(),
            command,
            None,
            Duration::from_secs(10),
        )
        .unwrap();
        process.write_stdin("hello\n".into(), true).unwrap();
        let snapshot = process.wait(Duration::from_secs(10)).unwrap();
        assert_eq!(snapshot.state, ProcessLifecycleNative::Exited);
        assert_eq!(snapshot.stdout.trim(), "hello");
    }

    #[cfg(unix)]
    #[test]
    fn multiline_scripts_keep_timeout_and_cancellation_boundaries() {
        for cancel in [false, true] {
            let workspace = tempfile::tempdir().unwrap();
            let process = spawn_local_process_native(
                "bounded-script".into(),
                "bounded-request".into(),
                "local-script".into(),
                "printf started\nsleep 10\nprintf late > should-not-exist",
                Some(workspace.path()),
                if cancel {
                    Duration::from_secs(20)
                } else {
                    Duration::from_millis(100)
                },
            )
            .unwrap();
            let snapshot = if cancel {
                process
                    .kill(ProcessSignalNative::Kill, Duration::from_secs(5))
                    .unwrap()
            } else {
                process.wait(Duration::from_secs(5)).unwrap()
            };
            assert_eq!(
                snapshot.state,
                if cancel {
                    ProcessLifecycleNative::Cancelled
                } else {
                    ProcessLifecycleNative::TimedOut
                }
            );
            assert!(snapshot.termination_confirmed);
            assert!(!workspace.path().join("should-not-exist").exists());
        }
    }

    #[test]
    fn timeout_wins_over_late_process_completion() {
        let command = if cfg!(target_os = "windows") {
            "Start-Sleep -Seconds 5"
        } else {
            "sleep 5"
        };
        let process = spawn_local_process_native(
            "task-timeout".into(),
            "req-timeout".into(),
            "local-1".into(),
            command,
            None,
            Duration::from_millis(100),
        )
        .unwrap();
        let first = process.wait(Duration::from_secs(5)).unwrap();
        assert_eq!(first.state, ProcessLifecycleNative::TimedOut);
        thread::sleep(Duration::from_millis(100));
        assert_eq!(
            process.snapshot().unwrap().state,
            ProcessLifecycleNative::TimedOut
        );
    }

    #[test]
    fn operator_workspace_rejects_a_filesystem_root() {
        let root = if cfg!(target_os = "windows") {
            Path::new("C:\\")
        } else {
            Path::new("/")
        };
        assert!(canonical_workspace_root_native(root)
            .unwrap_err()
            .contains("Filesystem roots"));
        let result = spawn_workspace_scoped_local_process_native(
            "invalid-workspace-task".into(),
            "invalid-workspace-request".into(),
            "local".into(),
            "exit 0",
            root,
            Duration::from_secs(1),
        );
        let error = result
            .err()
            .expect("invalid workspace must not start a process");
        if cfg!(any(target_os = "macos", target_os = "linux")) {
            assert!(error.contains("Filesystem roots"), "{error}");
        } else {
            assert!(error.contains("sandbox is unavailable"), "{error}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn operator_workspace_sandbox_allows_inside_delete_and_blocks_parent_escape() {
        let base = tempfile::tempdir().unwrap();
        let workspace = base.path().join("workspace");
        let outside = base.path().join("outside");
        std::fs::create_dir(&workspace).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(workspace.join("inside.txt"), b"inside").unwrap();
        std::fs::write(outside.join("keep.txt"), b"outside").unwrap();
        std::fs::write(outside.join("symlink-keep.txt"), b"outside").unwrap();
        std::os::unix::fs::symlink(&outside, workspace.join("outside-link")).unwrap();

        let process = spawn_workspace_scoped_local_process_native(
            "task-scoped".into(),
            "request-scoped".into(),
            "local-scoped".into(),
            "rm inside.txt; rm ../outside/keep.txt; python3 -c 'import os; os.remove(\"outside-link/symlink-keep.txt\")'",
            &workspace,
            Duration::from_secs(10),
        )
        .unwrap();
        let snapshot = process.wait(Duration::from_secs(10)).unwrap();

        assert_eq!(snapshot.state, ProcessLifecycleNative::Exited);
        assert_ne!(snapshot.exit_code, Some(0));
        assert!(!workspace.join("inside.txt").exists());
        assert!(outside.join("keep.txt").exists());
        assert!(outside.join("symlink-keep.txt").exists());
        assert!(snapshot.stderr.contains("Operation not permitted"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn operator_workspace_sandbox_blocks_arbitrary_network_connections() {
        let workspace = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let command = format!(
            "python3 -c 'import socket; socket.create_connection((\"127.0.0.1\", {port}), 1)'"
        );

        let process = spawn_workspace_scoped_local_process_native(
            "task-network".into(),
            "request-network".into(),
            "local-network".into(),
            &command,
            workspace.path(),
            Duration::from_secs(10),
        )
        .unwrap();
        let snapshot = process.wait(Duration::from_secs(10)).unwrap();

        assert_eq!(snapshot.state, ProcessLifecycleNative::Exited);
        assert_ne!(snapshot.exit_code, Some(0));
        assert!(snapshot.stderr.contains("Operation not permitted"));
    }

    #[test]
    fn process_lifecycle_serializes_camel_case_and_deserializes_legacy_pascal_case() {
        let cases = [
            (ProcessLifecycleNative::Running, "running", "Running"),
            (ProcessLifecycleNative::Exited, "exited", "Exited"),
            (ProcessLifecycleNative::Cancelled, "cancelled", "Cancelled"),
            (ProcessLifecycleNative::TimedOut, "timedOut", "TimedOut"),
            (ProcessLifecycleNative::Failed, "failed", "Failed"),
        ];
        for (variant, canonical, legacy) in cases {
            assert_eq!(serde_json::to_value(variant).unwrap(), canonical);
            assert_eq!(
                serde_json::from_str::<ProcessLifecycleNative>(&format!("\"{canonical}\""))
                    .unwrap(),
                variant
            );
            assert_eq!(
                serde_json::from_str::<ProcessLifecycleNative>(&format!("\"{legacy}\"")).unwrap(),
                variant
            );
        }
    }

    #[test]
    fn remote_signal_commands_target_pid_children_and_cleanup() {
        let term = super::remote_signal_command(
            "/tmp/.shellspan-proc-123.pid",
            ProcessSignalNative::Terminate,
            false,
        );
        assert!(term.contains("pkill -TERM -P \"$p\""));
        assert!(term.contains("kill -TERM \"$p\""));
        assert!(!term.contains("rm -f"));

        let kill = super::remote_signal_command(
            "/tmp/.shellspan-proc-123.pid",
            ProcessSignalNative::Kill,
            true,
        );
        assert!(kill.contains("pkill -KILL -P \"$p\""));
        assert!(kill.contains("kill -KILL \"$p\""));
        assert!(kill.contains("rm -f '/tmp/.shellspan-proc-123.pid'"));

        assert_eq!(
            super::remote_signal_name(ProcessSignalNative::Interrupt),
            "INT"
        );
        assert_eq!(
            super::remote_cleanup_pid_file_command("/tmp/.shellspan-proc-123.pid"),
            "rm -f '/tmp/.shellspan-proc-123.pid' 2>/dev/null || true"
        );
    }

    #[test]
    fn process_registry_reaps_terminal_processes_when_at_capacity() {
        let registry = ProcessRegistryNative::default();
        for index in 0..MAX_TRACKED_PROCESSES {
            let (tx, _rx) = mpsc::channel();
            let process = ManagedProcessNative::new(
                format!("task-{index}"),
                format!("req-{index}"),
                "local".into(),
                AgentExecutionChannelNative::Direct,
                Vec::new(),
                tx,
            );
            process.finish(ProcessLifecycleNative::Exited, Some(0), true, None);
            registry.insert(process).unwrap();
        }
        registry.ensure_capacity().unwrap();
        let (tx, _rx) = mpsc::channel();
        let next = ManagedProcessNative::new(
            "task-next".into(),
            "req-next".into(),
            "local".into(),
            AgentExecutionChannelNative::Direct,
            Vec::new(),
            tx,
        );
        registry.insert(next).unwrap();
    }

    #[test]
    fn remote_stream_disconnect_preserves_receipt_and_marks_outcome_unknown() {
        assert_eq!(
            super::remote_exit_file_for_pid_file("/tmp/.shellspan-proc-123.pid"),
            "/tmp/.shellspan-proc-123.exit"
        );
        assert_eq!(
            super::remote_cleanup_receipt_command("/tmp/.shellspan-proc-123.pid"),
            "rm -f '/tmp/.shellspan-proc-123.pid' '/tmp/.shellspan-proc-123.exit' 2>/dev/null || true"
        );
        let (tx, _rx) = mpsc::channel();
        let process = ManagedProcessNative::new(
            "task-1".into(),
            "req-1".into(),
            "remote-1".into(),
            AgentExecutionChannelNative::Direct,
            Vec::new(),
            tx,
        );
        super::finish_remote_stream_disconnect(
            &process,
            Some("/tmp/.shellspan-proc-123.pid"),
            "SSH transport disconnected".into(),
        );
        let snapshot = process.snapshot().unwrap();
        assert!(!snapshot.termination_confirmed);
        assert!(snapshot
            .error
            .as_deref()
            .is_some_and(|e| e.starts_with("EXECUTION_OUTCOME_UNKNOWN:")));
        assert_eq!(
            snapshot.remote_receipt,
            Some(super::RemoteProcessReceiptNative {
                pid_file: "/tmp/.shellspan-proc-123.pid".into(),
                exit_file: "/tmp/.shellspan-proc-123.exit".into(),
            })
        );
    }

    #[cfg(windows)]
    #[test]
    fn local_direct_process_spawns_without_console_window() {
        const PROBE_PARENT_PID: &str = "SHELLSPAN_LOCAL_DIRECT_CONSOLE_PROBE_PARENT_PID";
        if let Ok(raw_parent_pid) = std::env::var(PROBE_PARENT_PID) {
            let parent_pid = raw_parent_pid.parse::<u32>().unwrap();
            super::assert_current_process_has_no_console_window(parent_pid);
            return;
        }

        let parent_pid = std::process::id();
        let probe_script = r#"
Add-Type -Name NativeConsole -Namespace ShellSpanProbe -MemberDefinition '
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
[DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList(uint[] lpdwProcessList, uint dwProcessCount);
'
$hwnd = [ShellSpanProbe.NativeConsole]::GetConsoleWindow().ToInt64()
$list = New-Object uint32[] 64
$count = [ShellSpanProbe.NativeConsole]::GetConsoleProcessList($list, 64)
$pids = if ($count -gt 0) { ($list[0..($count - 1)]) -join ',' } else { '' }
[Console]::Out.Write("hwnd=$hwnd;pids=$pids")
"#;
        let process = spawn_local_process_native(
            "task-no-console".into(),
            "req-no-console".into(),
            "local-1".into(),
            probe_script,
            None,
            Duration::from_secs(15),
        )
        .unwrap();
        let snapshot = process.wait(Duration::from_secs(15)).unwrap();
        assert_eq!(
            snapshot.state,
            ProcessLifecycleNative::Exited,
            "stderr={}",
            snapshot.stderr
        );
        assert_eq!(snapshot.exit_code, Some(0), "stderr={}", snapshot.stderr);
        let output = snapshot.stdout.trim();
        let (hwnd_part, pids_part) = output
            .split_once(";pids=")
            .unwrap_or_else(|| panic!("unexpected probe output: {output:?}"));
        assert_eq!(
            hwnd_part, "hwnd=0",
            "local direct PowerShell command must not have a visible console window ({output})"
        );
        let attached_pids: Vec<u32> = pids_part
            .split(',')
            .filter(|part| !part.is_empty())
            .map(|part| part.parse::<u32>().unwrap())
            .collect();
        assert!(
            !attached_pids.contains(&parent_pid),
            "local direct PowerShell command inherited the parent console (parent_pid={parent_pid}, attached={attached_pids:?})"
        );

        let mut fixed = Command::new(std::env::current_exe().unwrap());
        fixed
            .args([
                "--exact",
                "agent_runtime::native::process::tests::local_direct_process_spawns_without_console_window",
            ])
            .env(PROBE_PARENT_PID, parent_pid.to_string());
        let fixed_process = spawn_fixed_local_process_native(
            "task-fixed-no-console".into(),
            "req-fixed-no-console".into(),
            "local-1".into(),
            fixed,
            Duration::from_secs(15),
        )
        .unwrap();
        let fixed_snapshot = fixed_process.wait(Duration::from_secs(15)).unwrap();
        assert_eq!(
            fixed_snapshot.state,
            ProcessLifecycleNative::Exited,
            "stdout={} stderr={}",
            fixed_snapshot.stdout,
            fixed_snapshot.stderr
        );
        assert_eq!(
            fixed_snapshot.exit_code,
            Some(0),
            "stdout={} stderr={}",
            fixed_snapshot.stdout,
            fixed_snapshot.stderr
        );
    }
}
