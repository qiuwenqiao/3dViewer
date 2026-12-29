//! glTF 2.0 & GLB parser (canonical Y-up, linear COLOR_0 preservation, PBR MetallicRoughness).

use crate::formats::{check_cancelled, decode_texture_rgba8};
use crate::math::{
    BoundingBox, MAT4_IDENTITY, mat4_decompose_trs, mat4_determinant_3x3, mat4_from_scale,
    mat4_from_trs, mat4_mul, mat4_transform_normal, mat4_transform_point, quat_normalize,
    triangle_normal, vec3_len_sq, vec3_normalize,
};
use crate::scene::{
    AnimChannel, AnimInterpolation, AnimNode, AnimValues, AnimationClip, MaterialDesc,
    ModelDocument, SceneAnimation, SceneBuilder, ShadingModel, Vertex,
};
use crate::{CancelToken, OpenOptions, ResourceResolver};
use base64::Engine as _;
use serde_json::Value;
use std::collections::HashMap;
use std::time::Instant;

pub fn parse_glb(
    bytes: &[u8],
    options: &OpenOptions,
    resolver: Option<&dyn ResourceResolver>,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    if bytes.len() < 20 || &bytes[0..4] != b"glTF" {
        return Err("Invalid GLB header magic".to_string());
    }
    let version = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
    if version != 2 {
        return Err(format!("Unsupported GLB version: {version}"));
    }
    let mut offset = 12usize;
    let mut json_chunk: Option<&[u8]> = None;
    let mut bin_chunk: Option<&[u8]> = None;
    while offset + 8 <= bytes.len() {
        let len = u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
        let kind = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap());
        offset += 8;
        if offset + len > bytes.len() {
            return Err("Truncated GLB chunk".to_string());
        }
        let data = &bytes[offset..offset + len];
        offset += len;
        match kind {
            0x4E4F534A => json_chunk = Some(data),
            0x004E4942 => bin_chunk = Some(data),
            _ => {}
        }
    }
    let json_bytes = json_chunk.ok_or("GLB missing JSON chunk")?;
    parse_gltf_inner("glb", json_bytes, bin_chunk, options, resolver, cancel)
}

pub fn parse_gltf(
    bytes: &[u8],
    options: &OpenOptions,
    resolver: Option<&dyn ResourceResolver>,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    parse_gltf_inner("gltf", bytes, None, options, resolver, cancel)
}

fn decode_data_uri(uri: &str) -> Option<Vec<u8>> {
    let rest = uri.strip_prefix("data:")?;
    let (meta, payload) = rest.split_once(',')?;
    if meta.ends_with(";base64") {
        base64::engine::general_purpose::STANDARD.decode(payload).ok()
    } else {
        Some(payload.as_bytes().to_vec())
    }
}

fn resolve_uri(uri: &str, resolver: Option<&dyn ResourceResolver>) -> Option<Vec<u8>> {
    if uri.starts_with("data:") {
        decode_data_uri(uri)
    } else {
        resolver.and_then(|r| r.read_relative(uri))
    }
}

fn component_size(ctype: u64) -> usize {
    match ctype {
        5120 | 5121 => 1,
        5122 | 5123 => 2,
        5125 | 5126 => 4,
        _ => 0,
    }
}

fn type_components(ty: &str) -> usize {
    match ty {
        "SCALAR" => 1,
        "VEC2" => 2,
        "VEC3" => 3,
        "VEC4" => 4,
        "MAT2" => 4,
        "MAT3" => 9,
        "MAT4" => 16,
        _ => 0,
    }
}

