//! 3MF (ZIP + XML) parser supporting core meshes, basematerials, colorgroups, and build/component transforms (Z-up -> Y-up).

use crate::formats::check_cancelled;
use crate::math::{
    MAT4_IDENTITY, MAT4_Z_UP_TO_Y_UP, mat4_determinant_3x3, mat4_mul, mat4_transform_point,
    srgb_u8_to_linear, triangle_normal,
};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::time::Instant;

fn parse_hex_color(s: &str) -> Option<[f32; 4]> {
    let hex = s.trim().strip_prefix('#')?;
    if hex.len() == 6 {
        let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
        let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
        let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
        let lin = srgb_u8_to_linear([r, g, b]);
        Some([lin[0], lin[1], lin[2], 1.0])
    } else if hex.len() == 8 {
        let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
        let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
        let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
        let a = u8::from_str_radix(&hex[6..8], 16).ok()?;
        let lin = srgb_u8_to_linear([r, g, b]);
        Some([lin[0], lin[1], lin[2], a as f32 / 255.0])
    } else {
        None
    }
}

fn parse_3mf_transform(s: &str) -> [f32; 16] {
    let nums: Vec<f32> = s
        .split_whitespace()
        .filter_map(|t| t.parse::<f32>().ok())
        .collect();
    if nums.len() != 12 {
        return MAT4_IDENTITY;
    }
    // 3MF 3x4 affine row-major [m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32] (row-vector convention).
    [
        nums[0], nums[1], nums[2], 0.0,
        nums[3], nums[4], nums[5], 0.0,
        nums[6], nums[7], nums[8], 0.0,
        nums[9], nums[10], nums[11], 1.0,
    ]
}

struct ThreeMfTri {
    v: [usize; 3],
    pid: Option<u32>,
    p1: Option<usize>,
    p2: Option<usize>,
    p3: Option<usize>,
}

struct ThreeMfObject {
    name: String,
    default_pid: Option<u32>,
    default_pindex: Option<usize>,
    vertices: Vec<[f32; 3]>,
    triangles: Vec<ThreeMfTri>,
    components: Vec<(u32, [f32; 16])>,
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Invalid 3MF zip archive: {e}"))?;

