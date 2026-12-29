//! Collada (.dae) XML parser supporting up_axis, units, geometries, effects (RGB_ZERO transparency fix), and visual scenes.

use crate::formats::check_cancelled;
use crate::math::{
    MAT4_IDENTITY, MAT4_X_UP_TO_Y_UP, MAT4_Z_UP_TO_Y_UP, mat4_determinant_3x3,
    mat4_from_axis_angle, mat4_from_scale, mat4_from_translation, mat4_mul, mat4_transform_normal,
    mat4_transform_point, srgb_rgb_to_linear, triangle_normal, triangulate_polygon, vec3_normalize,
};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use std::collections::HashMap;
use std::time::Instant;

struct DaePrim {
    material_symbol: String,
    positions: Vec<[f32; 3]>,
    normals: Vec<[f32; 3]>,
    uvs: Vec<[f32; 2]>,
    indices: Vec<u32>,
}

fn parse_floats(text: &str) -> Vec<f32> {
    text.split_whitespace()
        .filter_map(|s| s.parse::<f32>().ok())
        .collect()
}

fn parse_ints(text: &str) -> Vec<usize> {
    text.split_whitespace()
        .filter_map(|s| s.parse::<usize>().ok())
        .collect()
}

fn parse_color_or_float(parent: roxmltree::Node<'_, '_>, tag: &str) -> Option<[f32; 4]> {
    let elem = parent.children().find(|n| n.tag_name().name() == tag)?;
    let col = elem.children().find(|n| n.tag_name().name() == "color")?;
    let vals = parse_floats(col.text().unwrap_or(""));
    if vals.len() >= 3 {
        Some([vals[0], vals[1], vals[2], vals.get(3).copied().unwrap_or(1.0)])
    } else {
        None
    }
}

