//! Image admission owns bytes; durable events own only verified immutable references.
use std::collections::{BTreeMap, HashMap, HashSet};
#[cfg(unix)]
use std::fs::File;
use std::fs::{self, OpenOptions};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use image::{AnimationDecoder, DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::{ModelMessage, ModelRequest};
use crate::ai::AiProviderConfig;

mod color;
#[cfg(test)]
mod color_tests;

#[cfg(test)]
mod operation_tests {
    use super::*;

    #[test]
    fn completed_image_operations_do_not_accumulate_and_live_leases_share_cancellation() {
        let store = ImageStore::default();
        for index in 0..2050 {
            drop(
                store
                    .begin_operation(&ImageOperation {
                        session_id: "images".into(),
                        client_operation_id: format!("operation-{index}"),
                    })
                    .unwrap(),
            );
        }
        assert!(store.operations.lock().unwrap().entries.is_empty());

        let operation = ImageOperation {
            session_id: "images".into(),
            client_operation_id: "cancelled".into(),
        };
        let first = store.begin_operation(&operation).unwrap();
        let duplicate = store.begin_operation(&operation).unwrap();
        store.cancel_operation(&operation).unwrap();
        assert!(first.token.is_cancelled());
        assert!(duplicate.token.is_cancelled());
        drop(first);
        drop(duplicate);
        assert!(store
            .begin_operation(&operation)
            .unwrap()
            .token
            .is_cancelled());
        {
            let mut operations = store.operations.lock().unwrap();
            operations
                .entries
                .values_mut()
                .next()
                .unwrap()
                .cancelled_until = Some(Instant::now());
        }
        assert!(!store
            .begin_operation(&operation)
            .unwrap()
            .token
            .is_cancelled());
        assert!(store.operations.lock().unwrap().entries.is_empty());
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VisionContract {
    pub version: u32,
    pub source_mime_types: Vec<String>,
    pub max_source_bytes: usize,
    pub max_batch_bytes: usize,
    pub max_images: usize,
    pub max_source_pixels: u64,
    pub max_source_dimension: u32,
    pub max_decode_bytes: u64,
    pub max_frames: usize,
    pub max_normalized_pixels: u64,
    pub max_normalized_dimension: u32,
    pub max_normalized_bytes: usize,
}
pub(crate) static VISION: LazyLock<VisionContract> = LazyLock::new(|| {
    let value: VisionContract =
        serde_json::from_str(include_str!("../../../src/lib/ai/vision-contract.json"))
            .expect("shared vision contract");
    assert_eq!(value.version, 1);
    assert_eq!(value.max_frames, 1);
    value
});
pub(crate) fn vision_route(
    provider: &AiProviderConfig,
) -> Result<crate::llm::catalog::VisionBudget, String> {
    let model = crate::llm::catalog::resolve(provider)
        .map_err(|e| format!("IMAGE_MODEL_UNSUPPORTED: {e}"))?;
    model
        .vision
        .clone()
        .ok_or_else(|| "IMAGE_MODEL_UNSUPPORTED: image input is not enabled for this model".into())
}

pub(super) fn request_image_refs(request: &ModelRequest) -> impl Iterator<Item = &ImageRef> {
    request.messages.iter().flat_map(|message| match message {
        ModelMessage::UserImages { images, .. } => images.as_slice(),
        _ => &[],
    })
}

pub(super) fn validate_request_image_budget<'a>(
    route: &crate::llm::catalog::VisionBudget,
    images: impl Iterator<Item = &'a ImageRef>,
) -> Result<(), String> {
    let (count, bytes) = images.fold((0, 0), |(count, bytes), image| {
        (count + 1, bytes + image.bytes)
    });
    if count > route.max_request_images || bytes > route.max_request_image_bytes {
        return Err("IMAGE_REQUEST_BUDGET: image count or bytes exceed the model limit".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImageRef {
    pub version: u32,
    pub sha256: String,
    pub media_type: String,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
    pub name: String,
}
impl ImageRef {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.version != 1
            || self.sha256.len() != 64
            || !self
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || self.media_type != "image/png"
            || self.bytes == 0
            || self.bytes > VISION.max_normalized_bytes as u64
            || self.width == 0
            || self.height == 0
            || u64::from(self.width) * u64::from(self.height) > VISION.max_normalized_pixels
            || self.width.max(self.height) > VISION.max_normalized_dimension
            || clean_name(&self.name)? != self.name
        {
            return Err("IMAGE_REFERENCE_INVALID".into());
        }
        Ok(())
    }
}
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImageUpload {
    pub media_type: String,
    pub data: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InboxImageEdit {
    pub(crate) kept: Vec<ImageRef>,
    pub(crate) added: Vec<ImageUpload>,
}

impl InboxImageEdit {
    pub(crate) fn fingerprint(&self) -> Result<String, String> {
        if self.kept.len().saturating_add(self.added.len()) > VISION.max_images {
            return Err("IMAGE_COUNT_LIMIT".into());
        }
        if !self.added.is_empty() {
            validate_upload_envelope(&self.added)?;
        }
        for reference in &self.kept {
            reference.validate()?;
        }
        Ok(digest(
            &serde_json::to_vec(self).map_err(|e| e.to_string())?,
        ))
    }
}
pub(crate) fn validate_upload_envelope(uploads: &[ImageUpload]) -> Result<(), String> {
    if uploads.is_empty() || uploads.len() > VISION.max_images {
        return Err("IMAGE_COUNT_LIMIT".into());
    }
    let mut total = 0usize;
    for upload in uploads {
        if upload.data.len() > VISION.max_source_bytes.div_ceil(3) * 4 {
            return Err("IMAGE_SOURCE_LIMIT".into());
        }
        clean_name(&upload.name)?;
        total = total
            .checked_add(upload.data.len())
            .ok_or("IMAGE_BATCH_LIMIT")?;
    }
    if total > VISION.max_batch_bytes.div_ceil(3) * 4 + uploads.len() * 4 {
        return Err("IMAGE_BATCH_LIMIT".into());
    }
    Ok(())
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImageSubmission {
    pub session_id: String,
    pub client_operation_id: String,
    pub content: String,
    pub lane: super::AgentInboxLane,
    pub images: Vec<ImageUpload>,
    #[serde(default)]
    pub terminal_context: Option<super::AgentTerminalContextSnapshot>,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImageOperation {
    pub session_id: String,
    pub client_operation_id: String,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImagePreviewRequest {
    pub session_id: String,
    pub sha256: String,
}

pub(crate) fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn clean_name(name: &str) -> Result<String, String> {
    if name.len() > 256 || name.chars().any(char::is_control) {
        return Err("IMAGE_NAME_INVALID: maximum 256 UTF-8 bytes; no control characters".into());
    }
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let leaf = if leaf.is_empty() { "image.png" } else { leaf };
    Ok(crate::redaction::redact_sensitive_text(leaf))
}
fn cancelled(token: &CancellationToken) -> Result<(), String> {
    if token.is_cancelled() {
        Err("IMAGE_CANCELLED".into())
    } else {
        Ok(())
    }
}
fn image_error(error: impl std::fmt::Display) -> String {
    format!("IMAGE_INVALID: {error}")
}

fn validate_jpeg_headers(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 4 || bytes[..2] != [0xff, 0xd8] {
        return Err("IMAGE_INVALID_JPEG_SEGMENT".into());
    }
    // Four-component (CMYK/YCCK) JPEGs have no unambiguous sRGB interpretation here.
    let mut offset = 2;
    let mut seen_sos = false;
    while offset + 2 <= bytes.len() && bytes[offset] == 0xff {
        let marker = bytes[offset + 1];
        if marker == 0xda {
            if offset + 4 > bytes.len() {
                return Err("IMAGE_INVALID_JPEG_SEGMENT".into());
            }
            let len =
                u16::from_be_bytes(bytes[offset + 2..offset + 4].try_into().unwrap()) as usize;
            if len < 2 || offset + 2 + len > bytes.len() {
                return Err("IMAGE_INVALID_JPEG_SEGMENT".into());
            }
            seen_sos = true;
            break;
        }
        if marker == 0xd9 || marker == 0x00 {
            return Err("IMAGE_INVALID_JPEG_SEGMENT".into());
        }
        if marker == 0xff {
            offset += 1;
            continue;
        }
        // Standalone markers (TEM, RST0..RST7, SOI) carry no 2-byte length field.
        if marker == 0x01 || matches!(marker, 0xd0..=0xd8) {
            offset += 2;
            continue;
        }
        if offset + 4 > bytes.len() {
            return Err("IMAGE_INVALID_JPEG_SEGMENT".into());
        }
        let len = u16::from_be_bytes(bytes[offset + 2..offset + 4].try_into().unwrap()) as usize;
        if len < 2 || offset + 2 + len > bytes.len() {
            return Err("IMAGE_INVALID_JPEG_SEGMENT".into());
        }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf)
            && (len < 8 || bytes[offset + 9] > 3)
        {
            return Err("IMAGE_COLOR_PROFILE_UNSUPPORTED".into());
        }
        offset += 2 + len;
    }
    if !seen_sos {
        return Err("IMAGE_CONTAINER_TRUNCATED_OR_TRAILING".into());
    }
    Ok(())
}

/// Bound decoding and reject animation; convert supported ICC profiles to sRGB before resizing.
/// Unprofiled RGB/gray samples default to sRGB. Apply EXIF orientation and remove metadata only
/// after colour conversion; the persisted representation remains an 8-bit RGBA PNG.
fn normalize(
    upload: &ImageUpload,
    token: &CancellationToken,
) -> Result<(ImageRef, Vec<u8>), String> {
    cancelled(token)?;
    if !VISION.source_mime_types.contains(&upload.media_type) {
        return Err("IMAGE_MIME_UNSUPPORTED".into());
    }
    if upload.data.is_empty() {
        return Err("IMAGE_INVALID: empty image payload".into());
    }
    if upload.data.len() > VISION.max_source_bytes.div_ceil(3) * 4 {
        return Err("IMAGE_SOURCE_LIMIT".into());
    }
    let bytes = STANDARD.decode(&upload.data).map_err(image_error)?;
    if bytes.len() > VISION.max_source_bytes || STANDARD.encode(&bytes) != upload.data {
        return Err("IMAGE_BASE64_INVALID_OR_TOO_LARGE".into());
    }
    let format = image::guess_format(&bytes).map_err(image_error)?;
    if !matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP | ImageFormat::Gif
    ) || format.to_mime_type() != upload.media_type
    {
        return Err("IMAGE_MIME_MISMATCH".into());
    }
    let decode_bytes: &[u8] = if format == ImageFormat::WebP {
        if bytes.len() < 12 {
            return Err("IMAGE_CONTAINER_TRUNCATED_OR_TRAILING".into());
        }
        let riff_end = (u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize)
            .checked_add(8)
            .ok_or("IMAGE_CONTAINER_TRUNCATED_OR_TRAILING")?;
        if riff_end < 12 || riff_end > bytes.len() {
            return Err("IMAGE_CONTAINER_TRUNCATED_OR_TRAILING".into());
        }
        &bytes[..riff_end]
    } else if format == ImageFormat::Gif {
        let trimmed_end = bytes
            .iter()
            .rposition(|&b| b != 0)
            .map_or(0, |index| index + 1);
        if trimmed_end == 0 || bytes[trimmed_end - 1] != 0x3b {
            return Err("IMAGE_CONTAINER_TRUNCATED_OR_TRAILING".into());
        }
        &bytes[..trimmed_end]
    } else {
        &bytes
    };
    if format == ImageFormat::Jpeg {
        validate_jpeg_headers(decode_bytes)?;
    }
    let mut reader = ImageReader::with_format(Cursor::new(decode_bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(VISION.max_source_dimension);
    limits.max_image_height = Some(VISION.max_source_dimension);
    limits.max_alloc = Some(VISION.max_decode_bytes);
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder().map_err(image_error)?;
    let (width, height) = decoder.dimensions();
    if width == 0
        || height == 0
        || u64::from(width) * u64::from(height) > VISION.max_source_pixels
        || decoder.total_bytes() > VISION.max_decode_bytes
    {
        return Err("IMAGE_PIXEL_LIMIT".into());
    }
    let profile = decoder.icc_profile().map_err(color::error)?;
    let profile = profile.as_deref().map(color::parse).transpose()?;
    if format == ImageFormat::Png {
        color::validate_png(decode_bytes, profile.is_some(), token)?;
    }
    if format == ImageFormat::WebP
        && image::codecs::webp::WebPDecoder::new(Cursor::new(decode_bytes))
            .map_err(image_error)?
            .has_animation()
    {
        return Err("IMAGE_ANIMATION_UNSUPPORTED".into());
    }
    if format == ImageFormat::Gif {
        let mut gif =
            image::codecs::gif::GifDecoder::new(Cursor::new(decode_bytes)).map_err(image_error)?;
        gif.set_limits(limits).map_err(image_error)?;
        let mut frames = gif.into_frames();
        frames
            .next()
            .ok_or("IMAGE_INVALID_EMPTY_GIF")?
            .map_err(image_error)?;
        if frames.next().transpose().map_err(image_error)?.is_some() {
            return Err("IMAGE_ANIMATION_UNSUPPORTED".into());
        }
    }
    let orientation = decoder.orientation().map_err(image_error)?;
    let mut raster = DynamicImage::from_decoder(decoder).map_err(image_error)?;
    cancelled(token)?;
    if let Some(profile) = profile {
        raster = color::to_srgb(raster, &profile, token)?;
    }
    raster.apply_orientation(orientation);
    let scale = ((VISION.max_normalized_pixels as f64
        / (raster.width() as f64 * raster.height() as f64))
        .sqrt())
    .min(VISION.max_normalized_dimension as f64 / raster.width().max(raster.height()) as f64)
    .min(1.0);
    if scale < 1.0 {
        raster = raster.resize_exact(
            (raster.width() as f64 * scale).floor().max(1.0) as u32,
            (raster.height() as f64 * scale).floor().max(1.0) as u32,
            image::imageops::FilterType::Triangle,
        );
    }
    raster = DynamicImage::ImageRgba8(raster.to_rgba8());
    let mut output = Cursor::new(Vec::new());
    raster
        .write_to(&mut output, ImageFormat::Png)
        .map_err(image_error)?;
    let output = output.into_inner();
    let reference = ImageRef {
        version: 1,
        sha256: digest(&output),
        media_type: "image/png".into(),
        bytes: output.len() as u64,
        width: raster.width(),
        height: raster.height(),
        name: clean_name(&upload.name)?,
    };
    reference.validate()?;
    cancelled(token)?;
    Ok((reference, output))
}

#[derive(Default)]
struct ImageStoreInner {
    root: Option<PathBuf>,
}

const CANCELLED_OPERATION_RETENTION: Duration = Duration::from_secs(5 * 60);
type ImageOperationKey = (String, String);

#[derive(Default)]
struct ImageOperationState {
    token: CancellationToken,
    users: usize,
    cancelled_until: Option<Instant>,
}

impl ImageOperationState {
    fn cancel(&mut self) {
        self.token.cancel();
        self.cancelled_until = Some(Instant::now() + CANCELLED_OPERATION_RETENTION);
    }
}

#[derive(Default)]
struct ImageOperations {
    entries: HashMap<ImageOperationKey, ImageOperationState>,
}

impl ImageOperations {
    fn prune(&mut self) {
        let now = Instant::now();
        self.entries.retain(|_, state| {
            state.users != 0 || state.cancelled_until.is_some_and(|deadline| deadline > now)
        });
    }
}

pub(crate) struct ImageOperationLease {
    store: ImageStore,
    key: ImageOperationKey,
    pub(crate) token: CancellationToken,
}

impl Drop for ImageOperationLease {
    fn drop(&mut self) {
        if let Ok(mut operations) = self.store.operations.lock() {
            if let Some(state) = operations.entries.get_mut(&self.key) {
                state.users -= 1;
                if state.users == 0 && state.cancelled_until.is_none() {
                    operations.entries.remove(&self.key);
                }
            }
        }
    }
}

#[derive(Clone)]
pub(crate) struct ImageStore {
    inner: Arc<Mutex<ImageStoreInner>>,
    imports: Arc<tokio::sync::Semaphore>,
    blobs: Arc<Mutex<()>>,
    /// Held across the final Inbox append, linearizing cancellation with commit.
    operations: Arc<Mutex<ImageOperations>>,
    #[cfg(test)]
    pub(crate) observer: Arc<Mutex<Option<ImageBoundaryObserver>>>,
}
impl Default for ImageStore {
    fn default() -> Self {
        Self {
            inner: Arc::default(),
            imports: Arc::new(tokio::sync::Semaphore::new(2)),
            blobs: Arc::default(),
            operations: Arc::default(),
            #[cfg(test)]
            observer: Arc::default(),
        }
    }
}
#[cfg(test)]
type ImageBoundaryObserver = Arc<dyn Fn(&str) + Send + Sync>;
impl ImageStore {
    pub(crate) fn import_permit(&self) -> Result<tokio::sync::OwnedSemaphorePermit, String> {
        self.imports
            .clone()
            .try_acquire_owned()
            .map_err(|_| "IMAGE_IMPORT_BUSY: retry after the current import".into())
    }
    pub(crate) fn boundary(&self, stage: &str, token: &CancellationToken) -> Result<(), String> {
        #[cfg(test)]
        if let Some(observer) = self.observer.lock().unwrap().clone() {
            observer(stage);
        }
        let _ = stage;
        cancelled(token)
    }
    pub(crate) fn configure(&self, root: &Path) -> Result<(), String> {
        let root = crate::storage_layout::StorageLayout::new(root).agent_images_dir();
        let mut inner = self.inner.lock().map_err(|_| "IMAGE_STORE_UNAVAILABLE")?;
        if let Some(existing) = &inner.root {
            return if *existing == root {
                Ok(())
            } else {
                Err("IMAGE_ROOT_CHANGED".into())
            };
        }
        fs::create_dir_all(&root).map_err(image_error)?;
        if fs::symlink_metadata(&root)
            .map_err(image_error)?
            .file_type()
            .is_symlink()
        {
            return Err("IMAGE_ROOT_SYMLINK".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).map_err(image_error)?;
        }
        inner.root = Some(root);
        Ok(())
    }
    fn root(&self) -> Result<PathBuf, String> {
        self.inner
            .lock()
            .map_err(|_| "IMAGE_STORE_UNAVAILABLE")?
            .root
            .clone()
            .ok_or_else(|| "IMAGE_STORE_NOT_CONFIGURED".into())
    }
    fn operation_key(operation: &ImageOperation) -> Result<ImageOperationKey, String> {
        super::session::validate_identifier(&operation.session_id, "sessionId")?;
        super::session::validate_identifier(&operation.client_operation_id, "clientOperationId")?;
        Ok((
            operation.session_id.clone(),
            operation.client_operation_id.clone(),
        ))
    }

    pub(crate) fn begin_operation(
        &self,
        operation: &ImageOperation,
    ) -> Result<ImageOperationLease, String> {
        let key = Self::operation_key(operation)?;
        let mut operations = self
            .operations
            .lock()
            .map_err(|_| "IMAGE_OPERATION_UNAVAILABLE")?;
        operations.prune();
        let state = operations.entries.entry(key.clone()).or_default();
        state.users += 1;
        Ok(ImageOperationLease {
            store: self.clone(),
            key,
            token: state.token.clone(),
        })
    }

    pub(crate) fn cancel_operation(&self, operation: &ImageOperation) -> Result<(), String> {
        let key = Self::operation_key(operation)?;
        let mut operations = self
            .operations
            .lock()
            .map_err(|_| "IMAGE_OPERATION_UNAVAILABLE")?;
        operations.prune();
        operations.entries.entry(key).or_default().cancel();
        Ok(())
    }

    pub(crate) fn commit_operation<T>(
        &self,
        operation: &ImageOperationLease,
        commit: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _operations = self
            .operations
            .lock()
            .map_err(|_| "IMAGE_OPERATION_UNAVAILABLE")?;
        cancelled(&operation.token)?;
        commit()
    }

    pub(crate) fn cancel_session(&self, session: &str) -> Result<(), String> {
        let mut operations = self
            .operations
            .lock()
            .map_err(|_| "IMAGE_OPERATION_UNAVAILABLE")?;
        operations.prune();
        for ((id, _), state) in &mut operations.entries {
            if id == session && state.users != 0 {
                state.cancel();
            }
        }
        Ok(())
    }

    pub(crate) fn lock_blobs(&self) -> Result<MutexGuard<'_, ()>, String> {
        self.blobs
            .lock()
            .map_err(|_| "IMAGE_STORE_UNAVAILABLE".into())
    }

    pub(crate) fn normalize_draft(
        &self,
        uploads: &[ImageUpload],
    ) -> Result<Vec<ImageUpload>, String> {
        Ok(self
            .normalize_uploads(uploads, &CancellationToken::new())?
            .into_iter()
            .map(|(reference, bytes)| ImageUpload {
                data: STANDARD.encode(bytes),
                name: reference.name,
                media_type: reference.media_type,
            })
            .collect())
    }

    fn normalize_uploads(
        &self,
        uploads: &[ImageUpload],
        token: &CancellationToken,
    ) -> Result<Vec<(ImageRef, Vec<u8>)>, String> {
        validate_upload_envelope(uploads)?;
        self.boundary("beforeNormalize", token)?;
        let prepared = uploads
            .iter()
            .map(|upload| normalize(upload, token))
            .collect::<Result<Vec<_>, _>>()?;
        self.boundary("normalized", token)?;
        let total_source_bytes: usize = uploads
            .iter()
            .map(|i| i.data.len() / 4 * 3 - i.data.bytes().rev().take_while(|b| *b == b'=').count())
            .sum();
        if total_source_bytes > VISION.max_batch_bytes {
            return Err("IMAGE_BATCH_LIMIT".into());
        }
        Ok(prepared)
    }

    pub(crate) fn import(
        &self,
        uploads: &[ImageUpload],
        token: &CancellationToken,
    ) -> Result<Vec<ImageRef>, String> {
        let prepared = self.normalize_uploads(uploads, token)?;
        let root = self.root()?;
        for (reference, bytes) in &prepared {
            self.boundary("beforeWrite", token)?;
            let path = root.join(&reference.sha256);
            if path.exists() {
                self.read(reference)?;
                continue;
            }
            // Publish a fully fsynced temporary inode without ever overwriting an existing hash.
            let mut temp = tempfile::NamedTempFile::new_in(&root).map_err(image_error)?;
            temp.write_all(bytes).map_err(image_error)?;
            temp.as_file().sync_all().map_err(image_error)?;
            cancelled(token)?;
            match temp.persist_noclobber(&path) {
                Ok(file) => {
                    file.sync_all().map_err(image_error)?;
                }
                Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    self.read(reference)?;
                }
                Err(error) => return Err(image_error(error.error)),
            }
            #[cfg(unix)]
            File::open(&root)
                .and_then(|file| file.sync_all())
                .map_err(image_error)?;
            self.read(reference)?;
            self.boundary("written", token)?;
        }
        cancelled(token)?;
        Ok(prepared
            .into_iter()
            .map(|(reference, _)| reference)
            .collect())
    }

    pub(crate) fn inspect_storage(
        &self,
        referenced: &HashSet<String>,
    ) -> Result<(u64, usize, u64, usize), String> {
        let Ok(root) = self.root() else {
            return Ok((0, 0, 0, 0));
        };
        if !root.exists() {
            return Ok((0, 0, 0, 0));
        }
        let mut total_bytes = 0_u64;
        let mut total_count = 0_usize;
        let mut reclaimable_bytes = 0_u64;
        let mut reclaimable_count = 0_usize;
        for entry in fs::read_dir(root).map_err(image_error)? {
            let entry = entry.map_err(image_error)?;
            let name = entry.file_name();
            let Some(hash) = name.to_str() else { continue };
            let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                continue;
            }
            let size = metadata.len();
            total_bytes = total_bytes.saturating_add(size);
            total_count = total_count.saturating_add(1);
            if hash.len() == 64
                && hash
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                && !referenced.contains(hash)
            {
                reclaimable_bytes = reclaimable_bytes.saturating_add(size);
                reclaimable_count = reclaimable_count.saturating_add(1);
            }
        }
        Ok((
            total_bytes,
            total_count,
            reclaimable_bytes,
            reclaimable_count,
        ))
    }

    pub(crate) fn cleanup_unreferenced(&self, referenced: &HashSet<String>) -> Result<(), String> {
        let _ = self.cleanup_unreferenced_with_stats(referenced)?;
        Ok(())
    }

    pub(crate) fn cleanup_unreferenced_with_stats(
        &self,
        referenced: &HashSet<String>,
    ) -> Result<(usize, u64), String> {
        let mut removed = 0_usize;
        let mut freed_bytes = 0_u64;
        for entry in fs::read_dir(self.root()?).map_err(image_error)? {
            let entry = entry.map_err(image_error)?;
            let name = entry.file_name();
            let Some(hash) = name.to_str() else { continue };
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path).map_err(image_error)?;
            if hash.len() == 64
                && hash
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                && !referenced.contains(hash)
                && !metadata.file_type().is_symlink()
                && metadata.is_file()
            {
                let size = metadata.len();
                fs::remove_file(&path).map_err(image_error)?;
                removed = removed.saturating_add(1);
                freed_bytes = freed_bytes.saturating_add(size);
            }
        }
        Ok((removed, freed_bytes))
    }
    pub(crate) fn read(&self, reference: &ImageRef) -> Result<Vec<u8>, String> {
        reference.validate()?;
        let path = self.root()?.join(&reference.sha256);
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x00200000);
        }
        let file = options
            .open(&path)
            .map_err(|_| "IMAGE_BLOB_MISSING_OR_UNREADABLE")?;
        let metadata = file.metadata().map_err(image_error)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return Err("IMAGE_REPARSE_POINT".into());
            }
        }
        if !metadata.is_file() || metadata.len() != reference.bytes {
            return Err("IMAGE_BLOB_TAMPERED".into());
        }
        let mut bytes = Vec::new();
        file.take(reference.bytes + 1)
            .read_to_end(&mut bytes)
            .map_err(image_error)?;
        if bytes.len() as u64 != reference.bytes || digest(&bytes) != reference.sha256 {
            return Err("IMAGE_BLOB_TAMPERED".into());
        }
        let mut reader = ImageReader::with_format(Cursor::new(&bytes), ImageFormat::Png);
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(reference.width);
        limits.max_image_height = Some(reference.height);
        limits.max_alloc = Some(VISION.max_decode_bytes);
        reader.limits(limits);
        let decoder = reader.into_decoder().map_err(image_error)?;
        if decoder.dimensions() != (reference.width, reference.height)
            || decoder.color_type() != image::ColorType::Rgba8
        {
            return Err("IMAGE_BLOB_FACTS_MISMATCH".into());
        }
        drop(decoder);
        Ok(bytes)
    }
    pub(crate) fn resolve_request(
        &self,
        provider: &AiProviderConfig,
        request: &mut ModelRequest,
        token: &CancellationToken,
    ) -> Result<(), String> {
        let refs = request_image_refs(request).collect::<Vec<_>>();
        if refs.is_empty() {
            return Ok(());
        }
        let route = vision_route(provider)?;
        validate_request_image_budget(&route, refs.iter().copied())?;
        let mut resolved = BTreeMap::new();
        for reference in refs {
            cancelled(token)?;
            if resolved.contains_key(&reference.sha256) {
                continue;
            }
            resolved.insert(
                reference.sha256.clone(),
                format!(
                    "data:image/png;base64,{}",
                    STANDARD.encode(self.read(reference)?)
                ),
            );
        }
        for message in &mut request.messages {
            if let ModelMessage::UserImages {
                images, data_urls, ..
            } = message
            {
                *data_urls = images.iter().map(|r| resolved[&r.sha256].clone()).collect();
            }
        }
        cancelled(token)
    }
}
