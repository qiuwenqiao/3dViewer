//! Binary Autodesk 3DS chunk parser (EDIT3DS meshes, multi-material face groups, Z-up -> Y-up).

use crate::formats::check_cancelled;
use crate::math::{MAT4_Z_UP_TO_Y_UP, mat4_transform_point, srgb_u8_to_linear, triangle_normal};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use std::collections::HashMap;
use std::time::Instant;

fn read_u16(bytes: &[u8], off: usize) -> Option<u16> {
    Some(u16::from_le_bytes(bytes.get(off..off + 2)?.try_into().ok()?))
}

fn read_u32(bytes: &[u8], off: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(off..off + 4)?.try_into().ok()?))
}

fn read_f32(bytes: &[u8], off: usize) -> Option<f32> {
    Some(f32::from_le_bytes(bytes.get(off..off + 4)?.try_into().ok()?))
}

fn read_cstr(bytes: &[u8], off: usize) -> Option<(String, usize)> {
    let slice = bytes.get(off..)?;
    let nul = slice.iter().position(|&b| b == 0)?;
    let s = String::from_utf8_lossy(&slice[..nul]).into_owned();
    Some((s, off + nul + 1))
}

fn parse_color_chunk(bytes: &[u8], start: usize, end: usize) -> Option<[f32; 3]> {
    let mut off = start;
    while off + 6 <= end {
        let id = read_u16(bytes, off)?;
        let len = read_u32(bytes, off + 2)? as usize;
        if len < 6 || off + len > end {
            break;
        }
        let body = off + 6;
        match id {
            0x0010 | 0x0013 => {
                if body + 12 <= off + len {
                    return Some([
                        read_f32(bytes, body)?,
                        read_f32(bytes, body + 4)?,
                        read_f32(bytes, body + 8)?,
                    ]);
                }
            }
            0x0011 | 0x0012 => {
                if body + 3 <= off + len {
                    return Some(srgb_u8_to_linear([
                        bytes[body],
                        bytes[body + 1],
                        bytes[body + 2],
                    ]));
                }
            }
            _ => {}
        }
        off += len;
    }
    None
}

fn parse_percent_chunk(bytes: &[u8], start: usize, end: usize) -> Option<f32> {
    let mut off = start;
    while off + 6 <= end {
        let id = read_u16(bytes, off)?;
        let len = read_u32(bytes, off + 2)? as usize;
        if len < 6 || off + len > end {
            break;
        }
        let body = off + 6;
        match id {
            0x0030 if body + 2 <= off + len => return Some(read_u16(bytes, body)? as f32 / 100.0),
            0x0031 if body + 4 <= off + len => return Some(read_f32(bytes, body)? / 100.0),
            _ => {}
        }
        off += len;
    }
    None
}

struct Mesh3ds {
    name: String,
    vertices: Vec<[f32; 3]>,
    uvs: Vec<[f32; 2]>,
    faces: Vec<[usize; 3]>,
    mat_groups: Vec<(String, Vec<usize>)>,
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    if bytes.len() < 6 || read_u16(bytes, 0) != Some(0x4D4D) {
        return Err("Invalid 3DS header (expected 0x4D4D)".to_string());
    }
    let main_len = (read_u32(bytes, 2).unwrap_or(bytes.len() as u32) as usize).min(bytes.len());

    let mut builder = SceneBuilder::new("3ds", "mm", options.max_triangles);
    let mut mat_map: HashMap<String, u32> = HashMap::new();
    let mut meshes: Vec<Mesh3ds> = Vec::new();

