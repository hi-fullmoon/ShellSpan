use std::sync::{
    atomic::{AtomicUsize, Ordering},
    mpsc, Arc, Mutex,
};

use super::{AgentScopedPayload, AgentSessionEventPayload, AgentSessionStore};

const MAX_STREAM_WRITER_QUEUED_BYTES: usize = 16 * 1024 * 1024;

enum Command {
    Append {
        payloads: Vec<AgentScopedPayload>,
        estimated_bytes: usize,
    },
    Fence(mpsc::SyncSender<Result<(), String>>),
}

fn estimate_payloads_bytes(payloads: &[AgentScopedPayload]) -> usize {
    payloads
        .iter()
        .map(|item| {
            let content = match &item.payload {
                AgentSessionEventPayload::AssistantChunk {
                    text_delta,
                    reasoning_delta,
                    ..
                } => {
                    text_delta.as_deref().map_or(0, str::len)
                        + reasoning_delta.as_deref().map_or(0, str::len)
                }
                _ => 256,
            };
            content.saturating_add(128)
        })
        .sum()
}

/// A single ordered disk writer per request. Producers push batches through a
/// non-blocking channel bounded by `MAX_STREAM_WRITER_QUEUED_BYTES` so async
/// model streaming never occupies a blocking worker thread while keeping memory
/// strictly bounded; `fence()` enforces strict persistence ordering before step
/// settlement, retry, or tool dispatch.
pub(super) struct StreamWriter {
    sender: mpsc::Sender<Command>,
    error: Arc<Mutex<Option<String>>>,
    queued_bytes: Arc<AtomicUsize>,
}

impl StreamWriter {
    pub(super) fn new(sessions: AgentSessionStore, session_id: String) -> Result<Self, String> {
        let (sender, receiver) = mpsc::channel();
        let error = Arc::new(Mutex::new(None));
        let failure = Arc::clone(&error);
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        let worker_queued = Arc::clone(&queued_bytes);
        std::thread::Builder::new()
            .name("agent-stream-writer".into())
            .spawn(move || {
                while let Ok(command) = receiver.recv() {
                    match command {
                        Command::Append {
                            payloads,
                            estimated_bytes,
                        } => {
                            if failure.lock().expect("stream writer error lock").is_none() {
                                if let Err(error) = sessions.append_batch(&session_id, payloads) {
                                    *failure.lock().expect("stream writer error lock") =
                                        Some(error);
                                }
                            }
                            worker_queued.fetch_sub(estimated_bytes, Ordering::AcqRel);
                        }
                        Command::Fence(reply) => {
                            let result = failure
                                .lock()
                                .expect("stream writer error lock")
                                .clone()
                                .map_or(Ok(()), Err);
                            let _ = reply.send(result);
                        }
                    }
                }
            })
            .map_err(|error| format!("failed to start stream writer: {error}"))?;
        Ok(Self {
            sender,
            error,
            queued_bytes,
        })
    }

    pub(super) fn check(&self) -> Result<(), String> {
        self.error
            .lock()
            .map_err(|_| "stream writer error lock unavailable")?
            .clone()
            .map_or(Ok(()), Err)
    }

    pub(super) fn append(&self, payloads: Vec<AgentScopedPayload>) -> Result<(), String> {
        self.check()?;
        let estimated_bytes = estimate_payloads_bytes(&payloads);
        let previous = self
            .queued_bytes
            .fetch_add(estimated_bytes, Ordering::AcqRel);
        if previous.saturating_add(estimated_bytes) > MAX_STREAM_WRITER_QUEUED_BYTES {
            self.queued_bytes
                .fetch_sub(estimated_bytes, Ordering::AcqRel);
            return Err("model stream writer backpressure limit exceeded".into());
        }
        if self
            .sender
            .send(Command::Append {
                payloads,
                estimated_bytes,
            })
            .is_err()
        {
            self.queued_bytes
                .fetch_sub(estimated_bytes, Ordering::AcqRel);
            return Err("model stream writer stopped".into());
        }
        self.check()
    }

    pub(super) fn fence(&self) -> Result<(), String> {
        let (sender, receiver) = mpsc::sync_channel(1);
        self.sender
            .send(Command::Fence(sender))
            .map_err(|_| "model stream writer stopped".to_string())?;
        receiver
            .recv()
            .map_err(|_| "model stream writer stopped".to_string())?
    }
}