fn read_component_f32(data: &[u8], ctype: u64, normalized: bool) -> f32 {
    match ctype {
        5126 => f32::from_le_bytes(data[0..4].try_into().unwrap()),
        5121 => {
            let v = data[0] as f32;
            if normalized { v / 255.0 } else { v }
        }
        5120 => {
            let v = (data[0] as i8) as f32;
            if normalized { (v / 127.0).max(-1.0) } else { v }
        }
        5123 => {
            let v = u16::from_le_bytes(data[0..2].try_into().unwrap()) as f32;
            if normalized { v / 65535.0 } else { v }
        }
        5122 => {
            let v = i16::from_le_bytes(data[0..2].try_into().unwrap()) as f32;
            if normalized { (v / 32767.0).max(-1.0) } else { v }
        }
        5125 => u32::from_le_bytes(data[0..4].try_into().unwrap()) as f32,
        _ => 0.0,
    }
}

fn read_component_u32(data: &[u8], ctype: u64) -> u32 {
    match ctype {
        5121 => data[0] as u32,
        5123 => u16::from_le_bytes(data[0..2].try_into().unwrap()) as u32,
        5125 => u32::from_le_bytes(data[0..4].try_into().unwrap()),
        _ => 0,
    }
}

struct GltfBuffers<'a> {
    json: &'a Value,
    buffers: Vec<Vec<u8>>,
}

impl<'a> GltfBuffers<'a> {
    fn accessor_slice(&self, accessor_idx: usize) -> Option<(&[u8], usize, usize, u64, usize, bool)> {
        let acc = self.json.get("accessors")?.get(accessor_idx)?;
        let count = acc.get("count")?.as_u64()? as usize;
        let ctype = acc.get("componentType")?.as_u64()?;
        let comps = type_components(acc.get("type")?.as_str()?);
        let normalized = acc.get("normalized").and_then(Value::as_bool).unwrap_or(false);
        let bv_idx = acc.get("bufferView")?.as_u64()? as usize;
        let bv = self.json.get("bufferViews")?.get(bv_idx)?;
        let buf_idx = bv.get("buffer")?.as_u64()? as usize;
        let buf = self.buffers.get(buf_idx)?;
        let bv_off = bv.get("byteOffset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let acc_off = acc.get("byteOffset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let elem_size = component_size(ctype) * comps;
        if elem_size == 0 {
            return None;
        }
        let stride = bv
            .get("byteStride")
            .and_then(Value::as_u64)
            .map(|s| s as usize)
            .unwrap_or(elem_size)
            .max(elem_size);
        let start = bv_off.checked_add(acc_off)?;
        if count == 0 || start >= buf.len() {
            return None;
        }
        let needed = (count - 1).checked_mul(stride)?.checked_add(elem_size)?;
        if start.checked_add(needed)? > buf.len() {
            return None;
        }
        Some((&buf[start..], count, stride, ctype, comps, normalized))
    }

    fn read_scalar_f32(&self, idx: usize) -> Option<Vec<f32>> {
        let (data, count, stride, ctype, comps, norm) = self.accessor_slice(idx)?;
        if comps < 1 {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            out.push(read_component_f32(&data[i * stride..], ctype, norm));
        }
        Some(out)
    }

    fn read_vec4(&self, idx: usize) -> Option<Vec<[f32; 4]>> {
        let (data, count, stride, ctype, comps, norm) = self.accessor_slice(idx)?;
        if comps < 4 {
            return None;
        }
        let cs = component_size(ctype);
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let off = i * stride;
            out.push([
                read_component_f32(&data[off..], ctype, norm),
                read_component_f32(&data[off + cs..], ctype, norm),
                read_component_f32(&data[off + cs * 2..], ctype, norm),
                read_component_f32(&data[off + cs * 3..], ctype, norm),
            ]);
        }
        Some(out)
    }

