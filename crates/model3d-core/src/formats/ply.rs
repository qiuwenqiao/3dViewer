//! PLY (ASCII, Binary Little-Endian, Binary Big-Endian) parser (canonical Y-up).

use crate::formats::check_cancelled;
use crate::math::{srgb_to_linear, triangle_normal, triangulate_polygon, vec3_len_sq, vec3_normalize};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use std::time::Instant;

#[derive(Clone, Copy, PartialEq, Eq)]
enum PlyFormat {
    Ascii,
    BinaryLe,
    BinaryBe,
}

#[derive(Clone, Copy)]
enum ScalarType {
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    F32,
    F64,
}

impl ScalarType {
    fn from_name(s: &str) -> Option<Self> {
        match s {
            "char" | "int8" => Some(Self::I8),
            "uchar" | "uint8" => Some(Self::U8),
            "short" | "int16" => Some(Self::I16),
            "ushort" | "uint16" => Some(Self::U16),
            "int" | "int32" => Some(Self::I32),
            "uint" | "uint32" => Some(Self::U32),
            "float" | "float32" => Some(Self::F32),
            "double" | "float64" => Some(Self::F64),
            _ => None,
        }
    }

    fn is_float(self) -> bool {
        matches!(self, Self::F32 | Self::F64)
    }

    fn read_bin(self, bytes: &[u8], cursor: &mut usize, le: bool) -> Result<f64, String> {
        let take = |n: usize, cursor: &mut usize| -> Result<&[u8], String> {
            let end = cursor.checked_add(n).ok_or("PLY binary overflow")?;
            if end > bytes.len() {
                return Err("Unexpected EOF while reading binary PLY".to_string());
            }
            let slice = &bytes[*cursor..end];
            *cursor = end;
            Ok(slice)
        };
        Ok(match self {
            Self::I8 => take(1, cursor)?[0] as i8 as f64,
            Self::U8 => take(1, cursor)?[0] as f64,
            Self::I16 => {
                let b: [u8; 2] = take(2, cursor)?.try_into().unwrap();
                (if le { i16::from_le_bytes(b) } else { i16::from_be_bytes(b) }) as f64
            }
            Self::U16 => {
                let b: [u8; 2] = take(2, cursor)?.try_into().unwrap();
                (if le { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) }) as f64
            }
            Self::I32 => {
                let b: [u8; 4] = take(4, cursor)?.try_into().unwrap();
                (if le { i32::from_le_bytes(b) } else { i32::from_be_bytes(b) }) as f64
            }
            Self::U32 => {
                let b: [u8; 4] = take(4, cursor)?.try_into().unwrap();
                (if le { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) }) as f64
            }
            Self::F32 => {
                let b: [u8; 4] = take(4, cursor)?.try_into().unwrap();
                (if le { f32::from_le_bytes(b) } else { f32::from_be_bytes(b) }) as f64
            }
            Self::F64 => {
                let b: [u8; 8] = take(8, cursor)?.try_into().unwrap();
                if le { f64::from_le_bytes(b) } else { f64::from_be_bytes(b) }
            }
        })
    }
}

enum Prop {
    Scalar(String, ScalarType),
    List(String, ScalarType, ScalarType),
}

struct Element {
    name: String,
    count: usize,
    props: Vec<Prop>,
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    // Locate end_header line byte offset.
    let mut header_end = None;
    let mut pos = 0usize;
    while pos < bytes.len() {
        let nl = bytes[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|i| pos + i)
            .unwrap_or(bytes.len());
        let line = std::str::from_utf8(&bytes[pos..nl])
            .unwrap_or("")
            .trim();
        pos = (nl + 1).min(bytes.len());
        if line == "end_header" {
            header_end = Some(pos);
            break;
        }
    }
    let body_start = header_end.ok_or("Missing 'end_header' in PLY file")?;
    let header_text = std::str::from_utf8(&bytes[..body_start])
        .map_err(|_| "Invalid UTF-8 in PLY header")?;

