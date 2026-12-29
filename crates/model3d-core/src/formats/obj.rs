//! Streaming Wavefront OBJ (+ optional sibling MTL & textures) parser (canonical Y-up).

use crate::formats::{check_cancelled, decode_texture_rgba8};
use crate::math::{
    srgb_rgb_to_linear, triangle_normal, triangulate_polygon, vec3_len_sq, vec3_normalize,
};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, ShadingModel, Vertex};
use crate::{CancelToken, OpenOptions, ResourceResolver};
use std::collections::HashMap;
use std::time::Instant;

fn parse_obj_index(raw: &str, count: usize) -> Option<usize> {
    let idx: isize = raw.parse().ok()?;
    if idx > 0 {
        let i = (idx - 1) as usize;
        (i < count).then_some(i)
    } else if idx < 0 {
        let i = count as isize + idx;
        (i >= 0 && (i as usize) < count).then_some(i as usize)
    } else {
        None
    }
}

fn load_mtl(
    mtl_bytes: &[u8],
    builder: &mut SceneBuilder,
    resolver: Option<&dyn ResourceResolver>,
    materials: &mut HashMap<String, u32>,
) {
    let text = String::from_utf8_lossy(mtl_bytes);
    let mut current_name: Option<String> = None;
    let mut current = MaterialDesc::default_cad();

    let flush = |name: Option<String>,
                 mat: MaterialDesc,
                 builder: &mut SceneBuilder,
                 materials: &mut HashMap<String, u32>| {
        if let Some(name) = name {
            let idx = builder.add_material(mat);
            materials.insert(name, idx);
        }
    };

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(cmd) = parts.next() else {
            continue;
        };
        match cmd {
            "newmtl" => {
                flush(current_name.take(), current, builder, materials);
                let name = line[cmd.len()..].trim().to_string();
                current_name = if name.is_empty() { None } else { Some(name) };
                current = MaterialDesc::default_cad();
                current.shading_model = ShadingModel::Phong as u32;
            }
            "Kd" => {
                if let (Some(r), Some(g), Some(b)) = (
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                ) {
                    let lin = srgb_rgb_to_linear([r, g, b]);
                    current.base_color_linear[0] = lin[0];
                    current.base_color_linear[1] = lin[1];
                    current.base_color_linear[2] = lin[2];
                }
            }
            "Ks" => {
                if let (Some(r), Some(g), Some(b)) = (
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                ) {
                    current.specular_linear = srgb_rgb_to_linear([r, g, b]);
                }
            }
            "Ke" => {
                if let (Some(r), Some(g), Some(b)) = (
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                ) {
                    current.emissive_linear = srgb_rgb_to_linear([r, g, b]);
                }
            }
            "Ns" => {
                if let Some(ns) = parts.next().and_then(|s| s.parse::<f32>().ok()) {
                    current.shininess = ns.clamp(1.0, 512.0);
                }
            }
            "d" => {
                if let Some(d) = parts.next().and_then(|s| s.parse::<f32>().ok()) {
                    let a = d.clamp(0.0, 1.0);
                    current.base_color_linear[3] = a;
                    current.is_transparent = a < 0.995;
                }
            }
            "Tr" => {
                if let Some(tr) = parts.next().and_then(|s| s.parse::<f32>().ok()) {
                    let a = (1.0 - tr).clamp(0.0, 1.0);
                    current.base_color_linear[3] = a;
                    current.is_transparent = a < 0.995;
                }
            }
            "map_Kd" => {
                let tex_path = parts.last().unwrap_or("");
                if !tex_path.is_empty() {
                    if let Some(res) = resolver {
                        if let Some(tex_bytes) = res.read_relative(tex_path) {
                            if let Ok(tex) = decode_texture_rgba8(&tex_bytes, true) {
                                current.base_color_tex_index = builder.add_texture(tex);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    flush(current_name, current, builder, materials);
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    resolver: Option<&dyn ResourceResolver>,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    let text = String::from_utf8_lossy(bytes);
    let mut builder = SceneBuilder::new("obj", "mm", options.max_triangles);

    let mut positions: Vec<[f32; 3]> = Vec::new();
    let mut vcolors: Vec<Option<[f32; 3]>> = Vec::new();
    let mut normals: Vec<[f32; 3]> = Vec::new();
    let mut uvs: Vec<[f32; 2]> = Vec::new();
    let mut mtl_map: HashMap<String, u32> = HashMap::new();

    // Group faces by (node_id, material_idx) so each part and material gets its own DrawBatch.
    let mut current_node_id = builder.add_node(None, "OBJ Model");
    let mut used_default_node = false;
    let mut current_mat: u32 = 0;
    let mut batches: HashMap<(u32, u32), (Vec<Vertex>, Vec<u32>)> = HashMap::new();

    for (line_idx, raw_line) in text.lines().enumerate() {
        if line_idx % 8_192 == 0 {
            check_cancelled(cancel)?;
        }
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(cmd) = parts.next() else {
            continue;
        };
        match cmd {
            "v" => {
                if let (Some(x), Some(y), Some(z)) = (
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                ) {
                    positions.push([x, y, z]);
                    let vc = match (
                        parts.next().and_then(|s| s.parse::<f32>().ok()),
                        parts.next().and_then(|s| s.parse::<f32>().ok()),
                        parts.next().and_then(|s| s.parse::<f32>().ok()),
                    ) {
                        (Some(r), Some(g), Some(b)) => Some(srgb_rgb_to_linear([r, g, b])),
                        _ => None,
                    };
                    vcolors.push(vc);
                }
            }
            "vn" => {
                if let (Some(x), Some(y), Some(z)) = (
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                ) {
                    normals.push(vec3_normalize([x, y, z]));
                }
            }
            "vt" => {
                if let (Some(u), Some(v)) = (
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                    parts.next().and_then(|s| s.parse::<f32>().ok()),
                ) {
                    uvs.push([u, 1.0 - v]);
                }
            }
            "mtllib" => {
                let mtl_rel = line[cmd.len()..].trim();
                if !mtl_rel.is_empty() {
                    if let Some(res) = resolver {
                        if let Some(mtl_bytes) = res.read_relative(mtl_rel) {
                            load_mtl(&mtl_bytes, &mut builder, resolver, &mut mtl_map);
                        }
                    }
                }
            }
            "usemtl" => {
                let name = line[cmd.len()..].trim();
                current_mat = mtl_map.get(name).copied().unwrap_or(0);
            }
            "o" | "g" => {
                let name = line[cmd.len()..].trim();
                if !name.is_empty() {
                    if !used_default_node && batches.is_empty() {
                        if let Some(n) = builder.nodes.first_mut() {
                            n.name = name.to_string();
                        }
                        used_default_node = true;
                    } else {
                        current_node_id = builder.add_node(None, name);
                        used_default_node = true;
                    }
                }
            }
            "f" => {
                let mut face_pos: Vec<[f32; 3]> = Vec::new();
                let mut face_norm: Vec<Option<[f32; 3]>> = Vec::new();
                let mut face_uv: Vec<[f32; 2]> = Vec::new();
                let mut face_col: Vec<[f32; 4]> = Vec::new();
                for token in parts {
                    let mut comps = token.split('/');
                    let p_str = comps.next().unwrap_or("");
                    let t_str = comps.next().unwrap_or("");
                    let n_str = comps.next().unwrap_or("");
                    let Some(pi) = parse_obj_index(p_str, positions.len()) else {
                        continue;
                    };
                    face_pos.push(positions[pi]);
                    let col = vcolors[pi]
                        .map(|c| [c[0], c[1], c[2], 1.0])
                        .unwrap_or([1.0, 1.0, 1.0, 1.0]);
                    face_col.push(col);
                    let uv = if !t_str.is_empty() {
                        parse_obj_index(t_str, uvs.len())
                            .map(|ti| uvs[ti])
                            .unwrap_or([0.0, 0.0])
                    } else {
                        [0.0, 0.0]
                    };
                    face_uv.push(uv);
                    let norm = if !n_str.is_empty() {
                        parse_obj_index(n_str, normals.len()).map(|ni| normals[ni])
                    } else {
                        None
                    };
                    face_norm.push(norm);
                }
                if face_pos.len() < 3 {
                    continue;
                }
                let tris = triangulate_polygon(&face_pos);
                let entry = batches.entry((current_node_id, current_mat)).or_default();
                for [a, b, c] in tris {
                    let flat_n = triangle_normal(face_pos[a], face_pos[b], face_pos[c]);
                    let base = entry.0.len() as u32;
                    for &idx in &[a, b, c] {
                        let n = face_norm[idx]
                            .filter(|v| vec3_len_sq(*v) > 1e-10)
                            .unwrap_or(flat_n);
                        entry.0.push(Vertex {
                            position: face_pos[idx],
                            normal: n,
                            uv: face_uv[idx],
                            linear_color: face_col[idx],
                        });
                    }
                    entry.1.extend_from_slice(&[base, base + 1, base + 2]);
                }
            }
            _ => {}
        }
    }

    let mut keys: Vec<(u32, u32)> = batches.keys().copied().collect();
    keys.sort_unstable();
    for (node_id, mat_idx) in keys {
        if let Some((verts, inds)) = batches.remove(&(node_id, mat_idx)) {
            builder.push_triangles_world(node_id, mat_idx, &verts, &inds)?;
        }
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
