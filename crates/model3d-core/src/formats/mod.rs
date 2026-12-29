//! Format registry and shared parser utilities (texture decoding, cancellation checks).

pub mod amf;
pub mod bim;
pub mod dae;
#[cfg(feature = "fbx")]
pub mod fbx;
pub mod gltf;
pub mod obj;
pub mod off;
pub mod ply;
#[cfg(feature = "solidworks")]
pub mod sldprt;
pub mod stl;
pub mod threeds;
pub mod threemf;
pub mod wrl;

use crate::scene::TextureData;
use crate::{CancelToken, OpenOptions, ResourceResolver};

/// Extensions currently supported by the native Rust + C99 core.
pub const NATIVE_SUPPORTED_EXTENSIONS: &[&str] = &[
    "stl", "obj", "ply", "off", "bim", "glb", "gltf", "3mf", "amf", "3ds", "wrl", "dae",
    #[cfg(feature = "solidworks")]
    "sldprt",
    #[cfg(feature = "fbx")]
    "fbx",
];

/// Extensions planned for C++ static library extensions (OCCT / web-ifc).
pub const CPP_EXTENSION_FORMATS: &[&str] = &["stp", "step", "igs", "iges", "brep", "brp", "fcstd", "ifc"];

pub fn normalize_extension(filename: &str) -> Option<String> {
    let base = filename.rsplit(['/', '\\']).next().unwrap_or(filename);
    let (_, ext) = base.rsplit_once('.')?;
    let lower = ext.trim().to_ascii_lowercase();
    if lower.is_empty() { None } else { Some(lower) }
}

pub fn can_preview_filename(filename: &str) -> bool {
    let Some(ext) = normalize_extension(filename) else {
        return false;
    };
    NATIVE_SUPPORTED_EXTENSIONS.contains(&ext.as_str())
}

pub fn check_cancelled(cancel: Option<&CancelToken>) -> Result<(), String> {
    if let Some(c) = cancel {
        if c.is_cancelled() {
            return Err("CANCELLED".to_string());
        }
    }
    Ok(())
}

/// Decodes encoded image bytes (PNG/JPEG/BMP/GIF/WebP) into RGBA8 pixels capped at 4096px.
pub fn decode_texture_rgba8(bytes: &[u8], is_srgb: bool) -> Result<TextureData, String> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("Failed to decode texture image: {e}"))?;
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 || w > 8192 || h > 8192 {
        return Err(format!("Unsupported texture dimensions: {w}x{h}"));
    }
    Ok(TextureData {
        width: w,
        height: h,
        wrap_s: 0,
        wrap_t: 0,
        is_srgb,
        rgba8_pixels: rgba.into_raw(),
    })
}

pub fn parse_by_extension(
    ext: &str,
    bytes: &[u8],
    options: &OpenOptions,
    resolver: Option<&dyn ResourceResolver>,
    cancel: Option<&CancelToken>,
) -> Result<crate::scene::ModelDocument, String> {
    check_cancelled(cancel)?;
    match ext {
        "stl" => stl::parse(bytes, options, cancel),
        "obj" => obj::parse(bytes, options, resolver, cancel),
        "ply" => ply::parse(bytes, options, cancel),
        "off" => off::parse(bytes, options, cancel),
        "bim" => bim::parse(bytes, options, cancel),
        "glb" => gltf::parse_glb(bytes, options, resolver, cancel),
        "gltf" => gltf::parse_gltf(bytes, options, resolver, cancel),
        "3mf" => threemf::parse(bytes, options, cancel),
        "amf" => amf::parse(bytes, options, cancel),
        "3ds" => threeds::parse(bytes, options, cancel),
        "wrl" => wrl::parse(bytes, options, cancel),
        "dae" => dae::parse(bytes, options, cancel),
        #[cfg(feature = "solidworks")]
        "sldprt" => sldprt::parse(bytes, options, cancel),
        #[cfg(feature = "fbx")]
        "fbx" => fbx::parse(bytes, options, resolver, cancel),
        "stp" | "step" | "igs" | "iges" | "brep" | "brp" | "fcstd" => Err(format!(
            "Format '.{ext}' requires the OpenCASCADE C++ static extension, which is not linked in this build"
        )),
        "ifc" => Err(
            "Format '.ifc' requires the web-ifc C++ static extension, which is not linked in this build"
                .to_string(),
        ),
        _ => Err(format!("Unsupported 3D model format: '.{ext}'")),
    }
}
