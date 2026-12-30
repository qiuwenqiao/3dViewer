//////////////////////////////////////////////////////////////////////////
//Desc:  从没有实体的 Inventor 零件中读取已定位的平面曲线和空间草图线段。
use crate::pmdc::{Cursor, reference_list_with_context, state_content_header};
use crate::rse::{RecordFrameState, RseInventory, SegmentBulkState, SegmentKind};
use cadmpeg_core::{CodecError, decode::DecodeContext};
use cadmpeg_ir::design::{construction::FrameValue, ops::sketch::PlanarCurve};
use std::collections::HashMap;

/// 无模型零件中可供查看器显示的草图。
#[derive(Default)]
pub struct SketchPreview {
    /// 缺少控制网或接触线的定半径圆角，按原生曲面记录号保存球心轨迹和半径（毫米）。
    pub rolling: HashMap<usize, (cadmpeg_ir::geometry::nurbs::NurbsCurve, f64)>,
    /// 默认库样式的漫反射 RGBA、镜面 RGB 与 Phong 光泽指数。
    pub library_finish: Option<([f32; 4], [f32; 4])>,
    /// 仅用于未成功还原的实体面。
    pub facets: HashMap<cadmpeg_ir::ids::FaceId, crate::Facets>,
    /// 毫米制草图坐标系及该平面上的曲线。
    pub planar: Vec<(FrameValue, PlanarCurve)>,
    /// 世界坐标下的毫米制线段端点。
    pub spatial: Vec<[[f64; 3]; 2]>,
    /// 部分草图成员无法还原。
    pub incomplete: bool,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  复用设计层的草图求解结果，保留原平面与曲线的关联。
//Params: [IN] ctx 原件的解码预算
//        [IN] rse 已完成分段和记录校验的文档
//        [IN] design 设计参数及单位记录
//        [IN] inventory 已解析的草图和约束记录
//Result: 毫米制草图，读取失败时返回记录或资源错误。
pub(super) fn read(
    ctx: &DecodeContext<'_>,
    rse: &RseInventory<'_>,
    design: &crate::design::DesignInventory,
    inventory: &crate::sketch::SketchInventory,
) -> Result<SketchPreview, CodecError> {
    let mut result = SketchPreview::default();
    if !inventory.sketches.is_empty() {
        // 带尺寸的草图必须解析约束引用的参数，否则设计层会将整张草图判为不完整。
        let scopes = crate::design::parameter_scopes(design)?;
        let mut admitted = 0;
        let parameters = crate::design::project_parameters(ctx, design, &scopes, &mut admitted)?;
        let projected = crate::sketch::project(ctx, inventory, &parameters.reads)?;
        result.incomplete = projected.unresolved_entities != 0 || projected.unresolved_sketches != 0;
        let reads = projected.reads;
        let frames: HashMap<_, _> = reads.sketches.iter().chain(&reads.partial_sketches)
            .filter_map(|s| Some((&s.id, s.frame.as_ref()?))).collect();
        for entity in reads.entities {
            if let (Some(frame), Some(curve)) = (frames.get(&entity.sketch), entity.curve.planar) {
                result.planar.push(((*frame).clone(), curve));
            } else {
                result.incomplete = true;
            }
        }
    }

    // 同一段也包含原点坐标轴。只接受空间草图成员表和线段所有者双向一致的记录。
    const LINE: [u8; 16] = [
        0x89, 0x6c, 0xf0, 0x8e, 0xd1, 0x11, 0x3c, 0x04, 0x60, 0x00, 0x7c, 0xb8, 0x01, 0xf3, 0x1b, 0xb0,
    ];
    for segment in &rse.segments {
        let Some(version) = segment.registry.map(|r| r.version_major) else { continue };
        if segment.kind != SegmentKind::PmDc || version >= 28 {
            continue;
        }
        let SegmentBulkState::Framed(bulk) = &segment.bulk else { continue };
        let RecordFrameState::Framed(table) = &bulk.records else { continue };
        let mut owners = HashMap::new();
        for record in table.records.iter().filter(|r| r.type_id == crate::sketch::spatial::TYPE) {
            let mut cursor = Cursor::new(record.payload);
            state_content_header(&mut cursor, version)?;
            cursor.u32_array::<2>("spatial sketch state and count")?;
            let members = reference_list_with_context(ctx, &mut cursor, 8, "spatial sketch members")?;
            for member in members.references() {
                if let Some(id) = member.record_ordinal() {
                    owners.insert(id, record.ordinal);
                }
            }
        }
        for record in table.records.iter().filter(|r| r.type_id == LINE) {
            let Some(&owner) = owners.get(&record.ordinal) else { continue };
            let mut cursor = Cursor::new(record.payload);
            state_content_header(&mut cursor, version)?;
            cursor.u32_array::<4>("line state")?;
            if cursor.reference("line owner")?.record_ordinal() != Some(owner) {
                result.incomplete = true;
                continue;
            }
            cursor.u32("line flags")?;
            let points = reference_list_with_context(ctx, &mut cursor, 2, "line points")?;
            if points.references().len() < 2 || cursor.remaining() != 49 {
                result.incomplete = true;
                continue;
            }
            // 点列表还可能含中间约束点。尾部存的是厘米制起点和位移，不能取列表末点作终点。
            let mut line = [[0.0; 3]; 2];
            for axis in &mut line[0] {
                *axis = cursor.f64("line origin")?.get() * 10.0;
            }
            for i in 0..3 {
                line[1][i] = line[0][i] + cursor.f64("line vector")?.get() * 10.0;
            }
            if cursor.u8("line bound")? == 1 && line[0] != line[1] {
                result.spatial.push(line);
            } else {
                result.incomplete = true;
            }
        }
    }
    Ok(result)
}
