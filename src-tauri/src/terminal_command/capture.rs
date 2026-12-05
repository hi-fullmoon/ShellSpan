//! Result-only fences. PTY display bytes are never changed and these markers
//! cannot establish input proof, submission, execution or editor readiness.
//! The unguessable request ID is received solely on the private NIP channel.
pub use super::protocol::capture_marker as marker;
use std::collections::VecDeque;

#[derive(Default)]
struct ObservedOsc {
    osc_1337_seen: bool,
}
impl vte_capture::Perform for ObservedOsc {
    fn osc_dispatch(&mut self, params: &[&[u8]], bell_terminated: bool) {
        if bell_terminated && params.len() == 2 && params[0] == b"1337" {
            self.osc_1337_seen = true;
        }
    }
}

pub(crate) struct CaptureFence {
    // Separate package version: vt100 enables std on vte 0.15. The explicit
    // no_std feature on 0.14.1 selects its fixed-capacity OSC ArrayVec even
    // under Cargo feature unification. The parser still handles all ANSI state.
    parser: vte_capture::Parser,
    start: Vec<u8>,
    end: Vec<u8>,
    tail: VecDeque<u8>,
    started: bool,
    complete: bool,
    closed: bool,
}
impl std::fmt::Debug for CaptureFence {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CaptureFence")
            .field("started", &self.started)
            .field("complete", &self.complete)
            .finish_non_exhaustive()
    }
}
impl CaptureFence {
    pub fn new(request_id: &str) -> Self {
        Self {
            parser: vte_capture::Parser::new(),
            start: marker(request_id, false),
            end: marker(request_id, true),
            tail: VecDeque::new(),
            started: false,
            complete: false,
            closed: false,
        }
    }
    pub fn complete(&self) -> bool {
        self.complete
    }
    pub fn finished(&self) -> bool {
        self.complete || self.closed
    }
    pub fn finish_incomplete(&mut self) -> Vec<u8> {
        self.closed = true;
        if self.started {
            self.tail.drain(..).collect()
        } else {
            self.tail.clear();
            Vec::new()
        }
    }

    /// Return only bytes between the two registered boundaries, including all
    /// ordinary OSC/control text. Retaining one marker length makes the result
    /// independent of PTY reads, private receipt order and UTF-8 fragmentation.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut output = if self.started {
            Vec::with_capacity(bytes.len())
        } else {
            Vec::new()
        };
        self.push_into(bytes, Some(&mut output), usize::MAX);
        output
    }

    /// Stream bytes through the fence into an optional bounded `sink`, avoiding
    /// intermediate allocation once capture is truncated or handed off.
    /// Returns `true` if captured bytes exceeded `limit`.
    pub fn push_into(
        &mut self,
        bytes: &[u8],
        mut sink: Option<&mut Vec<u8>>,
        limit: usize,
    ) -> bool {
        let mut truncated = false;
        let tail_limit = self.start.len().max(self.end.len());
        let mut observed = ObservedOsc::default();
        let mut index = 0;

        let push_out = |sink: &mut Option<&mut Vec<u8>>, truncated: &mut bool, slice: &[u8]| {
            let Some(buf) = sink.as_deref_mut() else {
                return;
            };
            let remaining = limit.saturating_sub(buf.len());
            let accepted = remaining.min(slice.len());
            if accepted > 0 {
                buf.extend_from_slice(&slice[..accepted]);
            }
            if accepted < slice.len() {
                *truncated = true;
            }
        };

        while index < bytes.len() && !self.finished() {
            // `ObservedOsc` only triggers on BEL (`0x07`). Advance non-BEL
            // spans in bulk through the VTE parser and sliding tail window.
            let rest = &bytes[index..];
            let next_bel = rest.iter().position(|&b| b == b'\x07');
            let bulk_len = match next_bel {
                Some(0) => 0,
                Some(pos) => pos,
                None => rest.len(),
            };
            if bulk_len > 0 {
                let chunk = &bytes[index..index + bulk_len];
                self.parser.advance(&mut observed, chunk);
                let total = self.tail.len() + chunk.len();
                let overflow = total.saturating_sub(tail_limit);
                if overflow > 0 {
                    let from_tail = overflow.min(self.tail.len());
                    if self.started {
                        if sink.is_some() {
                            for _ in 0..from_tail {
                                if let Some(b) = self.tail.pop_front() {
                                    push_out(&mut sink, &mut truncated, &[b]);
                                }
                            }
                        } else {
                            self.tail.drain(..from_tail);
                        }
                    } else {
                        self.tail.drain(..from_tail);
                    }
                    let from_chunk = overflow - from_tail;
                    if from_chunk > 0 && self.started {
                        push_out(&mut sink, &mut truncated, &chunk[..from_chunk]);
                    }
                    self.tail.extend(&chunk[from_chunk..]);
                } else {
                    self.tail.extend(chunk);
                }
                index += bulk_len;
                continue;
            }

            let byte = bytes[index];
            index += 1;
            self.tail.push_back(byte);
            self.parser.advance(&mut observed, &[byte]);
            if std::mem::take(&mut observed.osc_1337_seen) {
                let expected = if self.started { &self.end } else { &self.start };
                if self.tail.len() >= expected.len()
                    && self
                        .tail
                        .iter()
                        .rev()
                        .take(expected.len())
                        .eq(expected.iter().rev())
                {
                    if self.started {
                        self.tail.truncate(self.tail.len() - expected.len());
                        if sink.is_some() {
                            let (front, back) = self.tail.as_slices();
                            push_out(&mut sink, &mut truncated, front);
                            push_out(&mut sink, &mut truncated, back);
                        }
                        self.tail.clear();
                        self.complete = true;
                    } else {
                        self.tail.clear();
                        self.started = true;
                    }
                    continue;
                }
            }
            if self.tail.len() > tail_limit {
                let value = self.tail.pop_front().expect("bounded nonempty tail");
                if self.started {
                    push_out(&mut sink, &mut truncated, &[value]);
                }
            }
        }
        truncated
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_into_handles_bulk_non_bel_chunks_bounded_truncation_and_none_sink() {
        let req = "req-capture-fast-path";
        let start = marker(req, false);
        let end = marker(req, true);

        let mut fence = CaptureFence::new(req);
        let mut sink = Vec::new();
        let mut stream = Vec::new();
        stream.extend_from_slice(b"preamble-before-start");
        stream.extend_from_slice(&start);
        stream.extend_from_slice(b"hello-world-1234567890");
        stream.extend_from_slice(&end);
        stream.extend_from_slice(b"trailing-after-end");

        let truncated = fence.push_into(&stream, Some(&mut sink), 11);
        assert!(truncated);
        assert!(fence.complete());
        assert_eq!(sink, b"hello-world");

        // With `sink = None`, fence must still detect both start and end markers
        // without allocating any output buffer.
        let mut discard_fence = CaptureFence::new(req);
        for chunk in stream.chunks(7) {
            assert!(!discard_fence.push_into(chunk, None, 0));
        }
        assert!(discard_fence.complete());
    }
}
