use std::io::{self, Read, Write};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum IncomingFrame {
    Request {
        id: u64,
        method: String,
        #[serde(default)]
        params: Value,
    },
    Cancel {
        #[serde(rename = "targetId")]
        target_id: u64,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum OutgoingFrame {
    Response {
        id: u64,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<RpcError>,
    },
    Event {
        topic: String,
        payload: Value,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RpcError {
    pub code: String,
    pub message: String,
}

impl RpcError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new("INVALID_PARAMS", message)
    }

    pub fn invalid_path(message: impl Into<String>) -> Self {
        Self::new("INVALID_PATH", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("NOT_FOUND", message)
    }

    pub fn permission_denied(message: impl Into<String>) -> Self {
        Self::new("PERMISSION_DENIED", message)
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new("CONFLICT", message)
    }

    pub fn limit_exceeded(message: impl Into<String>) -> Self {
        Self::new("LIMIT_EXCEEDED", message)
    }

    pub fn cancelled() -> Self {
        Self::new("CANCELLED", "request cancelled")
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new("UNSUPPORTED", message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("INTERNAL", message)
    }
}

impl OutgoingFrame {
    pub fn ok(id: u64, result: Value) -> Self {
        Self::Response {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: u64, error: RpcError) -> Self {
        Self::Response {
            id,
            ok: false,
            result: None,
            error: Some(error),
        }
    }

    pub fn event(topic: impl Into<String>, payload: Value) -> Self {
        Self::Event {
            topic: topic.into(),
            payload,
        }
    }
}

pub fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<IncomingFrame>> {
    let mut len_buf = [0_u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid frame length: {len}"),
        ));
    }
    let mut payload = vec![0_u8; len];
    reader.read_exact(&mut payload)?;
    let frame: IncomingFrame = serde_json::from_slice(&payload)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    Ok(Some(frame))
}

pub fn write_frame<W: Write>(writer: &mut W, frame: &OutgoingFrame) -> io::Result<()> {
    let payload =
        serde_json::to_vec(frame).map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    if payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("outgoing frame exceeds max size: {}", payload.len()),
        ));
    }
    let len = (payload.len() as u32).to_be_bytes();
    writer.write_all(&len)?;
    writer.write_all(&payload)?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn roundtrips_length_prefixed_frames_and_rejects_oversized_header() {
        let req = IncomingFrame::Request {
            id: 42,
            method: "ping".to_string(),
            params: serde_json::json!({}),
        };
        let encoded = serde_json::to_vec(&req).unwrap();
        let mut wire = Vec::new();
        wire.extend_from_slice(&(encoded.len() as u32).to_be_bytes());
        wire.extend_from_slice(&encoded);

        let mut cursor = Cursor::new(wire);
        let decoded = read_frame(&mut cursor).unwrap().unwrap();
        match decoded {
            IncomingFrame::Request { id, method, .. } => {
                assert_eq!(id, 42);
                assert_eq!(method, "ping");
            }
            _ => panic!("expected request frame"),
        }
        assert!(read_frame(&mut cursor).unwrap().is_none());

        let mut oversized = Vec::new();
        oversized.extend_from_slice(&((MAX_FRAME_BYTES as u32) + 1).to_be_bytes());
        let mut bad_cursor = Cursor::new(oversized);
        assert!(read_frame(&mut bad_cursor).is_err());
    }
}
