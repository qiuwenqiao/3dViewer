//! 原件的 PmGraphics 面网格。只保留与当前实体面双向关联的显示记录。
use crate::presentation::PresentationInventory;
use crate::rse::{RecordFrameState, RseInventory, SegmentBulkState, SegmentKind};
use cadmpeg_core::{decode::DecodeContext, CodecError};
use cadmpeg_ir::ids::FaceId;
use std::collections::HashMap;

/// 文件中的显示网格，顶点已从厘米换算成毫米。
pub struct Facets {
    /// 世界坐标顶点，单位毫米。
    pub positions: Vec<[f32; 3]>,
    /// 与顶点一一对应的法向量。
    pub normals: Vec<[f32; 3]>,
    /// 从零开始的三角形顶点下标。
    pub triangles: Vec<[u32; 3]>,
}

const TYPES: [[u8; 16]; 2] = [
    [
        0xd2, 0xac, 0x9e, 0xa7, 0xd1, 0x11, 0x81, 0xc2, 0x60, 0x00, 0xa3, 0x8a, 0xb4, 0x6b, 0xce,
        0xb0,
    ],
    [
        0xf3, 0xd3, 0x9a, 0xd7, 0x75, 0x47, 0xaf, 0xda, 0x0c, 0xa8, 0x3a, 0x8b, 0x8b, 0x4c, 0x69,
        0xc0,
    ],
];

fn word(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        bytes.get(offset..)?.get(..4)?.try_into().ok()?,
    ))
}

// 取实际长度，第二个计数是分配容量。未知布局和截断数组不能作为预览。
fn array<'a>(bytes: &mut &'a [u8], stride: usize) -> Option<&'a [u8]> {
    let n = word(bytes, 4)?;
    if word(bytes, 0)? != 0x30000002 || n == 0 || n > word(bytes, 8)? {
        return None;
    }
    let len = (n as usize).checked_mul(stride)?;
    let (data, rest) = bytes.get(16..)?.split_at_checked(len)?;
    *bytes = rest;
    Some(data)
}

fn triple(bytes: &[u8]) -> Option<[u32; 3]> {
    Some([word(bytes, 0)?, word(bytes, 4)?, word(bytes, 8)?])
}

fn parse(mut bytes: &[u8], bounds: [f64; 6], budget: &mut usize) -> Option<Facets> {
    let vertices = array(&mut bytes, 12)?;
    let indices = array(&mut bytes, 4)?;
    let normals = array(&mut bytes, 12)?;
    if vertices.len() != normals.len() || indices.len() % 12 != 0 {
        return None;
    }
    *budget = budget.checked_sub(vertices.len() + indices.len() + normals.len())?;
    let positions = vertices
        .chunks_exact(12)
        .map(|b| {
            let p = triple(b)?.map(|v| f32::from_bits(v));
            for i in 0..3 {
                let x = f64::from(p[i]);
                let tol = 1e-5 * (1. + x.abs());
                if !x.is_finite() || x < bounds[i] - tol || x > bounds[i + 3] + tol {
                    return None;
                }
            }
            Some(p.map(|x| x * 10.))
        })
        .collect::<Option<Vec<_>>>()?;
    let normals = normals
        .chunks_exact(12)
        .map(|b| {
            let n = triple(b)?.map(f32::from_bits);
            let length = n.iter().map(|x| x * x).sum::<f32>();
            (0.98..=1.02).contains(&length).then_some(n)
        })
        .collect::<Option<Vec<_>>>()?;
    let triangles = indices
        .chunks_exact(12)
        .map(|b| {
            let t = triple(b)?;
            t.iter()
                .all(|&i| (i as usize) < positions.len())
                .then_some(t)
        })
        .collect::<Option<Vec<_>>>()?;
    Some(Facets {
        positions,
        normals,
        triangles,
    })
}

pub(crate) fn read(
    ctx: &DecodeContext<'_>,
    document: &RseInventory<'_>,
    inventory: &PresentationInventory<'_>,
    keys: &HashMap<FaceId, u64>,
) -> Result<HashMap<FaceId, Facets>, CodecError> {
    let mut result = HashMap::new();
    let mut budget = 64 * 1024 * 1024;
    let mut ids = HashMap::new();
    for (id, key) in keys {
        ids.entry(*key)
            .and_modify(|v| *v = None)
            .or_insert(Some(id));
    }
    let mut faces = HashMap::new();
    for face in &inventory.graphics_faces {
        faces
            .entry(u64::from(face.key))
            .and_modify(|v| *v = None)
            .or_insert(Some(face));
    }
    for segment in &document.segments {
        if segment.kind != SegmentKind::PmGraphics {
            continue;
        }
        let SegmentBulkState::Framed(bulk) = &segment.bulk else {
            continue;
        };
        let RecordFrameState::Framed(table) = &bulk.records else {
            continue;
        };
        let token = segment.pair.token.as_str();
        let resolve = |reference| inventory.reference_targets.resolve(token, reference);
        let mut by_ordinal = HashMap::new();
        for record in &table.records {
            if TYPES.contains(&record.type_id) {
                by_ordinal.insert(record.ordinal, record.payload.window());
            }
        }
        for face in &inventory.graphics_faces {
            let key = u64::from(face.key);
            let Some(&Some(id)) = ids.get(&key) else {
                continue;
            };
            if face.identity.segment_token.as_str() != token || faces[&key].is_none() {
                continue;
            }
            let mut best = None;
            for reference in face.edge_references.references() {
                let Some(&data) = resolve(reference.index()).and_then(|ord| by_ordinal.get(&ord))
                else {
                    continue;
                };
                if word(data, 18).and_then(resolve) != Some(face.identity.record_ordinal) {
                    continue;
                }
                if let Some(mesh) = data
                    .get(26..)
                    .and_then(|bytes| parse(bytes, face.bounds.map(|x| x.get()), &mut budget))
                {
                    if best
                        .as_ref()
                        .is_none_or(|old: &Facets| old.triangles.len() < mesh.triangles.len())
                    {
                        best = Some(mesh);
                    }
                }
            }
            if let Some(mesh) = best {
                ctx.charge_entities(1, "retain Inventor face display mesh")?;
                result.insert(id.clone(), mesh);
            }
        }
    }
    Ok(result)
}
