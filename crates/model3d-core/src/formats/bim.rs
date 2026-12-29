//! dotbim (.bim) JSON parser with quaternion + translation instancing and per-face/element RGBA (Z-up -> Y-up).

use crate::formats::check_cancelled;
use crate::math::{
    MAT4_Z_UP_TO_Y_UP, mat4_from_quat, mat4_from_translation, mat4_mul, mat4_transform_point,
    srgb_u8_to_linear, triangle_normal,
};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use serde::Deserialize;
use std::collections::HashMap;
use std::time::Instant;

#[derive(Deserialize)]
struct BimFile {
    meshes: Vec<BimMesh>,
    elements: Vec<BimElement>,
}

#[derive(Deserialize)]
struct BimMesh {
    mesh_id: i64,
    coordinates: Vec<f32>,
    indices: Vec<usize>,
}

#[derive(Deserialize)]
struct BimColor {
    r: u8,
    g: u8,
    b: u8,
    a: u8,
}

#[derive(Deserialize)]
struct BimVec3 {
    x: f32,
    y: f32,
    z: f32,
}

#[derive(Deserialize)]
struct BimQuat {
    qx: f32,
    qy: f32,
    qz: f32,
    qw: f32,
}

#[derive(Deserialize)]
struct BimElement {
    mesh_id: i64,
    #[serde(default)]
    vector: Option<BimVec3>,
    #[serde(default)]
    rotation: Option<BimQuat>,
    #[serde(default)]
    color: Option<BimColor>,
    #[serde(default)]
    face_colors: Option<Vec<u8>>,
    #[serde(default)]
    r#type: Option<String>,
    #[serde(default)]
    guid: Option<String>,
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    let doc: BimFile = serde_json::from_slice(bytes)
        .map_err(|e| format!("Invalid dotbim JSON: {e}"))?;
    let meshes: HashMap<i64, &BimMesh> = doc.meshes.iter().map(|m| (m.mesh_id, m)).collect();

    let mut builder = SceneBuilder::new("bim", "m", options.max_triangles);
    let opaque_vcol_mat = builder.add_material(MaterialDesc::phong_srgb([1.0, 1.0, 1.0], 1.0));
    let mut trans_vcol_desc = MaterialDesc::phong_srgb([1.0, 1.0, 1.0], 1.0);
    trans_vcol_desc.is_transparent = true;
    let trans_vcol_mat = builder.add_material(trans_vcol_desc);

    for (elem_idx, elem) in doc.elements.iter().enumerate() {
        if elem_idx % 256 == 0 {
            check_cancelled(cancel)?;
        }
        let Some(mesh) = meshes.get(&elem.mesh_id) else {
            continue;
        };
        let label = elem
            .r#type
            .clone()
            .or_else(|| elem.guid.clone())
            .unwrap_or_else(|| format!("Element {}", elem_idx + 1));
        let node_id = builder.add_node(None, label);

        let rot = elem
            .rotation
            .as_ref()
            .map(|q| mat4_from_quat([q.qx, q.qy, q.qz, q.qw]))
            .unwrap_or(crate::math::MAT4_IDENTITY);
        let trans = elem
            .vector
            .as_ref()
            .map(|v| mat4_from_translation([v.x, v.y, v.z]))
            .unwrap_or(crate::math::MAT4_IDENTITY);
        let world_z_up = mat4_mul(&trans, &rot);
        let world_y_up = mat4_mul(&MAT4_Z_UP_TO_Y_UP, &world_z_up);

        let default_rgba = elem
            .color
            .as_ref()
            .map(|c| {
                let lin = srgb_u8_to_linear([c.r, c.g, c.b]);
                [lin[0], lin[1], lin[2], c.a as f32 / 255.0]
            })
            .unwrap_or([0.8, 0.8, 0.8, 1.0]);

        let mut opaque_v = Vec::new();
        let mut opaque_i = Vec::new();
        let mut trans_v = Vec::new();
        let mut trans_i = Vec::new();

        let vcount = mesh.coordinates.len() / 3;
        for (tri_i, tri) in mesh.indices.chunks_exact(3).enumerate() {
            if tri[0] >= vcount || tri[1] >= vcount || tri[2] >= vcount {
                continue;
            }
            let p = |vi: usize| {
                mat4_transform_point(
                    &world_y_up,
                    [
                        mesh.coordinates[vi * 3],
                        mesh.coordinates[vi * 3 + 1],
                        mesh.coordinates[vi * 3 + 2],
                    ],
                )
            };
            let p0 = p(tri[0]);
            let p1 = p(tri[1]);
            let p2 = p(tri[2]);
            let n = triangle_normal(p0, p1, p2);

            let rgba = if let Some(fc) = elem.face_colors.as_ref() {
                if tri_i * 4 + 3 < fc.len() {
                    let lin = srgb_u8_to_linear([fc[tri_i * 4], fc[tri_i * 4 + 1], fc[tri_i * 4 + 2]]);
                    [lin[0], lin[1], lin[2], fc[tri_i * 4 + 3] as f32 / 255.0]
                } else {
                    default_rgba
                }
            } else {
                default_rgba
            };

            let (verts, inds) = if rgba[3] < 0.995 {
                (&mut trans_v, &mut trans_i)
            } else {
                (&mut opaque_v, &mut opaque_i)
            };
            let base = verts.len() as u32;
            for wp in [p0, p1, p2] {
                verts.push(Vertex {
                    position: wp,
                    normal: n,
                    uv: [0.0, 0.0],
                    linear_color: rgba,
                });
            }
            inds.extend_from_slice(&[base, base + 1, base + 2]);
        }

        builder.push_triangles_world(node_id, opaque_vcol_mat, &opaque_v, &opaque_i)?;
        builder.push_triangles_world(node_id, trans_vcol_mat, &trans_v, &trans_i)?;
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
