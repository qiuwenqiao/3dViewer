//! OFF / COFF / NOFF / STOFF parser supporting inline `#` comments and int/float face & vertex colors (Y-up).

use crate::formats::check_cancelled;
use crate::math::{srgb_to_linear, triangle_normal, triangulate_polygon, vec3_normalize};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use std::time::Instant;

fn parse_off_color(tokens: &[&str]) -> Option<[f32; 4]> {
    if tokens.len() < 3 {
        return None;
    }
    let vals: Vec<f32> = tokens
        .iter()
        .take(4)
        .filter_map(|s| s.parse::<f32>().ok())
        .collect();
    if vals.len() < 3 {
        return None;
    }
    let is_int = tokens
        .iter()
        .take(vals.len())
        .all(|s| !s.contains('.') && !s.contains('e') && !s.contains('E'))
        && vals.iter().any(|&v| v > 1.0);
    let scale = if is_int { 1.0 / 255.0 } else { 1.0 };
    let r = srgb_to_linear((vals[0] * scale).clamp(0.0, 1.0));
    let g = srgb_to_linear((vals[1] * scale).clamp(0.0, 1.0));
    let b = srgb_to_linear((vals[2] * scale).clamp(0.0, 1.0));
    let a = if vals.len() >= 4 {
        (vals[3] * scale).clamp(0.0, 1.0)
    } else {
        1.0
    };
    Some([r, g, b, a])
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    let text = String::from_utf8_lossy(bytes);
    let mut lines = text
        .lines()
        .map(|l| l.split('#').next().unwrap_or("").trim())
        .filter(|l| !l.is_empty());

    let first = lines.next().ok_or("Empty OFF file")?;
    let mut has_colors = false;
    let mut has_normals = false;
    let mut has_texcoords = false;

    let count_line = if first.ends_with("OFF") {
        let prefix = &first[..first.len() - 3];
        has_colors = prefix.contains('C');
        has_normals = prefix.contains('N');
        has_texcoords = prefix.contains("ST");
        lines.next().ok_or("Missing OFF vertex/face counts")?
    } else {
        // Some OFF files put `OFF v f e` on a single line.
        if let Some(rest) = first.strip_prefix("OFF") {
            rest.trim()
        } else {
            return Err(format!("Invalid OFF header: {first}"));
        }
    };

    let counts: Vec<usize> = count_line
        .split_whitespace()
        .filter_map(|s| s.parse().ok())
        .collect();
    if counts.len() < 2 {
        return Err("Invalid OFF vertex/face count line".to_string());
    }
    let v_count = counts[0];
    let f_count = counts[1];

    let mut positions = Vec::with_capacity(v_count);
    let mut vnormals: Vec<Option<[f32; 3]>> = Vec::with_capacity(v_count);
    let mut vcolors: Vec<[f32; 4]> = Vec::with_capacity(v_count);
    let mut any_color = has_colors;

    for i in 0..v_count {
        if i % 16_384 == 0 {
            check_cancelled(cancel)?;
        }
        let line = lines.next().ok_or("Unexpected EOF while reading OFF vertices")?;
        let toks: Vec<&str> = line.split_whitespace().collect();
        if toks.len() < 3 {
            return Err("Malformed OFF vertex line".to_string());
        }
        let p = [
            toks[0].parse::<f32>().map_err(|_| "Invalid OFF x")?,
            toks[1].parse::<f32>().map_err(|_| "Invalid OFF y")?,
            toks[2].parse::<f32>().map_err(|_| "Invalid OFF z")?,
        ];
        positions.push(p);
        let mut cursor = 3;
        let norm = if has_normals && cursor + 3 <= toks.len() {
            let n = [
                toks[cursor].parse::<f32>().unwrap_or(0.0),
                toks[cursor + 1].parse::<f32>().unwrap_or(1.0),
                toks[cursor + 2].parse::<f32>().unwrap_or(0.0),
            ];
            cursor += 3;
            Some(vec3_normalize(n))
        } else {
            None
        };
        vnormals.push(norm);
        if has_texcoords && cursor + 2 <= toks.len() {
            cursor += 2;
        }
        let col = if has_colors && cursor + 3 <= toks.len() {
            parse_off_color(&toks[cursor..]).unwrap_or([1.0; 4])
        } else {
            [1.0; 4]
        };
        vcolors.push(col);
    }

    let mut builder = SceneBuilder::new("off", "mm", options.max_triangles);
    let node_id = builder.add_node(None, "OFF Mesh");
    let mut opaque_v = Vec::new();
    let mut opaque_i = Vec::new();
    let mut trans_v = Vec::new();
    let mut trans_i = Vec::new();

    for i in 0..f_count {
        if i % 16_384 == 0 {
            check_cancelled(cancel)?;
        }
        let Some(line) = lines.next() else { break };
        let toks: Vec<&str> = line.split_whitespace().collect();
        if toks.is_empty() {
            continue;
        }
        let n = toks[0].parse::<usize>().unwrap_or(0);
        if n < 3 || toks.len() < 1 + n {
            continue;
        }
        let idxs: Vec<usize> = toks[1..1 + n]
            .iter()
            .filter_map(|s| s.parse::<usize>().ok())
            .filter(|&idx| idx < positions.len())
            .collect();
        if idxs.len() < 3 {
            continue;
        }
        let face_color = if toks.len() >= 1 + n + 3 {
            let c = parse_off_color(&toks[1 + n..]);
            if c.is_some() {
                any_color = true;
            }
            c
        } else {
            None
        };
        let poly: Vec<[f32; 3]> = idxs.iter().map(|&idx| positions[idx]).collect();
        let tris = triangulate_polygon(&poly);
        let is_trans = face_color.map(|c| c[3] < 0.995).unwrap_or(false)
            || idxs.iter().any(|&idx| vcolors[idx][3] < 0.995);
        let (verts, inds) = if is_trans {
            (&mut trans_v, &mut trans_i)
        } else {
            (&mut opaque_v, &mut opaque_i)
        };
        for [a, b, c] in tris {
            let ia = idxs[a];
            let ib = idxs[b];
            let ic = idxs[c];
            let flat_n = triangle_normal(positions[ia], positions[ib], positions[ic]);
            let base = verts.len() as u32;
            for &vi in &[ia, ib, ic] {
                verts.push(Vertex {
                    position: positions[vi],
                    normal: vnormals[vi].unwrap_or(flat_n),
                    uv: [0.0, 0.0],
                    linear_color: face_color.unwrap_or(vcolors[vi]),
                });
            }
            inds.extend_from_slice(&[base, base + 1, base + 2]);
        }
    }

    let opaque_mat = if any_color {
        builder.add_material(MaterialDesc::phong_srgb([1.0, 1.0, 1.0], 1.0))
    } else {
        0
    };
    builder.push_triangles_world(node_id, opaque_mat, &opaque_v, &opaque_i)?;
    if !trans_i.is_empty() {
        let mut trans_mat = MaterialDesc::phong_srgb([1.0, 1.0, 1.0], 1.0);
        trans_mat.is_transparent = true;
        let tm_idx = builder.add_material(trans_mat);
        builder.push_triangles_world(node_id, tm_idx, &trans_v, &trans_i)?;
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