    let mut off = 6usize;
    while off + 6 <= main_len {
        check_cancelled(cancel)?;
        let id = read_u16(bytes, off).unwrap_or(0);
        let len = read_u32(bytes, off + 2).unwrap_or(0) as usize;
        if len < 6 || off + len > main_len {
            break;
        }
        if id == 0x3D3D {
            // EDIT3DS
            let mut sub = off + 6;
            let sub_end = off + len;
            while sub + 6 <= sub_end {
                let sid = read_u16(bytes, sub).unwrap_or(0);
                let slen = read_u32(bytes, sub + 2).unwrap_or(0) as usize;
                if slen < 6 || sub + slen > sub_end {
                    break;
                }
                match sid {
                    0xAFFF => {
                        // Material block
                        let mut m_off = sub + 6;
                        let m_end = sub + slen;
                        let mut mat_name = String::new();
                        let mut mat = MaterialDesc::default_cad();
                        while m_off + 6 <= m_end {
                            let mid = read_u16(bytes, m_off).unwrap_or(0);
                            let mlen = read_u32(bytes, m_off + 2).unwrap_or(0) as usize;
                            if mlen < 6 || m_off + mlen > m_end {
                                break;
                            }
                            match mid {
                                0xA000 => {
                                    if let Some((n, _)) = read_cstr(bytes, m_off + 6) {
                                        mat_name = n;
                                    }
                                }
                                0xA020 => {
                                    if let Some(rgb) = parse_color_chunk(bytes, m_off + 6, m_off + mlen) {
                                        mat.base_color_linear[0] = rgb[0];
                                        mat.base_color_linear[1] = rgb[1];
                                        mat.base_color_linear[2] = rgb[2];
                                    }
                                }
                                0xA030 => {
                                    if let Some(rgb) = parse_color_chunk(bytes, m_off + 6, m_off + mlen) {
                                        mat.specular_linear = rgb;
                                    }
                                }
                                0xA050 => {
                                    if let Some(tr) = parse_percent_chunk(bytes, m_off + 6, m_off + mlen) {
                                        let a = (1.0 - tr).clamp(0.0, 1.0);
                                        mat.base_color_linear[3] = a;
                                        mat.is_transparent = a < 0.995;
                                    }
                                }
                                _ => {}
                            }
                            m_off += mlen;
                        }
                        if !mat_name.is_empty() {
                            let idx = builder.add_material(mat);
                            mat_map.insert(mat_name, idx);
                        }
                    }
                    0x4000 => {
                        // Object block
                        if let Some((obj_name, mut o_off)) = read_cstr(bytes, sub + 6) {
                            let o_end = sub + slen;
                            while o_off + 6 <= o_end {
                                let oid = read_u16(bytes, o_off).unwrap_or(0);
                                let olen = read_u32(bytes, o_off + 2).unwrap_or(0) as usize;
                                if olen < 6 || o_off + olen > o_end {
                                    break;
                                }
                                if oid == 0x4100 {
                                    let mut mesh = Mesh3ds {
                                        name: obj_name.clone(),
                                        vertices: Vec::new(),
                                        uvs: Vec::new(),
                                        faces: Vec::new(),
                                        mat_groups: Vec::new(),
                                    };
                                    let mut t_off = o_off + 6;
                                    let t_end = o_off + olen;
                                    while t_off + 6 <= t_end {
                                        let tid = read_u16(bytes, t_off).unwrap_or(0);
                                        let tlen = read_u32(bytes, t_off + 2).unwrap_or(0) as usize;
                                        if tlen < 6 || t_off + tlen > t_end {
                                            break;
                                        }
                                        let body = t_off + 6;
                                        match tid {
                                            0x4110 => {
                                                let count = read_u16(bytes, body).unwrap_or(0) as usize;
                                                for i in 0..count {
                                                    let p = body + 2 + i * 12;
                                                    if let (Some(x), Some(y), Some(z)) =
                                                        (read_f32(bytes, p), read_f32(bytes, p + 4), read_f32(bytes, p + 8))
                                                    {
                                                        mesh.vertices.push([x, y, z]);
                                                    }
                                                }
                                            }
                                            0x4140 => {
                                                let count = read_u16(bytes, body).unwrap_or(0) as usize;
                                                for i in 0..count {
                                                    let p = body + 2 + i * 8;
                                                    if let (Some(u), Some(v)) = (read_f32(bytes, p), read_f32(bytes, p + 4)) {
                                                        mesh.uvs.push([u, 1.0 - v]);
                                                    }
                                                }
                                            }
                                            0x4120 => {
                                                let count = read_u16(bytes, body).unwrap_or(0) as usize;
                                                for i in 0..count {
                                                    let p = body + 2 + i * 8;
                                                    if let (Some(a), Some(b), Some(c)) =
                                                        (read_u16(bytes, p), read_u16(bytes, p + 2), read_u16(bytes, p + 4))
                                                    {
                                                        mesh.faces.push([a as usize, b as usize, c as usize]);
                                                    }
                                                }
                                                // Sub-chunks after face list (0x4130 material group).
                                                let mut fsub = body + 2 + count * 8;
                                                let fsub_end = t_off + tlen;
                                                while fsub + 6 <= fsub_end {
                                                    let fid = read_u16(bytes, fsub).unwrap_or(0);
                                                    let flen = read_u32(bytes, fsub + 2).unwrap_or(0) as usize;
                                                    if flen < 6 || fsub + flen > fsub_end {
                                                        break;
                                                    }
                                                    if fid == 0x4130 {
                                                        if let Some((mname, pos)) = read_cstr(bytes, fsub + 6) {
                                                            let n = read_u16(bytes, pos).unwrap_or(0) as usize;
                                                            let mut idxs = Vec::with_capacity(n);
                                                            for k in 0..n {
                                                                if let Some(fi) = read_u16(bytes, pos + 2 + k * 2) {
                                                                    idxs.push(fi as usize);
                                                                }
                                                            }
                                                            mesh.mat_groups.push((mname, idxs));
                                                        }
                                                    }
                                                    fsub += flen;
                                                }
                                            }
                                            _ => {}
                                        }
                                        t_off += tlen;
                                    }
                                    if !mesh.faces.is_empty() {
                                        meshes.push(mesh);
                                    }
                                }
                                o_off += olen;
                            }
                        }
                    }
                    _ => {}
                }
                sub += slen;
            }
        }
        off += len;
    }

