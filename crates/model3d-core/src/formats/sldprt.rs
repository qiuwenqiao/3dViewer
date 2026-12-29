//! SolidWorks (.sldprt) native parser using cadmpeg-codec-sldprt + inline visual transparency extraction (Y-up mm).

use crate::formats::check_cancelled;
use crate::math::{srgb_u8_to_linear, triangle_normal, vec3_len_sq, vec3_normalize};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use cadmpeg_codec_sldprt::SldprtCodec;
use cadmpeg_container::compound::{CompoundEntry, CompoundSnapshot};
use cadmpeg_core::decode::{
    DecodeArena, DecodeContext, DecodeDemand, DecodeDepth, DecodePolicy, NativeDemand,
};
use cadmpeg_ir::appearance::AppearanceTarget;
use cadmpeg_ir::ids::{AppearanceId, BodyId, FaceId, ProductDefinitionId};
use cadmpeg_ir::tessellation::{ColorAddressing, Meshed, Tessellation, TessellationId};
use cadmpeg_ir::topology::Color;
use cadmpeg_ir::CadIr;
use cadmpeg_tessellate::{Options as TessOptions, Tessellator};
use std::collections::HashMap;
use std::time::Instant;

#[path = "../../../part-viewer/src/tolerance.rs"]
mod tolerance;

const VISUAL_MARKER: &[u8] = b"moVisualProperties_c";
const NATIVE_BLOCK_MARKER: [u8; 6] = [0x14, 0x00, 0x06, 0x00, 0x08, 0x00];
const OLE_MAGIC: [u8; 8] = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZLB_MAGIC: [u8; 16] = [
    0x23, 0x1d, 0xd5, 0x71, 0xda, 0x81, 0x48, 0xa2,
    0xa8, 0x58, 0x98, 0xb2, 0x1b, 0x89, 0xef, 0x99,
];

fn color_rgba8(color: Color) -> [u8; 4] {
    [
        (color.r.get().clamp(0.0, 1.0) * 255.0).round() as u8,
        (color.g.get().clamp(0.0, 1.0) * 255.0).round() as u8,
        (color.b.get().clamp(0.0, 1.0) * 255.0).round() as u8,
        (color.a.get().clamp(0.0, 1.0) * 255.0).round() as u8,
    ]
}

/// Scans decompressed SolidWorks streams for `moVisualProperties_c` / 0x80xx visual records
/// to recover glass/transparent surface alpha (`alpha = 1.0 - transparency`).
fn scan_visual_alphas(payload: &[u8], by_rgb: &mut HashMap<[u8; 3], u8>) {
    if payload.len() < 72 {
        return;
    }
    for name_hdr in 16..payload.len().saturating_sub(52) {
        if payload.get(name_hdr..name_hdr + 3) != Some(&[0xff, 0xfe, 0xff]) {
            continue;
        }
        let p_off = name_hdr - 16;
        let is_class = p_off >= VISUAL_MARKER.len()
            && &payload[p_off - VISUAL_MARKER.len()..p_off] == VISUAL_MARKER;
        let is_inline = if p_off >= 2 {
            let tag = u16::from_le_bytes([payload[p_off - 2], payload[p_off - 1]]);
            let idx = tag & 0x00ff;
            (tag & 0xff00) == 0x8000 && idx != 0 && idx != 0xff
        } else {
            false
        };
        if !is_class && !is_inline {
            continue;
        }
        let [r, g, b, hi] = [
            payload[p_off],
            payload[p_off + 1],
            payload[p_off + 2],
            payload[p_off + 3],
        ];
        if hi != 0 {
            continue;
        }
        let chars = usize::from(payload[name_hdr + 3]);
        let name_len = chars * 2;
        let after = name_hdr + 4 + name_len;
        if after + 48 > payload.len() {
            continue;
        }
        let mut scalars = [0.0f64; 6];
        let mut valid = true;
        for (k, slot) in scalars.iter_mut().enumerate() {
            let s_off = after + k * 8;
            let v = f64::from_le_bytes(payload[s_off..s_off + 8].try_into().unwrap());
            if !v.is_finite() || !(-1e-3..=2.0).contains(&v) {
                valid = false;
                break;
            }
            *slot = v;
        }
        if !valid {
            continue;
        }
        let transparency = scalars[4].clamp(0.0, 1.0);
        if transparency <= 1e-4 {
            continue;
        }
        let alpha = ((1.0 - transparency) * 255.0).round() as u8;
        by_rgb
            .entry([r, g, b])
            .and_modify(|prev| {
                if alpha < *prev {
                    *prev = alpha;
                }
            })
            .or_insert(alpha);
    }
}

