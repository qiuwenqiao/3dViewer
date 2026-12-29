//! ASCII and Binary Autodesk FBX parser powered by ufbx (canonical Y-up with UpAxis + unit conversion).

use crate::formats::{check_cancelled, decode_texture_rgba8};
use crate::math::{srgb_rgb_to_linear, triangle_normal, vec3_len_sq, vec3_normalize};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions, ResourceResolver};
use std::collections::HashMap;
use std::time::Instant;

fn transform_ufbx_point(m: &ufbx::Matrix, p: ufbx::Vec3) -> [f32; 3] {
    let x = m.m00 * p.x + m.m01 * p.y + m.m02 * p.z + m.m03;
    let y = m.m10 * p.x + m.m11 * p.y + m.m12 * p.z + m.m13;
    let z = m.m20 * p.x + m.m21 * p.y + m.m22 * p.z + m.m23;
    [x as f32, y as f32, z as f32]
}

fn transform_ufbx_normal(m: &ufbx::Matrix, n: ufbx::Vec3) -> [f32; 3] {
    let x = m.m00 * n.x + m.m01 * n.y + m.m02 * n.z;
    let y = m.m10 * n.x + m.m11 * n.y + m.m12 * n.z;
    let z = m.m20 * n.x + m.m21 * n.y + m.m22 * n.z;
    vec3_normalize([x as f32, y as f32, z as f32])
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    resolver: Option<&dyn ResourceResolver>,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    check_cancelled(cancel)?;

    let mut load_opts = ufbx::LoadOpts::default();
    load_opts.target_axes = ufbx::CoordinateAxes::right_handed_y_up();
    load_opts.target_unit_meters = 0.001; // Millimeters
    load_opts.generate_missing_normals = true;

    let scene = ufbx::load_memory(bytes, load_opts)
        .map_err(|e| format!("FBX decode failed: {}", e.description))?;

    let mut builder = SceneBuilder::new("fbx", "mm", options.max_triangles);
    let mut mat_map: HashMap<u32, u32> = HashMap::new();
    let mut tex_cache: HashMap<u32, i32> = HashMap::new();

    for mat in &scene.materials {
        let mut desc = MaterialDesc::default_cad();
        let diff_factor = if mat.fbx.diffuse_factor.has_value {
            mat.fbx.diffuse_factor.value_vec4.x as f32
        } else {
            1.0
        };
        let diff_col = mat.fbx.diffuse_color.value_vec4;
        let base_srgb = if mat.pbr.base_color.has_value {
            let p = mat.pbr.base_color.value_vec4;
            [p.x as f32, p.y as f32, p.z as f32]
        } else {
            [
                (diff_col.x as f32 * diff_factor).clamp(0.0, 1.0),
                (diff_col.y as f32 * diff_factor).clamp(0.0, 1.0),
                (diff_col.z as f32 * diff_factor).clamp(0.0, 1.0),
            ]
        };
        let lin = srgb_rgb_to_linear(base_srgb);

        let mut alpha = 1.0f32;
        if mat.fbx.transparency_factor.has_value {
            let tf = mat.fbx.transparency_factor.value_vec4.x as f32;
            let tc = mat.fbx.transparency_color.value_vec4;
            let t_lum = (0.2126 * tc.x + 0.7152 * tc.y + 0.0722 * tc.z) as f32;
            let opacity: f32 =
                1.0 - (tf * if mat.fbx.transparency_color.has_value { t_lum } else { 1.0 });
            if opacity > 0.005 {
                alpha = opacity.clamp(0.0, 1.0);
            }
        }
        if mat.pbr.opacity.has_value {
            alpha = (mat.pbr.opacity.value_vec4.x as f32).clamp(0.0, 1.0);
        }

        desc.base_color_linear = [lin[0], lin[1], lin[2], alpha];
        desc.is_transparent = alpha < 0.995;

        let tex_ref = mat
            .pbr
            .base_color
            .texture
            .as_ref()
            .or(mat.fbx.diffuse_color.texture.as_ref());
        if let Some(tex) = tex_ref {
            let tex_id = if let Some(&cached) = tex_cache.get(&tex.element.element_id) {
                cached
            } else {
                let raw_bytes: Option<Vec<u8>> = if !tex.content.is_empty() {
                    Some(tex.content.to_vec())
                } else if !tex.relative_filename.is_empty() {
                    resolver.and_then(|r| r.read_relative(&tex.relative_filename))
                } else if !tex.filename.is_empty() {
                    let base = tex.filename.rsplit(['/', '\\']).next().unwrap_or(&tex.filename);
                    resolver.and_then(|r| r.read_relative(base))
                } else {
                    None
                };
                let loaded = raw_bytes
                    .and_then(|b| decode_texture_rgba8(&b, true).ok())
                    .map(|t| builder.add_texture(t))
                    .unwrap_or(-1);
                tex_cache.insert(tex.element.element_id, loaded);
                loaded
            };
            desc.base_color_tex_index = tex_id;
        }

        let idx = builder.add_material(desc);
        mat_map.insert(mat.element.element_id, idx);
    }

    let mut tri_buf = Vec::<u32>::new();
    for node in &scene.nodes {
        check_cancelled(cancel)?;
        let Some(mesh) = node.mesh.as_ref() else {
            continue;
        };
        let node_id = builder.add_node(None, node.element.name.to_string());
        let world = node.geometry_to_world;
        let normal_mat = ufbx::matrix_for_normals(&world);

        let mut per_mat: HashMap<u32, (Vec<Vertex>, Vec<u32>)> = HashMap::new();
        for face_idx in 0..mesh.faces.len() {
            let face = mesh.faces[face_idx];
            if face.num_indices < 3 {
                continue;
            }
            let max_tris = (face.num_indices as usize).saturating_sub(2);
            if tri_buf.len() < max_tris * 3 {
                tri_buf.resize(max_tris * 3, 0);
            }
            let n_tris = mesh.triangulate_face(&mut tri_buf, face);
            let mat_slot = if face_idx < mesh.face_material.len() {
                mesh.face_material[face_idx] as usize
            } else {
                0
            };
            let mat_idx = node
                .materials
                .get(mat_slot)
                .or_else(|| mesh.materials.get(mat_slot))
                .and_then(|m| mat_map.get(&m.element.element_id).copied())
                .unwrap_or(0);

            let entry = per_mat.entry(mat_idx).or_default();
            for t in 0..(n_tris as usize) {
                let idxs = [tri_buf[t * 3] as usize, tri_buf[t * 3 + 1] as usize, tri_buf[t * 3 + 2] as usize];
                let p0 = transform_ufbx_point(&world, mesh.vertex_position[idxs[0]]);
                let p1 = transform_ufbx_point(&world, mesh.vertex_position[idxs[1]]);
                let p2 = transform_ufbx_point(&world, mesh.vertex_position[idxs[2]]);
                let flat_n = triangle_normal(p0, p1, p2);
                let base = entry.0.len() as u32;
                for (k, wp) in [p0, p1, p2].into_iter().enumerate() {
                    let ci = idxs[k];
                    let n = if mesh.vertex_normal.exists && ci < mesh.vertex_normal.indices.len() {
                        let raw = transform_ufbx_normal(&normal_mat, mesh.vertex_normal[ci]);
                        if vec3_len_sq(raw) > 1e-10 { raw } else { flat_n }
                    } else {
                        flat_n
                    };
                    let uv = if mesh.vertex_uv.exists && ci < mesh.vertex_uv.indices.len() {
                        let u = mesh.vertex_uv[ci];
                        [u.x as f32, 1.0 - u.y as f32]
                    } else {
                        [0.0, 0.0]
                    };
                    let col = if mesh.vertex_color.exists && ci < mesh.vertex_color.indices.len() {
                        let c = mesh.vertex_color[ci];
                        let lin = srgb_rgb_to_linear([c.x as f32, c.y as f32, c.z as f32]);
                        [lin[0], lin[1], lin[2], (c.w as f32).clamp(0.0, 1.0)]
                    } else {
                        [1.0, 1.0, 1.0, 1.0]
                    };
                    entry.0.push(Vertex {
                        position: wp,
                        normal: n,
                        uv,
                        linear_color: col,
                    });
                }
                entry.1.extend_from_slice(&[base, base + 1, base + 2]);
            }
        }
        for (mid, (verts, inds)) in per_mat {
            builder.push_triangles_world(node_id, mid, &verts, &inds)?;
        }
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