    let mut model_xml = None;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().to_ascii_lowercase();
        if name.ends_with(".model") && (name.contains("3dmodel") || model_xml.is_none()) {
            let mut buf = String::new();
            entry
                .read_to_string(&mut buf)
                .map_err(|e| format!("Failed reading 3MF XML: {e}"))?;
            model_xml = Some(buf);
            if name == "3d/3dmodel.model" {
                break;
            }
        }
    }
    let xml = model_xml.ok_or("3MF archive missing .model XML")?;
    let doc = roxmltree::Document::parse(&xml).map_err(|e| format!("Invalid 3MF XML: {e}"))?;
    let root = doc.root_element();
    let unit = root.attribute("unit").unwrap_or("millimeter").to_string();

    let mut color_groups: HashMap<u32, Vec<[f32; 4]>> = HashMap::new();
    let mut objects: HashMap<u32, ThreeMfObject> = HashMap::new();
    let mut build_items: Vec<(u32, [f32; 16])> = Vec::new();

    for node in root.children().filter(|n| n.is_element()) {
        match node.tag_name().name() {
            "resources" => {
                for res in node.children().filter(|n| n.is_element()) {
                    check_cancelled(cancel)?;
                    match res.tag_name().name() {
                        "basematerials" => {
                            if let Some(id) = res.attribute("id").and_then(|s| s.parse::<u32>().ok()) {
                                let mut cols = Vec::new();
                                for base in res.children().filter(|n| n.tag_name().name() == "base") {
                                    let c = base
                                        .attribute("displaycolor")
                                        .and_then(parse_hex_color)
                                        .unwrap_or([0.8, 0.8, 0.8, 1.0]);
                                    cols.push(c);
                                }
                                color_groups.insert(id, cols);
                            }
                        }
                        "colorgroup" => {
                            if let Some(id) = res.attribute("id").and_then(|s| s.parse::<u32>().ok()) {
                                let mut cols = Vec::new();
                                for cnode in res.children().filter(|n| n.tag_name().name() == "color") {
                                    let c = cnode
                                        .attribute("color")
                                        .and_then(parse_hex_color)
                                        .unwrap_or([0.8, 0.8, 0.8, 1.0]);
                                    cols.push(c);
                                }
                                color_groups.insert(id, cols);
                            }
                        }
                        "object" => {
                            let Some(id) = res.attribute("id").and_then(|s| s.parse::<u32>().ok()) else {
                                continue;
                            };
                            let mut obj = ThreeMfObject {
                                name: res.attribute("name").unwrap_or("").to_string(),
                                default_pid: res.attribute("pid").and_then(|s| s.parse().ok()),
                                default_pindex: res.attribute("pindex").and_then(|s| s.parse().ok()),
                                vertices: Vec::new(),
                                triangles: Vec::new(),
                                components: Vec::new(),
                            };
                            for child in res.children().filter(|n| n.is_element()) {
                                match child.tag_name().name() {
                                    "mesh" => {
                                        for mchild in child.children().filter(|n| n.is_element()) {
                                            match mchild.tag_name().name() {
                                                "vertices" => {
                                                    for v in mchild.children().filter(|n| n.tag_name().name() == "vertex") {
                                                        let x = v.attribute("x").and_then(|s| s.parse().ok()).unwrap_or(0.0);
                                                        let y = v.attribute("y").and_then(|s| s.parse().ok()).unwrap_or(0.0);
                                                        let z = v.attribute("z").and_then(|s| s.parse().ok()).unwrap_or(0.0);
                                                        obj.vertices.push([x, y, z]);
                                                    }
                                                }
                                                "triangles" => {
                                                    for t in mchild.children().filter(|n| n.tag_name().name() == "triangle") {
                                                        let (Some(v1), Some(v2), Some(v3)) = (
                                                            t.attribute("v1").and_then(|s| s.parse().ok()),
                                                            t.attribute("v2").and_then(|s| s.parse().ok()),
                                                            t.attribute("v3").and_then(|s| s.parse().ok()),
                                                        ) else {
                                                            continue;
                                                        };
                                                        obj.triangles.push(ThreeMfTri {
                                                            v: [v1, v2, v3],
                                                            pid: t.attribute("pid").and_then(|s| s.parse().ok()),
                                                            p1: t.attribute("p1").and_then(|s| s.parse().ok()),
                                                            p2: t.attribute("p2").and_then(|s| s.parse().ok()),
                                                            p3: t.attribute("p3").and_then(|s| s.parse().ok()),
                                                        });
                                                    }
                                                }
                                                _ => {}
                                            }
                                        }
                                    }
                                    "components" => {
                                        for comp in child.children().filter(|n| n.tag_name().name() == "component") {
                                            if let Some(oid) = comp.attribute("objectid").and_then(|s| s.parse::<u32>().ok()) {
                                                let xf = comp
                                                    .attribute("transform")
                                                    .map(parse_3mf_transform)
                                                    .unwrap_or(MAT4_IDENTITY);
                                                obj.components.push((oid, xf));
                                            }
                                        }
                                    }
                                    "levelset" => {
                                        if let Some(mid) = child.attribute("meshid").and_then(|s| s.parse::<u32>().ok()) {
                                            obj.components.push((mid, MAT4_IDENTITY));
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            objects.insert(id, obj);
                        }
                        _ => {}
                    }
                }
            }
            "build" => {
                for item in node.children().filter(|n| n.tag_name().name() == "item") {
                    if let Some(oid) = item.attribute("objectid").and_then(|s| s.parse::<u32>().ok()) {
                        let xf = item
                            .attribute("transform")
                            .map(parse_3mf_transform)
                            .unwrap_or(MAT4_IDENTITY);
                        build_items.push((oid, xf));
                    }
                }
            }
            _ => {}
        }
    }

    if build_items.is_empty() {
        for &id in objects.keys() {
            build_items.push((id, MAT4_IDENTITY));
        }
    }

    let mut builder = SceneBuilder::new("3mf", unit, options.max_triangles);
    let opaque_vcol_mat = builder.add_material(MaterialDesc::phong_srgb([1.0, 1.0, 1.0], 1.0));
    let mut trans_vcol_desc = MaterialDesc::phong_srgb([1.0, 1.0, 1.0], 1.0);
    trans_vcol_desc.is_transparent = true;
    let trans_vcol_mat = builder.add_material(trans_vcol_desc);
    let default_lin = MaterialDesc::default_cad().base_color_linear;

    #[allow(clippy::too_many_arguments)]
    fn emit_object(
        oid: u32,
        parent_id: Option<u32>,
        parent_xform: [f32; 16],
        objects: &HashMap<u32, ThreeMfObject>,
        color_groups: &HashMap<u32, Vec<[f32; 4]>>,
        opaque_mat: u32,
        trans_mat: u32,
        default_lin: [f32; 4],
        builder: &mut SceneBuilder,
        cancel: Option<&CancelToken>,
        depth: usize,
    ) -> Result<(), String> {
        if depth > 64 {
            return Ok(());
        }
        check_cancelled(cancel)?;
        let Some(obj) = objects.get(&oid) else {
            return Ok(());
        };
        let node_id = builder.add_node(
            parent_id,
            if obj.name.is_empty() {
                format!("Object {oid}")
            } else {
                obj.name.clone()
            },
        );
        if !obj.triangles.is_empty() {
            let det_neg = mat4_determinant_3x3(&parent_xform) < 0.0;
            let mut opaque_v = Vec::new();
            let mut opaque_i = Vec::new();
            let mut trans_v = Vec::new();
            let mut trans_i = Vec::new();

            let lookup = |pid: Option<u32>, idx: Option<usize>| -> Option<[f32; 4]> {
                let p = pid.or(obj.default_pid)?;
                let i = idx.or(obj.default_pindex).unwrap_or(0);
                color_groups.get(&p)?.get(i).copied()
            };

            for t in &obj.triangles {
                let (i0, i1, i2) = if det_neg {
                    (t.v[0], t.v[2], t.v[1])
                } else {
                    (t.v[0], t.v[1], t.v[2])
                };
                if i0 >= obj.vertices.len() || i1 >= obj.vertices.len() || i2 >= obj.vertices.len() {
                    continue;
                }
                let p0 = mat4_transform_point(&parent_xform, obj.vertices[i0]);
                let p1 = mat4_transform_point(&parent_xform, obj.vertices[i1]);
                let p2 = mat4_transform_point(&parent_xform, obj.vertices[i2]);
                let n = triangle_normal(p0, p1, p2);

                let c0 = lookup(t.pid, t.p1).unwrap_or(default_lin);
                let c1 = lookup(t.pid, t.p2.or(t.p1)).unwrap_or(c0);
                let c2 = lookup(t.pid, t.p3.or(t.p1)).unwrap_or(c0);
                let is_trans = c0[3] < 0.995 || c1[3] < 0.995 || c2[3] < 0.995;
                let (verts, inds) = if is_trans {
                    (&mut trans_v, &mut trans_i)
                } else {
                    (&mut opaque_v, &mut opaque_i)
                };
                let base = verts.len() as u32;
                let (cols, pts) = if det_neg {
                    ([c0, c2, c1], [p0, p1, p2])
                } else {
                    ([c0, c1, c2], [p0, p1, p2])
                };
                for k in 0..3 {
                    verts.push(Vertex {
                        position: pts[k],
                        normal: n,
                        uv: [0.0, 0.0],
                        linear_color: cols[k],
                    });
                }
                inds.extend_from_slice(&[base, base + 1, base + 2]);
            }
            builder.push_triangles_world(node_id, opaque_mat, &opaque_v, &opaque_i)?;
            builder.push_triangles_world(node_id, trans_mat, &trans_v, &trans_i)?;
        }
        for &(child_oid, child_xf) in &obj.components {
            let next_xf = mat4_mul(&parent_xform, &child_xf);
            emit_object(
                child_oid,
                Some(node_id),
                next_xf,
                objects,
                color_groups,
                opaque_mat,
                trans_mat,
                default_lin,
                builder,
                cancel,
                depth + 1,
            )?;
        }
        Ok(())
    }

    for (oid, item_xf) in build_items {
        let world = mat4_mul(&MAT4_Z_UP_TO_Y_UP, &item_xf);
        emit_object(
            oid,
            None,
            world,
            &objects,
            &color_groups,
            opaque_vcol_mat,
            trans_vcol_mat,
            default_lin,
            &mut builder,
            cancel,
            0,
        )?;
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