fn collect_inline_alphas(bytes: &[u8]) -> HashMap<[u8; 3], u8> {
    let mut by_rgb = HashMap::new();
    scan_visual_alphas(bytes, &mut by_rgb);

    if bytes.starts_with(&OLE_MAGIC) {
        let arena = DecodeArena::new();
        let demand = DecodeDemand::at(DecodeDepth::Geometry).with_native(NativeDemand::None);
        let policy = DecodePolicy::default();
        if let Ok((ctx, root)) = DecodeContext::from_root_bytes_at(bytes, &arena, &policy, demand)
            && let Ok(cfb) = CompoundSnapshot::new(&ctx, root)
        {
            for entry in cfb.entries() {
                let CompoundEntry::Stream(stream) = entry else {
                    continue;
                };
                let Ok(view) = cfb.open_part(&ctx, stream) else {
                    continue;
                };
                let raw = view.window();
                if stream.path().trim_start_matches('/') == "Contents/DisplayLists__Zip" {
                    if let Ok(dec) = cadmpeg_container::compression::explode_dcl_owned(&ctx, view) {
                        scan_visual_alphas(&dec, &mut by_rgb);
                    }
                    continue;
                }
                if raw.len() > 24 && raw.starts_with(&ZLB_MAGIC) {
                    if let Ok(dec) = miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(
                        &raw[24..],
                        32 * 1024 * 1024,
                    ) {
                        scan_visual_alphas(&dec, &mut by_rgb);
                    }
                } else {
                    scan_visual_alphas(raw, &mut by_rgb);
                }
            }
        }
    } else {
        // Scan Native v4 DEFLATE entries.
        let mut i = 0usize;
        while i + 26 <= bytes.len() {
            if bytes[i..i + 6] == NATIVE_BLOCK_MARKER {
                let comp_sz = u32::from_le_bytes(bytes[i + 14..i + 18].try_into().unwrap()) as usize;
                let name_len = u16::from_le_bytes(bytes[i + 22..i + 24].try_into().unwrap()) as usize;
                let extra_len = u16::from_le_bytes(bytes[i + 24..i + 26].try_into().unwrap()) as usize;
                let data_start = i + 26 + name_len + extra_len;
                let data_end = data_start.saturating_add(comp_sz).min(bytes.len());
                if data_start < data_end {
                    if let Ok(dec) = miniz_oxide::inflate::decompress_to_vec_with_limit(
                        &bytes[data_start..data_end],
                        32 * 1024 * 1024,
                    ) {
                        scan_visual_alphas(&dec, &mut by_rgb);
                    }
                    i = data_end;
                    continue;
                }
            }
            i += 1;
        }
    }
    by_rgb
}