    let mut format = PlyFormat::Ascii;
    let mut elements: Vec<Element> = Vec::new();
    let mut saw_ply = false;

    for raw_line in header_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("comment") || line.starts_with("obj_info") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        match parts.first().copied().unwrap_or("") {
            "ply" => saw_ply = true,
            "format" if parts.len() >= 2 => {
                format = match parts[1] {
                    "ascii" => PlyFormat::Ascii,
                    "binary_little_endian" => PlyFormat::BinaryLe,
                    "binary_big_endian" => PlyFormat::BinaryBe,
                    other => return Err(format!("Unsupported PLY format: {other}")),
                };
            }
            "element" if parts.len() >= 3 => {
                let count = parts[2].parse::<usize>().map_err(|_| "Invalid PLY element count")?;
                elements.push(Element {
                    name: parts[1].to_string(),
                    count,
                    props: Vec::new(),
                });
            }
            "property" => {
                let elem = elements.last_mut().ok_or("PLY property before element")?;
                if parts.get(1) == Some(&"list") && parts.len() >= 5 {
                    let count_ty = ScalarType::from_name(parts[2]).ok_or("Invalid PLY list count type")?;
                    let item_ty = ScalarType::from_name(parts[3]).ok_or("Invalid PLY list item type")?;
                    elem.props.push(Prop::List(parts[4].to_string(), count_ty, item_ty));
                } else if parts.len() >= 3 {
                    let ty = ScalarType::from_name(parts[1]).ok_or("Invalid PLY scalar type")?;
                    elem.props.push(Prop::Scalar(parts[2].to_string(), ty));
                }
            }
            _ => {}
        }
    }
    if !saw_ply {
        return Err("Not a valid PLY file".to_string());
    }

    let mut raw_pos: Vec<[f32; 3]> = Vec::new();
    let mut raw_norm: Vec<Option<[f32; 3]>> = Vec::new();
    let mut raw_col: Vec<[f32; 4]> = Vec::new();
    let mut has_vertex_color = false;
    let mut faces: Vec<(Vec<usize>, Option<[f32; 4]>)> = Vec::new();

    match format {
        PlyFormat::Ascii => {
            let body = std::str::from_utf8(&bytes[body_start..])
                .map_err(|_| "Invalid UTF-8 in ASCII PLY body")?;
            let mut lines = body.lines().filter(|l| !l.trim().is_empty());
            for elem in &elements {
                for row_i in 0..elem.count {
                    if row_i % 16_384 == 0 {
                        check_cancelled(cancel)?;
                    }
                    let line = lines.next().ok_or("Unexpected EOF in ASCII PLY")?;
                    let mut tokens = line.split_whitespace();
                    if elem.name == "vertex" {
                        let (mut p, mut n, mut has_n) = ([0.0f32; 3], [0.0f32; 3], false);
                        let mut c = [1.0f32; 4];
                        for prop in &elem.props {
                            match prop {
                                Prop::Scalar(name, ty) => {
                                    let val = tokens
                                        .next()
                                        .and_then(|s| s.parse::<f64>().ok())
                                        .unwrap_or(0.0);
                                    match name.as_str() {
                                        "x" => p[0] = val as f32,
                                        "y" => p[1] = val as f32,
                                        "z" => p[2] = val as f32,
                                        "nx" => { n[0] = val as f32; has_n = true; }
                                        "ny" => { n[1] = val as f32; has_n = true; }
                                        "nz" => { n[2] = val as f32; has_n = true; }
                                        "red" | "r" => {
                                            has_vertex_color = true;
                                            let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                            c[0] = srgb_to_linear(f);
                                        }
                                        "green" | "g" => {
                                            has_vertex_color = true;
                                            let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                            c[1] = srgb_to_linear(f);
                                        }
                                        "blue" | "b" => {
                                            has_vertex_color = true;
                                            let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                            c[2] = srgb_to_linear(f);
                                        }
                                        "alpha" | "a" => {
                                            let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                            c[3] = f.clamp(0.0, 1.0);
                                        }
                                        _ => {}
                                    }
                                }
                                Prop::List(_, _, _) => {
                                    let count = tokens
                                        .next()
                                        .and_then(|s| s.parse::<usize>().ok())
                                        .unwrap_or(0);
                                    for _ in 0..count {
                                        let _ = tokens.next();
                                    }
                                }
                            }
                        }
                        raw_pos.push(p);
                        raw_norm.push(has_n.then(|| vec3_normalize(n)));
                        raw_col.push(c);
                    } else if elem.name == "face" {
                        let mut idxs = Vec::new();
                        let mut fc: Option<[f32; 4]> = None;
                        for prop in &elem.props {
                            match prop {
                                Prop::List(name, _, _) => {
                                    let count = tokens
                                        .next()
                                        .and_then(|s| s.parse::<usize>().ok())
                                        .unwrap_or(0);
                                    let is_idx = name == "vertex_indices" || name == "vertex_index";
                                    for _ in 0..count {
                                        let v = tokens
                                            .next()
                                            .and_then(|s| s.parse::<usize>().ok())
                                            .unwrap_or(0);
                                        if is_idx {
                                            idxs.push(v);
                                        }
                                    }
                                }
                                Prop::Scalar(name, ty) => {
                                    let val = tokens
                                        .next()
                                        .and_then(|s| s.parse::<f64>().ok())
                                        .unwrap_or(0.0);
                                    let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                    match name.as_str() {
                                        "red" | "r" => { fc.get_or_insert([1.0; 4])[0] = srgb_to_linear(f); }
                                        "green" | "g" => { fc.get_or_insert([1.0; 4])[1] = srgb_to_linear(f); }
                                        "blue" | "b" => { fc.get_or_insert([1.0; 4])[2] = srgb_to_linear(f); }
                                        "alpha" | "a" => { fc.get_or_insert([1.0; 4])[3] = f.clamp(0.0, 1.0); }
                                        _ => {}
                                    }
                                }
                            }
                        }
                        if idxs.len() >= 3 {
                            faces.push((idxs, fc));
                        }
                    }
                }
            }
        }
        PlyFormat::BinaryLe | PlyFormat::BinaryBe => {
            let le = format == PlyFormat::BinaryLe;
            let mut cursor = body_start;
            for elem in &elements {
                for row_i in 0..elem.count {
                    if row_i % 16_384 == 0 {
                        check_cancelled(cancel)?;
                    }
                    if elem.name == "vertex" {
                        let (mut p, mut n, mut has_n) = ([0.0f32; 3], [0.0f32; 3], false);
                        let mut c = [1.0f32; 4];
                        for prop in &elem.props {
                            match prop {
                                Prop::Scalar(name, ty) => {
                                    let val = ty.read_bin(bytes, &mut cursor, le)?;
                                    match name.as_str() {
                                        "x" => p[0] = val as f32,
                                        "y" => p[1] = val as f32,
                                        "z" => p[2] = val as f32,
                                        "nx" => { n[0] = val as f32; has_n = true; }
                                        "ny" => { n[1] = val as f32; has_n = true; }
                                        "nz" => { n[2] = val as f32; has_n = true; }
                                        "red" | "r" => {
                                            has_vertex_color = true;
                                            let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                            c[0] = srgb_to_linear(f);
                                        }
                                        "green" | "g" => {
                                            has_vertex_color = true;
                                            let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                            c[1] = srgb_to_linear(f);
                                        }
                                        "blue" | "b" => {
                                            has_vertex_color = true;
                                            let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                            c[2] = srgb_to_linear(f);
                                        }
                                        "alpha" | "a" => {
                                            let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                            c[3] = f.clamp(0.0, 1.0);
                                        }
                                        _ => {}
                                    }
                                }
                                Prop::List(_, count_ty, item_ty) => {
                                    let count = count_ty.read_bin(bytes, &mut cursor, le)?.max(0.0) as usize;
                                    for _ in 0..count {
                                        let _ = item_ty.read_bin(bytes, &mut cursor, le)?;
                                    }
                                }
                            }
                        }
                        raw_pos.push(p);
                        raw_norm.push(has_n.then(|| vec3_normalize(n)));
                        raw_col.push(c);
                    } else if elem.name == "face" {
                        let mut idxs = Vec::new();
                        let mut fc: Option<[f32; 4]> = None;
                        for prop in &elem.props {
                            match prop {
                                Prop::List(name, count_ty, item_ty) => {
                                    let count = count_ty.read_bin(bytes, &mut cursor, le)?.max(0.0) as usize;
                                    let is_idx = name == "vertex_indices" || name == "vertex_index";
                                    for _ in 0..count {
                                        let v = item_ty.read_bin(bytes, &mut cursor, le)?;
                                        if is_idx && v >= 0.0 {
                                            idxs.push(v as usize);
                                        }
                                    }
                                }
                                Prop::Scalar(name, ty) => {
                                    let val = ty.read_bin(bytes, &mut cursor, le)?;
                                    let f = if ty.is_float() { val as f32 } else { val as f32 / 255.0 };
                                    match name.as_str() {
                                        "red" | "r" => { fc.get_or_insert([1.0; 4])[0] = srgb_to_linear(f); }
                                        "green" | "g" => { fc.get_or_insert([1.0; 4])[1] = srgb_to_linear(f); }
                                        "blue" | "b" => { fc.get_or_insert([1.0; 4])[2] = srgb_to_linear(f); }
                                        "alpha" | "a" => { fc.get_or_insert([1.0; 4])[3] = f.clamp(0.0, 1.0); }
                                        _ => {}
                                    }
                                }
                            }
                        }
                        if idxs.len() >= 3 {
                            faces.push((idxs, fc));
                        }
                    } else {
                        for prop in &elem.props {
                            match prop {
                                Prop::Scalar(_, ty) => { let _ = ty.read_bin(bytes, &mut cursor, le)?; }
                                Prop::List(_, count_ty, item_ty) => {
                                    let count = count_ty.read_bin(bytes, &mut cursor, le)?.max(0.0) as usize;
                                    for _ in 0..count {
                                        let _ = item_ty.read_bin(bytes, &mut cursor, le)?;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut builder = SceneBuilder::new("ply", "mm", options.max_triangles);
    let node_id = builder.add_node(None, "PLY Mesh");
    let mut vertices = Vec::with_capacity(faces.len() * 3);
    let mut indices = Vec::with_capacity(faces.len() * 3);
    let mut has_any_color = has_vertex_color;

    for (idxs, fc) in faces {
        if fc.is_some() {
            has_any_color = true;
        }
        let poly_pts: Vec<[f32; 3]> = idxs
            .iter()
            .filter_map(|&i| raw_pos.get(i).copied())
            .collect();
        if poly_pts.len() != idxs.len() || poly_pts.len() < 3 {
            continue;
        }
        for [a, b, c] in triangulate_polygon(&poly_pts) {
            let ia = idxs[a];
            let ib = idxs[b];
            let ic = idxs[c];
            let flat_n = triangle_normal(raw_pos[ia], raw_pos[ib], raw_pos[ic]);
            let base = vertices.len() as u32;
            for &vi in &[ia, ib, ic] {
                let n = raw_norm[vi]
                    .filter(|v| vec3_len_sq(*v) > 1e-10)
                    .unwrap_or(flat_n);
                let col = fc.unwrap_or(raw_col[vi]);
                vertices.push(Vertex {
                    position: raw_pos[vi],
                    normal: n,
                    uv: [0.0, 0.0],
                    linear_color: col,
                });
            }
            indices.extend_from_slice(&[base, base + 1, base + 2]);
        }
    }

    let mat_idx = if has_any_color {
        builder.add_material(MaterialDesc::phong_srgb([1.0, 1.0, 1.0], 1.0))
    } else {
        0
    };
    builder.push_triangles_world(node_id, mat_idx, &vertices, &indices)?;
    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