    fn read_vec3(&self, idx: usize) -> Option<Vec<[f32; 3]>> {
        let (data, count, stride, ctype, comps, norm) = self.accessor_slice(idx)?;
        if comps < 3 {
            return None;
        }
        let cs = component_size(ctype);
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let off = i * stride;
            out.push([
                read_component_f32(&data[off..], ctype, norm),
                read_component_f32(&data[off + cs..], ctype, norm),
                read_component_f32(&data[off + cs * 2..], ctype, norm),
            ]);
        }
        Some(out)
    }

    fn read_vec2(&self, idx: usize) -> Option<Vec<[f32; 2]>> {
        let (data, count, stride, ctype, comps, norm) = self.accessor_slice(idx)?;
        if comps < 2 {
            return None;
        }
        let cs = component_size(ctype);
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let off = i * stride;
            out.push([
                read_component_f32(&data[off..], ctype, norm),
                read_component_f32(&data[off + cs..], ctype, norm),
            ]);
        }
        Some(out)
    }

    /// Reads glTF COLOR_0 directly in linear space (spec 2.0: vertex colors are linear).
    fn read_color_linear(&self, idx: usize) -> Option<Vec<[f32; 4]>> {
        let (data, count, stride, ctype, comps, norm) = self.accessor_slice(idx)?;
        if comps < 3 {
            return None;
        }
        let cs = component_size(ctype);
        let is_norm = norm || ctype == 5121 || ctype == 5123;
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let off = i * stride;
            let r = read_component_f32(&data[off..], ctype, is_norm);
            let g = read_component_f32(&data[off + cs..], ctype, is_norm);
            let b = read_component_f32(&data[off + cs * 2..], ctype, is_norm);
            let a = if comps >= 4 {
                read_component_f32(&data[off + cs * 3..], ctype, is_norm)
            } else {
                1.0
            };
            out.push([r, g, b, a]);
        }
        Some(out)
    }

    fn read_indices(&self, idx: usize) -> Option<Vec<u32>> {
        let (data, count, stride, ctype, comps, _) = self.accessor_slice(idx)?;
        if comps != 1 {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            out.push(read_component_u32(&data[i * stride..], ctype));
        }
        Some(out)
    }
}

