//! AMF (ZIP-compressed or raw XML) parser supporting objects, volumes, materials, colors, and constellations (Z-up -> Y-up).

use crate::formats::check_cancelled;
use crate::math::{
    MAT4_IDENTITY, MAT4_Z_UP_TO_Y_UP, mat4_from_axis_angle, mat4_from_translation, mat4_mul,
    mat4_transform_point, srgb_rgb_to_linear, triangle_normal,
};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::time::Instant;

fn parse_color_node(node: roxmltree::Node<'_, '_>) -> Option<[f32; 4]> {
    let mut r = None;
    let mut g = None;
    let mut b = None;
    let mut a = 1.0f32;
    for child in node.children().filter(|n| n.is_element()) {
        let val = child.text().and_then(|t| t.trim().parse::<f32>().ok());
        match child.tag_name().name() {
            "r" => r = val,
            "g" => g = val,
            "b" => b = val,
            "a" => if let Some(v) = val { a = v.clamp(0.0, 1.0); },
            _ => {}
        }
    }
    let lin = srgb_rgb_to_linear([r?, g?, b?]);
    Some([lin[0], lin[1], lin[2], a])
}

struct AmfVolume {
    material_id: Option<String>,
    color: Option<[f32; 4]>,
    tris: Vec<[usize; 3]>,
}