    for mesh in meshes {
        let node_id = builder.add_node(None, mesh.name);
        let mut face_mat: Vec<u32> = vec![0; mesh.faces.len()];
        for (mname, idxs) in &mesh.mat_groups {
            let mid = mat_map.get(mname).copied().unwrap_or(0);
            for &fi in idxs {
                if fi < face_mat.len() {
                    face_mat[fi] = mid;
                }
            }
        }
        let mut per_mat: HashMap<u32, (Vec<Vertex>, Vec<u32>)> = HashMap::new();
        for (fi, &[a, b, c]) in mesh.faces.iter().enumerate() {
            if a >= mesh.vertices.len() || b >= mesh.vertices.len() || c >= mesh.vertices.len() {
                continue;
            }
            let p0 = mat4_transform_point(&MAT4_Z_UP_TO_Y_UP, mesh.vertices[a]);
            let p1 = mat4_transform_point(&MAT4_Z_UP_TO_Y_UP, mesh.vertices[b]);
            let p2 = mat4_transform_point(&MAT4_Z_UP_TO_Y_UP, mesh.vertices[c]);
            let n = triangle_normal(p0, p1, p2);
            let entry = per_mat.entry(face_mat[fi]).or_default();
            let base = entry.0.len() as u32;
            for (vi, wp) in [(a, p0), (b, p1), (c, p2)] {
                let uv = mesh.uvs.get(vi).copied().unwrap_or([0.0, 0.0]);
                entry.0.push(Vertex {
                    position: wp,
                    normal: n,
                    uv,
                    linear_color: [1.0, 1.0, 1.0, 1.0],
                });
            }
            entry.1.extend_from_slice(&[base, base + 1, base + 2]);
        }
        for (mid, (verts, inds)) in per_mat {
            builder.push_triangles_world(node_id, mid, &verts, &inds)?;
        }
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