fn parse_effect_float(parent: roxmltree::Node<'_, '_>, tag: &str) -> Option<f32> {
    let elem = parent.children().find(|n| n.tag_name().name() == tag)?;
    let fl = elem.children().find(|n| n.tag_name().name() == "float")?;
    fl.text()?.trim().parse::<f32>().ok()
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    let xml = String::from_utf8_lossy(bytes);
    let doc = roxmltree::Document::parse(&xml).map_err(|e| format!("Invalid Collada XML: {e}"))?;
    let root = doc.root_element();

    let mut up_axis = "Y_UP".to_string();
    let mut unit_meter = 1.0f32;
    let mut unit_name = "m".to_string();

    if let Some(asset) = root.children().find(|n| n.tag_name().name() == "asset") {
        if let Some(up) = asset.children().find(|n| n.tag_name().name() == "up_axis") {
            if let Some(t) = up.text() {
                up_axis = t.trim().to_ascii_uppercase();
            }
        }
        if let Some(u) = asset.children().find(|n| n.tag_name().name() == "unit") {
            if let Some(m) = u.attribute("meter").and_then(|s| s.parse::<f32>().ok()) {
                if m > 0.0 && m.is_finite() {
                    unit_meter = m;
                }
            }
            if let Some(n) = u.attribute("name") {
                unit_name = n.to_string();
            }
        }
    }

    let axis_mat = match up_axis.as_str() {
        "Z_UP" => MAT4_Z_UP_TO_Y_UP,
        "X_UP" => MAT4_X_UP_TO_Y_UP,
        _ => MAT4_IDENTITY,
    };
    let root_xform = mat4_mul(&axis_mat, &mat4_from_scale([unit_meter; 3]));

    let mut builder = SceneBuilder::new("dae", unit_name, options.max_triangles);

    // 1. Parse effects -> MaterialDesc.
    let mut effects: HashMap<String, MaterialDesc> = HashMap::new();
    if let Some(lib) = root.children().find(|n| n.tag_name().name() == "library_effects") {
        for eff in lib.children().filter(|n| n.tag_name().name() == "effect") {
            let Some(id) = eff.attribute("id") else { continue };
            let mut mat = MaterialDesc::default_cad();
            if let Some(tech) = eff.descendants().find(|n| n.tag_name().name() == "technique") {
                if let Some(shader) = tech.children().find(|n| {
                    matches!(n.tag_name().name(), "phong" | "blinn" | "lambert" | "constant")
                }) {
                    if let Some(diff) = parse_color_or_float(shader, "diffuse") {
                        let lin = srgb_rgb_to_linear([diff[0], diff[1], diff[2]]);
                        mat.base_color_linear = [lin[0], lin[1], lin[2], diff[3].clamp(0.0, 1.0)];
                    }
                    if let Some(spec) = parse_color_or_float(shader, "specular") {
                        mat.specular_linear = srgb_rgb_to_linear([spec[0], spec[1], spec[2]]);
                    }
                    if let Some(em) = parse_color_or_float(shader, "emission") {
                        mat.emissive_linear = srgb_rgb_to_linear([em[0], em[1], em[2]]);
                    }
                    if let Some(sh) = parse_effect_float(shader, "shininess") {
                        mat.shininess = sh.clamp(1.0, 512.0);
                    }
                    // Handle Collada transparency + RGB_ZERO vs A_ONE opacity semantics.
                    let opaque_mode = shader
                        .children()
                        .find(|n| n.tag_name().name() == "transparent")
                        .and_then(|n| n.attribute("opaque"))
                        .unwrap_or("A_ONE");
                    let transp_col = parse_color_or_float(shader, "transparent");
                    let transparency = parse_effect_float(shader, "transparency");
                    if transp_col.is_some() || transparency.is_some() {
                        let t = transparency.unwrap_or(1.0).clamp(0.0, 1.0);
                        let alpha = if opaque_mode == "RGB_ZERO" {
                            let c = transp_col.unwrap_or([0.0, 0.0, 0.0, 1.0]);
                            let lum = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
                            (1.0 - lum * t).clamp(0.0, 1.0)
                        } else {
                            let c = transp_col.unwrap_or([1.0, 1.0, 1.0, 1.0]);
                            (c[3] * t).clamp(0.0, 1.0)
                        };
                        // Many CAD exporters emit transparency=0 with A_ONE intending opaque.
                        if alpha > 0.005 {
                            mat.base_color_linear[3] = alpha;
                            mat.is_transparent = alpha < 0.995;
                        }
                    }
                }
            }
            effects.insert(id.to_string(), mat);
        }
    }

    // 2. Parse materials -> material index in builder.
    let mut materials: HashMap<String, u32> = HashMap::new();
    if let Some(lib) = root.children().find(|n| n.tag_name().name() == "library_materials") {
        for mat in lib.children().filter(|n| n.tag_name().name() == "material") {
            let Some(id) = mat.attribute("id") else { continue };
            let eff_id = mat
                .children()
                .find(|n| n.tag_name().name() == "instance_effect")
                .and_then(|n| n.attribute("url"))
                .map(|u| u.trim_start_matches('#'));
            let desc = eff_id
                .and_then(|eid| effects.get(eid).copied())
                .unwrap_or_default();
            let idx = builder.add_material(desc);
            materials.insert(id.to_string(), idx);
        }
    }

    // 3. Parse geometries.
    let mut geometries: HashMap<String, Vec<DaePrim>> = HashMap::new();
    if let Some(lib) = root.children().find(|n| n.tag_name().name() == "library_geometries") {
        for geom in lib.children().filter(|n| n.tag_name().name() == "geometry") {
            check_cancelled(cancel)?;
            let Some(gid) = geom.attribute("id") else { continue };
            let Some(mesh) = geom.children().find(|n| n.tag_name().name() == "mesh") else {
                continue;
            };
            let mut sources: HashMap<String, Vec<f32>> = HashMap::new();
            let mut vertices_pos: HashMap<String, String> = HashMap::new();
            for child in mesh.children().filter(|n| n.is_element()) {
                match child.tag_name().name() {
                    "source" => {
                        if let Some(sid) = child.attribute("id") {
                            if let Some(fa) = child.children().find(|n| n.tag_name().name() == "float_array") {
                                sources.insert(sid.to_string(), parse_floats(fa.text().unwrap_or("")));
                            }
                        }
                    }
                    "vertices" => {
                        if let Some(vid) = child.attribute("id") {
                            for inp in child.children().filter(|n| n.tag_name().name() == "input") {
                                if inp.attribute("semantic") == Some("POSITION") {
                                    if let Some(src) = inp.attribute("source") {
                                        vertices_pos.insert(vid.to_string(), src.trim_start_matches('#').to_string());
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }

            let mut prims = Vec::new();
            for child in mesh.children().filter(|n| n.is_element()) {
                let tag = child.tag_name().name();
                if !matches!(tag, "triangles" | "polylist" | "polygons") {
                    continue;
                }
                let mat_sym = child.attribute("material").unwrap_or("").to_string();
                let mut pos_src = None;
                let mut pos_off = 0usize;
                let mut norm_src = None;
                let mut norm_off = 0usize;
                let mut uv_src = None;
                let mut uv_off = 0usize;
                let mut stride = 1usize;

                for inp in child.children().filter(|n| n.tag_name().name() == "input") {
                    let offset = inp.attribute("offset").and_then(|s| s.parse().ok()).unwrap_or(0);
                    stride = stride.max(offset + 1);
                    let src = inp.attribute("source").unwrap_or("").trim_start_matches('#');
                    match inp.attribute("semantic").unwrap_or("") {
                        "VERTEX" => {
                            pos_src = vertices_pos.get(src).cloned();
                            pos_off = offset;
                        }
                        "POSITION" => {
                            pos_src = Some(src.to_string());
                            pos_off = offset;
                        }
                        "NORMAL" => {
                            norm_src = Some(src.to_string());
                            norm_off = offset;
                        }
                        "TEXCOORD" if uv_src.is_none() => {
                            uv_src = Some(src.to_string());
                            uv_off = offset;
                        }
                        _ => {}
                    }
                }
                let Some(pos_arr) = pos_src.as_ref().and_then(|s| sources.get(s)) else {
                    continue;
                };
                let norm_arr = norm_src.as_ref().and_then(|s| sources.get(s));
                let uv_arr = uv_src.as_ref().and_then(|s| sources.get(s));

                let mut out_pos = Vec::new();
                let mut out_norm = Vec::new();
                let mut out_uv = Vec::new();
                let mut out_ind = Vec::new();

                let mut emit_poly = |p_slice: &[usize]| {
                    let n_verts = p_slice.len() / stride;
                    if n_verts < 3 {
                        return;
                    }
                    let mut poly_p = Vec::with_capacity(n_verts);
                    let mut poly_n = Vec::with_capacity(n_verts);
                    let mut poly_uv = Vec::with_capacity(n_verts);
                    for i in 0..n_verts {
                        let pi = p_slice[i * stride + pos_off];
                        if pi * 3 + 2 >= pos_arr.len() {
                            return;
                        }
                        poly_p.push([pos_arr[pi * 3], pos_arr[pi * 3 + 1], pos_arr[pi * 3 + 2]]);
                        let n = norm_arr
                            .and_then(|na| {
                                let ni = p_slice[i * stride + norm_off];
                                (ni * 3 + 2 < na.len()).then(|| vec3_normalize([na[ni * 3], na[ni * 3 + 1], na[ni * 3 + 2]]))
                            });
                        poly_n.push(n);
                        let uv = uv_arr
                            .and_then(|ua| {
                                let ti = p_slice[i * stride + uv_off];
                                (ti * 2 + 1 < ua.len()).then_some([ua[ti * 2], 1.0 - ua[ti * 2 + 1]])
                            })
                            .unwrap_or([0.0, 0.0]);
                        poly_uv.push(uv);
                    }
                    for [a, b, c] in triangulate_polygon(&poly_p) {
                        let flat_n = triangle_normal(poly_p[a], poly_p[b], poly_p[c]);
                        let base = out_pos.len() as u32;
                        for &vi in &[a, b, c] {
                            out_pos.push(poly_p[vi]);
                            out_norm.push(poly_n[vi].unwrap_or(flat_n));
                            out_uv.push(poly_uv[vi]);
                        }
                        out_ind.extend_from_slice(&[base, base + 1, base + 2]);
                    }
                };

                if tag == "triangles" {
                    if let Some(p_node) = child.children().find(|n| n.tag_name().name() == "p") {
                        let p = parse_ints(p_node.text().unwrap_or(""));
                        for tri in p.chunks_exact(stride * 3) {
                            emit_poly(tri);
                        }
                    }
                } else if tag == "polylist" {
                    let vcount = child
                        .children()
                        .find(|n| n.tag_name().name() == "vcount")
                        .map(|n| parse_ints(n.text().unwrap_or("")))
                        .unwrap_or_default();
                    let p = child
                        .children()
                        .find(|n| n.tag_name().name() == "p")
                        .map(|n| parse_ints(n.text().unwrap_or("")))
                        .unwrap_or_default();
                    let mut cursor = 0usize;
                    for vc in vcount {
                        let span = vc * stride;
                        if cursor + span <= p.len() {
                            emit_poly(&p[cursor..cursor + span]);
                        }
                        cursor += span;
                    }
                } else {
                    for p_node in child.children().filter(|n| n.tag_name().name() == "p") {
                        let p = parse_ints(p_node.text().unwrap_or(""));
                        emit_poly(&p);
                    }
                }
                if !out_ind.is_empty() {
                    prims.push(DaePrim {
                        material_symbol: mat_sym,
                        positions: out_pos,
                        normals: out_norm,
                        uvs: out_uv,
                        indices: out_ind,
                    });
                }
            }
            if !prims.is_empty() {
                geometries.insert(gid.to_string(), prims);
            }
        }
    }

    // 4. Walk visual scene hierarchy.
    #[allow(clippy::too_many_arguments)]
    fn visit_dae_node(
        node: roxmltree::Node<'_, '_>,
        parent_id: Option<u32>,
        parent_xf: [f32; 16],
        geometries: &HashMap<String, Vec<DaePrim>>,
        materials: &HashMap<String, u32>,
        builder: &mut SceneBuilder,
        cancel: Option<&CancelToken>,
        depth: usize,
    ) -> Result<(), String> {
        if depth > 64 {
            return Ok(());
        }
        check_cancelled(cancel)?;
        let mut local = MAT4_IDENTITY;
        for child in node.children().filter(|n| n.is_element()) {
            let vals = parse_floats(child.text().unwrap_or(""));
            match child.tag_name().name() {
                "matrix" if vals.len() == 16 => {
                    // Collada matrices are row-major; transpose to column-major.
                    let m = [
                        vals[0], vals[4], vals[8], vals[12],
                        vals[1], vals[5], vals[9], vals[13],
                        vals[2], vals[6], vals[10], vals[14],
                        vals[3], vals[7], vals[11], vals[15],
                    ];
                    local = mat4_mul(&local, &m);
                }
                "translate" if vals.len() >= 3 => {
                    local = mat4_mul(&local, &mat4_from_translation([vals[0], vals[1], vals[2]]));
                }
                "rotate" if vals.len() >= 4 => {
                    local = mat4_mul(
                        &local,
                        &mat4_from_axis_angle([vals[0], vals[1], vals[2]], vals[3].to_radians()),
                    );
                }
                "scale" if vals.len() >= 3 => {
                    local = mat4_mul(&local, &mat4_from_scale([vals[0], vals[1], vals[2]]));
                }
                _ => {}
            }
        }
        let world = mat4_mul(&parent_xf, &local);
        let name = node
            .attribute("name")
            .or_else(|| node.attribute("id"))
            .unwrap_or("")
            .to_string();
        let node_id = builder.add_node(parent_id, name);

        let det_neg = mat4_determinant_3x3(&world) < 0.0;
        for ig in node.children().filter(|n| n.tag_name().name() == "instance_geometry") {
            let gid = ig.attribute("url").unwrap_or("").trim_start_matches('#');
            let mut sym_map: HashMap<String, u32> = HashMap::new();
            for im in ig.descendants().filter(|n| n.tag_name().name() == "instance_material") {
                if let (Some(sym), Some(target)) = (im.attribute("symbol"), im.attribute("target")) {
                    let tid = target.trim_start_matches('#');
                    if let Some(&mid) = materials.get(tid) {
                        sym_map.insert(sym.to_string(), mid);
                    }
                }
            }
            if let Some(prims) = geometries.get(gid) {
                for prim in prims {
                    let mid = sym_map
                        .get(&prim.material_symbol)
                        .or_else(|| materials.get(&prim.material_symbol))
                        .copied()
                        .unwrap_or(0);
                    let mut verts = Vec::with_capacity(prim.indices.len());
                    let mut inds = Vec::with_capacity(prim.indices.len());
                    for tri in prim.indices.chunks_exact(3) {
                        let order = if det_neg { [tri[0], tri[2], tri[1]] } else { [tri[0], tri[1], tri[2]] };
                        let base = verts.len() as u32;
                        for &idx in &order {
                            let i = idx as usize;
                            verts.push(Vertex {
                                position: mat4_transform_point(&world, prim.positions[i]),
                                normal: mat4_transform_normal(&world, prim.normals[i]),
                                uv: prim.uvs[i],
                                linear_color: [1.0, 1.0, 1.0, 1.0],
                            });
                        }
                        inds.extend_from_slice(&[base, base + 1, base + 2]);
                    }
                    builder.push_triangles_world(node_id, mid, &verts, &inds)?;
                }
            }
        }
        for child in node.children().filter(|n| n.tag_name().name() == "node") {
            visit_dae_node(child, Some(node_id), world, geometries, materials, builder, cancel, depth + 1)?;
        }
        Ok(())
    }

    let mut visited_any = false;
    if let Some(lib) = root.children().find(|n| n.tag_name().name() == "library_visual_scenes") {
        if let Some(vs) = lib.children().find(|n| n.tag_name().name() == "visual_scene") {
            for node in vs.children().filter(|n| n.tag_name().name() == "node") {
                visited_any = true;
                visit_dae_node(node, None, root_xform, &geometries, &materials, &mut builder, cancel, 0)?;
            }
        }
    }
    if !visited_any {
        for (gid, prims) in &geometries {
            let node_id = builder.add_node(None, gid.clone());
            for prim in prims {
                let mid = materials.get(&prim.material_symbol).copied().unwrap_or(0);
                let verts: Vec<Vertex> = (0..prim.positions.len())
                    .map(|i| Vertex {
                        position: mat4_transform_point(&root_xform, prim.positions[i]),
                        normal: mat4_transform_normal(&root_xform, prim.normals[i]),
                        uv: prim.uvs[i],
                        linear_color: [1.0, 1.0, 1.0, 1.0],
                    })
                    .collect();
                builder.push_triangles_world(node_id, mid, &verts, &prim.indices)?;
            }
        }
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
