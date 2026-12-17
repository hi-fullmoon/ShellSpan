//! Display-only request rendezvous. No PTY writer, command, lease or execution facts.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{mpsc, Mutex};
#[cfg(any(windows, test))]
use std::time::Duration;
use std::time::Instant;

const MAX_CELLS: usize = 65_536;
#[cfg(any(windows, test))]
const STALE_RESIZE_GRACE: Duration = Duration::from_millis(250);
type DisplayOriginCells = (Vec<u8>, bool);
#[cfg(any(windows, test))]
type DisplayOriginPending = (DisplayOriginRequest, mpsc::Receiver<DisplayOriginCells>);

#[cfg(windows)]
#[path = "terminal_display_origin_windows.rs"]
pub(crate) mod windows_pipe;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DisplayOriginGeometry {
    pub columns: u16,
    pub rows: u16,
    pub cursor_x: u16,
    pub cursor_y: u16,
}
#[cfg(any(windows, test))]
impl DisplayOriginGeometry {
    fn valid(&self) -> bool {
        self.columns > 0
            && self.rows > 0
            && self.cursor_x < self.columns
            && self.cursor_y < self.rows
    }
}

#[cfg(any(windows, test))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DisplayOriginBinding {
    pub session_id: String,
    pub terminal_session_id: String,
    pub terminal_generation: u64,
    epoch: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DisplayOriginRequest {
    pub session_id: String,
    pub terminal_session_id: String,
    pub terminal_generation: u64,
    pub request_id: String,
    pub request_index: u32,
    pub timeout_ms: u32,
    pub geometry: DisplayOriginGeometry,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DisplayOriginResponse {
    pub request: DisplayOriginRequest,
    #[serde(deserialize_with = "bounded_cell_widths")]
    pub cell_widths: Vec<u8>,
    pub wrap_pending: bool,
}

fn bounded_cell_widths<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<u8>, D::Error> {
    struct Widths;
    impl<'de> serde::de::Visitor<'de> for Widths {
        type Value = Vec<u8>;
        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("at most 65536 cell widths, each 1 or 2")
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(
            self,
            mut sequence: A,
        ) -> Result<Self::Value, A::Error> {
            if sequence.size_hint().is_some_and(|n| n > MAX_CELLS) {
                return Err(serde::de::Error::custom("display origin exceeds bound"));
            }
            let mut values = Vec::new();
            while let Some(value) = sequence.next_element::<u8>()? {
                if values.len() >= MAX_CELLS || !matches!(value, 1 | 2) {
                    return Err(serde::de::Error::custom(
                        "invalid display origin cell widths",
                    ));
                }
                values.push(value);
            }
            Ok(values)
        }
    }
    deserializer.deserialize_seq(Widths)
}

struct Pending {
    request: DisplayOriginRequest,
    deadline: Instant,
    result: mpsc::SyncSender<DisplayOriginCells>,
}
struct Session {
    #[cfg(any(windows, test))]
    binding: DisplayOriginBinding,
    #[cfg(any(windows, test))]
    last_request_index: u32,
    #[cfg(any(windows, test))]
    latest_geometry: Option<(u16, u16)>,
    pending: Option<Pending>,
}
#[derive(Default)]
pub(crate) struct DisplayOriginRegistry {
    sessions: Mutex<HashMap<String, Session>>,
}
impl DisplayOriginRegistry {
    /// Only a verified transport calls this; the UI cannot create a binding.
    #[cfg(any(windows, test))]
    pub(crate) fn bind(
        &self,
        session_id: &str,
        terminal_session_id: &str,
        terminal_generation: u64,
    ) -> Result<DisplayOriginBinding, String> {
        if session_id.is_empty()
            || session_id.len() > 256
            || terminal_session_id.is_empty()
            || terminal_session_id.len() > 256
            || terminal_generation == 0
        {
            return Err("TERMINAL_DISPLAY_ORIGIN_IDENTITY".into());
        }
        let binding = DisplayOriginBinding {
            session_id: session_id.into(),
            terminal_session_id: terminal_session_id.into(),
            terminal_generation,
            epoch: uuid::Uuid::new_v4().to_string(),
        };
        self.sessions
            .lock()
            .map_err(|_| "TERMINAL_DISPLAY_ORIGIN_UNAVAILABLE")?
            .insert(
                session_id.into(),
                Session {
                    binding: binding.clone(),
                    last_request_index: 0,
                    latest_geometry: None,
                    pending: None,
                },
            );
        Ok(binding)
    }

    #[cfg(any(windows, test))]
    pub(crate) fn request(
        &self,
        binding: &DisplayOriginBinding,
        request_index: u32,
        geometry: DisplayOriginGeometry,
        timeout: Duration,
    ) -> Result<DisplayOriginPending, String> {
        if !geometry.valid()
            || request_index == 0
            || request_index > i32::MAX as u32
            || timeout < Duration::from_millis(1)
            || timeout > Duration::from_secs(10)
        {
            return Err("TERMINAL_DISPLAY_ORIGIN_INVALID".into());
        }
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "TERMINAL_DISPLAY_ORIGIN_UNAVAILABLE")?;
        let session = sessions
            .get_mut(&binding.session_id)
            .filter(|s| s.binding == *binding)
            .ok_or("TERMINAL_DISPLAY_ORIGIN_IDENTITY")?;
        if request_index <= session.last_request_index
            || session
                .pending
                .as_ref()
                .is_some_and(|p| p.deadline > Instant::now())
        {
            return Err("TERMINAL_DISPLAY_ORIGIN_BUSY".into());
        }
        let effective_timeout = match session.latest_geometry {
            Some((cols, rows)) if cols != geometry.columns || rows != geometry.rows => {
                timeout.min(STALE_RESIZE_GRACE)
            }
            _ => timeout,
        };
        let request = DisplayOriginRequest {
            session_id: binding.session_id.clone(),
            terminal_session_id: binding.terminal_session_id.clone(),
            terminal_generation: binding.terminal_generation,
            request_id: uuid::Uuid::new_v4().to_string(),
            request_index,
            timeout_ms: effective_timeout.as_millis() as u32,
            geometry,
        };
        let (sender, receiver) = mpsc::sync_channel(1);
        session.last_request_index = request_index;
        session.pending = Some(Pending {
            request: request.clone(),
            deadline: Instant::now() + effective_timeout,
            result: sender,
        });
        Ok((request, receiver))
    }

    #[cfg(any(windows, test))]
    pub(crate) fn seed_initial_geometry(
        &self,
        binding: &DisplayOriginBinding,
        cols: u32,
        rows: u32,
    ) {
        let cols = cols.clamp(1, u16::MAX as u32) as u16;
        let rows = rows.clamp(1, u16::MAX as u32) as u16;
        if let Ok(mut sessions) = self.sessions.lock() {
            if let Some(session) = sessions
                .get_mut(&binding.session_id)
                .filter(|s| s.binding == *binding)
            {
                session.latest_geometry.get_or_insert((cols, rows));
            }
        }
    }

    pub(crate) fn notify_resize(&self, session_id: &str, cols: u32, rows: u32) {
        #[cfg(any(windows, test))]
        {
            let cols = cols.clamp(1, u16::MAX as u32) as u16;
            let rows = rows.clamp(1, u16::MAX as u32) as u16;
            if let Ok(mut sessions) = self.sessions.lock() {
                if let Some(session) = sessions.get_mut(session_id) {
                    session.latest_geometry = Some((cols, rows));
                    if let Some(pending) = session.pending.as_mut() {
                        if pending.request.geometry.columns != cols
                            || pending.request.geometry.rows != rows
                        {
                            let shortened = Instant::now() + STALE_RESIZE_GRACE;
                            if shortened < pending.deadline {
                                pending.deadline = shortened;
                            }
                        }
                    }
                }
            }
        }
        #[cfg(not(any(windows, test)))]
        {
            let _ = (session_id, cols, rows);
        }
    }

    #[cfg(any(windows, test))]
    pub(crate) fn pending_deadline(
        &self,
        binding: &DisplayOriginBinding,
        request_id: &str,
    ) -> Option<Instant> {
        let sessions = self.sessions.lock().ok()?;
        let session = sessions
            .get(&binding.session_id)
            .filter(|s| s.binding == *binding)?;
        session
            .pending
            .as_ref()
            .filter(|p| p.request.request_id == request_id)
            .map(|p| p.deadline)
    }

    #[cfg(any(windows, test))]
    pub(crate) fn is_stale_geometry(
        &self,
        binding: &DisplayOriginBinding,
        geometry: &DisplayOriginGeometry,
    ) -> bool {
        self.sessions.lock().ok().is_some_and(|sessions| {
            sessions
                .get(&binding.session_id)
                .filter(|s| s.binding == *binding)
                .and_then(|s| s.latest_geometry)
                .is_some_and(|(cols, rows)| cols != geometry.columns || rows != geometry.rows)
        })
    }

    pub(crate) fn respond(&self, response: DisplayOriginResponse) -> Result<(), String> {
        if response.cell_widths.len() > MAX_CELLS
            || response.cell_widths.iter().any(|w| !matches!(w, 1 | 2))
            || (response.wrap_pending
                && (response.cell_widths.is_empty()
                    || response.request.geometry.cursor_x.checked_add(1)
                        != Some(response.request.geometry.columns)))
        {
            return Err("TERMINAL_DISPLAY_ORIGIN_INVALID".into());
        }
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "TERMINAL_DISPLAY_ORIGIN_UNAVAILABLE")?;
        let session = sessions
            .get_mut(&response.request.session_id)
            .ok_or("TERMINAL_DISPLAY_ORIGIN_IDENTITY")?;
        let pending = session
            .pending
            .as_ref()
            .ok_or("TERMINAL_DISPLAY_ORIGIN_STALE")?;
        if pending.request != response.request {
            return Err("TERMINAL_DISPLAY_ORIGIN_IDENTITY".into());
        }
        if Instant::now() >= pending.deadline {
            session.pending.take();
            return Err("TERMINAL_DISPLAY_ORIGIN_STALE".into());
        }
        let pending = session
            .pending
            .take()
            .ok_or("TERMINAL_DISPLAY_ORIGIN_STALE")?;
        pending
            .result
            .send((response.cell_widths, response.wrap_pending))
            .map_err(|_| "TERMINAL_DISPLAY_ORIGIN_STALE".into())
    }

    #[cfg(any(windows, test))]
    pub(crate) fn cancel(&self, binding: &DisplayOriginBinding, request_id: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            if let Some(session) = sessions
                .get_mut(&binding.session_id)
                .filter(|s| s.binding == *binding)
            {
                if session
                    .pending
                    .as_ref()
                    .is_some_and(|p| p.request.request_id == request_id)
                {
                    session.pending.take();
                }
            }
        }
    }
    #[cfg(any(windows, test))]
    pub(crate) fn unbind(&self, binding: &DisplayOriginBinding) {
        if let Ok(mut sessions) = self.sessions.lock() {
            if sessions
                .get(&binding.session_id)
                .is_some_and(|s| s.binding == *binding)
            {
                sessions.remove(&binding.session_id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unsolicited_response_cannot_create_a_display_binding() {
        let registry = DisplayOriginRegistry::default();
        let request = DisplayOriginRequest {
            session_id: "unbound-ui".into(),
            terminal_session_id: "unbound-terminal".into(),
            terminal_generation: 1,
            request_id: uuid::Uuid::new_v4().to_string(),
            request_index: 1,
            timeout_ms: 1000,
            geometry: geometry(),
        };
        assert_eq!(
            registry.respond(DisplayOriginResponse {
                request,
                cell_widths: vec![1, 2],
                wrap_pending: false,
            }),
            Err("TERMINAL_DISPLAY_ORIGIN_IDENTITY".into())
        );
        assert!(registry.sessions.lock().unwrap().is_empty());
    }

    fn geometry() -> DisplayOriginGeometry {
        DisplayOriginGeometry {
            columns: 47,
            rows: 33,
            cursor_x: 14,
            cursor_y: 3,
        }
    }
    #[test]
    fn reply_is_exact_once_and_wrong_identity_does_not_consume_pending() {
        let registry = DisplayOriginRegistry::default();
        let binding = registry.bind("ui", "terminal", 4).unwrap();
        let (request, receiver) = registry
            .request(&binding, 1, geometry(), Duration::from_secs(1))
            .unwrap();
        let mut wrong = request.clone();
        wrong.terminal_generation += 1;
        assert!(registry
            .respond(DisplayOriginResponse {
                request: wrong,
                cell_widths: vec![1, 2],
                wrap_pending: false,
            })
            .is_err());
        registry
            .respond(DisplayOriginResponse {
                request: request.clone(),
                cell_widths: vec![1, 2],
                wrap_pending: false,
            })
            .unwrap();
        assert_eq!(receiver.recv().unwrap(), (vec![1, 2], false));
        assert!(registry
            .respond(DisplayOriginResponse {
                request,
                cell_widths: vec![1],
                wrap_pending: false,
            })
            .is_err());
    }
    #[test]
    fn replacement_and_close_cancel_only_the_current_binding() {
        let registry = DisplayOriginRegistry::default();
        let old = registry.bind("ui", "terminal", 1).unwrap();
        let (_, old_receiver) = registry
            .request(&old, 1, geometry(), Duration::from_secs(1))
            .unwrap();
        let new = registry.bind("ui", "terminal", 2).unwrap();
        assert!(old_receiver.recv().is_err());
        registry.unbind(&old);
        let (request, receiver) = registry
            .request(&new, 1, geometry(), Duration::from_secs(1))
            .unwrap();
        registry.cancel(&old, &request.request_id);
        registry
            .respond(DisplayOriginResponse {
                request,
                cell_widths: vec![],
                wrap_pending: false,
            })
            .unwrap();
        assert!(receiver.recv().unwrap().0.is_empty());
        let (_, receiver) = registry
            .request(&new, 2, geometry(), Duration::from_secs(1))
            .unwrap();
        registry.unbind(&new);
        assert!(receiver.recv().is_err());
    }
    #[test]
    fn malformed_busy_stale_and_oversized_observations_do_not_enter_other_state() {
        let registry = DisplayOriginRegistry::default();
        let binding = registry.bind("ui", "terminal", 1).unwrap();
        let mut invalid = geometry();
        invalid.cursor_x = invalid.columns;
        assert!(registry
            .request(&binding, 1, invalid, Duration::from_secs(1))
            .is_err());
        let (request, receiver) = registry
            .request(&binding, 1, geometry(), Duration::from_secs(1))
            .unwrap();
        assert!(registry
            .request(&binding, 2, geometry(), Duration::from_secs(1))
            .is_err());
        for values in [vec![0], vec![3], vec![1; MAX_CELLS + 1]] {
            assert!(registry
                .respond(DisplayOriginResponse {
                    request: request.clone(),
                    cell_widths: values,
                    wrap_pending: false,
                })
                .is_err());
        }
        assert!(receiver.try_recv().is_err());
        registry.cancel(&binding, &request.request_id);
        assert!(receiver.recv().is_err());
        assert!(registry
            .request(&binding, 1, geometry(), Duration::from_secs(1))
            .is_err());
        let (request, receiver) = registry
            .request(&binding, 2, geometry(), Duration::from_secs(1))
            .unwrap();
        registry
            .sessions
            .lock()
            .unwrap()
            .get_mut("ui")
            .unwrap()
            .pending
            .as_mut()
            .unwrap()
            .deadline = Instant::now();
        assert!(registry
            .respond(DisplayOriginResponse {
                request,
                cell_widths: vec![1],
                wrap_pending: false,
            })
            .is_err());
        assert!(receiver.recv().is_err());
    }
    #[test]
    fn wire_decoder_rejects_extra_fields_and_invalid_widths_before_accumulation() {
        let registry = DisplayOriginRegistry::default();
        let binding = registry.bind("ui", "terminal", 1).unwrap();
        let (request, _) = registry
            .request(&binding, 1, geometry(), Duration::from_secs(1))
            .unwrap();
        let valid = serde_json::json!({"request":request,"cellWidths":[1,2],"wrapPending":false});
        assert!(serde_json::from_value::<DisplayOriginResponse>(valid.clone()).is_ok());
        for bad in [
            serde_json::json!([0]),
            serde_json::json!([3]),
            serde_json::json!([-1]),
            serde_json::json!(["1"]),
            serde_json::json!(vec![1; MAX_CELLS + 1]),
        ] {
            let mut value = valid.clone();
            value["cellWidths"] = bad;
            assert!(serde_json::from_value::<DisplayOriginResponse>(value).is_err());
        }
        let mut missing = valid.clone();
        missing.as_object_mut().unwrap().remove("wrapPending");
        assert!(serde_json::from_value::<DisplayOriginResponse>(missing).is_err());
        let mut invalid_flag = valid.clone();
        invalid_flag["wrapPending"] = serde_json::json!(1);
        assert!(serde_json::from_value::<DisplayOriginResponse>(invalid_flag).is_err());
        let mut extra = valid;
        extra["sourceText"] = serde_json::json!("MUST_NOT_ENTER");
        assert!(serde_json::from_value::<DisplayOriginResponse>(extra).is_err());
    }

    #[test]
    fn pending_wrap_flag_is_display_only_and_requires_the_final_visible_column() {
        let registry = DisplayOriginRegistry::default();
        let binding = registry.bind("ui", "terminal", 1).unwrap();
        let (request, receiver) = registry
            .request(&binding, 1, geometry(), Duration::from_secs(1))
            .unwrap();
        let mut malformed = request.clone();
        malformed.geometry.cursor_x = u16::MAX;
        assert!(registry
            .respond(DisplayOriginResponse {
                request: malformed,
                cell_widths: vec![1],
                wrap_pending: true,
            })
            .is_err());
        assert!(registry
            .respond(DisplayOriginResponse {
                request: request.clone(),
                cell_widths: vec![1, 2],
                wrap_pending: true
            })
            .is_err());
        assert!(receiver.try_recv().is_err());
        registry
            .respond(DisplayOriginResponse {
                request,
                cell_widths: vec![1, 2],
                wrap_pending: false,
            })
            .unwrap();
        assert_eq!(receiver.recv().unwrap(), (vec![1, 2], false));
        let mut final_column = geometry();
        final_column.cursor_x = final_column.columns - 1;
        let (request, receiver) = registry
            .request(&binding, 2, final_column.clone(), Duration::from_secs(1))
            .unwrap();
        assert!(registry
            .respond(DisplayOriginResponse {
                request: request.clone(),
                cell_widths: vec![],
                wrap_pending: true
            })
            .is_err());
        registry
            .respond(DisplayOriginResponse {
                request,
                cell_widths: vec![1; final_column.columns as usize],
                wrap_pending: true,
            })
            .unwrap();
        assert_eq!(
            receiver.recv().unwrap(),
            (vec![1; final_column.columns as usize], true)
        );
    }

    #[test]
    fn cancelled_timeout_allows_subsequent_request_on_same_binding() {
        let registry = DisplayOriginRegistry::default();
        let binding = registry.bind("ui", "terminal", 3).unwrap();
        let (first, first_receiver) = registry
            .request(&binding, 1, geometry(), Duration::from_secs(8))
            .unwrap();
        assert_eq!(first.timeout_ms, 8_000);
        registry.cancel(&binding, &first.request_id);
        assert!(first_receiver.recv().is_err());
        assert_eq!(
            registry.respond(DisplayOriginResponse {
                request: first,
                cell_widths: vec![1, 1],
                wrap_pending: false,
            }),
            Err("TERMINAL_DISPLAY_ORIGIN_STALE".into())
        );

        let (second, second_receiver) = registry
            .request(&binding, 2, geometry(), Duration::from_secs(8))
            .unwrap();
        registry
            .respond(DisplayOriginResponse {
                request: second,
                cell_widths: vec![1, 2, 1],
                wrap_pending: false,
            })
            .unwrap();
        assert_eq!(second_receiver.recv().unwrap(), (vec![1, 2, 1], false));
    }

    #[test]
    fn resize_notification_shortens_stale_geometry_wait_without_binding_unbound_sessions() {
        let registry = DisplayOriginRegistry::default();
        registry.notify_resize("unbound-ui", 119, 49);
        assert!(registry.sessions.lock().unwrap().is_empty());

        let binding = registry.bind("ui", "terminal", 4).unwrap();
        let (pending_req, _pending_rx) = registry
            .request(&binding, 1, geometry(), Duration::from_secs(8))
            .unwrap();
        let before = registry
            .pending_deadline(&binding, &pending_req.request_id)
            .unwrap();
        // Matching resize leaves the 8s deadline intact.
        registry.notify_resize("ui", 47, 33);
        assert!(!registry.is_stale_geometry(&binding, &geometry()));
        assert_eq!(
            registry
                .pending_deadline(&binding, &pending_req.request_id)
                .unwrap(),
            before
        );
        // Divergent resize shortens the pending stale-geometry deadline to the grace window.
        registry.notify_resize("ui", 119, 49);
        assert!(registry.is_stale_geometry(&binding, &geometry()));
        let after = registry
            .pending_deadline(&binding, &pending_req.request_id)
            .unwrap();
        assert!(after < before);
        assert!(after.saturating_duration_since(Instant::now()) <= STALE_RESIZE_GRACE);

        registry.cancel(&binding, &pending_req.request_id);
        // A follow-up request still carrying the old geometry gets the shortened grace timeout.
        let (stale_req, _stale_rx) = registry
            .request(&binding, 2, geometry(), Duration::from_secs(8))
            .unwrap();
        assert_eq!(stale_req.timeout_ms, STALE_RESIZE_GRACE.as_millis() as u32);
        registry.cancel(&binding, &stale_req.request_id);

        // A retry carrying the new resized geometry receives the full 8s timeout.
        let resized = DisplayOriginGeometry {
            columns: 119,
            rows: 49,
            cursor_x: 24,
            cursor_y: 2,
        };
        let (fresh_req, fresh_rx) = registry
            .request(&binding, 3, resized.clone(), Duration::from_secs(8))
            .unwrap();
        assert!(!registry.is_stale_geometry(&binding, &resized));
        assert_eq!(fresh_req.timeout_ms, 8_000);
        registry
            .respond(DisplayOriginResponse {
                request: fresh_req,
                cell_widths: vec![1; 24],
                wrap_pending: false,
            })
            .unwrap();
        assert_eq!(fresh_rx.recv().unwrap(), (vec![1; 24], false));
        registry.unbind(&binding);
        assert!(!registry.is_stale_geometry(&binding, &geometry()));
    }

    #[test]
    fn seed_initial_geometry_tracks_pre_bind_resize_without_overwriting_newer_resizes() {
        let registry = DisplayOriginRegistry::default();
        let binding = registry.bind("ui", "terminal", 5).unwrap();
        // Seeding reflects a resize already applied to the broker before bind() completed.
        registry.seed_initial_geometry(&binding, 119, 49);
        assert!(registry.is_stale_geometry(&binding, &geometry()));
        let (stale_req, _stale_rx) = registry
            .request(&binding, 1, geometry(), Duration::from_secs(8))
            .unwrap();
        assert_eq!(stale_req.timeout_ms, STALE_RESIZE_GRACE.as_millis() as u32);
        registry.cancel(&binding, &stale_req.request_id);

        // A live resize notification takes precedence over any later seed call.
        registry.notify_resize("ui", 140, 55);
        registry.seed_initial_geometry(&binding, 80, 24);
        let latest = DisplayOriginGeometry {
            columns: 140,
            rows: 55,
            cursor_x: 10,
            cursor_y: 1,
        };
        assert!(!registry.is_stale_geometry(&binding, &latest));
        let (fresh_req, _fresh_rx) = registry
            .request(&binding, 2, latest, Duration::from_secs(8))
            .unwrap();
        assert_eq!(fresh_req.timeout_ms, 8_000);
        registry.cancel(&binding, &fresh_req.request_id);

        // A stale binding cannot seed a replacement session.
        let replacement = registry.bind("ui", "terminal", 6).unwrap();
        registry.seed_initial_geometry(&binding, 119, 49);
        assert!(!registry.is_stale_geometry(&replacement, &geometry()));
    }
}
