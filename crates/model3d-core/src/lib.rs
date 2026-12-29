//! Shared native 3D model parsing, scene IR, camera fitting, and transparent depth-sorting core.

pub mod formats;
pub mod math;
pub mod scene;

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub use formats::{CPP_EXTENSION_FORMATS, NATIVE_SUPPORTED_EXTENSIONS, can_preview_filename};
pub use scene::{
    AnimChannel, AnimInterpolation, AnimNode, AnimValues, AnimationClip, AnimationClipInfo,
    Camera, DrawBatch, MaterialDesc, ModelDocument, NodeInfo, SceneAnimation, SceneMetrics,
    ShadingModel, StandardView, TextureData, Vertex,
};

#[derive(Clone, Copy, Debug)]
pub struct OpenOptions {
    pub max_file_bytes: u64,
    pub max_triangles: u32,
    pub linear_deflection: f32,
    pub angular_deflection: f32,
    pub allow_sibling_files: bool,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            max_file_bytes: 256 * 1024 * 1024,
            max_triangles: 15_000_000,
            linear_deflection: 0.0,
            angular_deflection: 0.35,
            allow_sibling_files: false,
        }
    }
}

/// Thread-safe atomic cancellation token polled during parsing & tessellation.
pub struct CancelToken {
    cancelled: AtomicBool,
}

impl Default for CancelToken {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelToken {
    pub fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
        }
    }

    pub fn trigger(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

/// Safe read-only relative resource resolver for multi-file formats (OBJ+MTL, glTF+bin+textures).
pub trait ResourceResolver {
    fn read_relative(&self, relative_path: &str) -> Option<Vec<u8>>;
}

/// Resolves sibling files strictly within a canonicalized root directory, blocking `..` and symlink escape.
pub struct SiblingDirResolver {
    root_dir: PathBuf,
    max_file_bytes: u64,
}

impl SiblingDirResolver {
    pub fn new(root_dir: &Path, max_file_bytes: u64) -> Option<Self> {
        let canonical = std::fs::canonicalize(root_dir).ok()?;
        if !canonical.is_dir() {
            return None;
        }
        Some(Self {
            root_dir: canonical,
            max_file_bytes,
        })
    }
}

impl ResourceResolver for SiblingDirResolver {
    fn read_relative(&self, relative_path: &str) -> Option<Vec<u8>> {
        let cleaned = relative_path.replace('\\', "/");
        let rel = Path::new(&cleaned);
        if rel.is_absolute() {
            return None;
        }
        for comp in rel.components() {
            match comp {
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
                Component::CurDir | Component::Normal(_) => {}
            }
        }
        let candidate = self.root_dir.join(rel);
        let canonical = std::fs::canonicalize(&candidate).ok()?;
        if !canonical.starts_with(&self.root_dir) || !canonical.is_file() {
            return None;
        }
        let meta = std::fs::metadata(&canonical).ok()?;
        if meta.len() > self.max_file_bytes {
            return None;
        }
        std::fs::read(&canonical).ok()
    }
}

/// Parses a 3D model from an in-memory byte slice (or mmap slice) using `logical_filename` to route format.
pub fn open_bytes(
    bytes: &[u8],
    logical_filename: &str,
    options: &OpenOptions,
    resolver: Option<&dyn ResourceResolver>,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    if bytes.is_empty() {
        return Err("Model file is empty".to_string());
    }
    if bytes.len() as u64 > options.max_file_bytes {
        return Err(format!(
            "Model size ({} bytes) exceeds limit ({} bytes)",
            bytes.len(),
            options.max_file_bytes
        ));
    }
    let ext = formats::normalize_extension(logical_filename)
        .ok_or_else(|| format!("Cannot determine 3D format from filename: '{logical_filename}'"))?;
    formats::parse_by_extension(&ext, bytes, options, resolver, cancel)
}