fn parse_gltf_inner(
    format: &str,
    json_bytes: &[u8],
    bin_chunk: Option<&[u8]>,
    options: &OpenOptions,
    resolver: Option<&dyn ResourceResolver>,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    let json: Value =
        serde_json::from_slice(json_bytes).map_err(|e| format!("Invalid glTF JSON: {e}"))?;

    if let Some(exts) = json.get("extensionsRequired").and_then(Value::as_array) {
        if exts.iter().any(|v| v.as_str() == Some("KHR_draco_mesh_compression")) {
            return Err(
                "glTF requires KHR_draco_mesh_compression (Draco C++ extension not yet linked)"
                    .to_string(),
            );
        }
    }

    let is_occt = json
        .get("asset")
        .and_then(|a| a.get("generator"))
        .and_then(Value::as_str)
        .map(|g| g.starts_with("Open CASCADE Technology "))
        .unwrap_or(false);

    let mut buffers = Vec::new();
    if let Some(buf_defs) = json.get("buffers").and_then(Value::as_array) {
        for (i, bdef) in buf_defs.iter().enumerate() {
            if let Some(uri) = bdef.get("uri").and_then(Value::as_str) {
                let data = resolve_uri(uri, resolver)
                    .ok_or_else(|| format!("Cannot resolve glTF buffer URI: {uri}"))?;
                buffers.push(data);
            } else if i == 0 {
                if let Some(bin) = bin_chunk {
                    buffers.push(bin.to_vec());
                } else {
                    return Err("glTF buffer 0 missing URI and GLB BIN chunk".to_string());
                }
            } else {
                return Err(format!("glTF buffer {i} missing URI"));
            }
        }
    }
    let gb = GltfBuffers { json: &json, buffers };

    let mut builder = SceneBuilder::new(format, if is_occt { "mm" } else { "m" }, options.max_triangles);

    // Decode textures lazily on demand via map (image_idx, is_srgb) -> tex_idx.
    let mut tex_cache: HashMap<(usize, bool), i32> = HashMap::new();
    let mut load_texture = |builder: &mut SceneBuilder, tex_idx: usize, is_srgb: bool| -> i32 {
        let Some(tex_def) = json.get("textures").and_then(|t| t.get(tex_idx)) else {
            return -1;
        };
        let Some(img_idx) = tex_def.get("source").and_then(Value::as_u64).map(|v| v as usize) else {
            return -1;
        };
        if let Some(&cached) = tex_cache.get(&(img_idx, is_srgb)) {
            return cached;
        }
        let Some(img_def) = json.get("images").and_then(|t| t.get(img_idx)) else {
            return -1;
        };
        let raw_bytes: Option<Vec<u8>> = if let Some(uri) = img_def.get("uri").and_then(Value::as_str) {
            resolve_uri(uri, resolver)
        } else if let Some(bv_idx) = img_def.get("bufferView").and_then(Value::as_u64).map(|v| v as usize) {
            json.get("bufferViews")
                .and_then(|bvs| bvs.get(bv_idx))
                .and_then(|bv| {
                    let b_idx = bv.get("buffer")?.as_u64()? as usize;
                    let off = bv.get("byteOffset").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let len = bv.get("byteLength")?.as_u64()? as usize;
                    gb.buffers.get(b_idx)?.get(off..off + len).map(|s| s.to_vec())
                })
        } else {
            None
        };
        let Some(raw_bytes) = raw_bytes else {
            return -1;
        };
        let Ok(mut tex) = decode_texture_rgba8(&raw_bytes, is_srgb) else {
            return -1;
        };
        if let Some(s_idx) = tex_def.get("sampler").and_then(Value::as_u64).map(|v| v as usize) {
            if let Some(sampler) = json.get("samplers").and_then(|s| s.get(s_idx)) {
                let map_wrap = |v: u64| match v {
                    33071 => 1,
                    33648 => 2,
                    _ => 0,
                };
                if let Some(ws) = sampler.get("wrapS").and_then(Value::as_u64) {
                    tex.wrap_s = map_wrap(ws);
                }
                if let Some(wt) = sampler.get("wrapT").and_then(Value::as_u64) {
                    tex.wrap_t = map_wrap(wt);
                }
            }
        }
        let id = builder.add_texture(tex);
        tex_cache.insert((img_idx, is_srgb), id);
        id
    };

    // Import materials.
    let mut mat_map: Vec<u32> = Vec::new();
    if let Some(mats) = json.get("materials").and_then(Value::as_array) {
        for mat in mats {
            let pbr = mat.get("pbrMetallicRoughness");
            let base = pbr
                .and_then(|p| p.get("baseColorFactor"))
                .and_then(Value::as_array)
                .filter(|a| a.len() >= 4)
                .map(|a| {
                    [
                        a[0].as_f64().unwrap_or(1.0) as f32,
                        a[1].as_f64().unwrap_or(1.0) as f32,
                        a[2].as_f64().unwrap_or(1.0) as f32,
                        a[3].as_f64().unwrap_or(1.0) as f32,
                    ]
                })
                .unwrap_or([1.0, 1.0, 1.0, 1.0]);
            let metallic = pbr
                .and_then(|p| p.get("metallicFactor"))
                .and_then(Value::as_f64)
                .unwrap_or(1.0) as f32;
            let roughness = pbr
                .and_then(|p| p.get("roughnessFactor"))
                .and_then(Value::as_f64)
                .unwrap_or(1.0) as f32;
            let mut desc = MaterialDesc::physical_linear(base, metallic, roughness);
            if let Some(em) = mat.get("emissiveFactor").and_then(Value::as_array).filter(|a| a.len() >= 3) {
                desc.emissive_linear = [
                    em[0].as_f64().unwrap_or(0.0) as f32,
                    em[1].as_f64().unwrap_or(0.0) as f32,
                    em[2].as_f64().unwrap_or(0.0) as f32,
                ];
            }
            if let Some(bc_tex) = pbr
                .and_then(|p| p.get("baseColorTexture"))
                .and_then(|t| t.get("index"))
                .and_then(Value::as_u64)
            {
                desc.base_color_tex_index = load_texture(&mut builder, bc_tex as usize, true);
            }
            if let Some(n_tex) = mat
                .get("normalTexture")
                .and_then(|t| t.get("index"))
                .and_then(Value::as_u64)
            {
                desc.normal_tex_index = load_texture(&mut builder, n_tex as usize, false);
            }
            let alpha_mode = mat.get("alphaMode").and_then(Value::as_str).unwrap_or("OPAQUE");
            match alpha_mode {
                "BLEND" => desc.is_transparent = true,
                "MASK" => {
                    desc.is_transparent = false;
                    desc.alpha_cutoff = mat
                        .get("alphaCutoff")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.5) as f32;
                }
                _ => desc.is_transparent = false,
            }
            if mat
                .get("extensions")
                .and_then(|e| e.get("KHR_materials_unlit"))
                .is_some()
            {
                desc.shading_model = ShadingModel::Unlit as u32;
            }
            desc.double_sided = mat.get("doubleSided").and_then(Value::as_bool).unwrap_or(false);
            if is_occt && desc.base_color_tex_index < 0 && !desc.is_transparent && desc.alpha_cutoff == 0.0 {
                desc.shading_model = ShadingModel::Phong as u32;
                desc.double_sided = true;
            }
            mat_map.push(builder.add_material(desc));
        }
    }

    let root_transform = if is_occt {
        mat4_from_scale([1000.0, 1000.0, 1000.0])
    } else {
        MAT4_IDENTITY
    };

    let nodes_arr = json.get("nodes").and_then(Value::as_array);
    let scenes_arr = json.get("scenes").and_then(Value::as_array);
    let default_scene = json.get("scene").and_then(Value::as_u64).unwrap_or(0) as usize;
    let root_indices: Vec<usize> = scenes_arr
        .and_then(|s| s.get(default_scene).or_else(|| s.first()))
        .and_then(|sc| sc.get("nodes"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_u64().map(|n| n as usize))
                .collect()
        })
        .unwrap_or_else(|| {
            nodes_arr
                .map(|a| (0..a.len()).collect())
                .unwrap_or_default()
        });

    let has_animations = json
        .get("animations")
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty());

    let mut anim_nodes: Vec<AnimNode> = Vec::new();
    let mut gltf_to_anim_nodes: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut node_id_to_anim_idx: HashMap<u32, usize> = HashMap::new();
    let mut batch_local_centers: HashMap<(u32, u32, u32), [f32; 3]> = HashMap::new();

    #[allow(clippy::too_many_arguments)]
    fn visit_node(
        node_idx: usize,
        parent_id: Option<u32>,
        parent_anim_idx: Option<usize>,
        parent_xform: [f32; 16],
        gb: &GltfBuffers<'_>,
        mat_map: &[u32],
        builder: &mut SceneBuilder,
        has_animations: bool,
        anim_nodes: &mut Vec<AnimNode>,
        gltf_to_anim_nodes: &mut HashMap<usize, Vec<usize>>,
        node_id_to_anim_idx: &mut HashMap<u32, usize>,
        batch_local_centers: &mut HashMap<(u32, u32, u32), [f32; 3]>,
        cancel: Option<&CancelToken>,
        depth: usize,
    ) -> Result<(), String> {
        if depth > 128 {
            return Ok(());
        }
        check_cancelled(cancel)?;
        let Some(node) = gb.json.get("nodes").and_then(|n| n.get(node_idx)) else {
            return Ok(());
        };
        let (local, rest_t, rest_r, rest_s, rest_matrix) = if let Some(mat_arr) =
            node.get("matrix").and_then(Value::as_array).filter(|a| a.len() == 16)
        {
            let mut m = [0.0f32; 16];
            for (k, slot) in m.iter_mut().enumerate() {
                *slot = mat_arr[k].as_f64().unwrap_or(0.0) as f32;
            }
            let (t, r, s) = mat4_decompose_trs(&m);
            (m, t, r, s, Some(m))
        } else {
            let t = node
                .get("translation")
                .and_then(Value::as_array)
                .filter(|a| a.len() == 3)
                .map(|a| [a[0].as_f64().unwrap_or(0.0) as f32, a[1].as_f64().unwrap_or(0.0) as f32, a[2].as_f64().unwrap_or(0.0) as f32])
                .unwrap_or([0.0, 0.0, 0.0]);
            let r = node
                .get("rotation")
                .and_then(Value::as_array)
                .filter(|a| a.len() == 4)
                .map(|a| quat_normalize([a[0].as_f64().unwrap_or(0.0) as f32, a[1].as_f64().unwrap_or(0.0) as f32, a[2].as_f64().unwrap_or(0.0) as f32, a[3].as_f64().unwrap_or(1.0) as f32]))
                .unwrap_or([0.0, 0.0, 0.0, 1.0]);
            let s = node
                .get("scale")
                .and_then(Value::as_array)
                .filter(|a| a.len() == 3)
                .map(|a| [a[0].as_f64().unwrap_or(1.0) as f32, a[1].as_f64().unwrap_or(1.0) as f32, a[2].as_f64().unwrap_or(1.0) as f32])
                .unwrap_or([1.0, 1.0, 1.0]);
            (mat4_from_trs(t, r, s), t, r, s, None)
        };
        let world = mat4_mul(&parent_xform, &local);
        let name = node
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let node_id = builder.add_node(parent_id, name);
        let cur_anim_idx = if has_animations {
            let aidx = anim_nodes.len();
            anim_nodes.push(AnimNode {
                node_id,
                parent_idx: parent_anim_idx,
                rest_translation: rest_t,
                rest_rotation: rest_r,
                rest_scale: rest_s,
                rest_matrix,
            });
            gltf_to_anim_nodes.entry(node_idx).or_default().push(aidx);
            node_id_to_anim_idx.insert(node_id, aidx);
            Some(aidx)
        } else {
            None
        };

        if let Some(mesh_idx) = node.get("mesh").and_then(Value::as_u64).map(|v| v as usize) {
            if let Some(prims) = gb
                .json
                .get("meshes")
                .and_then(|m| m.get(mesh_idx))
                .and_then(|m| m.get("primitives"))
                .and_then(Value::as_array)
            {
                let det_neg = !has_animations && mat4_determinant_3x3(&world) < 0.0;
                for prim in prims {
                    if prim
                        .get("extensions")
                        .and_then(|e| e.get("KHR_draco_mesh_compression"))
                        .is_some()
                    {
                        return Err(
                            "glTF primitive uses KHR_draco_mesh_compression (Draco C++ extension not yet linked)"
                                .to_string(),
                        );
                    }
                    let mode = prim.get("mode").and_then(Value::as_u64).unwrap_or(4);
                    if mode != 4 && mode != 5 && mode != 6 {
                        continue;
                    }
                    let Some(attrs) = prim.get("attributes") else {
                        continue;
                    };
                    let Some(pos_idx) = attrs.get("POSITION").and_then(Value::as_u64).map(|v| v as usize) else {
                        continue;
                    };
                    let Some(positions) = gb.read_vec3(pos_idx) else {
                        continue;
                    };
                    let normals = attrs
                        .get("NORMAL")
                        .and_then(Value::as_u64)
                        .and_then(|v| gb.read_vec3(v as usize));
                    let uvs = attrs
                        .get("TEXCOORD_0")
                        .and_then(Value::as_u64)
                        .and_then(|v| gb.read_vec2(v as usize));
                    let colors = attrs
                        .get("COLOR_0")
                        .and_then(Value::as_u64)
                        .and_then(|v| gb.read_color_linear(v as usize));

                    let raw_indices: Vec<u32> = prim
                        .get("indices")
                        .and_then(Value::as_u64)
                        .and_then(|v| gb.read_indices(v as usize))
                        .unwrap_or_else(|| (0..positions.len() as u32).collect());

                    let tri_indices: Vec<u32> = match mode {
                        4 => raw_indices,
                        5 => {
                            let mut out = Vec::new();
                            for i in 0..raw_indices.len().saturating_sub(2) {
                                if i % 2 == 0 {
                                    out.extend_from_slice(&[raw_indices[i], raw_indices[i + 1], raw_indices[i + 2]]);
                                } else {
                                    out.extend_from_slice(&[raw_indices[i], raw_indices[i + 2], raw_indices[i + 1]]);
                                }
                            }
                            out
                        }
                        6 => {
                            let mut out = Vec::new();
                            for i in 1..raw_indices.len().saturating_sub(1) {
                                out.extend_from_slice(&[raw_indices[0], raw_indices[i], raw_indices[i + 1]]);
                            }
                            out
                        }
                        _ => Vec::new(),
                    };

                    let mut verts = Vec::with_capacity(tri_indices.len());
                    let mut inds = Vec::with_capacity(tri_indices.len());
                    let mut local_bb = BoundingBox::empty();
                    for tri in tri_indices.chunks_exact(3) {
                        let (i0, i1, i2) = if det_neg {
                            (tri[0] as usize, tri[2] as usize, tri[1] as usize)
                        } else {
                            (tri[0] as usize, tri[1] as usize, tri[2] as usize)
                        };
                        if i0 >= positions.len() || i1 >= positions.len() || i2 >= positions.len() {
                            continue;
                        }
                        let (p0, p1, p2) = if has_animations {
                            (positions[i0], positions[i1], positions[i2])
                        } else {
                            (
                                mat4_transform_point(&world, positions[i0]),
                                mat4_transform_point(&world, positions[i1]),
                                mat4_transform_point(&world, positions[i2]),
                            )
                        };
                        let flat_n = triangle_normal(p0, p1, p2);
                        let base = verts.len() as u32;
                        for &(vi, p) in &[(i0, p0), (i1, p1), (i2, p2)] {
                            if has_animations {
                                local_bb.include_point(p);
                            }
                            let n = normals
                                .as_ref()
                                .and_then(|ns| ns.get(vi).copied())
                                .filter(|v| vec3_len_sq(*v) > 1e-10)
                                .map(|v| {
                                    let vn = vec3_normalize(v);
                                    if has_animations { vn } else { mat4_transform_normal(&world, vn) }
                                })
                                .unwrap_or(flat_n);
                            let uv = uvs.as_ref().and_then(|us| us.get(vi).copied()).unwrap_or([0.0, 0.0]);
                            let col = colors
                                .as_ref()
                                .and_then(|cs| cs.get(vi).copied())
                                .unwrap_or([1.0, 1.0, 1.0, 1.0]);
                            verts.push(Vertex {
                                position: p,
                                normal: n,
                                uv,
                                linear_color: col,
                            });
                        }
                        inds.extend_from_slice(&[base, base + 1, base + 2]);
                    }
                    let mat_idx = prim
                        .get("material")
                        .and_then(Value::as_u64)
                        .and_then(|v| mat_map.get(v as usize).copied())
                        .unwrap_or(0);
                    let first_index_before = builder.indices.len() as u32;
                    if has_animations {
                        builder.push_mesh_batch(node_id, mat_idx, world, &verts, &inds)?;
                        if local_bb.is_valid() {
                            batch_local_centers.insert(
                                (node_id, mat_idx, first_index_before),
                                local_bb.center(),
                            );
                        }
                    } else {
                        builder.push_triangles_world(node_id, mat_idx, &verts, &inds)?;
                    }
                }
            }
        }

        if let Some(children) = node.get("children").and_then(Value::as_array) {
            for ch in children {
                if let Some(cidx) = ch.as_u64() {
                    visit_node(
                        cidx as usize,
                        Some(node_id),
                        cur_anim_idx,
                        world,
                        gb,
                        mat_map,
                        builder,
                        has_animations,
                        anim_nodes,
                        gltf_to_anim_nodes,
                        node_id_to_anim_idx,
                        batch_local_centers,
                        cancel,
                        depth + 1,
                    )?;
                }
            }
        }
        Ok(())
    }

    for root in root_indices {
        visit_node(
            root,
            None,
            None,
            root_transform,
            &gb,
            &mat_map,
            &mut builder,
            has_animations,
            &mut anim_nodes,
            &mut gltf_to_anim_nodes,
            &mut node_id_to_anim_idx,
            &mut batch_local_centers,
            cancel,
            0,
        )?;
    }

    let mut doc = builder.finish(start.elapsed().as_secs_f64() * 1000.0)?;

    if has_animations && !anim_nodes.is_empty() {
        let mut clips = Vec::new();
        if let Some(anim_arr) = json.get("animations").and_then(Value::as_array) {
            for (clip_i, anim_def) in anim_arr.iter().enumerate() {
                let Some(samplers) = anim_def.get("samplers").and_then(Value::as_array) else {
                    continue;
                };
                let Some(channels_arr) = anim_def.get("channels").and_then(Value::as_array) else {
                    continue;
                };
                let mut channels = Vec::new();
                let mut duration = 0.0f32;
                for ch in channels_arr {
                    let Some(sampler_idx) = ch.get("sampler").and_then(Value::as_u64).map(|v| v as usize) else {
                        continue;
                    };
                    let Some(sampler) = samplers.get(sampler_idx) else {
                        continue;
                    };
                    let Some(target) = ch.get("target") else {
                        continue;
                    };
                    let Some(target_gltf_node) = target.get("node").and_then(Value::as_u64).map(|v| v as usize) else {
                        continue;
                    };
                    let Some(target_anim_indices) = gltf_to_anim_nodes.get(&target_gltf_node) else {
                        continue;
                    };
                    let Some(path) = target.get("path").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(input_acc) = sampler.get("input").and_then(Value::as_u64).map(|v| v as usize) else {
                        continue;
                    };
                    let Some(output_acc) = sampler.get("output").and_then(Value::as_u64).map(|v| v as usize) else {
                        continue;
                    };
                    let Some(times) = gb.read_scalar_f32(input_acc) else {
                        continue;
                    };
                    if times.is_empty() {
                        continue;
                    }
                    let interp = match sampler.get("interpolation").and_then(Value::as_str) {
                        Some("STEP") => AnimInterpolation::Step,
                        Some("CUBICSPLINE") => AnimInterpolation::CubicSpline,
                        _ => AnimInterpolation::Linear,
                    };
                    let values = match path {
                        "translation" => gb.read_vec3(output_acc).map(AnimValues::Translation),
                        "scale" => gb.read_vec3(output_acc).map(AnimValues::Scale),
                        "rotation" => gb.read_vec4(output_acc).map(AnimValues::Rotation),
                        _ => None,
                    };
                    let Some(values) = values else {
                        continue;
                    };
                    if let Some(&last_t) = times.last() {
                        if last_t.is_finite() && last_t > duration {
                            duration = last_t;
                        }
                    }
                    for &target_node_idx in target_anim_indices {
                        channels.push(AnimChannel {
                            target_node_idx,
                            interpolation: interp,
                            times: times.clone(),
                            values: values.clone(),
                        });
                    }
                }
                if !channels.is_empty() {
                    let raw_name = anim_def
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let name = raw_name
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("动画 {}", clip_i + 1));
                    clips.push(AnimationClip {
                        name,
                        duration,
                        channels,
                    });
                }
            }
        }
        if !clips.is_empty() {
            let opaque_batch_node_idx = doc
                .opaque_batches
                .iter()
                .map(|b| node_id_to_anim_idx.get(&b.node_id).copied())
                .collect();
            let transparent_batch_node_idx = doc
                .transparent_batches
                .iter()
                .map(|b| node_id_to_anim_idx.get(&b.node_id).copied())
                .collect();
            let transparent_batch_local_center = doc
                .transparent_batches
                .iter()
                .map(|b| {
                    batch_local_centers
                        .get(&(b.node_id, b.material_index, b.first_index))
                        .copied()
                        .unwrap_or([0.0, 0.0, 0.0])
                })
                .collect();
            doc.animation = Some(SceneAnimation {
                root_transform,
                nodes: anim_nodes,
                clips,
                opaque_batch_node_idx,
                transparent_batch_node_idx,
                transparent_batch_local_center,
            });
        }
    }

    Ok(doc)
}
