//! ASCII and Binary STL parser with VisCAM/Materialise 16-bit RGB color support (Z-up -> Y-up).

use crate::formats::check_cancelled;
use crate::math::{
    MAT4_Z_UP_TO_Y_UP, mat4_transform_normal, mat4_transform_point, srgb_u8_to_linear,
    triangle_normal, vec3_len_sq, vec3_normalize,
};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use std::time::Instant;

fn looks_like_binary_stl(bytes: &[u8]) -> bool {
    if bytes.len() < 84 {
        return false;
    }
    let tri_count = u32::from_le_bytes(bytes[80..84].try_into().unwrap()) as usize;
    let expected = 84usize.saturating_add(tri_count.saturating_mul(50));
    if bytes.len() == expected {
        return true;
    }
    // Some exporters append trailing padding or omit exact length; check if header isn't ASCII solid.
    let prefix = &bytes[..bytes.len().min(256)];
    let is_text = prefix.starts_with(b"solid")
        && std::str::from_utf8(prefix)
            .map(|s| s.contains("facet") || s.contains("endsolid"))
            .unwrap_or(false);
    !is_text && bytes.len() >= expected && tri_count > 0
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    if bytes.is_empty() {
        return Err("Empty STL file".to_string());
    }
    let mut builder = SceneBuilder::new("stl", "mm", options.max_triangles);
    let node_id = builder.add_node(None, "STL Mesh");

    if looks_like_binary_stl(bytes) {
        parse_binary(bytes, node_id, &mut builder, cancel)?;
    } else {
        parse_ascii(bytes, node_id, &mut builder, cancel)?;
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}

fn read_f32_le(bytes: &[u8], offset: usize) -> f32 {
    f32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn parse_binary(
    bytes: &[u8],
    node_id: u32,
    builder: &mut SceneBuilder,
    cancel: Option<&CancelToken>,
) -> Result<(), String> {
    let tri_count = u32::from_le_bytes(bytes[80..84].try_into().unwrap()) as usize;
    let avail = (bytes.len().saturating_sub(84)) / 50;
    let count = tri_count.min(avail);
    if count == 0 {
        return Err("Binary STL contains zero triangles".to_string());
    }
    if count > builder.max_triangles as usize {
        return Err(format!(
            "STL triangle count ({count}) exceeds budget ({})",
            builder.max_triangles
        ));
    }

    // Detect Materialise vs VisCAM header convention.
    let header_str = String::from_utf8_lossy(&bytes[..80]);
    let is_materialise = header_str.contains("COLOR=");

    let mut vertices = Vec::with_capacity(count * 3);
    let mut indices = Vec::with_capacity(count * 3);
    let mut has_face_colors = false;

    for i in 0..count {
        if i % 16_384 == 0 {
            check_cancelled(cancel)?;
        }
        let off = 84 + i * 50;
        let nx = read_f32_le(bytes, off);
        let ny = read_f32_le(bytes, off + 4);
        let nz = read_f32_le(bytes, off + 8);
        let p0 = [
            read_f32_le(bytes, off + 12),
            read_f32_le(bytes, off + 16),
            read_f32_le(bytes, off + 20),
        ];
        let p1 = [
            read_f32_le(bytes, off + 24),
            read_f32_le(bytes, off + 28),
            read_f32_le(bytes, off + 32),
        ];
        let p2 = [
            read_f32_le(bytes, off + 36),
            read_f32_le(bytes, off + 40),
            read_f32_le(bytes, off + 44),
        ];
        let attr = u16::from_le_bytes([bytes[off + 48], bytes[off + 49]]);

        let wp0 = mat4_transform_point(&MAT4_Z_UP_TO_Y_UP, p0);
        let wp1 = mat4_transform_point(&MAT4_Z_UP_TO_Y_UP, p1);
        let wp2 = mat4_transform_point(&MAT4_Z_UP_TO_Y_UP, p2);

        let raw_n = [nx, ny, nz];
        let n = if vec3_len_sq(raw_n) > 1e-10
            && raw_n[0].is_finite()
            && raw_n[1].is_finite()
            && raw_n[2].is_finite()
        {
            mat4_transform_normal(&MAT4_Z_UP_TO_Y_UP, vec3_normalize(raw_n))
        } else {
            triangle_normal(wp0, wp1, wp2)
        };

        let linear_color = if (attr & 0x8000) != 0 {
            has_face_colors = true;
            let (r5, g5, b5) = if is_materialise {
                ((attr & 0x1f) as u8, ((attr >> 5) & 0x1f) as u8, ((attr >> 10) & 0x1f) as u8)
            } else {
                (((attr >> 10) & 0x1f) as u8, ((attr >> 5) & 0x1f) as u8, (attr & 0x1f) as u8)
            };
            let lin = srgb_u8_to_linear([r5 * 255 / 31, g5 * 255 / 31, b5 * 255 / 31]);
            [lin[0], lin[1], lin[2], 1.0]
        } else {
            [1.0, 1.0, 1.0, 1.0]
        };

        let base = vertices.len() as u32;
        for wp in [wp0, wp1, wp2] {
            vertices.push(Vertex {
                position: wp,
                normal: n,
                uv: [0.0, 0.0],
                linear_color,
            });
        }
        indices.extend_from_slice(&[base, base + 1, base + 2]);
    }

    let mat_idx = if has_face_colors {
        builder.add_material(MaterialDesc::phong_srgb([1.0, 1.0, 1.0], 1.0))
    } else {
        0
    };
    builder.push_triangles_world(node_id, mat_idx, &vertices, &indices)
}

fn parse_ascii(
    bytes: &[u8],
    node_id: u32,
    builder: &mut SceneBuilder,
    cancel: Option<&CancelToken>,
) -> Result<(), String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| "ASCII STL contains invalid UTF-8 bytes".to_string())?;
    let mut vertices = Vec::new();
    let mut indices = Vec::new();
    let mut current_normal: Option<[f32; 3]> = None;
    let mut facet_verts: Vec<[f32; 3]> = Vec::with_capacity(4);

    for (line_idx, raw_line) in text.lines().enumerate() {
        if line_idx % 8_192 == 0 {
            check_cancelled(cancel)?;
        }
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(head) = parts.next() else {
            continue;
        };
        if head.eq_ignore_ascii_case("facet") {
            facet_verts.clear();
            current_normal = None;
            if parts
                .next()
                .map(|w| w.eq_ignore_ascii_case("normal"))
                .unwrap_or(false)
            {
                if let (Some(nx), Some(ny), Some(nz)) = (
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                ) {
                    if vec3_len_sq([nx, ny, nz]) > 1e-10 {
                        current_normal = Some(mat4_transform_normal(
                            &MAT4_Z_UP_TO_Y_UP,
                            vec3_normalize([nx, ny, nz]),
                        ));
                    }
                }
            }
        } else if head.eq_ignore_ascii_case("vertex") {
            if let (Some(x), Some(y), Some(z)) = (
                parts.next().and_then(|s| s.parse::<f32>().ok()),
                parts.next().and_then(|s| s.parse::<f32>().ok()),
                parts.next().and_then(|s| s.parse::<f32>().ok()),
            ) {
                facet_verts.push(mat4_transform_point(&MAT4_Z_UP_TO_Y_UP, [x, y, z]));
            }
        } else if head.eq_ignore_ascii_case("endfacet") && facet_verts.len() >= 3 {
            let n = current_normal
                .unwrap_or_else(|| triangle_normal(facet_verts[0], facet_verts[1], facet_verts[2]));
            for i in 1..(facet_verts.len() - 1) {
                let base = vertices.len() as u32;
                for &wp in &[facet_verts[0], facet_verts[i], facet_verts[i + 1]] {
                    vertices.push(Vertex {
                        position: wp,
                        normal: n,
                        uv: [0.0, 0.0],
                        linear_color: [1.0, 1.0, 1.0, 1.0],
                    });
                }
                indices.extend_from_slice(&[base, base + 1, base + 2]);
            }
            facet_verts.clear();
        }
    }

    builder.push_triangles_world(node_id, 0, &vertices, &indices)
}