struct AmfObject {
    id: String,
    vertices: Vec<[f32; 3]>,
    color: Option<[f32; 4]>,
    volumes: Vec<AmfVolume>,
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    // AMF may be either raw XML or ZIP-compressed XML.
    let xml = if bytes.starts_with(b"PK\x03\x04") {
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
            .map_err(|e| format!("Invalid compressed AMF archive: {e}"))?;
        let mut found = None;
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
            if entry.name().to_ascii_lowercase().ends_with(".amf") || i == 0 {
                let mut s = String::new();
                if entry.read_to_string(&mut s).is_ok() {
                    found = Some(s);
                    if entry.name().to_ascii_lowercase().ends_with(".amf") {
                        break;
                    }
                }
            }
        }
        found.ok_or("Compressed AMF archive missing XML payload")?
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };

    let doc = roxmltree::Document::parse(&xml).map_err(|e| format!("Invalid AMF XML: {e}"))?;
    let root = doc.root_element();
    let unit = root.attribute("unit").unwrap_or("millimeter").to_string();

    let mut mat_colors: HashMap<String, [f32; 4]> = HashMap::new();
    let mut objects: HashMap<String, AmfObject> = HashMap::new();
    let mut object_order: Vec<String> = Vec::new();
    let mut instances: Vec<(String, [f32; 16])> = Vec::new();

    for child in root.children().filter(|n| n.is_element()) {
        check_cancelled(cancel)?;
        match child.tag_name().name() {
            "material" => {
                if let Some(id) = child.attribute("id") {
                    if let Some(cnode) = child.children().find(|n| n.tag_name().name() == "color") {
                        if let Some(col) = parse_color_node(cnode) {
                            mat_colors.insert(id.to_string(), col);
                        }
                    }
                }
            }
            "object" => {
                let id = child
                    .attribute("id")
                    .map(str::to_string)
                    .unwrap_or_else(|| object_order.len().to_string());
                let obj_color = child
                    .children()
                    .find(|n| n.tag_name().name() == "color")
                    .and_then(parse_color_node);
                let mut vertices = Vec::new();
                let mut volumes = Vec::new();
                for mesh in child.children().filter(|n| n.tag_name().name() == "mesh") {
                    let v_offset = vertices.len();
                    for mchild in mesh.children().filter(|n| n.is_element()) {
                        match mchild.tag_name().name() {
                            "vertices" => {
                                for v in mchild.children().filter(|n| n.tag_name().name() == "vertex") {
                                    if let Some(coords) = v.children().find(|n| n.tag_name().name() == "coordinates") {
                                        let (mut x, mut y, mut z) = (0.0f32, 0.0f32, 0.0f32);
                                        for c in coords.children().filter(|n| n.is_element()) {
                                            let val = c.text().and_then(|t| t.trim().parse().ok()).unwrap_or(0.0);
                                            match c.tag_name().name() {
                                                "x" => x = val,
                                                "y" => y = val,
                                                "z" => z = val,
                                                _ => {}
                                            }
                                        }
                                        vertices.push([x, y, z]);
                                    }
                                }
                            }
                            "volume" => {
                                let material_id = mchild.attribute("materialid").map(str::to_string);
                                let vol_color = mchild
                                    .children()
                                    .find(|n| n.tag_name().name() == "color")
                                    .and_then(parse_color_node);
                                let mut tris = Vec::new();
                                for t in mchild.children().filter(|n| n.tag_name().name() == "triangle") {
                                    let (mut v1, mut v2, mut v3) = (None, None, None);
                                    for vc in t.children().filter(|n| n.is_element()) {
                                        let idx = vc.text().and_then(|s| s.trim().parse::<usize>().ok());
                                        match vc.tag_name().name() {
                                            "v1" => v1 = idx,
                                            "v2" => v2 = idx,
                                            "v3" => v3 = idx,
                                            _ => {}
                                        }
                                    }
                                    if let (Some(a), Some(b), Some(c)) = (v1, v2, v3) {
                                        tris.push([v_offset + a, v_offset + b, v_offset + c]);
                                    }
                                }
                                volumes.push(AmfVolume {
                                    material_id,
                                    color: vol_color,
                                    tris,
                                });
                            }
                            _ => {}
                        }
                    }
                }
                object_order.push(id.clone());
                objects.insert(
                    id.clone(),
                    AmfObject {
                        id,
                        vertices,
                        color: obj_color,
                        volumes,
                    },
                );
            }
            "constellation" => {
                for inst in child.children().filter(|n| n.tag_name().name() == "instance") {
                    let Some(oid) = inst.attribute("objectid") else {
                        continue;
                    };
                    let (mut dx, mut dy, mut dz) = (0.0f32, 0.0f32, 0.0f32);
                    let (mut rx, mut ry, mut rz) = (0.0f32, 0.0f32, 0.0f32);
                    for p in inst.children().filter(|n| n.is_element()) {
                        let val = p.text().and_then(|s| s.trim().parse::<f32>().ok()).unwrap_or(0.0);
                        match p.tag_name().name() {
                            "deltax" => dx = val,
                            "deltay" => dy = val,
                            "deltaz" => dz = val,
                            "rx" => rx = val.to_radians(),
                            "ry" => ry = val.to_radians(),
                            "rz" => rz = val.to_radians(),
                            _ => {}
                        }
                    }
                    let rot = mat4_mul(
                        &mat4_from_axis_angle([0.0, 0.0, 1.0], rz),
                        &mat4_mul(
                            &mat4_from_axis_angle([0.0, 1.0, 0.0], ry),
                            &mat4_from_axis_angle([1.0, 0.0, 0.0], rx),
                        ),
                    );
                    let xf = mat4_mul(&mat4_from_translation([dx, dy, dz]), &rot);
                    instances.push((oid.to_string(), xf));
                }
            }
            _ => {}
        }
    }

    if instances.is_empty() {
        for oid in &object_order {
            instances.push((oid.clone(), MAT4_IDENTITY));
        }
    }

    let mut builder = SceneBuilder::new("amf", unit, options.max_triangles);
    let default_lin = MaterialDesc::default_cad().base_color_linear;

    for (oid, inst_xf) in instances {
        let Some(obj) = objects.get(&oid) else {
            continue;
        };
        let node_id = builder.add_node(None, format!("AMF Object {}", obj.id));
        let world = mat4_mul(&MAT4_Z_UP_TO_Y_UP, &inst_xf);
        for vol in &obj.volumes {
            let color = vol
                .color
                .or_else(|| vol.material_id.as_ref().and_then(|m| mat_colors.get(m).copied()))
                .or(obj.color)
                .unwrap_or(default_lin);
            let mut mat = MaterialDesc::default_cad();
            mat.base_color_linear = color;
            mat.is_transparent = color[3] < 0.995;
            let mat_idx = builder.add_material(mat);

            let mut verts = Vec::with_capacity(vol.tris.len() * 3);
            let mut inds = Vec::with_capacity(vol.tris.len() * 3);
            for &[a, b, c] in &vol.tris {
                if a >= obj.vertices.len() || b >= obj.vertices.len() || c >= obj.vertices.len() {
                    continue;
                }
                let p0 = mat4_transform_point(&world, obj.vertices[a]);
                let p1 = mat4_transform_point(&world, obj.vertices[b]);
                let p2 = mat4_transform_point(&world, obj.vertices[c]);
                let n = triangle_normal(p0, p1, p2);
                let base = verts.len() as u32;
                for wp in [p0, p1, p2] {
                    verts.push(Vertex {
                        position: wp,
                        normal: n,
                        uv: [0.0, 0.0],
                        linear_color: [1.0, 1.0, 1.0, 1.0],
                    });
                }
                inds.extend_from_slice(&[base, base + 1, base + 2]);
            }
            builder.push_triangles_world(node_id, mat_idx, &verts, &inds)?;
        }
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