fn apply_inline_alpha(mut rgba: [u8; 4], inline_alphas: &HashMap<[u8; 3], u8>) -> [u8; 4] {
    if rgba[3] == 255 {
        if let Some(&a) = inline_alphas.get(&[rgba[0], rgba[1], rgba[2]]) {
            rgba[3] = a;
        }
    }
    rgba
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    check_cancelled(cancel)?;

    let arena = DecodeArena::new();
    let demand = DecodeDemand::at(DecodeDepth::Geometry).with_native(NativeDemand::None);
    let policy = DecodePolicy::default();
    let (ctx, root) = DecodeContext::from_root_bytes_at(bytes, &arena, &policy, demand)
        .map_err(|e| format!("SolidWorks container setup failed: {e}"))?;
    let mut preview_display = Vec::new();
    let decoded = SldprtCodec
        .preview_bytes(&ctx, root, Some(&mut preview_display))
        .map_err(|e| format!("SolidWorks .sldprt decode failed: {e}"))?;
    ctx.finish_session()
        .map_err(|e| format!("SolidWorks decode session error: {e}"))?;
    let ir = decoded.ir;

    check_cancelled(cancel)?;
    let mut inline_alphas = collect_inline_alphas(bytes);
    if !preview_display.is_empty() {
        scan_visual_alphas(&preview_display, &mut inline_alphas);
    }

    let mut appearances: HashMap<&AppearanceId, [u8; 4]> = HashMap::new();
    for app in &ir.model.appearances {
        if let Some(color) = app.base_color {
            let mut rgba = color_rgba8(color);
            if rgba[3] == 255 {
                if let Some(transp) = app
                    .properties
                    .iter()
                    .find(|(k, _)| k.as_str() == "generic_transparency")
                    .map(|(_, v)| v.get())
                {
                    if (0.0..=1.0).contains(&transp) && transp > 1e-4 {
                        rgba[3] = ((1.0 - transp) * 255.0).round() as u8;
                    }
                } else {
                    rgba = apply_inline_alpha(rgba, &inline_alphas);
                }
            }
            appearances.insert(&app.id, rgba);
        }
    }

    let mut tess_colors: HashMap<&TessellationId, [u8; 4]> = HashMap::new();
    let mut face_colors: HashMap<&FaceId, [u8; 4]> = HashMap::new();
    let mut body_colors: HashMap<&BodyId, [u8; 4]> = HashMap::new();
    let mut def_colors: HashMap<&ProductDefinitionId, [u8; 4]> = HashMap::new();

    for binding in &ir.model.appearance_bindings {
        if binding.target.state.is_some() || binding.target.path.is_some() {
            continue;
        }
        let Some(&rgba) = appearances.get(&binding.appearance) else {
            continue;
        };
        match &binding.target.entity {
            AppearanceTarget::Tessellation(id) => {
                tess_colors.insert(id, rgba);
            }
            AppearanceTarget::Face(id) => {
                face_colors.insert(id, rgba);
            }
            AppearanceTarget::Body(id) => {
                body_colors.insert(id, rgba);
            }
            AppearanceTarget::Definition(id) => {
                def_colors.insert(id, rgba);
            }
            _ => {}
        }
    }
    for face in &ir.geometry.faces {
        if let Some(c) = face.color {
            face_colors
                .entry(&face.id)
                .or_insert_with(|| apply_inline_alpha(color_rgba8(c), &inline_alphas));
        }
    }
    for body in &ir.geometry.bodies {
        if let Some(c) = body.color {
            body_colors
                .entry(&body.id)
                .or_insert_with(|| apply_inline_alpha(color_rgba8(c), &inline_alphas));
        }
    }

    let default_rgba = if def_colors.len() == 1 {
        *def_colors.values().next().unwrap()
    } else if inline_alphas.len() == 1 {
        let (&rgb, &alpha) = inline_alphas.iter().next().unwrap();
        if alpha < 250 {
            [rgb[0], rgb[1], rgb[2], alpha]
        } else {
            [204, 204, 204, 255]
        }
    } else {
        [204, 204, 204, 255]
    };

    let resolve_mesh_rgba = |mesh: &Tessellation| -> [u8; 4] {
        if let Some(&c) = tess_colors.get(&mesh.id) {
            return c;
        }
        match &mesh.of {
            Meshed::Body { body, faces } => {
                if let [face] = faces.as_slice() {
                    if let Some(&c) = face_colors.get(face) {
                        return c;
                    }
                }
                body_colors.get(body).copied().unwrap_or(default_rgba)
            }
            Meshed::Definition {
                definition, color, ..
            } => color
                .map(|c| apply_inline_alpha(color_rgba8(c), &inline_alphas))
                .or_else(|| def_colors.get(definition).copied())
                .unwrap_or(default_rgba),
            Meshed::Display { definition } => def_colors.get(definition).copied().unwrap_or(default_rgba),
            Meshed::Presentation { .. } | Meshed::Unresolved => default_rgba,
        }
    };

    let mut builder = SceneBuilder::new("sldprt", "mm", options.max_triangles);
    let mut mat_cache: HashMap<[u8; 4], u32> = HashMap::new();
    let mut get_material = |builder: &mut SceneBuilder, rgba: [u8; 4]| -> u32 {
        if let Some(&id) = mat_cache.get(&rgba) {
            return id;
        }
        let lin = srgb_u8_to_linear([rgba[0], rgba[1], rgba[2]]);
        let a = rgba[3] as f32 / 255.0;
        let mut mat = MaterialDesc::default_cad();
        mat.base_color_linear = [lin[0], lin[1], lin[2], a];
        mat.is_transparent = a < 0.995;
        let id = builder.add_material(mat);
        mat_cache.insert(rgba, id);
        id
    };

    let mut emitted_any = false;
    for (t_idx, mesh) in ir.model.tessellations.iter().enumerate() {
        check_cancelled(cancel)?;
        if mesh.state.is_some() || mesh.triangle_count() == 0 {
            continue;
        }
        emitted_any = true;
        let node_id = builder.add_node(None, format!("Body {}", t_idx + 1));
        let fallback_rgba = resolve_mesh_rgba(mesh);
        let mesh_verts = mesh.vertices();
        let mesh_norms = mesh.vertex_normals();
        let mesh_colors = mesh.colors();

        let mut per_rgba: HashMap<[u8; 4], (Vec<Vertex>, Vec<u32>)> = HashMap::new();
        for (tri_idx, tri) in mesh.triangles().into_iter().enumerate() {
            let (i0, i1, i2) = (tri[0] as usize, tri[1] as usize, tri[2] as usize);
            if i0 >= mesh_verts.len() || i1 >= mesh_verts.len() || i2 >= mesh_verts.len() {
                continue;
            }
            let p = |vi: usize| {
                let v = mesh_verts[vi];
                [v.x as f32, v.y as f32, v.z as f32]
            };
            let (p0, p1, p2) = (p(i0), p(i1), p(i2));
            let flat_n = triangle_normal(p0, p1, p2);

            let rgba = mesh_colors
                .and_then(|cs| match cs.addressing {
                    ColorAddressing::Triangle => cs.values.get(tri_idx).copied(),
                    ColorAddressing::Vertex => cs.values.get(i0).copied(),
                    ColorAddressing::Corner => cs.values.get(tri_idx * 3).copied(),
                })
                .map(|c| apply_inline_alpha(color_rgba8(c), &inline_alphas))
                .unwrap_or(fallback_rgba);

            let entry = per_rgba.entry(rgba).or_default();
            let base = entry.0.len() as u32;
            for (vi, wp) in [(i0, p0), (i1, p1), (i2, p2)] {
                let n = mesh_norms
                    .get(vi)
                    .map(|v| [v.x as f32, v.y as f32, v.z as f32])
                    .filter(|v| vec3_len_sq(*v) > 1e-10)
                    .map(vec3_normalize)
                    .unwrap_or(flat_n);
                entry.0.push(Vertex {
                    position: wp,
                    normal: n,
                    uv: [0.0, 0.0],
                    linear_color: [1.0, 1.0, 1.0, 1.0],
                });
            }
            entry.1.extend_from_slice(&[base, base + 1, base + 2]);
        }

        for (rgba, (verts, inds)) in per_rgba {
            let mat_idx = get_material(&mut builder, rgba);
            builder.push_triangles_world(node_id, mat_idx, &verts, &inds)?;
        }
    }

    if !emitted_any && !ir.geometry.faces.is_empty() {
        emit_brep_fallback(
            &ir,
            &face_colors,
            &body_colors,
            default_rgba,
            &mut get_material,
            &mut builder,
            cancel,
        )?;
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}

#[allow(clippy::too_many_arguments)]
fn emit_brep_fallback<F>(
    ir: &CadIr,
    face_colors: &HashMap<&FaceId, [u8; 4]>,
    body_colors: &HashMap<&BodyId, [u8; 4]>,
    default_rgba: [u8; 4],
    get_material: &mut F,
    builder: &mut SceneBuilder,
    cancel: Option<&CancelToken>,
) -> Result<(), String>
where
    F: FnMut(&mut SceneBuilder, [u8; 4]) -> u32,
{
    let region_to_body: HashMap<&_, &_> = ir
        .geometry
        .regions
        .iter()
        .map(|r| (&r.id, &r.body))
        .collect();
    let shell_to_body: HashMap<&_, &_> = ir
        .geometry
        .shells
        .iter()
        .filter_map(|s| Some((&s.id, *region_to_body.get(&s.region)?)))
        .collect();
    let face_to_body: HashMap<&_, &_> = ir
        .geometry
        .faces
        .iter()
        .filter_map(|f| Some((&f.id, *shell_to_body.get(&f.shell)?)))
        .collect();

    let node_id = builder.add_node(None, "SolidWorks Part");
    let mut tessellator = Tessellator::new(ir, tolerance::sampling(ir, TessOptions::default()));
    let mut per_rgba: HashMap<[u8; 4], (Vec<Vertex>, Vec<u32>)> = HashMap::new();

    for face in &ir.geometry.faces {
        check_cancelled(cancel)?;
        let Ok(face_mesh) = tessellator.face(&face.id) else {
            continue;
        };
        let rgba = face_colors
            .get(&face.id)
            .copied()
            .or_else(|| face_to_body.get(&face.id).and_then(|b| body_colors.get(b).copied()))
            .unwrap_or(default_rgba);
        let entry = per_rgba.entry(rgba).or_default();
        for tri in &face_mesh.triangles {
            let (i0, i1, i2) = (tri[0] as usize, tri[1] as usize, tri[2] as usize);
            if i0 >= face_mesh.positions.len()
                || i1 >= face_mesh.positions.len()
                || i2 >= face_mesh.positions.len()
            {
                continue;
            }
            let p = |i: usize| {
                let v = face_mesh.positions[i];
                [v.x as f32, v.y as f32, v.z as f32]
            };
            let (p0, p1, p2) = (p(i0), p(i1), p(i2));
            let flat_n = triangle_normal(p0, p1, p2);
            let base = entry.0.len() as u32;
            for (vi, wp) in [(i0, p0), (i1, p1), (i2, p2)] {
                let n = face_mesh
                    .normals
                    .get(vi)
                    .map(|v| [v.x as f32, v.y as f32, v.z as f32])
                    .filter(|v| vec3_len_sq(*v) > 1e-10)
                    .map(vec3_normalize)
                    .unwrap_or(flat_n);
                entry.0.push(Vertex {
                    position: wp,
                    normal: n,
                    uv: [0.0, 0.0],
                    linear_color: [1.0, 1.0, 1.0, 1.0],
                });
            }
            entry.1.extend_from_slice(&[base, base + 1, base + 2]);
        }
    }

    for (rgba, (verts, inds)) in per_rgba {
        let mat_idx = get_material(builder, rgba);
        builder.push_triangles_world(node_id, mat_idx, &verts, &inds)?;
    }
    Ok(())
}
