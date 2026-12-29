//////////////////////////////////////////////////////////////////////////
//Desc:  读取 SolidWorks 显示列表及外观引用，并补齐回退三角化所需的曲线边界。

mod helix;
mod intersection;
mod ruled;
pub(super) mod sketch;

use cadmpeg_ir::CadIr;
use cadmpeg_ir::eval::{admission::EvaluationAdmission, model_curve_point_by_id};
use cadmpeg_ir::geometry::{
    CurveGeometry, SolvedCurveGeometry, SolvedSurfaceGeometry, SurfaceGeometry,
    analytic::{SphereSurface, TorusSurface},
    pcurve::PcurveGeometry,
    procedural_curves::ProceduralCurveDefinition,
    procedural_surfaces::ProceduralSurfaceDefinition,
};
use cadmpeg_ir::index::{ModelIndex, StandardIndex};
use cadmpeg_ir::math::Vector3;
use cadmpeg_ir::tessellation::{Tessellation, TessellationId};
use cadmpeg_ir::topology::{Color, EdgeCarrier, LoopBoundary, Sense};
use cadmpeg_tessellate::{FaceMesh, Options, Tessellator};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use miniz_oxide::inflate::TINFLStatus;
use miniz_oxide::inflate::core::{DecompressorOxide, decompress, inflate_flags};

const BLOCK: &[u8] = &[0x14, 0, 6, 0, 8, 0];
const DISPLAY: &[u8] = b"Contents/DisplayLists";
const STATES: &[u8] = b"ThirdPtyStore/VisualStates";
pub(super) const MAX_PAYLOAD: usize = 64 * 1024 * 1024;
pub(super) const FACE: &[u8] = b"uoTempFaceTessData_c";
const VISUAL: &[u8] = b"moVisualProperties_c";
const ZLB: &[u8] = &[
    0x23, 0x1d, 0xd5, 0x71, 0xda, 0x81, 0x48, 0xa2, 0xa8, 0x58, 0x98, 0xb2, 0x1b, 0x89, 0xef, 0x99,
];

//////////////////////////////////////////////////////////////////////////
//Desc:  在逐面三角化前补齐曲面参数边界，消除圆柱接缝处的假绕圈。
//Params: [IN/OUT] ir 没有原生显示网格的 SolidWorks 零件
pub(super) fn restore_boundaries(ir: &mut CadIr) {
    let geometry = &ir.geometry;
    // Parasolid 的参数曲线把有效区间记在支撑曲面上。网格器只能从显式边区间
    // 或解析曲线推断采样范围，因而需要将支撑记录中的区间传给对应的边。
    let ranges: HashMap<_, _> = geometry
        .procedural_curves
        .iter()
        .filter_map(|curve| {
            let ProceduralCurveDefinition::SurfaceCurve { family, .. } = curve.definition() else {
                return None;
            };
            Some((&curve.id, family.context().parameter_range()))
        })
        .collect();
    let by_curve: HashMap<_, _> = geometry
        .curves
        .iter()
        .filter_map(|curve| {
            let CurveGeometry::Procedural {
                construction,
                cache: None,
            } = &curve.geometry
            else {
                return None;
            };
            Some((curve.id.clone(), *ranges.get(construction)?))
        })
        .collect();
    // 支撑曲线的区间必须递增，但拓扑边可能从大参数端出发。只有两端反向
    // 重合时才交换顶点，并反转所有共边的使用方向，保持每个面的环路走向。
    if !by_curve.is_empty() {
        let index = ModelIndex::new_model_only(ir);
        let position = |id: &cadmpeg_ir::ids::VertexId| {
            let vertex = index.vertices(id.as_str(), StandardIndex)?;
            Some(
                index
                    .points(vertex.point.as_str(), StandardIndex)?
                    .position()
                    .get(),
            )
        };
        let reversed: HashSet<_> = ir
            .geometry
            .edges
            .iter()
            .filter_map(|edge| {
                let EdgeCarrier::Curve(id) = &edge.carrier else {
                    return None;
                };
                let [low, high]: [f64; 2] = (*by_curve.get(id)?).into();
                let ends = edge.ends.as_ref()?;
                let start = position(&ends.start)?;
                let end = position(&ends.end)?;
                let point = |t| {
                    model_curve_point_by_id(EvaluationAdmission::Standard, &index, id, t)
                        .ok()
                        .map(|p| p.get())
                };
                // 单位为毫米。公差同时受边长限制，避免极短边的两端都被判为重合。
                let tolerance = 1e-7_f64.min(start.distance(end) * 0.25);
                (tolerance > 0.0
                    && point(low)?.distance(end) <= tolerance
                    && point(high)?.distance(start) <= tolerance)
                    .then(|| edge.id.clone())
            })
            .collect();
        drop(index);
        for coedge in &mut ir.geometry.coedges {
            if reversed.contains(&coedge.edge) {
                coedge.sense = match coedge.sense {
                    Sense::Forward => Sense::Reversed,
                    Sense::Reversed => Sense::Forward,
                };
            }
        }
        for edge in &mut ir.geometry.edges {
            if let EdgeCarrier::Curve(id) = &edge.carrier
                && let Some(&range) = by_curve.get(id)
            {
                if reversed.contains(&edge.id)
                    && let Some(ends) = &mut edge.ends
                {
                    std::mem::swap(&mut ends.start, &mut ends.end);
                }
                edge.carrier = EdgeCarrier::Bounded(id.clone(), range);
            }
        }
    }
    let geometry = &mut ir.geometry;
    // 极角曲线在 ±π 处跳变，网格器对已有参数曲线只做整体平移，无法展开曲线内部的跳变。
    // 对解码器从空间边推导的圆柱极角曲线，改由网格器沿原边逐点反求并连续展开。
    let polar: HashSet<_> = geometry
        .pcurves
        .iter()
        .filter(|p| {
            p.id.as_str().starts_with("sldprt:brep:pcurve#cylinder:")
                && matches!(
                    p.geometry,
                    PcurveGeometry::PolarHarmonic(_) | PcurveGeometry::PolarNurbs { .. }
                )
        })
        .map(|p| &p.id)
        .collect();
    for coedge in &mut geometry.coedges {
        coedge.pcurves.retain(|p| !polar.contains(&p.pcurve));
    }
    restore_revolutions(ir);
    intersection::restore(ir);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用闭合边的有向参数曲线确定绕轴方向，恢复圆弧旋转端面的极点。
//Params: [IN/OUT] ir 需要按空间边界三角化的零件
//Note:  通用旋转曲面没有极点域。仅对可精确表示成球面或环面的单环端头更换参数系。
fn restore_revolutions(ir: &mut CadIr) {
    let g = &mut ir.geometry;
    let revolutions: HashMap<_, _> = g
        .procedural_surfaces
        .iter()
        .filter_map(|s| {
            let ProceduralSurfaceDefinition::AxisRevolution(r) = s.definition() else {
                return None;
            };
            Some((&s.id, r))
        })
        .collect();
    if revolutions.is_empty() {
        return;
    }
    let curves: HashMap<_, _> = g.curves.iter().map(|c| (&c.id, &c.geometry)).collect();
    let edges: HashMap<_, _> = g.edges.iter().map(|e| (&e.id, e)).collect();
    let pcurves: HashMap<_, _> = g.pcurves.iter().map(|p| (&p.id, &p.geometry)).collect();
    for surface in &mut g.surfaces {
        let SurfaceGeometry::Procedural {
            construction,
            cache: None,
        } = &surface.geometry
        else {
            continue;
        };
        let Some(r) = revolutions.get(construction) else {
            continue;
        };
        let mut faces = g.faces.iter_mut().filter(|f| f.surface == surface.id);
        let Some(face) = faces.next() else { continue };
        if faces.next().is_some() {
            continue;
        }
        let origin = r.axis_origin().get();
        let axis = Vector3::from(r.axis_direction());
        let mut rings = g
            .loops
            .iter()
            .filter(|l| l.face == face.id && matches!(l.boundary, LoopBoundary::Ring(_)));
        let Some(ring) = rings.next() else { continue };
        if rings.next().is_some() {
            // 闭合边的起止点相同，无法通过顶点区分 NURBS 缓存的正反方向。
            // 等纬线的 u 是旋转角，用其有向增量和空间切线绕轴方向配对。
            for coedge in &mut g.coedges {
                let [p] = coedge.pcurves.as_slice() else {
                    continue;
                };
                if !g
                    .loops
                    .iter()
                    .any(|l| l.id == coedge.owner_loop && l.face == face.id)
                {
                    continue;
                }
                let Some(range) = p.parameter_range else {
                    continue;
                };
                let Some(PcurveGeometry::Nurbs { nurbs, .. }) = pcurves.get(&p.pcurve).copied()
                else {
                    continue;
                };
                let Some(edge) = edges.get(&coedge.edge) else {
                    continue;
                };
                if nurbs.degree() != 1 || !edge.ends.as_ref().is_some_and(|e| e.start == e.end) {
                    continue;
                }
                let Some(CurveGeometry::Procedural {
                    cache: Some(SolvedCurveGeometry::Nurbs(space)),
                    ..
                }) = edge.curve().and_then(|id| curves.get(id)).copied()
                else {
                    continue;
                };
                let uv = nurbs.control_points();
                let Some(first) = uv.first().map(|p| p.get()) else {
                    continue;
                };
                let last = uv.last().unwrap().get();
                if !uv.iter().all(|p| p.get().v == first.v)
                    || !uv
                        .windows(2)
                        .all(|w| (w[1].get().u - w[0].get().u) * (last.u - first.u) > 0.0)
                {
                    continue;
                }
                let [start, end] = range.endpoints();
                let poles = space.control_points();
                let [a, b, ..] = poles.as_slice() else {
                    continue;
                };
                let winding = axis.dot(
                    a.get()
                        .vector_from(origin)
                        .cross(b.get().vector_from(a.get())),
                );
                let direction = winding * (last.u - first.u) * (end - start);
                if direction != 0.0 {
                    coedge.sense = if direction > 0.0 {
                        Sense::Forward
                    } else {
                        Sense::Reversed
                    };
                }
            }
            continue;
        }
        let Some(CurveGeometry::Solved(SolvedCurveGeometry::Circle(circle))) =
            curves.get(r.directrix()).copied()
        else {
            continue;
        };
        let normal = *circle.frame().axis().as_raw();
        let center = circle.center().get();
        let radius = circle.radius().get();
        let projection = origin.translated(axis, axis.dot(center.vector_from(origin)));
        let radial = center.vector_from(projection);
        let tolerance = radius * 1e-9;
        if axis.dot(normal).abs() > 1e-9 || radial.dot(normal).abs() > tolerance {
            continue;
        }
        // 原生参数曲线依赖原坐标系。这里只换算由同一圆周的空间弧段围成的端面。
        let mut boundary = None;
        let mut valid = true;
        for c in g.coedges.iter().filter(|c| c.owner_loop == ring.id) {
            let Some(CurveGeometry::Solved(SolvedCurveGeometry::Circle(arc))) = edges
                .get(&c.edge)
                .and_then(|e| e.curve())
                .and_then(|id| curves.get(id))
                .copied()
            else {
                valid = false;
                break;
            };
            if !c.pcurves.is_empty() || boundary.is_some_and(|first| first != arc) {
                valid = false;
                break;
            }
            boundary = Some(arc);
        }
        let Some(arc) = boundary.filter(|_| valid) else {
            continue;
        };
        let (solved, reverse) = if radial.norm() <= tolerance {
            // 母线起点在旋转轴上。以边界圆为赤道，避开原参数系穿过边界的两极。
            let reference = *circle.frame().reference().as_raw();
            if axis.cross(reference).norm() > 1e-9
                || center.distance(arc.center().get()) > tolerance
                || (radius - arc.radius().get()).abs() > tolerance
            {
                continue;
            }
            let sphere = SphereSurface::new(circle.center(), *arc.frame(), circle.radius().into());
            (
                SolvedSurfaceGeometry::Sphere(sphere),
                axis.dot(reference) > 0.0,
            )
        } else {
            if radial.norm() >= radius
                || !g
                    .loops
                    .iter()
                    .any(|l| l.face == face.id && matches!(l.boundary, LoopBoundary::Vertex { .. }))
            {
                continue;
            }
            let Some(reference) = radial.unit() else {
                continue;
            };
            let Ok(torus) =
                TorusSurface::try_new(projection, axis, reference, radial.norm(), radius)
            else {
                continue;
            };
            (
                SolvedSurfaceGeometry::Torus(torus),
                axis.dot(normal.cross(reference)) < 0.0,
            )
        };
        surface.geometry = SurfaceGeometry::Solved(solved);
        // 旋转参数和解析曲面的纬度参数可能反向，换系后保持原面的内外朝向。
        if reverse {
            face.sense = match face.sense {
                Sense::Forward => Sense::Reversed,
                Sense::Reversed => Sense::Forward,
            };
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  逐段校验并拼接旧版 OLE 显示列表，面表可以跨越段边界。
//Params: [IN] raw DisplayLists__ZLB 原始流
//Result: 返回完整列表和分段数，长度、校验和或尾部异常时返回 None。
pub(super) fn unpack_display(raw: &[u8]) -> Option<(Vec<u8>, usize)> {
    let mut tail = raw.strip_prefix(ZLB)?;
    let mut data = Vec::new();
    let mut count = 0;
    while !tail.is_empty() {
        let size = length(tail)?;
        if size == 0 {
            if tail.iter().any(|&b| b != 0) {
                return None;
            }
            break;
        }
        let compressed = length(tail.get(4..)?)?;
        let input = tail.get(8..)?.get(..compressed)?;
        if size > MAX_PAYLOAD - data.len() {
            return None;
        }
        let start = data.len();
        data.resize(start + size, 0);
        let (status, used, written) = decompress(
            &mut Box::<DecompressorOxide>::default(),
            input,
            &mut data[start..],
            0,
            inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF
                | inflate_flags::TINFL_FLAG_PARSE_ZLIB_HEADER,
        );
        if status != TINFLStatus::Done || used != compressed || written != size {
            return None;
        }
        count += 1;
        tail = &tail[8 + compressed..];
    }
    Some((data, count))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  计算原生压缩块的完整性校验值。
//Params: [IN] data 未压缩内容
//Result: CRC-32 校验码
fn crc32(data: &[u8]) -> u32 {
    // 原生块的 CRC-32 覆盖整个未压缩的列表，不能沿用任一 ZLB 段的 Adler-32。
    let mut crc = u32::MAX;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    !crc
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将跨段的 OLE 显示列表封装成单个原生块，复用同一套三角带和通道校验。
//Params: [IN] data 已通过各段 zlib 校验的完整显示列表
//Result: 仅包含原始显示列表的内存文件，用于提取显示网格。
pub(super) fn display_block(data: &[u8]) -> Vec<u8> {
    let compressed = miniz_oxide::deflate::compress_to_vec(data, 1);
    let mut block = vec![1, 0, 0, 0, 0, 0, 0, 4];
    block.extend(BLOCK);
    for field in [
        0x41,
        crc32(data),
        compressed.len() as u32,
        data.len() as u32,
        DISPLAY.len() as u32,
    ] {
        block.extend(field.to_le_bytes());
    }
    block.extend(DISPLAY.iter().map(|b| b.rotate_left(4)));
    block.extend(compressed);
    block
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取记录中的小端无符号长度。
//Params: [IN] bytes 从字段起始位置开始的数据
//Result: 长度字段被截断时返回 None。
fn length(bytes: &[u8]) -> Option<usize> {
    Some(u32::from_le_bytes(bytes.get(..4)?.try_into().ok()?) as usize)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  保存显示列表、图形体目录状态和与当前配置对应的外观信息。
#[derive(Default)]
pub(super) struct Display {
    pub data: Vec<u8>,
    pub(super) state: Option<usize>,
    component_states: HashMap<String, Option<(String, usize)>>,
    pub(super) pitch: Option<f32>,
    pub images: std::sync::Arc<HashMap<String, Vec<u8>>>,
    /// 原始屏幕矩形及其内嵌 PNG，不参与零件材质查找。
    pub(super) pictures: Vec<([u8; 48], Vec<u8>)>,
    pub empty_graphics_folder: Option<bool>,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  只接收文档内的纹理成员和 OLE 显示数据，完整和范围解析共用同一范围。
//Params: [IN] path 已还原的容器成员名
//Result: 是否需要按图片预算读取该成员。
pub(super) fn image_member(path: &[u8]) -> bool {
    path.starts_with(b"UserTextures/Texture")
        || path == b"OleItemInformation/OLE_Item_Data"
        || path.strip_prefix(b"OleItemInformation/OLE_Item_Image_")
            .is_some_and(|index| !index.is_empty() && index.iter().all(u8::is_ascii_digit))
}

impl Display {
    //////////////////////////////////////////////////////////////////////////
    //Desc:  按名称表顺序关联本地和范围读取入口已校验的图片。
    //Params: [IN/OUT] self 当前文档显示数据
    //        [IN/OUT] members 容器成员，取走名称表及对应图片，保留独立面缓存
    //Note:  图片可能先于名称表出现。路径只在文件内部匹配，不能访问原机文件。
    pub(super) fn read_images(&mut self, members: &mut HashMap<String, Vec<u8>>) {
        // OLE 图片另存矩形与预览，不能把模型缩略图或嵌入对象的可执行内容装作贴图。
        // 仅解析固定布局（两个空名称、两个三维点和三个标志字节），按序号匹配图片。
        self.pictures.clear();
        if let Some(data) = members.remove("OleItemInformation/OLE_Item_Data")
            && let Some(count) = length(&data)
            && count.checked_mul(59) == Some(data.len() - 4)
        {
            for (index, record) in data[4..].chunks_exact(59).enumerate() {
                if record[..8] != *b"\xff\xfe\xff\0\xff\xfe\xff\0" || record[56..] != [1, 0, 0] {
                    continue;
                }
                let path = format!("OleItemInformation/OLE_Item_Image_{index}");
                if let Some(png) = members.remove(&path)
                    && png.starts_with(b"\x89PNG\r\n\x1a\n")
                {
                    self.pictures.push((record[8..56].try_into().unwrap(), png));
                }
            }
        }
        let Some(names) = members.remove("UserTextures/TextureNameMap") else { return };
        let Some(count) = length(&names) else { return };
        let mut rest = &names[4..];
        let mut images = HashMap::new();
        for index in 0..count {
            let Some((name, size)) = read_utf16(rest) else { break };
            rest = &rest[size..];
            if let Some(data) = members.remove(&format!("UserTextures/Texture_{index}"))
                && (data.starts_with(b"\xff\xd8\xff") || data.starts_with(b"\x89PNG\r\n\x1a\n"))
            {
                images.insert(name, data);
            }
        }
        self.images = images.into();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  核对文档外观之后的零实体计数，区分仅显示草图的零件与缺失网格的零件。
    //Params: [IN] self 当前零件的显示缓存
    //Result: 实体表为空且有完整旧版尾部或有效的单状态外观时返回 true。
    pub(super) fn has_empty_body_table(&self) -> bool {
        // 两个单位比例及三个空字符串结束文档外观，随后是两字节实体数和显示状态表。
        const EMPTY: &[u8] = &[
            0, 0, 128, 63, 0, 0, 128, 63, 255, 254, 255, 0, 255, 254, 255, 0, 255, 254, 255, 0,
            0, 0, 1, 0, 0, 0, 255, 255, 255, 255,
        ];
        let Some(at) = self.data.windows(VISUAL.len()).position(|w| w == VISUAL) else { return false };
        let rest = &self.data[at + VISUAL.len()..];
        // 无状态表的旧版在两个名称和六个双精度外观参数后直接写实体数。
        // 同时核对零计数和文档结束标志，截断或缺缓存不能据此隐藏建模实体。
        if visual(rest).is_some()
            && let Some(names) = rest.get(12..)
            && let Some((_, a)) = read_utf16(names)
            && let Some((_, b)) = read_utf16(&names[a..])
            && names.get(a + b + 48..) == Some(&[0, 0, 0, 0, 0, 0, 0, 0, 224, 241, 158, 37, 0, 0, 0, 0])
        {
            return true;
        }
        // 扩展外观在末尾写两个名称、状态属性及两个保留整数，再写实体数和状态表。
        const EXTENDED_EMPTY: &[u8] = &[
            255, 254, 255, 0, 0, 0, 0, 0, 1, 0, 0, 0, 255, 254, 255, 0,
            0, 0, 0, 0, 1, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 1, 0, 0, 0, 255, 255, 255, 255,
        ];
        !rest.windows(FACE.len()).any(|w| w == FACE)
            && [EMPTY, EXTENDED_EMPTY].iter().any(|&footer| {
                let Some(pos) = rest.windows(footer.len()).position(|w| w == footer) else { return false };
                let state = &rest[pos + footer.len()..];
                matches!(tag(state), Some(0x8001..=0xfffe)) && visual(&state[2..]).is_some()
            })
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  核对实例名称和显示列表实际保存的状态名，选取该组件自己的外观编号。
    //Params: [IN] record 从实例路径开始、不含下一实例的组件记录
    //Result: 匹配时返回组件状态，否则沿用文档的当前状态。
    pub(super) fn component_state(&self, record: &[u8]) -> Option<usize> {
        if !self.component_states.is_empty()
            && let Some((path, used)) = read_utf16(record)
            && let Some((name, _)) = path.rsplit('/').next()?.rsplit_once('@')
            && let Some(Some((label, id))) = self.component_states.get(name)
            && super::sldasm::strings(&record[used..]).any(|(_, value, _)| value == *label)
        {
            return Some(*id);
        }
        // 多配置装配没有统一的状态号。旧式组件把本地状态号写在组件 ID 和虚拟件标志之间。
        // 整件颜色、内联面和独立面缓存都必须选中同一状态，-1 表示未指定。
        self.state.or_else(|| {
            let (_, used) = read_utf16(record)?;
            for (_, name, rest) in super::sldasm::strings(&record[used..]) {
                if name.contains('@') {
                    break;
                }
                if let Some((_, n)) = rest.get(12..).and_then(read_utf16)
                    && let Some((file, m)) = read_utf16(&rest[12 + n..])
                    && file.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("sldprt"))
                {
                    let fields = &rest[12 + n + m..];
                    read_utf16(fields.get(60..)?)?;
                    return length(&fields[52..]).filter(|&id| id > 0 && id < i32::MAX as usize);
                }
            }
            None
        })
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  核对特征流中的图形体目录，供解码后区分空目录和未转移的图形体。
    //Params: [IN/OUT] self 汇总各配置的检查结果
    //        [IN] data 解压后的 ResolvedFeatures 流
    //Note:  同一错误码也用于实际网格丢失。有网格类、多份目录或未知记录时保留告警。
    pub(super) fn inspect_features(&mut self, data: &[u8]) {
        const CLASS: &[u8] = b"\xff\xff\x01\x00\x1a\x00moFeatGraphicsBodyFolder_c";
        if data.windows(6).any(|w| w == b"moMesh") || data.windows(10).any(|w| w == b"moCompMesh") {
            self.empty_graphics_folder = Some(false);
        }
        if let Some(at) = data.windows(CLASS.len()).position(|w| w == CLASS) {
            self.empty_graphics_folder = Some(
                self.empty_graphics_folder.is_none()
                    && !data[at + CLASS.len()..].windows(CLASS.len()).any(|w| w == CLASS)
                    && empty_folder_pair(&data[at + CLASS.len()..]) == Some(true),
            );
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  校验 MFC 目录起止特征是否相邻，且没有子项或同类目录实例。
//Params: [IN] data 从图形体目录类定义之后开始的特征流
//Result: 仅完整匹配无子项的短引用布局时返回 Some(true)，不支持的布局返回 None。
fn empty_folder_pair(data: &[u8]) -> Option<bool> {
    let node = tag(data)?;
    if !(0x8001..0xffff).contains(&node) {
        return None;
    }
    let (name, open, next) = folder_record(data)?;
    let (end, close, rest) = folder_record(next.get(2..)?)?;
    // 结束特征通过对象编号回指开头。新类占用的编号紧邻其首个对象之前，
    // 后续若再次引用该类，不能只靠第一对标记判断整个流。
    let object = tag(rest)?;
    let class = (object.checked_sub(1)? | 0x8000).to_le_bytes();
    let suffix: Vec<_> = "___EndTag___".encode_utf16().flat_map(u16::to_le_bytes).collect();
    Some(
        (0x8001..0xffff).contains(&tag(next)?)
            && tag(&next[2..])? == node
            && end.strip_prefix(name)? == suffix
            && length(&open[8..])?.checked_add(1)? == length(&close[8..])?
            && length(&open[143..])? == 0
            && length(&close[143..])? == 1
            && (2..0x7fff).contains(&object)
            && rest.get(2..10)? == [0; 8]
            && !rest.windows(2).any(|w| w == class),
    )
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取无子项的 MFC 文件夹特征，限定为带短 Unicode 名称、空附加字符串的布局。
//Params: [IN] data 从 moNodeName 短类引用开始的记录
//Result: 返回名称字节、特征字段和下一条记录，截断或结构不符返回 None。
fn folder_record(data: &[u8]) -> Option<(&[u8], &[u8], &[u8])> {
    let string = data.get(2..)?.strip_prefix(&[0xff, 0xfe, 0xff])?;
    let count = *string.first()?;
    if count == 0 || count == 255 {
        return None;
    }
    let (name, fields) = string[1..].split_at_checked(2 * usize::from(count))?;
    // named 头 16 字节、空串 4 字节，随后为 block 输入头、固定字段和尾记录。
    let (record, rest) = fields.split_at_checked(151)?;
    (record[16..20] == [0xff, 0xfe, 0xff, 0]
        && record[20..28] == [0; 8]
        && record[75..84] == [0xff, 0xfe, 0xff, 0, 0, 0xff, 0xff, 0, 0]
        && record[133..135] == [2, 0])
        .then_some((name, record, rest))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取英制螺钉配置名称中的每英寸牙数，转换为以米计的螺距。
//Params: [IN] bytes 配置记录
//        [IN] index 配置序号，用于排除同一流中引用的其他规格
//Result: 找不到匹配的编号螺纹规格时返回 None。
pub(super) fn thread_pitch(bytes: &[u8], index: usize) -> Option<f32> {
    for (pos, header) in bytes.windows(6).enumerate() {
        if !header.starts_with(&[255, 254, 255]) || header[4..] != [b'#', 0] {
            continue;
        }
        let end = pos + 4 + usize::from(header[3]) * 2;
        if bytes.get(end..).and_then(length) != Some(index) || end <= pos + 6 {
            continue;
        }
        let units: Vec<_> = bytes[pos + 6..end]
            .chunks_exact(2)
            .map(|p| u16::from_le_bytes([p[0], p[1]]))
            .collect();
        let name = String::from_utf16(&units).ok()?;
        let (number, tpi) = name.split_whitespace().next()?.split_once('-')?;
        number.parse::<u16>().ok()?;
        let teeth = tpi.parse::<u16>().ok()?;
        if teeth > 0 {
            return Some(0.0254 / f32::from(teeth));
        }
    }
    None
}

//////////////////////////////////////////////////////////////////////////
//Desc:  确认原生块的实际压缩长度，保留显示列表供面外观关联。
//Params: [IN] bytes 原文件字节
//Result: 供解码器校验的文件视图、解压后的显示列表和单配置零件的当前显示状态。
//Note:  部分版本将预留空间计入压缩长度。只修正完整 DEFLATE 流后的纯零尾部，
//       保留块结束位置作为后续缓存单元的锚点，原始 CRC 和解压长度仍由 cadmpeg 校验。
pub(super) fn prepare(bytes: &[u8]) -> (Cow<'_, [u8]>, Display) {
    prepare_sections(bytes, None)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解码并校验原生容器中的半字节交换成员名，支持合法 UTF-8 非 ASCII 名称。
//Params: [IN] raw 半字节交换后的原始成员名字节
//Result: 返回解码后的 UTF-8 字节及是否含非 ASCII 字节，含控制字符或非法 UTF-8 时返回 None。
fn valid_member_name(raw: &[u8]) -> Option<(Vec<u8>, bool)> {
    if raw.is_empty() {
        return None;
    }
    let decoded: Vec<u8> = raw.iter().map(|b| b.rotate_left(4)).collect();
    if std::str::from_utf8(&decoded).is_err() {
        return None;
    }
    if !decoded.iter().all(|&b| b >= 0x80 || (32..127).contains(&b)) {
        return None;
    }
    let has_non_ascii = decoded.iter().any(|&b| b >= 0x80);
    Some((decoded, has_non_ascii))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  保持字节长度不变，将成员名中超过 ASCII 范围的字节原地替换为下划线，
//       使 cadmpeg 0.7.10 的 ASCII 成员名校验能正常通过。
fn sanitize_non_ascii_name(raw: &mut [u8]) {
    let replacement = b'_'.rotate_left(4);
    for b in raw {
        if b.rotate_left(4) >= 0x80 {
            *b = replacement;
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  校验并展开原生显示记录，装配体还需要读取独立存储的面网格。
//Params: [IN] bytes 原文件字节
//        [OUT] faces 装配体面网格目录及数据流，独立零件不读取
//Result: 校正后的文件视图和显示列表
pub(super) fn prepare_sections<'a>(
    bytes: &'a [u8],
    mut faces: Option<&mut HashMap<String, Vec<u8>>>,
) -> (Cow<'a, [u8]>, Display) {
    let mut remaining = MAX_PAYLOAD;
    let mut input = Cow::Borrowed(bytes);
    let mut display = Display::default();
    let mut states = HashMap::new();
    let mut configs = Vec::new();
    let mut images = HashMap::new();
    let mut corrected = HashMap::new();
    let mut renamed = HashMap::new();
    let mut cursor = 8;
    while let Some(rest) = bytes.get(cursor..) {
        let Some(offset) = rest.windows(BLOCK.len()).position(|w| w == BLOCK) else {
            break;
        };
        let at = cursor + offset;
        cursor = at + BLOCK.len();
        let Some(header) = bytes.get(at..at + 26) else {
            break;
        };
        // 中央目录复写了本地块头。仅同步指向同一偏移、原始头完全相同的记录，
        // 目录和本地记录原有的不一致仍交由解析器拒绝。
        if let Some(local) = bytes
            .get(at + 36..)
            .and_then(length)
            .and_then(|n| n.checked_add(12))
            && bytes.get(local..local + 26) == Some(header)
        {
            let mut matched = false;
            if let Some(&(used, moved)) = corrected.get(&local) {
                input.to_mut()[at + 14..at + 18].copy_from_slice(&u32::to_le_bytes(used));
                input.to_mut()[at + 36..at + 40].copy_from_slice(&u32::to_le_bytes(moved));
                matched = true;
            }
            if let Some(&name_len) = renamed.get(&local)
                && bytes.get(at + 40..at + 40 + name_len)
                    == bytes.get(local + 26..local + 26 + name_len)
            {
                sanitize_non_ascii_name(&mut input.to_mut()[at + 40..at + 40 + name_len]);
                matched = true;
            }
            if matched {
                continue;
            }
        }
        let compressed = length(&header[14..]).unwrap();
        let size = length(&header[18..]).unwrap();
        let prefix = length(&header[22..]).unwrap();
        let tail = &bytes[at + 26..];
        // 缓存单元也使用块标记；若其成员名含合法 UTF-8 非 ASCII 字节则保持等长转写。
        if size > 0
            && size <= MAX_PAYLOAD
            && compressed == size / 2
            && length(&header[10..]) == Some(size * 2)
        {
            if let Some(name_len) = tag(&header[22..]).map(usize::from)
                && tag(&header[24..]) == Some(0)
                && let Some(cell_name) = tail.get(..name_len)
                && valid_member_name(cell_name).is_some_and(|(_, non_ascii)| non_ascii)
            {
                sanitize_non_ascii_name(&mut input.to_mut()[at + 26..at + 26 + name_len]);
            }
            continue;
        }
        let Some(name) = tail.get(..prefix) else {
            continue;
        };
        let Some(raw) = tail[prefix..].get(..compressed) else {
            continue;
        };
        // 目录和缓存单元也使用块标记，只有带有效流名的本地成员才可能需要调整。
        let Some((path, has_non_ascii)) = valid_member_name(name) else {
            continue;
        };
        if size == 0 || size > MAX_PAYLOAD {
            continue;
        }
        let config = path
            .strip_prefix(b"Contents/Config-")
            .and_then(|v| std::str::from_utf8(v).ok()?.parse::<usize>().ok());
        let cache = faces.is_some() && path.starts_with(b"FaceTessellations/") && size <= remaining;
        let image = image_member(&path) && size <= remaining;
        if !has_non_ascii
            && !image
            && !cache
            && path != DISPLAY
            && path != STATES
            && config.is_none()
            && raw.last() != Some(&0)
        {
            continue;
        }
        let mut decoded = vec![0; size];
        let (status, used, written) = decompress(
            &mut Box::<DecompressorOxide>::default(),
            raw,
            &mut decoded,
            0,
            inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF,
        );
        if status != TINFLStatus::Done || written != size || raw[used..].iter().any(|&b| b != 0) {
            continue;
        }
        let moved = if used != compressed {
            let moved = at + compressed - used;
            let view = input.to_mut();
            view[at..at + 26 + prefix + compressed].rotate_right(compressed - used);
            view[moved + 14..moved + 18].copy_from_slice(&(used as u32).to_le_bytes());
            if at >= 12 {
                corrected.insert(at, (used as u32, (moved - 12) as u32));
            }
            moved
        } else {
            at
        };
        if has_non_ascii && length(&header[10..]) == Some(crc32(&decoded) as usize) {
            sanitize_non_ascii_name(&mut input.to_mut()[moved + 26..moved + 26 + prefix]);
            renamed.insert(at, prefix);
        }
        if cache && let Some(store) = &mut faces && length(&header[10..]) == Some(crc32(&decoded) as usize) {
            remaining -= size;
            store.insert(String::from_utf8(path).unwrap(), decoded);
        } else if image && length(&header[10..]) == Some(crc32(&decoded) as usize) {
            remaining -= size;
            images.insert(String::from_utf8(path).unwrap(), decoded);
        } else if path == DISPLAY && length(&header[10..]) == Some(crc32(&decoded) as usize) {
            // 纯草图不经过三角面解码，必须在此校验，避免将损坏的显示列表当作空文档。
            display.data = decoded;
        } else if let Some(id) = config {
            configs.push((id, thread_pitch(&decoded, id)));
        } else if path == STATES {
            read_states(&decoded, &mut states, &mut display);
        }
        cursor = at + 26 + prefix + compressed;
    }
    display.read_images(&mut images);
    if let [(config, pitch)] = configs.as_slice() {
        display.state = states.get(config).copied();
        display.pitch = *pitch;
    } else if states.len() == 1 {
        display.state = states.values().next().copied();
    }
    (input, display)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取配置编号与显示状态的对应关系。
//Params: [IN] decoded 已解压的外观状态记录，[IN/OUT] states 配置到状态的映射
//        [IN/OUT] display 保存装配实例选择的子文档状态
pub(super) fn read_states(decoded: &[u8], states: &mut HashMap<usize, usize>, display: &mut Display) {
    const KEY: &[u8] = b"visStateKeyData_c";
    if let Some(k) = decoded.windows(KEY.len()).position(|w| w == KEY)
        && let Some(fields) = decoded.get(k + KEY.len() + 8..)
        && let Some(count) = length(fields)
        && count <= (fields.len() - 4) / 12
    {
        for row in fields[4..].chunks_exact(12).take(count) {
            states.insert(length(row).unwrap(), length(&row[4..]).unwrap());
        }
    }
    // 装配自身和子文档分别编号。属性首次出现时带类名，后续实例复用类号。
    const ATTRIBUTE: &[u8] = b"visStateDisplayStateAttribute_c";
    if !decoded.windows(ATTRIBUTE.len()).any(|w| w == ATTRIBUTE) {
        return;
    }
    let mut instance = None;
    for (at, name, tail) in super::sldasm::strings(decoded) {
        if name.is_empty() || at < 11 {
            continue;
        }
        if decoded[at - 11..at - 7] == [255; 4] && tail.starts_with(&[0, 0, 255, 255, 255, 255]) {
            instance = Some(name);
        } else if matches!(length(&decoded[at - 4..]), Some(1 | 3))
            && (decoded[..at - 4].ends_with(ATTRIBUTE) || matches!(tag(&decoded[at - 6..]), Some(0x8001..=0xfffe)))
            && let Some(id) = length(tail).filter(|&id| id > 0 && id < u32::MAX as usize)
            && let Some(key) = instance.take()
        {
            // 不同子装配可能有同名实例。选择不一致时不能跨组件借用状态。
            let choice = Some((name, id));
            let entry = display.component_states.entry(key).or_insert_with(|| choice.clone());
            if *entry != choice {
                *entry = None;
            }
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取 MFC 存档中的短对象编号或类标记。
//Params: [IN] bytes 对象记录起始处
//Result: 返回小端编号，数据不足时返回 None。
fn tag(bytes: &[u8]) -> Option<u16> {
    Some(u16::from_le_bytes(bytes.get(..2)?.try_into().ok()?))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  面外观引用的本地图片名和自动投影的米制基准。
#[derive(Clone, PartialEq)]
pub(super) struct ImageMapping {
    pub name: String,
    origin: [f32; 3],
    size: f32,
}

impl ImageMapping {
    //////////////////////////////////////////////////////////////////////////
    //Desc:  根据新追加面的文档坐标生成无 UV 自动投影，并记录使用该图片的三角形。
    //Params: [IN] self 外观中的贴图路径、中心和米制尺寸
    //        [IN] display 已校验图片的文档
    //        [IN/OUT] mesh 毫米制显示网格
    //        [IN] first 当前面起始三角形
    //        [IN] base 当前面首顶点
    pub(super) fn append(&self, display: &Display, mesh: &mut crate::PartMesh, first: u32, base: u32) {
        let Some(bytes) = display.images.get(&self.name) else { return };
        let points = &mesh.positions[base as usize * 3..];
        let Some(start) = points.first_chunk::<3>() else { return };
        // 自动投影没有逐点 UV。对照 eDrawings 的纹理条纹，侧面按 XY 斜向展开，
        // 平行 XZ 的端面改用 XZ，避免整面塌成一条纹理线。
        let end = points.chunks_exact(3).all(|p| p[1] == start[1]);
        let mut uv = Vec::with_capacity(points.len() / 3 * 2);
        for p in points.chunks_exact(3) {
            let [x, y, z] = std::array::from_fn(|i| (p[i] * 0.001 - self.origin[i]) / self.size);
            let pair = if end { [z, x] } else { [x - y, x + y] };
            if !pair.iter().all(|v| v.is_finite()) {
                return;
            }
            uv.extend(pair.map(|v| 0.5 + v));
        }
        let id = mesh.images.iter().position(|image| image.name == self.name).unwrap_or_else(|| {
            mesh.images.push(crate::PartImage {
                name: self.name.clone(), bytes: bytes.clone(), screen_rect: Vec::new(), ranges: Vec::new(), uv: Vec::new(),
            });
            mesh.images.len() - 1
        });
        let image = &mut mesh.images[id];
        image.ranges.extend([first, (mesh.indices.len() / 3) as u32, base, (image.uv.len() / 2) as u32]);
        image.uv.extend(uv);
    }
}

#[derive(Clone)]
pub(super) struct Visual {
    image: Option<ImageMapping>,
    pub(super) color: Color,
    pub(super) thread: bool,
    texture: bool,
    thread_scale: Option<f64>,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  局部纹理拆分后的覆盖与未覆盖子网格，坐标已换算为毫米。
pub(super) struct SplitTextureMesh {
    pub(super) positions: Vec<f32>,
    pub(super) normals: Vec<f32>,
    pub(super) textured_indices: Vec<u32>,
    pub(super) plain_indices: Vec<u32>,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  整面装饰螺纹或按纹理区域拆分的面。普通纹理使用面色，螺纹使用轴向圈数。
pub(super) enum FaceTexture {
    Full(Vec<f32>),
    Image(ImageMapping),
    Split(SplitTextureMesh, SurfaceTexture),
}

pub(super) enum SurfaceTexture {
    Color(Color),
    Thread(Vec<f32>),
}

//////////////////////////////////////////////////////////////////////////
//Desc:  独立面缓存装配体中占位面的外观、实体继承色与显隐标记。
#[derive(Clone)]
pub(super) struct StubFace {
    pub(super) visual: Option<Visual>,
    pub(super) body_color: Option<Color>,
    pub(super) hidden: bool,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  提取首个面类之前声明的文档外观，作为未指定颜色时的默认值。
//Params: [IN] bytes 文档显示列表
//Result: 解析出的默认颜色，未声明外观时为空
pub(super) fn document_color(bytes: &[u8]) -> Option<Color> {
    let marker = bytes.windows(FACE.len()).position(|w| w == FACE)?;
    let at = bytes[..marker].windows(VISUAL.len()).position(|w| w == VISUAL)?;
    Some(visual(&bytes[at + VISUAL.len()..])?.color)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取组件显示记录末尾的默认状态外观，保留逐面显式材质的优先级。
//Params: [IN] data 当前组件的外观数据，不含相邻实例
//        [IN] state 选中的显示状态，未知时双状态必须一致
//Result: 当前组件的默认颜色，缺少可确定的外观时为空
pub(super) fn component_color(data: &[u8], state: Option<usize>) -> Option<Color> {
    data.windows(8).enumerate().rev().find_map(|(i, fields)| {
        // 渲染外观末尾可能在 -1 和第二个状态号之间保留零字段。
        // 从双状态表头读取两个内联外观，不能仅按紧邻状态号的尾标推断颜色。
        if first_state_id(fields).is_some()
            && matches!(tag(&data[i + 8..]), Some(0x8001..=0xfffe))
            && visual(&data[i + 10..]).is_some()
        {
            let mut next = 1;
            if let Appearance::Explicit(v) = state_appearance(&data[i..], state, &mut next, &mut HashMap::new()) {
                return Some(v.color);
            }
        }
        // -1 后紧跟 2 也可能只是第二项的开头。逆向读取时必须继续找到双状态表头。
        if fields != [1, 0, 0, 0, 255, 255, 255, 255] {
            return None;
        }
        let tail = &data[i + 8..];
        if !matches!(tag(tail), Some(0x8001..=0xfffe)) {
            return None;
        }
        Some(visual(&tail[2..])?.color)
    })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从贴图路径后配套的渲染外观读取自动投影，限定在已核对的正交 XY 基底。
//Params: [IN] data 材质标量之后的纹理变换和渲染记录
//Result: 外观引用、投影中心及周期，缺少图片名或不支持的映射返回 None。
fn image_mapping(data: &[u8]) -> Option<ImageMapping> {
    if length(data)? != 1 {
        return None;
    }
    for offset in [104, 108] {
        let Some((name, used)) = data.get(offset..).and_then(read_utf16) else { continue };
        if name.is_empty() {
            continue;
        }
        // 带路径的两种布局在路径后保留 42 或 46 字节，之后才是渲染名称的属性头。
        let tail = [42, 46].into_iter().find_map(|extra| {
            let header = data.get(offset + used + extra..)?;
            header.strip_prefix(&[255, 254, 255, 0, 1, 0, 0, 0, 1, 0, 0, 0])?.get(8..)
        })?;
        let (_, used) = read_utf16(tail)?;
        let params = tail.get(used + 5..)?;
        let mut values = params.get(..48)?.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap()));
        if !values.by_ref().take(6).eq([1., 0., 0., 0., 1., 0.]) || length(&params[40..])? != 4 {
            return None;
        }
        let origin = [values.next()?, values.next()?, values.next()?];
        let size = values.nth(2)?;
        if origin.iter().all(|v| v.is_finite()) && size.is_finite() && size > 0. {
            return Some(ImageMapping { name, origin, size });
        }
    }
    None
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取显示外观的 COLORREF、纹理类型、螺纹缩放和同一条记录中的透明度。
//Params: [IN] bytes 从颜色字段开始的外观记录
//Result: 返回 sRGB、不透明度与螺纹螺距，字符串或属性不完整时返回 None。
pub(super) fn visual(bytes: &[u8]) -> Option<Visual> {
    let &[r, g, b, 0] = bytes.first_chunk::<4>()? else {
        return None;
    };
    // 两个连续的 MFC 字符串依次是纹理名和材质名，纹理名并不总是空串。
    let mut fields = bytes.get(12..)?;
    let texture = fields.starts_with(b"\xff\xfe\xff\x07t\0e\0x\0t\0u\0r\0e\0");
    let thread = fields.starts_with(b"\xff\xfe\xff\x06T\0h\0r\0e\0a\0d\0");
    for _ in 0..2 {
        fields = fields.strip_prefix(&[255, 254, 255])?;
        let count = *fields.first()?;
        if count == 255 {
            return None;
        }
        fields = fields.get(1 + usize::from(count) * 2..)?;
    }
    let transparency = f64::from_le_bytes(fields.get(32..40)?.try_into().ok()?);
    if !(0.0..=1.0).contains(&transparency) {
        return None;
    }
    // Thread 保存的是纹理缩放，旧版自动投影与显式 UV 使用不同的基准周期。
    let thread_scale = if thread && fields.get(48..52) == Some(&[1, 0, 0, 0]) {
        fields
            .get(52..60)
            .map(|b| f64::from_le_bytes(b.try_into().unwrap()))
            .filter(|&s| s.is_finite() && s > 1e-4 && s < 1e4)
    } else {
        None
    };
    // eDrawings 对透明表面使用基础材质色。只有不透明时，渲染外观才覆盖 COLORREF。
    // 先判断文件中的透明度，避免量化到八位不透明度后再决定颜色来源。
    let [r, g, b] = if transparency == 0. {
        fields.get(48..).and_then(render_color).unwrap_or([r, g, b])
    } else {
        [r, g, b]
    };
    let image = if texture && transparency == 0. { fields.get(48..).and_then(image_mapping) } else { None };
    Some(Visual {
        image,
        thread,
        texture,
        thread_scale,
        color: Color::from_rgba8(r, g, b, ((1.0 - transparency) * 255.0).round() as u8),
    })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取渲染外观中指定的颜色，避免将钢材等基础材质色当成最终显示色。
//Params: [IN] data 六个材质标量之后的外观数据
//Result: 返回渲染外观的 sRGB，未指定或格式不完整时返回 None。
fn render_color(data: &[u8]) -> Option<[u8; 3]> {
    let mut offsets = Vec::new();
    match length(data)? {
        0 => offsets.push(44),
        1 => {
            offsets.extend([174usize, 178]);
            // 带非空 .p2m 材质路径时，外观头与名称紧随该 UTF-16LE 路径后偏移 46 + 20 字节处。
            for base in [104usize, 108] {
                if let Some((_, used)) = data.get(base..).and_then(read_utf16)
                    && let Some(off) = base.checked_add(used).and_then(|n| n.checked_add(66))
                    && !offsets.contains(&off)
                {
                    offsets.push(off);
                }
            }
        }
        _ => return None,
    }
    for offset in offsets {
        if !data
            .get(offset.checked_sub(20)?..)?
            .starts_with(&[255, 254, 255, 0, 1, 0, 0, 0, 1, 0, 0, 0])
        {
            continue;
        }
        let Some(name) = data.get(offset..)?.strip_prefix(&[255, 254, 255]) else {
            continue;
        };
        let count = usize::from(*name.first()?);
        if count == 0 || count == 255 {
            continue;
        }
        // 已核对的渲染外观使用标记 2 至 6，名称后的 COLORREF 均优先于基础材质。
        if let [2..=6, r, g, b, 0, ..] = name.get(1 + count * 2..)? {
            return Some([*r, *g, *b]);
        }
    }
    None
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用解码器已验证的六个通道确定显示面的元数据边界。
//Params: [IN] bytes 从当前面描述表开始的显示列表
//        [IN] mesh 对应的原生三角带网格
//Result: 表尾相对偏移，通道不一致时拒绝关联。
fn table_size(bytes: &[u8], mesh: &Tessellation) -> Option<usize> {
    if mesh.channels().len() != 6 {
        return None;
    }
    let mut tail = bytes;
    for channel in mesh.channels() {
        let data = channel.data();
        if length(tail)? != channel.item_size() as usize
            || length(tail.get(12..)?)?.checked_mul(channel.item_size() as usize)? != data.len()
        {
            return None;
        }
        tail = tail.get(16..)?.strip_prefix(data)?;
    }
    Some(bytes.len() - tail.len())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  区分未指定外观与无法识别的记录，只有前者可以继承上级颜色。
enum Appearance {
    Inherit,
    Explicit(Visual),
    Unknown,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解码存档中的对象引用，超过短编号范围时标记后另存四字节编号。
//Params: [IN] bytes 从引用标记开始的记录
//Result: 对象号和引用占用的字节数，内联对象或截断记录返回 None。
pub(super) fn object_reference(bytes: &[u8]) -> Option<(usize, usize)> {
    match tag(bytes)? {
        id @ 0..=0x7ffe => Some((usize::from(id), 2)),
        0x7fff => Some((length(&bytes[2..])?, 6)),
        _ => None,
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取新建或复用的外观对象，类和对象共用存档序号。
//Params: [IN] bytes 从外观标记开始的记录
//        [IN/OUT] next 下一个新对象的序号
//        [IN/OUT] objects 已定义的外观
//Result: 当前记录指定的颜色或继承方式。
fn appearance(bytes: &[u8], next: &mut usize, objects: &mut HashMap<usize, Visual>) -> Appearance {
    match tag(bytes) {
        Some(0) => Appearance::Inherit,
        Some(0x8001..=0xfffe) => {
            let id = *next;
            *next += 1;
            if let Some(c) = visual(&bytes[2..]) {
                objects.insert(id, c.clone());
                Appearance::Explicit(c)
            } else {
                Appearance::Unknown
            }
        }
        Some(_) => object_reference(bytes)
            .and_then(|(id, _)| objects.get(&id))
            .cloned()
            .map_or(Appearance::Unknown, Appearance::Explicit),
        None => Appearance::Unknown,
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取双状态外观的第一个显示状态编号。
//Params: [IN] fields 从状态数量开始的属性数据
//Result: 正整数状态编号，单状态、无效编号和截断记录返回 None。
//Note:  同一文档中的各配置分别占用编号，不一定从 1 开始。
fn first_state_id(fields: &[u8]) -> Option<usize> {
    if length(fields)? != 2 {
        return None;
    }
    length(fields.get(4..)?).filter(|&id| id > 0 && id < (u32::MAX - 1) as usize)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解析显示面附带的单一外观或两个显示状态分别指定的外观。
//Params: [IN] meta 当前面的附加通道与属性数据
//        [IN] state 单配置文件选中的显示状态
//        [IN/OUT] next 下一个存档对象序号
//        [IN/OUT] objects 已定义的外观
//Result: 所选状态下的面外观，无法确定时保留解码器绑定。
fn face_appearance(
    meta: &[u8],
    state: Option<usize>,
    next: &mut usize,
    objects: &mut HashMap<usize, Visual>,
) -> Appearance {
    // 前面的附加通道、UV 数据以及局部装饰螺纹拆分网格均可能包含 [2,0,0,0,1,0,0,0] 等整数序列，
    // 必须跳过 UV 与拆分网格后再定位外观数量与状态标记。
    const SINGLE: [u8; 8] = [1, 0, 0, 0, 255, 255, 255, 255];
    let start = face_appearance_start(meta);
    let Some(fields) = meta.get(start..) else {
        return Appearance::Unknown;
    };
    for (i, header) in fields.windows(8).enumerate() {
        if header == SINGLE {
            return state_appearance(&fields[i..], state, next, objects);
        }
        // 附加通道也有以 2 开头的字段，只有两条状态均可定位时才消费这张表。
        if first_state_id(header).is_some() && second_state(&fields[i..], *next, objects).is_some() {
            return state_appearance(&fields[i..], state, next, objects);
        }
    }
    Appearance::Unknown
}

//////////////////////////////////////////////////////////////////////////
//Desc:  根据首个状态的外观布局查找连续编号的第二个状态。
//Params: [IN] fields 双状态表头和随后的外观记录
//        [IN] next 首状态内联外观即将占用的编号
//        [IN] objects 当前已登记的外观，用于区分复用编号和材质内部字段
//Result: 首状态编号和第二状态的对象标记，边界未确认时返回 None。
fn second_state<'a>(fields: &'a [u8], next: usize, objects: &HashMap<usize, Visual>) -> Option<(usize, &'a [u8])> {
    let id = first_state_id(fields)?;
    let marker = (id as u32 + 1).to_le_bytes();
    let first = fields.get(8..)?;
    // 两个状态共用对象表，未选中的内联定义也要占用序号。
    let second = if tag(first).is_some_and(|v| v >= 0x8000) {
        // 部分内联渲染外观以零结束，第二状态仍用相同的外观类标记。
        // 第二状态可继承或复用，故还需识别带两个零字段的完整渲染尾标。
        // 还原边界时首状态尚未入表，第二状态可以直接引用它即将占用的对象号。
        first.windows(8).enumerate().find_map(|(i, w)| {
            if w[4..] != marker {
                return None;
            }
            let tail = &first[i + 8..];
            if w[..4] == [255; 4] {
                return Some(tail);
            }
            if w[..4] != [0; 4] {
                return None;
            }
            let id = tag(tail)?;
            if Some(id) == tag(first) && visual(&tail[2..]).is_some() {
                return Some(tail);
            }
            // 旧记录在末尾保留空字符串，后续版本在同一位置另写 -1。
            let end = first[..i].ends_with(&[255, 255, 255, 255, 0, 0, 0, 0])
                || first[..i].ends_with(&[1, 0, 0, 0, 255, 254, 255, 0, 0, 0, 0, 0]);
            let known = object_reference(tail)
                .is_some_and(|(n, _)| n == 0 || n == next || objects.contains_key(&n));
            (end && known).then_some(tail)
        })
    } else {
        first[object_reference(first)?.1..].strip_prefix(&marker)
    };
    Some((id, second?))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取面或组件的单状态、双状态外观，并登记两个状态新建的对象。
//Params: [IN] fields 从状态数量和首个状态编号开始的记录
//        [IN] state 选中的显示状态，未知时只采用一致的外观
//        [IN/OUT] next 下一个存档对象序号
//        [IN/OUT] objects 已定义的外观
//Result: 状态对应的外观，记录缺失或状态有歧义时为 Unknown。
fn state_appearance(
    fields: &[u8], state: Option<usize>, next: &mut usize, objects: &mut HashMap<usize, Visual>,
) -> Appearance {
    let Some(first) = fields.get(8..) else { return Appearance::Unknown };
    if fields.starts_with(&[1, 0, 0, 0, 255, 255, 255, 255]) {
        return appearance(first, next, objects);
    }
    let Some((id, second)) = second_state(fields, *next, objects) else {
        return Appearance::Unknown;
    };
    let a = appearance(first, next, objects);
    let b = appearance(second, next, objects);
    match state {
        Some(active) if active == id + 1 => b,
        Some(active) if active == id => a,
        // 多配置文档无法单凭 VisualStates 确定状态时，若两个状态完全一致则结果无歧义。
        _ => match (a, b) {
            (Appearance::Inherit, Appearance::Inherit) => Appearance::Inherit,
            (Appearance::Explicit(va), Appearance::Explicit(vb))
                if va.color == vb.color
                    && va.image == vb.image
                    && va.texture == vb.texture
                    && va.thread == vb.thread
                    && va.thread_scale == vb.thread_scale =>
            {
                Appearance::Explicit(va)
            }
            _ => Appearance::Unknown,
        },
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  计算面外观与实体属性的搜索起点，避免把通道数据当成对象标记。
//Params: [IN] meta 轮廓表后的面元数据
//Result: 跳过已识别的通道与局部装饰螺纹网格后的字节偏移。
fn face_appearance_start(meta: &[u8]) -> usize {
    let mut start = 192usize;
    if let Some(channel) = meta.get(132..)
        && channel.starts_with(&[8, 0, 0, 0, 100, 0, 0, 0, 2, 0, 0, 0])
        && let Some(count) = length(channel.get(12..).unwrap_or_default())
        && let Some(uv_end) = count.checked_mul(8).and_then(|n| 148usize.checked_add(n))
        && uv_end <= meta.len()
    {
        let extra = if count > 0 {
            split_thread_mesh_len(&meta[uv_end..], count).unwrap_or(0)
        } else {
            0
        };
        start = start.max(uv_end.saturating_add(extra));
        // 两个空三维通道后可另存两组浮点参数。参数中的任意两个字节都可能
        // 与实体属性类号相同，错认一次就会使后续组件的外观引用全部移位。
        if extra == 0 && meta.get(uv_end..).is_some_and(|rest| {
            rest.chunks_exact(4).take(10).filter_map(length)
                .eq([1, 12, 100, 2, 0, 12, 100, 2, 0, 1])
        }) {
            let mut offset = uv_end + 40;
            for _ in 0..2 {
                let channel = &meta[offset..];
                if !channel.starts_with(&[4, 0, 0, 0, 100, 0, 0, 0, 2, 0, 0, 0]) {
                    break;
                }
                let Some(size) = channel.get(12..).and_then(length)
                    .and_then(|n| n.checked_mul(4)?.checked_add(16))
                    .filter(|&size| size <= channel.len()) else { break };
                offset += size;
                start = start.max(offset);
            }
        }
    }
    start
}

//////////////////////////////////////////////////////////////////////////
//Desc:  校验局部装饰螺纹拆分网格头并返回其完整字节长度，避免外层扫描误入网格载荷。
fn split_thread_mesh_len(data: &[u8], uv_count: usize) -> Option<usize> {
    if uv_count == 0
        || u32_at(data, 0) != Some(1)
        || data.get(4..36)
            != Some(
                &[
                    12, 0, 0, 0, 100, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 12, 0, 0, 0, 100, 0, 0, 0,
                    2, 0, 0, 0, 0, 0, 0, 0,
                ][..],
            )
        || u32_at(data, 36) != Some(0)
        || u32_at(data, 40) != Some(1)
    {
        return None;
    }
    let group_count = u32_at(data, 48)? as usize;
    if !(1..=8).contains(&group_count) {
        return None;
    }
    let mut pos = 52usize;
    if u32_at(data, pos) != Some(4)
        || u32_at(data, pos + 4) != Some(100)
        || u32_at(data, pos + 8) != Some(2)
        || u32_at(data, pos + 12) != Some(group_count as u32)
    {
        return None;
    }
    pos += 16;
    let mut strip_sum = 0usize;
    for _ in 0..group_count {
        strip_sum = strip_sum.checked_add(u32_at(data, pos)? as usize)?;
        pos += 4;
    }
    if u32_at(data, pos) != Some(4)
        || u32_at(data, pos + 4) != Some(100)
        || u32_at(data, pos + 8) != Some(1)
        || u32_at(data, pos + 12) != Some(group_count as u32)
    {
        return None;
    }
    pos = pos.checked_add(16)?.checked_add(group_count.checked_mul(4)?)?;
    let total_strips = u32_at(data, pos)? as usize;
    pos += 4;
    if total_strips != strip_sum {
        return None;
    }
    if u32_at(data, pos) != Some(4)
        || u32_at(data, pos + 4) != Some(8)
        || u32_at(data, pos + 8) != Some(2)
        || u32_at(data, pos + 12) != Some(total_strips as u32)
    {
        return None;
    }
    pos = pos.checked_add(16)?.checked_add(total_strips.checked_mul(4)?)?;
    if u32_at(data, pos) != Some(12)
        || u32_at(data, pos + 4) != Some(100)
        || u32_at(data, pos + 8) != Some(2)
        || u32_at(data, pos + 12) != Some(uv_count as u32)
    {
        return None;
    }
    pos = pos.checked_add(16)?.checked_add(uv_count.checked_mul(12)?)?;
    if u32_at(data, pos) != Some(12)
        || u32_at(data, pos + 4) != Some(100)
        || u32_at(data, pos + 8) != Some(2)
        || u32_at(data, pos + 12) != Some(uv_count as u32)
    {
        return None;
    }
    let end = pos.checked_add(16)?.checked_add(uv_count.checked_mul(12)?)?;
    (end <= data.len()).then_some(end)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按原始面序号与六个通道的数据核对显示网格在文件中的位置。
//Params: [IN] bytes 显示列表
//        [IN] marker 第一个面类声明的起点
//        [IN] meshes 解码后按标识排序的网格
//Result: 依次返回面表的起止位置和网格，无法一一对应时返回空列表
pub(super) fn face_spans<'a>(
    bytes: &[u8], marker: usize, meshes: &'a [Tessellation],
) -> Vec<(usize, usize, &'a Tessellation)> {
    let mut ordered: Vec<_> = meshes
        .iter()
        .filter_map(|mesh| {
            let id = mesh
                .id
                .as_str()
                .strip_prefix("sldprt:displaylist:record#")?;
            Some((id.rsplit_once(':')?.1.parse::<usize>().ok()?, mesh))
        })
        .collect();
    ordered.sort_unstable_by_key(|&(index, _)| index);
    let mut cursor = marker + FACE.len();
    let mut spans = Vec::new();
    for (index, mesh) in ordered {
        if index != spans.len() {
            return Vec::new();
        }
        // 辅助通道、空表和三角面使用相同的开头。只有六个通道与解码结果
        // 完整匹配才占用面序号，否则继续查找该面的实际位置。
        let Some((start, size)) = bytes[cursor..].windows(12).enumerate()
            .filter(|(_, w)| *w == [4, 0, 0, 0, 8, 0, 0, 0, 2, 0, 0, 0])
            .find_map(|(offset, _)| {
                let start = cursor + offset;
                Some((start, table_size(&bytes[start..], mesh)?))
            })
        else {
            return Vec::new();
        };
        cursor = start + size;
        spans.push((start, cursor, mesh));
    }
    spans
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取小端 u32，数据不足时返回 None。
fn u32_at(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解析 UV 通道之后按纹理有无分组的三角带，保留分界处的附加顶点。
//Params: [IN] data 紧接在 UV 通道之后的字节
//        [IN] uv_count UV 顶点数，与拆分网格顶点/法线数一致
//Result: 结构完整且包含有效三角形时返回拆分网格，否则返回 None。
fn parse_split_texture_mesh(data: &[u8], uv_count: usize) -> Option<SplitTextureMesh> {
    if uv_count == 0 {
        return None;
    }
    if u32_at(data, 0) != Some(1)
        || data.get(4..36)
            != Some(
                &[
                    12, 0, 0, 0, 100, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 12, 0, 0, 0, 100, 0, 0, 0,
                    2, 0, 0, 0, 0, 0, 0, 0,
                ][..],
            )
        || u32_at(data, 36) != Some(0)
        || u32_at(data, 40) != Some(1)
    {
        return None;
    }
    let group_count = u32_at(data, 48)? as usize;
    if !(1..=8).contains(&group_count) {
        return None;
    }
    let mut pos = 52;
    if u32_at(data, pos) != Some(4)
        || u32_at(data, pos + 4) != Some(100)
        || u32_at(data, pos + 8) != Some(2)
        || u32_at(data, pos + 12) != Some(group_count as u32)
    {
        return None;
    }
    pos += 16;
    let mut group_strips = Vec::with_capacity(group_count);
    for _ in 0..group_count {
        group_strips.push(u32_at(data, pos)? as usize);
        pos += 4;
    }
    if u32_at(data, pos) != Some(4)
        || u32_at(data, pos + 4) != Some(100)
        || u32_at(data, pos + 8) != Some(1)
        || u32_at(data, pos + 12) != Some(group_count as u32)
    {
        return None;
    }
    pos += 16;
    let mut group_flags = Vec::with_capacity(group_count);
    for _ in 0..group_count {
        group_flags.push(u32_at(data, pos)?);
        pos += 4;
    }
    let total_strips = u32_at(data, pos)? as usize;
    pos += 4;
    if total_strips != group_strips.iter().sum::<usize>() {
        return None;
    }
    if u32_at(data, pos) != Some(4)
        || u32_at(data, pos + 4) != Some(8)
        || u32_at(data, pos + 8) != Some(2)
        || u32_at(data, pos + 12) != Some(total_strips as u32)
    {
        return None;
    }
    pos += 16;
    let mut strip_lens = Vec::with_capacity(total_strips);
    let mut vert_sum = 0usize;
    for _ in 0..total_strips {
        let len = u32_at(data, pos)? as usize;
        vert_sum = vert_sum.checked_add(len)?;
        strip_lens.push(len);
        pos += 4;
    }
    if vert_sum != uv_count {
        return None;
    }
    if u32_at(data, pos) != Some(12)
        || u32_at(data, pos + 4) != Some(100)
        || u32_at(data, pos + 8) != Some(2)
        || u32_at(data, pos + 12) != Some(uv_count as u32)
    {
        return None;
    }
    pos += 16;
    let pos_bytes = data.get(pos..pos.checked_add(uv_count.checked_mul(12)?)?)?;
    pos += pos_bytes.len();
    if u32_at(data, pos) != Some(12)
        || u32_at(data, pos + 4) != Some(100)
        || u32_at(data, pos + 8) != Some(2)
        || u32_at(data, pos + 12) != Some(uv_count as u32)
    {
        return None;
    }
    pos += 16;
    let norm_bytes = data.get(pos..pos.checked_add(uv_count.checked_mul(12)?)?)?;

    let mut positions = Vec::with_capacity(uv_count * 3);
    for chunk in pos_bytes.chunks_exact(4) {
        let v = f32::from_le_bytes(chunk.try_into().unwrap()) * 1000.0;
        if !v.is_finite() {
            return None;
        }
        positions.push(v);
    }
    let mut normals = Vec::with_capacity(uv_count * 3);
    for chunk in norm_bytes.chunks_exact(4) {
        let v = f32::from_le_bytes(chunk.try_into().unwrap());
        if !v.is_finite() {
            return None;
        }
        normals.push(v);
    }

    let mut textured_indices = Vec::new();
    let mut plain_indices = Vec::new();
    let mut strip_idx = 0usize;
    let mut v_base = 0usize;
    for (&strips_in_group, &flag) in group_strips.iter().zip(&group_flags) {
        let target = if flag != 0 {
            &mut textured_indices
        } else {
            &mut plain_indices
        };
        for _ in 0..strips_in_group {
            let len = strip_lens[strip_idx];
            strip_idx += 1;
            for t in 0..len.saturating_sub(2) {
                let a = v_base + t;
                let (mut b, mut c) = if t % 2 == 0 {
                    (v_base + t + 1, v_base + t + 2)
                } else {
                    (v_base + t + 2, v_base + t + 1)
                };
                let pa = [positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2]];
                let pb = [positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2]];
                let pc = [positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]];
                let ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
                let ac = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
                let cross = [
                    ab[1] * ac[2] - ab[2] * ac[1],
                    ab[2] * ac[0] - ab[0] * ac[2],
                    ab[0] * ac[1] - ab[1] * ac[0],
                ];
                let area2 = cross[0] * cross[0] + cross[1] * cross[1] + cross[2] * cross[2];
                if area2 <= 0.0 {
                    continue;
                }
                let n_sum = [
                    normals[a * 3] + normals[b * 3] + normals[c * 3],
                    normals[a * 3 + 1] + normals[b * 3 + 1] + normals[c * 3 + 1],
                    normals[a * 3 + 2] + normals[b * 3 + 2] + normals[c * 3 + 2],
                ];
                if cross[0] * n_sum[0] + cross[1] * n_sum[1] + cross[2] * n_sum[2] < 0.0 {
                    std::mem::swap(&mut b, &mut c);
                }
                target.extend([a as u32, b as u32, c as u32]);
            }
            v_base += len;
        }
    }
    if textured_indices.is_empty() && plain_indices.is_empty() {
        return None;
    }
    Some(SplitTextureMesh {
        positions,
        normals,
        textured_indices,
        plain_indices,
    })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  还原旧版无 UV 圆柱面的装饰螺纹，投影方向由同一面的非平行法向确定。
//Params: [IN] mesh 原生显示面，顶点已换算为毫米
//        [IN] visual 该面的纹理类型及缩放
//Result: 每个顶点沿孔轴的纹理圈数，轴向不唯一或缩放缺失时返回 None。
//Note:  eDrawings 两档正交图中，7 毫米孔壁在 15/7 倍缩放下约有 59.06 周期，
//       对应每英寸 100 个纹理周期，不能用显式 UV 的周期代替。
fn legacy_thread(mesh: &Tessellation, visual: &Visual) -> Option<FaceTexture> {
    let scale = visual.thread_scale?;
    let normals: Vec<_> = mesh.vertex_normals().iter().map(|n| Vector3::new(n.x, n.y, n.z)).collect();
    let first = *normals.first()?;
    let axis = normals.iter().map(|&n| first.cross(n))
        .max_by(|a, b| a.norm().total_cmp(&b.norm()))?.unit()?;
    if normals.iter().any(|&n| n.dot(axis).abs() > 1e-5) {
        return None;
    }
    let vertices = mesh.vertices();
    if vertices.len() != normals.len() {
        return None;
    }
    let start = vertices.first()?;
    let turns: Vec<_> = vertices.iter().map(|p| {
        let delta = Vector3::new(p.x - start.x, p.y - start.y, p.z - start.z);
        (axis.dot(delta) * scale / 0.254) as f32
    }).collect();
    turns.iter().all(|v| v.is_finite()).then_some(FaceTexture::Full(turns))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取整面装饰螺纹或局部纹理，普通纹理只在有覆盖标记的三角带上着色。
//Params: [IN] meta 六通道表之后的面附加数据
//        [IN] vertex_count 主显示网格的顶点数
//        [IN] visual 当前面指定的外观
//        [IN] pitch 配置中的螺距（米），缺失时仅使用面上的螺距
//Result: 可单独绘制的纹理数据。无拆分的普通面或通道非法时返回 None。
pub(super) fn face_texture(
    meta: &[u8], vertex_count: usize, visual: &Visual, pitch: Option<f32>,
) -> Option<FaceTexture> {
    if !visual.thread && !visual.texture {
        return None;
    }
    let channel = meta.get(132..)?;
    if !channel.starts_with(&[8, 0, 0, 0, 100, 0, 0, 0, 2, 0, 0, 0]) {
        return None;
    }
    let count = length(channel.get(12..)?)?;
    let uv = channel.get(16..16usize.checked_add(count.checked_mul(8)?)?)?;
    let split = parse_split_texture_mesh(&channel[16 + uv.len()..], count);
    if visual.texture {
        if count == 0 && let Some(mapping) = &visual.image {
            return Some(FaceTexture::Image(mapping.clone()));
        }
        return Some(FaceTexture::Split(split?, SurfaceTexture::Color(visual.color)));
    }
    // 显式 UV 的周期以米计，eDrawings 的条带间距乘以缩放值约为 4.2313 毫米。
    let pitch = visual.thread_scale.map(|s| (0.004_231_3 / s) as f32).or(pitch).filter(|p| p.is_finite() && *p > 0.)?;
    let turns: Vec<_> = uv
        .chunks_exact(8)
        .map(|p| f32::from_le_bytes(p[4..].try_into().unwrap()) / pitch)
        .collect();
    if !turns.iter().all(|v| v.is_finite()) {
        return None;
    }
    if let Some(split) = split {
        return Some(FaceTexture::Split(split, SurfaceTexture::Thread(turns)));
    }
    (count == vertex_count).then_some(FaceTexture::Full(turns))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取带前缀的 UTF-16LE 字符串并返回内容及结束偏移。
fn read_utf16(bytes: &[u8]) -> Option<(String, usize)> {
    let tail = bytes.strip_prefix(&[255, 254, 255])?;
    let (&n, mut rest) = tail.split_first()?;
    let mut consumed = 4usize;
    let count = if n == 255 {
        let size = u16::from_le_bytes(rest.get(..2)?.try_into().ok()?);
        rest = &rest[2..];
        consumed += 2;
        usize::from(size)
    } else {
        usize::from(n)
    };
    let byte_len = count.checked_mul(2)?;
    let units: Vec<_> = rest
        .get(..byte_len)?
        .chunks_exact(2)
        .map(|v| u16::from_le_bytes([v[0], v[1]]))
        .collect();
    Some((String::from_utf16(&units).ok()?, consumed + byte_len))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  检查路径字符串是否为合法的装配体组件/子装配实例路径（每段均为 name@owner）。
fn is_instance_path(path: &str) -> bool {
    path.contains('@')
        && path.split('/').all(|seg| {
            seg.rsplit_once('@')
                .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty())
        })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  识别磁性连接的引用路径，防止将它当作同名装配实例。
//Params: [IN] class 路径前的引用包装类标记
//        [IN] tail 路径后的几何引用
//Result: 紧跟配对的几何类标记及面或点类型时返回 true。
fn connector_path(class: u16, tail: &[u8]) -> bool {
    (0x8001..=0xfffc).contains(&class) && tag(tail) == Some(class + 2)
        && matches!(tag(&tail[2..]), Some(0 | 1))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  登记组件内的磁性连接管理器、连接点和几何引用，保持后续外观的存档编号。
//Params: [IN] data 组件记录到零件面表之前的数据
//        [IN/OUT] manager 首次声明的管理器类标记，后续组件复用
//        [IN/OUT] next 下一个存档编号
fn register_connectors(data: &[u8], manager: &mut Option<u16>, next: &mut usize) {
    const DECL: &[u8] = b"\xff\xff\x01\x00\x1d\x00moGraphicsConnectRefMgrData_c";
    let (class, tail) = if let Some(class) = *manager {
        let Some(pos) = data.windows(12).position(|w| tag(w) == Some(class)
            && length(&w[6..]) == Some(1) && tag(&w[10..]) == Some(class + 2)) else { return };
        *next += 1;
        (class, &data[pos + 10..])
    } else {
        let Some(pos) = data.windows(DECL.len()).position(|w| w == DECL) else { return };
        let tail = &data[pos + DECL.len()..];
        // 首次声明时，管理器、地面连接、引用包装和几何数据各占一个类号和对象号。
        if *next > 0x7ff8
            || !tail.get(8..).is_some_and(|s| s.starts_with(b"\xff\xff\x01\x00\x22\x00moGraphicsMagneticConnectRefData_c"))
            || !tail.windows(23).any(|w| w == b"moGraphicsRefWrapData_c")
            || !tail.windows(15).any(|w| w == b"moFacetedData_c")
        {
            return;
        }
        let class = *next as u16 | 0x8000;
        *manager = Some(class);
        *next += 8;
        (class, tail)
    };
    // 后续连接的面和点各保存一对路径和几何对象，首对前另有连接对象及类型。
    for (i, w) in tail.windows(5).enumerate() {
        if tag(w) == Some(class + 4) && w[2..] == [255, 254, 255]
            && let Some((_, used)) = read_utf16(&tail[i + 2..])
            && connector_path(class + 4, &tail[i + 2 + used..])
        {
            *next += 2;
            if i >= 6 && tag(&tail[i - 6..]) == Some(class + 2)
                && matches!(length(&tail[i - 4..]), Some(0 | 1))
            {
                *next += 1;
            }
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  收集内联面和独立面缓存共用的装配组件、子装配记录。
//Params: [IN] bytes 文档显示列表
//Result: 按文件顺序排列的实例路径起点，包括首次声明类的记录。
fn tagged_record_offsets(bytes: &[u8]) -> Vec<usize> {
    let mut out = Vec::new();
    let mut i = 2;
    while i + 4 <= bytes.len() {
        if bytes[i] == 255 && bytes[i + 1] == 254 && bytes[i + 2] == 255 {
            if let Some(pt) = tag(&bytes[i - 2..])
                && ((0x8001..=0xfffe).contains(&pt)
                    || bytes[..i].ends_with(b"uoTempAssemblySHDData_c")
                    || bytes[..i].ends_with(b"uoTempSubAssemblySHDData_c"))
                && let Some((s, used)) = read_utf16(&bytes[i..])
                && is_instance_path(&s)
                && !connector_path(pt, &bytes[i + used..])
            {
                out.push(i);
                i += used;
                continue;
            }
        }
        i += 1;
    }
    out
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取装配记录包围盒之后可选的内联组件外观覆盖。
fn post_bounds_visual(bytes: &[u8], rec_offset: usize) -> Option<Visual> {
    let (_, used) = read_utf16(bytes.get(rec_offset..)?)?;
    let after = bytes.get(rec_offset + used..)?;
    let (&flag, rest) = after.split_first()?;
    if flag > 1 {
        return None;
    }
    let mat_size = 32 + 72 * usize::from(flag);
    let m15 = f64::from_le_bytes(rest.get(mat_size - 8..mat_size)?.try_into().ok()?);
    if m15 != 1.0 {
        return None;
    }
    let ov = rest.get(mat_size + 81..)?;
    if matches!(tag(ov), Some(0x8001..=0xfffe)) {
        visual(&ov[2..])
    } else {
        None
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将组件实例及其新建外观计入显示列表的对象表。
//Params: [IN] bytes 装配显示列表
//        [IN] offset 已确认的实例路径起点
//        [IN/OUT] next 下一个存档对象编号
//        [IN/OUT] objects 供后续面引用的外观表
fn register_component(
    bytes: &[u8], offset: usize, next: &mut usize, objects: &mut HashMap<usize, Visual>,
) {
    // 首个子装配可能出现在顶层零件之后。首次声明类时，类和实例各占一个编号。
    *next += if matches!(tag(&bytes[offset - 2..]), Some(0x8001..=0xfffe)) { 1 } else { 2 };
    if let Some(v) = post_bounds_visual(bytes, offset) {
        objects.insert(*next, v);
        *next += 1;
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  根据实体属性状态头推导第二份属性的定位标记，兼容省略首状态编号的旧记录。
//Params: [IN] prefix 首个属性标记之前的数据
//        [IN] class 实体属性类号
//Result: 第二状态编号及属性类号的存档字节。
fn second_property_marker(prefix: &[u8], class: u16) -> [u8; 6] {
    let first = prefix.last_chunk::<8>().and_then(|h| first_state_id(h)).unwrap_or(1);
    let [a, b, c, d] = (first as u32 + 1).to_le_bytes();
    let [lo, hi] = class.to_le_bytes();
    [a, b, c, d, lo, hi]
}

//////////////////////////////////////////////////////////////////////////
//Desc:  登记实体的第二份显示状态属性，维持后续面引用的存档序号。
//Params: [IN] tail 第一份属性的外观标记之后至下一实体或组件的记录
//        [IN] second 第二状态编号及实体属性类标记
//        [IN/OUT] next 下一个存档对象序号
//        [IN/OUT] objects 供后续面复用的外观
//Note:  多实体组件的中间实体没有组件默认外观，第二份属性仍占用独立序号。
fn register_second_property(
    tail: &[u8], second: Option<[u8; 6]>, next: &mut usize, objects: &mut HashMap<usize, Visual>,
) {
    let Some(marker) = second else { return };
    if let Some(pos) = tail.windows(6).position(|w| w == marker) {
        *next += 1;
        appearance(&tail[pos + 6..], next, objects);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  登记组件末尾的默认外观及第二显示状态的实体属性，保持后续组件的外观引用编号。
//Params: [IN] tail 首个实体属性之后、下一组件之前的记录
//        [IN] second 第二状态编号及实体属性类标记
//        [IN/OUT] next 下一个存档对象序号
//        [IN/OUT] objects 已定义的外观
fn component_appearances(
    tail: &[u8], second: Option<[u8; 6]>, next: &mut usize, objects: &mut HashMap<usize, Visual>,
) {
    register_second_property(tail, second, next, objects);
    // 属性内也可出现数量和状态号，只有紧跟合法内联外观的记录才分配新序号。
    for (i, field) in tail.windows(8).enumerate() {
        let pair = first_state_id(field).is_some();
        if !pair && field != [1, 0, 0, 0, 255, 255, 255, 255] {
            continue;
        }
        let first = &tail[i + 8..];
        if !matches!(tag(first), Some(0x8001..=0xfffe)) || visual(&first[2..]).is_none() {
            continue;
        }
        state_appearance(&tail[i..], None, next, objects);
        break;
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  跳过旧版面的轮廓表或 UV 与附加通道，定位直接保存的面外观。
//Params: [IN] meta 轮廓表之后的面属性
//Result: 外观对象标记及后续数据，通道不完整或另有布局时返回 None。
fn legacy_appearance(meta: &[u8]) -> Option<&[u8]> {
    // 更早的版本先写两组可变长的轮廓坐标，再写边界参数和轮廓索引。
    // 必须按元素数跳过通道，不能在坐标或索引中搜索外观对象号。
    if meta.starts_with(&12u32.to_le_bytes()) {
        let mut tail = meta;
        for stride in [12, 8] {
            if length(tail)? != stride || length(tail.get(8..)?)? != 2 {
                return None;
            }
            let bytes = length(tail.get(12..)?)?.checked_mul(stride)?;
            tail = tail.get(16..)?.get(bytes..)?;
        }
        let indices = tail.get(108..)?.strip_prefix(&[4, 0, 0, 0, 8, 0, 0, 0, 1, 0, 0, 0])?;
        let bytes = length(indices)?.checked_mul(4)?;
        return indices.get(4..)?.get(bytes..)?.strip_prefix(&1u32.to_le_bytes());
    }
    let uv = meta.get(136..)?;
    if !uv.chunks_exact(4).take(4).filter_map(length).eq([1, 8, 100, 2]) {
        return None;
    }
    // 数量是 UV 对数，每对占两个单精度浮点数。非空时外观引用仍使用全局对象表。
    let bytes = length(&uv[16..])?.checked_mul(8)?;
    let tail = uv.get(20..)?.get(bytes..)?;
    tail.get(..40)?.chunks_exact(4).filter_map(length)
        .eq([1, 12, 100, 2, 0, 12, 100, 2, 0, 0])
        .then(|| &tail[40..])
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从面尾定位实体属性，优先选用带显示状态头的类标记，排除几何参数内的同值字节。
//Params: [IN] fields 面尾数据
//        [IN] class 已声明的实体属性类标记
//Result: 类标记的偏移，兼容省略状态头的旧记录，未找到时返回 None。
fn body_property_offset(fields: &[u8], class: u16) -> Option<usize> {
    let mut first = None;
    for (i, w) in fields.windows(2).enumerate() {
        if w != class.to_le_bytes() {
            continue;
        }
        first.get_or_insert(i);
        if let Some(header) = fields[..i].last_chunk::<8>()
            && (*header == [1, 0, 0, 0, 255, 255, 255, 255] || first_state_id(header).is_some())
        {
            return Some(i);
        }
    }
    first
}

//////////////////////////////////////////////////////////////////////////
//Desc:  判断单显示状态下，复用或内联外观的实体是否明确隐藏。
//Params: [IN] prefix 实体属性类标记前的记录，末尾为显示状态表头
//        [IN] fields 类标记后的外观和实体属性
//Result: 仅识别到完整的隐藏属性和实体名称时返回 true。
//Note:  双状态表的另一份属性可能不可见，不能据此隐藏当前状态的实体。
fn hidden_body(prefix: &[u8], fields: &[u8]) -> bool {
    if !prefix.ends_with(&[1, 0, 0, 0, 255, 255, 255, 255]) {
        return false;
    }
    // 实体名称前依次保存可见标志、显示方式及三个属性字段。内联外观含可变长度的材质路径，
    // 先核实完整字段和名称边界，遇到第一组有效属性即停止，避免借用下一实体的隐藏标志。
    let visibility = |data: &[u8]| {
        let visible = length(data)?;
        (visible <= 1 && length(&data[4..]) == Some(6)
            && matches!(length(&data[8..]), Some(0 | 1))
            && matches!(length(&data[12..]), Some(0 | 1))
            && length(&data[16..]) == Some(0)
            && read_utf16(&data[20..]).is_some()).then_some(visible)
    };
    if let Some((_, size)) = object_reference(fields) {
        return visibility(&fields[size..]) == Some(0);
    }
    let Some(tail) = fields.get(2..) else { return false };
    if visual(tail).is_none() {
        return false;
    }
    tail.windows(23).enumerate()
        .filter(|(_, w)| w[20..] == [255, 254, 255])
        .find_map(|(offset, _)| visibility(&tail[offset..])) == Some(0)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在已解码网格之间定位面外观，按存档对象序号还原复用的外观。
//Params: [IN] display 当前显示列表和配置
//        [IN] meshes 解码器输出的网格
//        [OUT] part_mesh 独立零件接收文档显示状态，装配体传 None 并使用各自组件的颜色
//        [OUT] textures 装饰螺纹的纹理坐标或局部纹理的拆分网格
//        [OUT] hidden 明确属于隐藏实体的面标识
//Result: 以网格标识索引的面颜色。无法确认归属的面沿用原有绑定。
pub(super) fn face_colors<'a>(
    display: &Display,
    meshes: &'a [Tessellation],
    part_mesh: Option<&mut crate::PartMesh>,
    textures: &mut HashMap<&'a TessellationId, FaceTexture>,
    hidden: &mut HashSet<&'a TessellationId>,
    inline_parts: &mut HashMap<usize, usize>,
) -> HashMap<&'a TessellationId, Color> {
    let bytes = &display.data;
    let mut state = display.state;
    let mut colors = HashMap::new();
    let Some(marker) = bytes.windows(FACE.len()).position(|w| w == FACE) else {
        return colors;
    };
    let use_part = part_mesh.is_some();
    let part = if use_part { document_color(bytes) } else { None };
    let spans = face_spans(bytes, marker, meshes);
    let Some(&(first, _, _)) = spans.first() else {
        return colors;
    };
    let header = first - marker - FACE.len();
    if !matches!(header, 8 | 40) {
        return colors;
    }
    // 首次出现的类名占用一个序号。后续面通过高位置位的短标记复用同一个类。
    let class = spans
        .get(1)
        .and_then(|s| tag(&bytes[s.0 - header - 2..]))
        .filter(|&v| v > 0x8000 && v != 0xffff)
        .map(|v| v & 0x7fff);
    // 网格只包含有三角形的面，实体面数和存档对象号还包括空面。只在面间隙核对
    // 面类标记、空头和六个完整的空通道，避免把普通附加通道误计入实体。
    let mut records = Vec::with_capacity(spans.len());
    for (i, &(start, end, mesh)) in spans.iter().enumerate() {
        records.push((start, end, Some(mesh)));
        if header == 8 && let Some(id) = class {
            let marker = (id | 0x8000).to_le_bytes();
            let limit = spans.get(i + 1).map_or(bytes.len(), |s| s.0);
            const EMPTY: [u32; 24] = [
                4, 8, 2, 0, 12, 100, 2, 0, 12, 100, 2, 0,
                4, 8, 2, 0, 4, 8, 2, 0, 1, 8, 2, 0,
            ];
            for (offset, w) in bytes[end..limit].windows(106).enumerate() {
                if w[..2] == marker && w[2..10] == [0; 8]
                    && w[10..].chunks_exact(4).zip(EMPTY).all(|(a, b)| a == b.to_le_bytes())
                {
                    records.push((end + offset + 10, end + offset + w.len(), None));
                }
            }
        }
    }
    let spans = records;
    // 首件连续声明零件、实体、面三种类。每组占类和对象两个号，零件对象号比面类号小 3。
    if !use_part && let Some(id) = class.and_then(|c| c.checked_sub(3))
        && let Some(body) = marker.checked_sub(8 + 26)
        && bytes[body..].starts_with(b"\xff\xff\x01\0\x14\0uoTempBodyTessData_c")
        && bytes.get(..body.saturating_sub(2)).is_some_and(|head| head.ends_with(b"uoTempPartTessData_c"))
    {
        inline_parts.insert(usize::from(id), body);
    }
    let mut next = usize::from(class.unwrap_or(0)) + 1;
    let mut objects = HashMap::new();
    let mut body_start = 0;
    let mut body_end = marker
        .checked_sub(8)
        .filter(|&p| bytes[..p].ends_with(b"uoTempBodyTessData_c"))
        .and_then(|p| tag(&bytes[p..]))
        .map(usize::from)
        .unwrap_or(spans.len());
    // 旧版零件和内联装配在轮廓表后保存通道，没有 uoBodyPropInfo 或逐面状态表。
    // 一种布局在偏移 104 开始，另一种在偏移 136 写入 UV 和两个空三维通道。
    // 由显示网格的边界确认版本后，未指定外观的面沿用文档色，不借用其他配置的 B-rep 颜色。
    let legacy_body = !bytes[marker..].windows(16).any(|w| w == b"uoBodyPropInfo_c")
        && bytes.get(spans[0].1..).is_some_and(|meta| {
            (use_part && body_end == spans.len() && meta.get(104..116) == Some(&[4, 0, 0, 0, 8, 0, 0, 0, 1, 0, 0, 0]))
                || legacy_appearance(meta).is_some()
        });
    let mut property_class = None;
    let mut manager = None;
    let mut part_tag: Option<u16> = None;
    let asm_records = if !use_part {
        tagged_record_offsets(bytes)
    } else {
        Vec::new()
    };
    let mut inherited = Vec::new();
    // 当前状态的零件色在最后一个实体后面。先收集既无面色也无实体色的面，
    // 等整张实体表读完再填色，不能覆盖已经指定外观的面。
    let mut part_faces = Vec::new();
    let mut part_state = None;
    let mut component_end = 0;
    for (i, &(start, end, mesh)) in spans.iter().enumerate() {
        if !asm_records.is_empty() && start >= component_end {
            let pos = asm_records.partition_point(|&at| at < start);
            component_end = asm_records.get(pos).copied().unwrap_or(bytes.len());
            if pos > 0 {
                state = display.component_state(&bytes[asm_records[pos - 1]..component_end]);
            }
        }
        let limit = spans.get(i + 1).map_or(bytes.len(), |s| s.0 - header - 2);
        let Some(meta) = bytes.get(end..limit) else {
            break;
        };
        next += 1;
        const PROP: &[u8] = b"\xff\xff\x01\0\x10\0uoBodyPropInfo_c";
        let property = if i + 1 != body_end {
            None
        } else if let Some(id) = property_class {
            let start = face_appearance_start(meta);
            body_property_offset(meta.get(start..).unwrap_or_default(), id)
                .map(|p| (start + p, start + p + 2))
        } else {
            meta.windows(PROP.len())
                .position(|w| w == PROP)
                .map(|p| (p, p + PROP.len()))
        };
        let face = &meta[..property.map_or(meta.len(), |(p, _)| p)];
        // 旧版通道之后直接跟外观对象，没有显示状态数量和编号。
        let color = if legacy_body && let Some(fields) = legacy_appearance(face) {
            appearance(fields, &mut next, &mut objects)
        } else {
            face_appearance(face, state, &mut next, &mut objects)
        };
        match (mesh, color) {
            (None, _) => {}
            (Some(mesh), Appearance::Explicit(c)) => {
                let texture = if legacy_body && c.thread && legacy_appearance(face).is_some()
                    && length(&face[152..]) == Some(0)
                {
                    legacy_thread(mesh, &c)
                } else {
                    face_texture(face, mesh.vertices().len(), &c, display.pitch)
                };
                let split = matches!(texture, Some(FaceTexture::Split(..)));
                if let Some(texture) = texture {
                    textures.insert(&mesh.id, texture);
                }
                if split {
                    // 拆分面未覆盖的部分继承实体或零件色，即使另一组指定了普通纹理。
                    inherited.push(&mesh.id);
                } else {
                    colors.insert(&mesh.id, c.color);
                }
            }
            (Some(mesh), Appearance::Inherit) => inherited.push(&mesh.id),
            (Some(mesh), Appearance::Unknown) if legacy_body => inherited.push(&mesh.id),
            (Some(_), Appearance::Unknown) => {}
        }
        if i + 1 != body_end {
            continue;
        }
        // 实体外观保存在最后一张面的后面，面、实体、零件依次优先。
        let color = if let Some((at, p)) = property {
            // 隐藏实体的面和外观仍占用对象序号，只在输出网格时排除。
            if hidden_body(&meta[..at], &meta[p..]) {
                hidden.extend(spans[body_start..body_end].iter().filter_map(|s| s.2.map(|m| &m.id)));
            }
            if property_class.is_none() {
                property_class = Some(next as u16 | 0x8000);
                next += 1;
            }
            next += 1;
            match appearance(&meta[p..], &mut next, &mut objects) {
                Appearance::Explicit(c) => Some(c.color),
                Appearance::Inherit => {
                    if use_part {
                        part_faces.append(&mut inherited);
                    }
                    None
                }
                Appearance::Unknown => None,
            }
        } else {
            // 单实体旧格式没有实体属性类。末面为空或复用外观时，其引用后
            // 紧接两个编号和实体外观。内联面外观长度可变，不能沿用这个偏移。
            let body = if legacy_body && use_part && body_end == spans.len() { legacy_appearance(face) } else { None };
            let body = body.and_then(|fields| fields.get(object_reference(fields)?.1 + 16..))
                .filter(|fields| matches!(tag(fields), Some(0x8001..=0xfffe)))
                .and_then(|fields| visual(&fields[2..]));
            body.map(|v| v.color).or(part)
        };
        if let Some(c) = color {
            for id in &inherited {
                colors.insert(*id, c);
            }
        }
        inherited.clear();
        if i + 1 == spans.len() {
            // 单状态实体的外观引用后依次为五个属性字段、实体名称和一个保留字段。
            // 从确定的边界读取零件状态表，避免把末面或实体自己的材质当成零件色。
            if use_part && !part_faces.is_empty() && let Some((_, p)) = property
                && let Some((_, size)) = object_reference(&meta[p..])
                && let Some(attrs) = meta.get(p + size..)
                && length(attrs.get(4..).unwrap_or_default()) == Some(6)
                && let Some((_, used)) = attrs.get(20..).and_then(read_utf16)
                && let Some(fields) = attrs.get(24 + used..)
                && let Appearance::Explicit(v) = state_appearance(fields, state, &mut next, &mut objects)
            {
                part_state = Some(v.color);
            }
            // 独立零件在最后一个实体之后保存当前显示状态。与文档外观一致的
            // 透明度同样作用于单独着色的面。仅有默认材质时不能覆盖面外观。
            if let Some(default) = part.filter(|c| c.a.get() < 1.)
                && let Some((_, p)) = property
                && let Some(state) = component_color(&meta[p..], state)
                && state.a == default.a
                && let Some(mesh) = part_mesh
            {
                mesh.display_opacity = Some(state.a.get() as f32);
            }
            break;
        }
        let Some(tail) = meta.last_chunk::<4>() else {
            break;
        };
        let body_tag = class.and_then(|c| c.checked_sub(2)).map(|c| c | 0x8000);
        if (property.is_none() && !legacy_body) || tag(tail) != body_tag {
            break;
        }
        // 装配体跨组件边界时，在 uoBodyPropInfo_c 与下一个 uoTempBodyTessData_c 之间还存在：
        // 组件末尾默认外观、后续组件/子装配记录、可选包围盒后外观覆盖、空零件记录以及新组件的 uoTempPartTessData_c。
        // 逐一推进 MFC 对象序号，保证跨组件复用同一外观对象 ID 时不发生偏移。
        {
            let second = property_class.map(|class| second_property_marker(face, class));
            let gap_start = end + property.map_or(0, |(_, p)| p + object_reference(&meta[p..]).map_or(2, |r| r.1));
            let gap_end = limit.saturating_sub(4);
            if gap_end > gap_start {
                let first_rec = asm_records.partition_point(|&r| r < gap_start);
                let end_rec = asm_records.partition_point(|&r| r < gap_end);
                let recs_in_gap = &asm_records[first_rec..end_rec];
                if recs_in_gap.is_empty() {
                    register_second_property(&bytes[gap_start..gap_end], second, &mut next, &mut objects);
                } else {
                    if part_tag.is_none() && limit >= 8 {
                        if let Some(cand) = tag(&bytes[limit - 8..])
                            && (0x8001..=0xfffe).contains(&cand)
                        {
                            part_tag = Some(cand);
                        }
                    }
                    if let Some(comp_tail) = bytes.get(gap_start..recs_in_gap[0]) {
                        if legacy_body {
                            // 旧装配的实体色和组件色直接接在末面之后，也占用全局对象号。
                            // 跳过已登记的末面外观，避免后续组件按编号复用时取错颜色。
                            if let Some(fields) = legacy_appearance(comp_tail) {
                                for (pos, _) in fields.windows(2).enumerate().skip(2) {
                                    let record = &fields[pos..];
                                    if matches!(tag(record), Some(0x8001..=0xfffe))
                                        && visual(&record[2..]).is_some()
                                    {
                                        appearance(record, &mut next, &mut objects);
                                    }
                                }
                            }
                        } else {
                            component_appearances(comp_tail, second, &mut next, &mut objects);
                        }
                    }
                    for &rec_off in recs_in_gap {
                        register_component(bytes, rec_off, &mut next, &mut objects);
                    }
                    if let Some(pt) = part_tag {
                        let [lo, hi] = pt.to_le_bytes();
                        // 空零件仍占一个对象号。两种头均以零实体数结束，旧版头在
                        // 类标记前还有值为 1 的字段，不能只按全零尾部判断。
                        let empty_part = [
                            0, 0, 0, 0, 255, 254, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, lo, hi, 0, 0,
                        ];
                        let flagged_empty_part = [
                            255, 254, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, lo, hi, 0, 0,
                        ];
                        // 文件夹也保存空零件，三个保留整数之后才写空名称。
                        let folder_part = [
                            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 254, 255, 0, lo, hi, 0, 0,
                        ];
                        if let Some(gap_buf) = bytes.get(recs_in_gap[0]..gap_end) {
                            next += gap_buf
                                .windows(empty_part.len())
                                .filter(|&w| w == empty_part || w == flagged_empty_part || w == folder_part)
                                .count();
                        }
                        register_connectors(&bytes[recs_in_gap[0]..gap_end], &mut manager, &mut next);
                        if limit >= 8 && tag(&bytes[limit - 8..]) == Some(pt) {
                            inline_parts.insert(next, limit - 8);
                            next += 1;
                        }
                    }
                }
            }
        }
        body_start = body_end;
        body_end += usize::from(tag(&tail[2..]).unwrap());
        next += 1;
    }
    if let Some(color) = part_state.or(part) {
        colors.extend(part_faces.into_iter().map(|id| (id, color)));
    }
    colors
}

//////////////////////////////////////////////////////////////////////////
//Desc:  解析独立面缓存装配体 DisplayLists 中的占位面表，按组件记录偏移返回逐面外观与实体色。
//Params: [IN] display 装配显示列表和各组件选中的显示状态
//Result: 组件记录偏移 -> 按原始面序排列的 StubFace 列表
pub(super) fn stub_face_visuals(display: &Display) -> HashMap<usize, Vec<StubFace>> {
    let bytes = display.data.as_slice();
    const PART: &[u8] = b"uoTempPartTessData_c";
    const BODY: &[u8] = b"uoTempBodyTessData_c";
    const PROP: &[u8] = b"uoBodyPropInfo_c";
    const SINGLE: [u8; 8] = [1, 0, 0, 0, 255, 255, 255, 255];

    let mut result = HashMap::new();
    let Some(f0) = bytes.windows(FACE.len()).position(|w| w == FACE) else {
        return result;
    };
    let Some(p0) = bytes.windows(PART.len()).position(|w| w == PART) else {
        return result;
    };
    let Some(b0) = bytes.windows(BODY.len()).position(|w| w == BODY) else {
        return result;
    };
    if !(p0 < b0 && b0 < f0) {
        return result;
    }
    // 独立面缓存模式下，DisplayLists 中首张占位面紧接 FACE 之后直接为外观标记，不含六通道几何表。
    let first_stub = f0 + FACE.len();
    if bytes.get(first_stub..first_stub + 8) != Some(&SINGLE)
        && bytes.get(first_stub..).and_then(first_state_id).is_none()
    {
        return result;
    }
    // 查找第二个占位面的类标记 face_class（紧接在单状态或双状态表头之前且不构成内联 visual）。
    let face_class = (first_stub + 10..bytes.len().saturating_sub(10)).find_map(|i| {
        if bytes.get(i + 2..i + 10) != Some(&SINGLE) && first_state_id(&bytes[i + 2..]).is_none() {
            return None;
        }
        let t = tag(&bytes[i..])?;
        if (0x8005..=0x8fff).contains(&t) && visual(&bytes[i + 2..]).is_none() {
            Some(t & 0x7fff)
        } else {
            None
        }
    });
    let Some(face_class) = face_class else {
        return result;
    };
    let Some(body_class) = face_class.checked_sub(2) else {
        return result;
    };
    // 只有首件立即声明实体时，零件、实体、面三个类号才连续。
    // 前面有空件时，首个实体类声明前依次是实际零件类引用和实体数。
    let Some(first_count) = b0.checked_sub(8) else {
        return result;
    };
    let part_tag = if first_count == p0 + PART.len() {
        ((face_class - 4) | 0x8000).to_le_bytes()
    } else if let Some(class @ 0x8001..=0xfffe) = bytes[..first_count]
        .last_chunk::<2>().copied().map(u16::from_le_bytes)
    {
        class.to_le_bytes()
    } else {
        return result;
    };
    let face_tag = (face_class | 0x8000).to_le_bytes();
    let body_tag = (body_class | 0x8000).to_le_bytes();

    let rec_offsets = tagged_record_offsets(bytes);
    let first_part_rec = rec_offsets
        .partition_point(|&off| off < first_count)
        .checked_sub(1);
    let Some(first_part_rec) = first_part_rec else {
        return result;
    };

    let mut next = usize::from(face_class) + 1;
    let mut manager = None;
    let mut prop_class: Option<u16> = None;
    let mut objects = HashMap::new();

    for r in first_part_rec..rec_offsets.len() {
        let start = rec_offsets[r];
        let end = rec_offsets.get(r + 1).copied().unwrap_or(bytes.len());
        let sl = &bytes[start..end];
        let state = display.component_state(sl);
        if r > first_part_rec {
            register_component(bytes, start, &mut next, &mut objects);
        }
        let mut cur = if r == first_part_rec {
            first_count - start
        } else if let Some(pp) = sl.windows(2).position(|w| w == part_tag) {
            register_connectors(&sl[..pp], &mut manager, &mut next);
            next += 1;
            pp + 2
        } else {
            continue;
        };
        let Some(body_count) = sl.get(cur..).and_then(tag).map(usize::from) else {
            continue;
        };
        cur += 2;
        if body_count == 0 {
            continue;
        }
        let mut comp_faces = Vec::new();
        let mut second = None;
        for b in 0..body_count {
            let face_count = if r == first_part_rec && b == 0 {
                let Some(bp) = sl[cur..].windows(BODY.len()).position(|w| w == BODY) else {
                    break;
                };
                cur += bp + BODY.len();
                let Some(fc) = sl.get(cur..).and_then(tag).map(usize::from) else {
                    break;
                };
                cur += 2;
                fc
            } else {
                let Some(bp) = sl[cur..].windows(2).position(|w| w == body_tag) else {
                    break;
                };
                // 当前实体之前仍可能有上一实体的第二份状态属性。
                register_second_property(&sl[cur..cur + bp], second, &mut next, &mut objects);
                next += 1;
                cur += bp + 2;
                let Some(fc) = sl.get(cur..).and_then(tag).map(usize::from) else {
                    break;
                };
                cur += 2;
                fc
            };
            let body_start = comp_faces.len();
            for f in 0..face_count {
                if r == first_part_rec && b == 0 && f == 0 {
                    let Some(fp) = sl[cur..].windows(FACE.len()).position(|w| w == FACE) else {
                        break;
                    };
                    cur += fp + FACE.len();
                } else {
                    let Some(fp) = sl[cur..].windows(2).position(|w| w == face_tag) else {
                        break;
                    };
                    cur += fp + 2;
                }
                next += 1;
                let vis = if sl[cur..].starts_with(&SINGLE) || first_state_id(&sl[cur..]).is_some() {
                    let app = state_appearance(&sl[cur..], state, &mut next, &mut objects);
                    cur += 8 + object_reference(&sl[cur + 8..]).map_or(2, |r| r.1);
                    match app {
                        Appearance::Explicit(v) => Some(v),
                        _ => None,
                    }
                } else {
                    None
                };
                comp_faces.push(StubFace {
                    visual: vis,
                    body_color: None,
                    hidden: false,
                });
            }
            let prop_header = if prop_class.is_some() { 2 } else { 6 + PROP.len() };
            let prop_off = if let Some(pc) = prop_class {
                body_property_offset(&sl[cur..], pc).map(|p| cur + p + 2)
            } else {
                sl[cur..]
                    .windows(PROP.len())
                    .position(|w| w == PROP)
                    .map(|p| {
                        prop_class = Some(next as u16 | 0x8000);
                        next += 1;
                        cur + p + PROP.len()
                    })
            };
            if let Some(po) = prop_off {
                next += 1;
                let prefix = &sl[..po - prop_header];
                second = prop_class.map(|class| second_property_marker(prefix, class));
                let hidden = hidden_body(prefix, &sl[po..]);
                let color = appearance(&sl[po..], &mut next, &mut objects);
                for sf in &mut comp_faces[body_start..] {
                    sf.hidden = hidden;
                    if let Appearance::Explicit(bc) = &color {
                        sf.body_color = Some(bc.color);
                    }
                }
                cur = (po + object_reference(&sl[po..]).map_or(2, |r| r.1)).min(sl.len());
            }
        }
        // 组件末尾默认外观同样占用 MFC 对象序号。
        component_appearances(&sl[cur..], second, &mut next, &mut objects);
        if !comp_faces.is_empty() {
            result.insert(start, comp_faces);
        }
    }
    result
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在相邻面使用共享边前，为球面圆角缓存更密的空间边界采样。
//Params: [IN] ir 仅含边界表示的零件
//        [IN/OUT] builder 当前零件的网格器，结束时恢复原精度设置
//Note:  靠近球极时短圆弧也可能跨越很大的经度。固定边界过长会使内部细分
//       收缩成零面积参数三角形。边界弦高取面公差的十分之一，避免沿边反复细分。
pub(super) fn sample_sphere_edges(ir: &CadIr, builder: &mut Tessellator<'_>) {
    let spheres: HashSet<_> = ir
        .geometry
        .surfaces
        .iter()
        .filter(|s| {
            matches!(
                s.geometry,
                SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(_))
            )
        })
        .map(|s| &s.id)
        .collect();
    if spheres.is_empty() {
        return;
    }
    let options = builder.options();
    // cadmpeg 在面内细分前缓存共享边。首遍不给面内细分分配顶点，
    // 最终网格和失败状态统一由正常预算下的逐面三角化产生。
    builder.set_options(Options {
        chord: options.chord / 10.0,
        max_vertices: 0,
        ..options
    });
    for face in &ir.geometry.faces {
        if spheres.contains(&face.surface) {
            let _ = builder.face(&face.id);
        }
    }
    builder.set_options(options);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  独立核验受固定修剪边限制而无法继续二分的圆柱网格。
//Params: [IN] cylinder 正圆柱支撑面
//        [IN] sense 外壁或内壁的方向
//        [IN] mesh 已生成的曲面网格及其有向边界
//        [IN] options 弦高、转角和顶点上限
//Result: 仅在每片朝向、误差上界和完整边界均可验证时返回 true。
fn cylinder_complete(
    cylinder: &cadmpeg_ir::geometry::analytic::CylinderSurface,
    sense: Sense,
    mesh: &FaceMesh,
    options: Options,
) -> bool {
    if mesh.triangles.is_empty()
        || mesh.coedges.is_empty()
        || mesh.positions.len() >= options.max_vertices
    {
        return false;
    }
    let origin = cylinder.origin().get();
    let axis = *cylinder.frame().axis().as_raw();
    let radius = cylinder.radius().get();
    let sign = if sense == Sense::Forward { 1.0 } else { -1.0 };
    let radial = |p: cadmpeg_ir::math::Point3| {
        p.vector_from(origin.translated(axis, p.vector_from(origin).dot(axis)))
    };
    // 展开缝两侧可以使用不同索引，用实际空间坐标核对有向边，不能靠近似合并消除裂缝。
    let key = |p: cadmpeg_ir::math::Point3| [p.x, p.y, p.z].map(f64::to_bits);
    let mut edges = HashMap::new();
    let cosine = options.angle.cos();
    for &tri in &mesh.triangles {
        let [a, b, c] = tri.map(|i| mesh.positions[i]);
        let normal = b.vector_from(a).cross(c.vector_from(a)).scale(sign);
        let mut min_cos = 1.0_f64;
        let mut gap = 0.0_f64;
        for k in 0..3 {
            let (i, j) = (tri[k], tri[(k + 1) % 3]);
            let (p, q) = (mesh.positions[i], mesh.positions[j]);
            let (u, v) = (radial(p), radial(q));
            if normal.dot(u) <= 0.0 || mesh.normals[i].dot(mesh.normals[j]) < cosine {
                return false;
            }
            gap = gap.max((u.norm() - radius).abs());
            min_cos = min_cos.min(u.dot(v) / (u.norm() * v.norm()));
            *edges.entry((key(p), key(q))).or_insert(0_i32) += 1;
        }
        // 圆柱沿轴向无曲率。三顶点落在同一短弧内时，整个投影三角形
        // 都位于最宽弦的内切半径至外圆之间，再计入顶点的径向偏差。
        if min_cos < cosine || gap + radius * (1.0 - ((1.0 + min_cos) * 0.5).sqrt()) > options.chord
        {
            return false;
        }
    }
    // 扣除原始修剪轮廓后，内部边必须正反成对，且不能有重叠的同向三角形。
    for edge in &mesh.coedges {
        for p in edge.points.windows(2) {
            let Some(count) = edges.get_mut(&(key(p[0]), key(p[1]))) else {
                return false;
            };
            *count -= 1;
        }
    }
    edges
        .iter()
        .all(|(&(a, b), &n)| (0..=1).contains(&n) && edges.get(&(b, a)).copied().unwrap_or(0) == n)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  修复周期圆柱展开缝穿过凹口造成的局部重叠。
//Params: [IN] ir 零件拓扑
//        [IN] index 零件索引
//        [IN] face 有多个边界环的圆柱候选面
//        [IN/OUT] mesh 仅在新接缝闭合且共享边不变时替换原网格
//        [IN] options 预览精度与顶点上限
//Result: 返回通过圆柱完整性校验的新网格状态，不能核实时返回 None。
pub(super) fn restore_seam(
    ir: &CadIr,
    index: &ModelIndex,
    face: &cadmpeg_ir::topology::Face,
    mesh: &mut FaceMesh,
    options: Options,
) -> Option<()> {
    let surface = index.surfaces(face.surface.as_str(), StandardIndex)?;
    let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(c)) = &surface.geometry else {
        return None;
    };
    let traces: HashMap<_, _> = mesh.coedges.iter().map(|e| (&e.coedge, e)).collect();
    for id in face.loops.boundary()? {
        let boundary = index.loops(id.as_str(), StandardIndex)?;
        let LoopBoundary::Ring(ring) = &boundary.boundary else {
            continue;
        };
        if ring.coedges().len() < 2 {
            continue;
        }
        // 只移动绕轴一圈的边环起点。优先从角跨度最大的边展开，
        // 避免从局部回折的短边向对侧圆边引出穿过凹口的斜缝。
        let mut turn = 0.0;
        let mut widest = 0.0;
        let mut start = 0;
        for (i, edge) in ring.coedges().iter().enumerate() {
            let uv = &traces.get(edge)?.uv;
            let angle = uv.last()?[0] - uv.first()?[0];
            turn += angle;
            if angle.abs() > widest {
                widest = angle.abs();
                start = i;
            }
        }
        if turn.abs() < std::f64::consts::PI || start == 0 {
            continue;
        }
        let mut edges = ring.coedges().to_vec();
        edges.rotate_left(start);
        let mut part = ir.clone();
        let target = part.geometry.loops.iter_mut().find(|l| l.id == *id)?;
        target.boundary = LoopBoundary::Ring(
            cadmpeg_ir::topology::LoopRing::new(edges, ring.vertex_uses().to_vec()).ok()?,
        );
        if let Ok(wall) = Tessellator::new(&part, options).face(&face.id)
            && !wall.refinement_exhausted
            && wall.deviation <= options.chord
            && wall.coedges.len() == traces.len()
            && wall.coedges.iter().all(|e| traces.get(&e.coedge).is_some_and(|old| old.points == e.points))
            && cylinder_complete(c, face.sense, &wall, options)
        {
            *mesh = wall;
            return Some(());
        }
    }
    None
}

//////////////////////////////////////////////////////////////////////////
//Desc:  校正失准的修剪参数，按母线重建细分未收敛的圆柱、圆锥和直纹曲面。
//Params: [IN] ir 需要生成预览的零件
//        [IN] index 当前零件的几何与拓扑索引
//        [IN] face 侧壁所在的面及其法向
//        [IN/OUT] mesh 保留邻面共用的边界采样，全部分段校验通过才替换内部网格
//        [IN] options 三角化精度和顶点上限
//Result: 生成完整且符合公差的侧壁时返回 Some，其他边界保留原网格及告警。
pub(super) fn mesh_band(
    ir: &CadIr,
    index: &ModelIndex,
    face: &cadmpeg_ir::topology::Face,
    mesh: &mut FaceMesh,
    options: Options,
) -> Option<()> {
    let surface = index.surfaces(face.surface.as_str(), StandardIndex)?;
    // 空间边到曲面的最短距离可能很小，但原参数曲线映射到曲面的点已超差。
    // 仅对失准的共边改用空间采样反求参数，且不能改变与邻面共用的点列。
    let inaccurate: HashSet<_> = mesh.coedges.iter().filter(|e| {
        e.from_pcurve && e.points.iter().zip(&e.uv).any(|(&p, &[u, v])| {
            cadmpeg_ir::eval::model_surface_point_by_id(
                EvaluationAdmission::Standard, index, &face.surface, u, v,
            ).is_ok_and(|q| q.get().distance(p) > options.chord)
        })
    }).map(|e| &e.coedge).collect();
    if !inaccurate.is_empty() {
        let mut part = ir.clone();
        for edge in &mut part.geometry.coedges {
            if inaccurate.contains(&edge.id) {
                edge.pcurves.clear();
            }
        }
        if let Ok(wall) = Tessellator::new(&part, options).face(&face.id)
            && !wall.refinement_exhausted
            && wall.deviation <= options.chord
            && !wall.triangles.is_empty()
            && wall.coedges.len() == mesh.coedges.len()
            && wall.coedges.iter().zip(&mesh.coedges).all(|(a, b)| {
                a.coedge == b.coedge && a.points == b.points
            })
        {
            *mesh = wall;
            return Some(());
        }
    }
    if let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Nurbs(n)) = &surface.geometry
        && !n.u_periodic() && !n.v_periodic()
    {
        let axis = if n.u_degree() == 1 {
            1
        } else if n.v_degree() == 1 {
            0
        } else {
            return None;
        };
        return ruled::mesh_strip(index, face, mesh, axis, options);
    }
    if let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(c)) = &surface.geometry
        && mesh.coedges.len() > 4
        && helix::mesh_slot(ir, index, face, c, mesh, options).is_some()
    {
        return Some(());
    }
    // 规则圆环优先沿母线配对，避免保留细分耗尽时积累的内部顶点。
    if mesh_rims(index, &surface.geometry, face.sense, mesh, options).is_some() {
        return Some(());
    }
    if let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(c)) = &surface.geometry
        && cylinder_complete(c, face.sense, mesh, options)
    {
        mesh.refinement_exhausted = false;
        return Some(());
    }
    None
}

//////////////////////////////////////////////////////////////////////////
//Desc:  对同轴圆柱或圆锥的上下圆边按母线配对，直接生成梯形带。
//Params: [IN] index 零件几何索引
//        [IN] geometry 侧壁的支撑曲面
//        [IN] sense 面朝向
//        [IN/OUT] mesh 待核对的边界，全部配对成功后替换侧壁三角形
//        [IN] options 预览弦高、转角和顶点上限
//Result: 满足精度时返回 Some，非同轴圆边或无法完整配对时返回 None。
fn mesh_rims(
    index: &ModelIndex,
    geometry: &SurfaceGeometry,
    sense: Sense,
    mesh: &mut FaceMesh,
    options: Options,
) -> Option<()> {
    let (origin, axis, radius, slope) = match geometry {
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(c)) => (
            c.origin().get(),
            *c.frame().axis().as_raw(),
            c.radius().get(),
            0.0,
        ),
        SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cone(c)) if c.ratio().get() == 1.0 => (
            c.origin().get(),
            *c.frame().axis().as_raw(),
            c.radius().get(),
            c.half_angle().get().tan(),
        ),
        _ => return None,
    };
    // 将同一母线在 ±π 两侧或不同周次的经度配对。只接受两个纬度，
    // 每条圆弧都必须在另一端找到方向相反、跨度相同的分段。
    const EPS: f64 = 1e-8;
    let meridian = |u: f64| {
        (
            (u.sin() / EPS).round() as i64,
            (u.cos() / EPS).round() as i64,
        )
    };
    let mut levels = Vec::<f64>::new();
    let mut vertices = HashMap::new();
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut triangles = Vec::new();
    let mut pending = HashMap::new();
    for edge in &mesh.coedges {
        let [u, v] = *edge.uv.first()?;
        // 含斜切、孔或样条修剪的边界不能按整段母线连接。
        let coedge = index.coedges(edge.coedge.as_str(), StandardIndex)?;
        let rim = index.edges(coedge.edge.as_str(), StandardIndex)?;
        let curve = index.curves(rim.curve()?.as_str(), StandardIndex)?;
        match &curve.geometry {
            CurveGeometry::Solved(SolvedCurveGeometry::Line(_))
                if edge.uv.len() == 2 && (edge.uv[1][0] - u).abs() < EPS =>
            {
                continue;
            }
            CurveGeometry::Solved(SolvedCurveGeometry::Circle(c))
                if axis.cross(*c.frame().axis().as_raw()).norm() < EPS
                    && axis.cross(c.center().get().vector_from(origin)).norm() < EPS => {}
            _ => return None,
        }
        let level = match levels.iter().position(|h| (*h - v).abs() < EPS) {
            Some(i) => i,
            None if levels.len() < 2 => {
                levels.push(v);
                levels.len() - 1
            }
            _ => return None,
        };
        let mut previous = None;
        for (&[angle, height], &p) in edge.uv.iter().zip(&edge.points) {
            let axial = p.vector_from(origin).dot(axis);
            let radial = p.vector_from(origin.translated(axis, axial));
            let r = radial.norm();
            if (height - v).abs() > EPS || (r - radius - axial * slope).abs() > EPS {
                return None;
            }
            let key = meridian(angle);
            let i = *vertices.entry((level, key)).or_insert(positions.len());
            if i == positions.len() {
                let normal = (radial.unit()? - axis.scale(slope)).unit()?;
                normals.push(if sense == Sense::Forward {
                    normal
                } else {
                    normal.scale(-1.0)
                });
                positions.push(p);
            } else if positions[i].distance(p) > EPS {
                return None;
            }
            if let Some((prev, a)) = previous {
                // 母线是直线，梯形片与曲面的最大误差在较大圆弧的弦中点。
                let turn: f64 = angle - prev;
                if a == i
                    || turn.abs() > options.angle
                    || r * (1.0 - (turn * 0.5).cos()) + EPS > options.chord
                {
                    return None;
                }
                let start = meridian(prev);
                if let Some((other, c, d)) = pending.remove(&(key, start)) {
                    if other == level {
                        return None;
                    }
                    let mut pair = [[a, i, c], [a, c, d]];
                    for tri in &mut pair {
                        let [x, y, z] = *tri;
                        let n = positions[y]
                            .vector_from(positions[x])
                            .cross(positions[z].vector_from(positions[x]));
                        if n.dot(normals[x]) < 0.0 {
                            tri.swap(1, 2);
                        }
                    }
                    triangles.extend(pair);
                } else if pending.insert((start, key), (level, a, i)).is_some() {
                    return None;
                }
            }
            previous = Some((angle, i));
        }
    }
    if triangles.is_empty() || !pending.is_empty() || positions.len() > options.max_vertices {
        return None;
    }
    mesh.positions = positions;
    mesh.normals = normals;
    mesh.triangles = triangles;
    mesh.refinement_exhausted = false;
    Some(())
}

#[cfg(test)]
pub(crate) mod tests {
    use crate::decode;

    //////////////////////////////////////////////////////////////////////////
    //Desc:  第三方复合文档按扇区存储，扇区末尾的压缩标记不能按零件分区连续解码。
    #[test]
    fn embedded_storage_preserves_geometry_without_partition_warning() {
        let solid = include_bytes!("../../../tests/fixtures/revolved-fillet.sldprt");
        let mut storage = 1536u32.to_le_bytes().to_vec();
        storage.extend(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1");
        storage.resize(4 + 1024 - 26, 0);
        storage.extend(336u32.to_le_bytes());
        storage.extend(b"\x23\x1d\xd5\x71\xda\x81\x48\xa2\xa8\x58\x98\xb2\x1b\x89\xef\x99");
        storage.extend(528u32.to_le_bytes());
        storage.extend([48, 1]);
        storage.extend(b"S\0p\0e\0c\0i\0a\0l\0");
        storage.resize(4 + 1536, 0);
        let with_stream = |name: &[u8]| {
            let mut block = super::display_block(&storage);
            block[30..34].copy_from_slice(&(name.len() as u32).to_le_bytes());
            block.splice(34..34 + super::DISPLAY.len(), name.iter().map(|b| b.rotate_left(4)));
            decode("sldprt", &[&solid[..], &block[8..]].concat()).unwrap()
        };
        let mesh = with_stream(b"ThirdPtyStore/ThirdPtySTGStore");
        assert_eq!(mesh.indices, decode("sldprt", solid).unwrap().indices);
        assert!(mesh.warning.is_empty(), "{}", mesh.warning);
        let invalid = with_stream(b"Contents/Config-0-Partition");
        assert!(invalid.warning.contains("部分数据无法解析"));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  空图形体目录不代表实体丢失，含子项或中断的目录仍需提示。
    #[test]
    fn empty_graphics_folder_preserves_solid() {
        let solid = include_bytes!("../../../tests/fixtures/revolved-fillet.sldprt");
        let folder = include_bytes!("../../../tests/fixtures/graphics-folder.bin");
        let original = decode("sldprt", solid).unwrap();
        let with_features = |features: &[u8]| {
            let mut block = super::display_block(features);
            let name = b"Contents/Config-0-ResolvedFeatures";
            block[30..34].copy_from_slice(&(name.len() as u32).to_le_bytes());
            block.splice(34..34 + super::DISPLAY.len(), name.iter().map(|b| b.rotate_left(4)));
            decode("sldprt", &[&solid[..], &block[8..]].concat()).unwrap()
        };
        let mesh = with_features(folder);
        assert_eq!(mesh.positions, original.positions);
        assert_eq!(mesh.indices, original.indices);
        assert_eq!(mesh.warning, "");
        // 在目录结束记录前插入网格体类，模拟非空目录。
        let child = b"\xff\xff\x01\x00\x13\x00moMeshBodyFeature_c";
        for data in [
            [&folder[..221], child, &folder[221..]].concat(),
            [&folder[..221], &folder[221..], child].concat(),
            folder[..221].to_vec(),
        ] {
            assert!(with_features(&data).warning.contains("部分数据无法解析"));
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证反向参数边与邻面共用同一条空间边，不会在端点回折出缝隙。
    #[test]
    fn reversed_surface_edges_close_the_connector() {
        let mesh = decode(
            "sldprt",
            include_bytes!("../../../tests/fixtures/connector-rim.sldprt"),
        )
        .unwrap();
        check_closed_mesh(&mesh);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证闭合实体的每条边正反各使用一次，且无退化边和精度告警。
    //Params: [IN] mesh 解码后的毫米制网格，按纳米精度合并同一空间点
    fn check_closed_mesh(mesh: &crate::PartMesh) {
        let mut uses = std::collections::HashMap::new();
        for triangle in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [0, 1, 2].map(|i| {
                let j = triangle[i] as usize * 3;
                [0, 1, 2].map(|k| (mesh.positions[j + k] * 1e6).round() as i32)
            });
            for (a, b) in [(a, b), (b, c), (c, a)] {
                assert_ne!(a, b);
                let counts = uses.entry((a.min(b), a.max(b))).or_insert([0, 0]);
                counts[usize::from(a > b)] += 1;
            }
        }
        assert!(!uses.is_empty() && uses.values().all(|&counts| counts == [1, 1]));
        assert_eq!(mesh.warning, "");
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  原始公差顶点偏离平面 0.19 毫米时仍需预览并提示真实的四个超差面。
    #[test]
    fn tolerant_vertex_keeps_accuracy_warning() {
        let raw = include_bytes!("../../../tests/fixtures/tolerant-vertex.sldprt");
        let mesh = decode("sldprt", raw).unwrap();
        assert!(!mesh.indices.is_empty());
        assert_eq!(mesh.warning, "有 4 个面的预览精度未确认。");
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  两个平面上的独立草图应保留直线和圆弧，不能把线框误读成实体。
    #[test]
    fn sketch_only_preserves_curves_without_faces() {
        let raw = include_bytes!("../../../tests/fixtures/sketch-only.sldprt");
        let mesh = decode("sldprt", raw).unwrap();
        assert!(mesh.indices.is_empty() && !mesh.solid);
        assert_eq!(&mesh.positions[..6], &[0., 0., 0., 0., 16., 0.]);
        assert!(mesh.positions.chunks_exact(3).any(|p| p == [0., -5., -3.5]));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证靠近球极的加强筋圆角仍能按预览公差完成细分。
    #[test]
    fn spherical_fillets_reach_preview_accuracy() {
        let mesh = decode(
            "sldprt",
            include_bytes!("../../../tests/fixtures/rib-round.sldprt"),
        )
        .unwrap();
        check_closed_mesh(&mesh);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证带整圆和分段圆边界的同轴筒壁均能按预览公差生成网格。
    #[test]
    fn cylindrical_rims_reach_preview_accuracy() {
        let mesh = decode(
            "sldprt",
            include_bytes!("../../../tests/fixtures/cap-rims.sldprt"),
        )
        .unwrap();
        // 整圆上下缘可直接按母线配对，应保留原有紧凑网格，避免细分耗尽的内部冗余点。
        assert_eq!(mesh.indices.len() / 3, 6260);
        check_closed_mesh(&mesh);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  风扇叶片薄端的边线接近直线，仍需按曲面法向变化给两侧面安排相同采样。
    #[test]
    fn blade_tip_normals_follow_surface() {
        let raw = include_bytes!("../../../tests/fixtures/fan-rotor.sldprt");
        let (mut ir, _, _) = crate::read_part(&crate::SldprtCodec, raw)
            .unwrap()
            .into_parts();
        super::restore_boundaries(&mut ir);
        let index = super::ModelIndex::new_model_only(&ir);
        let options = super::Options::default();
        let mut builder = super::Tessellator::new(&ir, options);
        let face = &ir.geometry.faces[6];
        let blade = builder.face(&face.id).unwrap();
        let adjacent = builder.face(&ir.geometry.faces[3].id).unwrap();
        let mut points = blade.coedges[2].points.clone();
        points.reverse();
        assert!(adjacent.coedges.iter().any(|edge| edge.points == points));
        let mut previous = None;
        for &[u, v] in &blade.coedges[2].uv {
            let d = cadmpeg_ir::eval::model_surface_partials_by_id(
                super::EvaluationAdmission::Standard,
                &index,
                &face.surface,
                u,
                v,
            )
            .unwrap()
            .into_raw();
            let normal = d.du.cross(d.dv).unit().unwrap();
            if let Some(n) = previous {
                assert!(normal.dot(n) >= options.angle.cos(), "薄端法向跳变过大");
            }
            previous = Some(normal);
        }
        assert!(!blade.refinement_exhausted);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  风扇外圈带孔的圆柱面实际已达到弦高要求，缺少三角形时不能通过同一检查。
    #[test]
    fn trimmed_cylinder_requires_complete_mesh() {
        let raw = include_bytes!("../../../tests/fixtures/fan-rotor.sldprt");
        let (mut ir, _, _) = crate::read_part(&crate::SldprtCodec, raw)
            .unwrap()
            .into_parts();
        super::restore_boundaries(&mut ir);
        let index = super::ModelIndex::new_model_only(&ir);
        let options = super::Options::default();
        let mut builder = super::Tessellator::new(&ir, options);
        for i in [137, 167] {
            let face = &ir.geometry.faces[i];
            let mut wall = builder.face(&face.id).unwrap();
            let original = wall.triangles.clone();
            super::mesh_band(&ir, &index, face, &mut wall, options);
            assert!(!wall.refinement_exhausted, "圆柱面 {i} 仍报告精度告警");
            assert_eq!(wall.triangles, original);
            wall.triangles.pop();
            wall.refinement_exhausted = true;
            super::mesh_band(&ir, &index, face, &mut wall, options);
            assert!(wall.refinement_exhausted);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  弯头螺纹和横孔的交线不能用穿过曲面的折线代替，所有共享边均需贴合邻面。
    #[test]
    fn elbow_intersections_follow_both_supports() {
        let raw = include_bytes!("../../../tests/fixtures/elbow-pole.sldprt");
        let (mut ir, _, _) = crate::read_part(&crate::SldprtCodec, raw)
            .unwrap()
            .into_parts();
        super::restore_boundaries(&mut ir);
        crate::normalize_spheres(&mut ir);
        let options = super::Options::default();
        let mut builder = super::Tessellator::new(&ir, options);
        super::sample_sphere_edges(&ir, &mut builder);
        let mut worst = 0.0_f64;
        for face in &ir.geometry.faces {
            let mesh = builder.face(&face.id).unwrap();
            assert!(!mesh.triangles.is_empty());
            worst = worst.max(mesh.deviation);
        }
        assert!(worst <= options.chord, "边界偏离曲面 {worst} mm");
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  两侧螺纹面沿母线分段，端部细分也应满足精度且不产生翻转的细长三角形。
    #[test]
    fn elbow_thread_flanks_reach_preview_accuracy() {
        let raw = include_bytes!("../../../tests/fixtures/elbow-pole.sldprt");
        let (mut ir, _, _) = crate::read_part(&crate::SldprtCodec, raw)
            .unwrap()
            .into_parts();
        super::restore_boundaries(&mut ir);
        let g = &mut ir.geometry;
        g.faces = vec![g.faces[2].clone(), g.faces[8].clone()];
        let mesh = crate::mesh_faces(&mut ir, true);
        assert_eq!(mesh.warning, "");
        assert!(!mesh.indices.is_empty());
        let normal = |i: u32| {
            let j = 3 * i as usize;
            let n = &mesh.normals[j..j + 3];
            super::Vector3::new(n[0] as f64, n[1] as f64, n[2] as f64)
        };
        for tri in mesh.indices.chunks_exact(3) {
            for k in 0..3 {
                assert!(
                    normal(tri[k]).dot(normal(tri[(k + 1) % 3]))
                        >= super::Options::default().angle.cos()
                );
            }
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  单独验证弯头跨越球极的圆弧，避免其他非球面边界偏差干扰判断。
    #[test]
    fn meridian_crossing_pole_does_not_fold() {
        let raw = include_bytes!("../../../tests/fixtures/elbow-pole.sldprt");
        let (mut ir, _, _) = crate::read_part(&crate::SldprtCodec, raw)
            .unwrap()
            .into_parts();
        super::restore_boundaries(&mut ir);
        crate::normalize_spheres(&mut ir);
        let g = &mut ir.geometry;
        g.faces.retain(|f| {
            g.surfaces.iter().any(|s| {
                s.id == f.surface
                    && matches!(
                        s.geometry,
                        super::SurfaceGeometry::Solved(super::SolvedSurfaceGeometry::Sphere(_))
                    )
            })
        });
        let mesh = crate::mesh_faces(&mut ir, true);
        assert!(!mesh.indices.is_empty());
        assert_eq!(mesh.warning, "");
    }

    //////////////////////////////////////////////////////////////////////////
    //////////////////////////////////////////////////////////////////////////
    //Desc:  横孔参数曲线偏离共享空间边界时，孔壁仍要达到预览精度并保留邻面采样。
    #[test]
    fn trimmed_hole_keeps_shared_edges() {
        let raw = include_bytes!("../../../tests/fixtures/helical-slot.sldprt");
        let (mut ir, _, _) = crate::read_part(&crate::SldprtCodec, raw).unwrap().into_parts();
        super::restore_boundaries(&mut ir);
        let g = &mut ir.geometry;
        g.faces = vec![g.faces[19].clone()];
        let wall = super::Tessellator::new(&ir, super::Options::default())
            .face(&ir.geometry.faces[0].id).unwrap();
        let mesh = crate::mesh_faces(&mut ir, true);
        assert_eq!(mesh.warning, "");
        assert!(!mesh.indices.is_empty());
        for p in wall.coedges.iter().flat_map(|e| &e.points) {
            assert!(mesh.positions.chunks_exact(3).any(|q| q == [p.x as f32, p.y as f32, p.z as f32]));
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  槽口的直纹曲面不能跨越多段曲率变化直接连边，窄端缺口处也要满足转角公差。
    #[test]
    fn ruled_slot_respects_normal_limit() {
        let raw = include_bytes!("../../../tests/fixtures/helical-slot.sldprt");
        let (mut ir, _, _) = crate::read_part(&crate::SldprtCodec, raw).unwrap().into_parts();
        super::restore_boundaries(&mut ir);
        // 夹具第 64 个面是两条二次样条之间的窄条，其中一侧还有一个凹口。
        let g = &mut ir.geometry;
        g.faces = vec![g.faces[63].clone()];
        let mesh = crate::mesh_faces(&mut ir, true);
        let normal = |i: u32| {
            let j = 3 * i as usize;
            let n = &mesh.normals[j..j + 3];
            super::Vector3::new(n[0] as f64, n[1] as f64, n[2] as f64)
        };
        let limit = super::Options::default().angle.cos();
        assert!(!mesh.indices.is_empty());
        for tri in mesh.indices.chunks_exact(3) {
            for k in 0..3 {
                assert!(normal(tri[k]).dot(normal(tri[(k + 1) % 3])) >= limit);
            }
        }
        assert_eq!(mesh.warning, "");
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  内孔螺旋槽从端面开口，展开后只覆盖槽间材料，并保留横孔。
    #[test]
    fn helical_slot_leaves_one_inner_wall() {
        let raw = include_bytes!("../../../tests/fixtures/helical-slot.sldprt");
        let (mut ir, _, _) = crate::read_part(&crate::SldprtCodec, raw).unwrap().into_parts();
        super::restore_boundaries(&mut ir);
        let g = &mut ir.geometry;
        g.faces.retain(|f| {
            f.sense == super::Sense::Reversed && g.surfaces.iter().any(|s| {
                s.id == f.surface && matches!(&s.geometry,
                    super::SurfaceGeometry::Solved(super::SolvedSurfaceGeometry::Cylinder(c))
                        if (c.radius().get() - 5.0).abs() < 1e-6)
            })
        });
        assert_eq!(g.faces.len(), 1);
        // 将各有向边界在半径 5 mm 的展开面上积分，横孔及槽的面积自动扣除。
        let wall = super::Tessellator::new(&ir, super::Options::default())
            .face(&ir.geometry.faces[0].id).unwrap();
        let expected = wall.coedges.iter().flat_map(|e| e.uv.windows(2))
            .map(|p| 5.0 * (p[1][0] - p[0][0]) * (p[0][1] + p[1][1]) / 2.0)
            .sum::<f64>().abs();
        let mesh = crate::mesh_faces(&mut ir, true);
        let point = |i: u32| {
            let j = 3 * i as usize;
            let p = &mesh.positions[j..j + 3];
            cadmpeg_ir::math::Point3::new(p[0] as f64, p[1] as f64, p[2] as f64)
        };
        let mut area = 0.0;
        for t in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [t[0], t[1], t[2]].map(point);
            let n = b.vector_from(a).cross(c.vector_from(a));
            assert!(n.x * a.x + n.y * a.y < 0.0, "内壁三角形翻向外侧");
            area += n.norm() * 0.5;
        }
        assert!((area - expected).abs() < 1.0, "内壁面积 {area}，展开面积 {expected}");
        assert_eq!(mesh.warning, "");
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  弯头边界的密集细分点转成单精度后会重合，输出网格应只保留有效三角形及其顶点。
    #[test]
    fn elbow_mesh_has_no_collapsed_facets_or_unused_vertices() {
        let raw = include_bytes!("../../../tests/fixtures/elbow-pole.sldprt");
        let mesh = decode("sldprt", raw).unwrap();
        // 圆柱展开缝经过横孔附近时，不能让一侧长边跨过另一侧的交线端点。
        check_closed_mesh(&mesh);
        let mut used = vec![false; mesh.positions.len() / 3];
        for tri in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [tri[0], tri[1], tri[2]].map(|i| {
                let j = i as usize;
                used[j] = true;
                let p = &mesh.positions[j * 3..][..3];
                cadmpeg_ir::math::Point3::new(p[0] as f64, p[1] as f64, p[2] as f64)
            });
            assert!(b.vector_from(a).cross(c.vector_from(a)).norm() > 0.0);
        }
        assert!(used.iter().all(|&v| v));
        assert_eq!(mesh.positions.len(), mesh.normals.len());
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证贯穿五圈螺旋槽的外壁只覆盖剩余材料，保留两端的四个横孔。
    #[test]
    fn helical_slot_leaves_one_outer_wall() {
        let raw = include_bytes!("../../../tests/fixtures/helical-slot.sldprt");
        let (mut ir, _, _) = crate::read_part(&crate::SldprtCodec, raw)
            .unwrap()
            .into_parts();
        super::restore_boundaries(&mut ir);
        let g = &mut ir.geometry;
        g.faces.retain(|f| g.surfaces.iter().any(|s| s.id==f.surface &&
            matches!(&s.geometry,super::SurfaceGeometry::Solved(super::SolvedSurfaceGeometry::Cylinder(c))
                if (c.radius().get()-9.5).abs()<1e-6)));
        assert_eq!(g.faces.len(), 1);
        let mesh = crate::mesh_faces(&mut ir, true);
        let point = |i: u32| {
            let j = 3 * i as usize;
            let p = &mesh.positions[j..j + 3];
            cadmpeg_ir::math::Point3::new(p[0] as f64, p[1] as f64, p[2] as f64)
        };
        let mut area = 0.0;
        for t in mesh.indices.chunks_exact(3) {
            let [a, b, c] = [t[0], t[1], t[2]].map(point);
            let n = b.vector_from(a).cross(c.vector_from(a));
            assert!(n.x * a.x + n.y * a.y > 0.0, "外壁三角形翻向内侧");
            area += n.norm() * 0.5;
        }
        // 圆柱高 24.4 mm，五圈槽各占 0.5 mm，四个横孔在展开面上共约 74 mm²。
        let expected = std::f64::consts::TAU * 9.5 * (24.4 - 5.0 * 0.5) - 74.0;
        assert!((area - expected).abs() < 2.0, "外壁面积 {area}");
        assert_eq!(mesh.warning, "");
    }

    fn push_utf16(buf: &mut Vec<u8>, text: &str) {
        buf.extend_from_slice(&[0xff, 0xfe, 0xff]);
        let units: Vec<u16> = text.encode_utf16().collect();
        if units.len() < 255 {
            buf.push(units.len() as u8);
        } else {
            buf.push(255);
            buf.extend_from_slice(&(units.len() as u16).to_le_bytes());
        }
        for u in units {
            buf.extend_from_slice(&u.to_le_bytes());
        }
    }

    fn make_visual(rgb: [u8; 3], tex: &str, mat: &str, transp: f64, thread_scale: Option<f64>) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&[rgb[0], rgb[1], rgb[2], 0]);
        v.extend_from_slice(&[0; 8]);
        push_utf16(&mut v, tex);
        push_utf16(&mut v, mat);
        for s in [1.0f64, 1.0, 0.7, 0.3125, transp, 0.0] {
            v.extend_from_slice(&s.to_le_bytes());
        }
        if let Some(scale) = thread_scale {
            v.extend_from_slice(&1u32.to_le_bytes());
            v.extend_from_slice(&scale.to_le_bytes());
            v.extend_from_slice(&scale.to_le_bytes());
            v.extend_from_slice(&[0u8; 16]);
        } else {
            v.extend_from_slice(&0u32.to_le_bytes());
        }
        v
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  大装配跨过短编号上限后，单状态和双状态仍应复用原来的面色。
    #[test]
    fn extended_appearance_reference() {
        use super::{Appearance, Color, appearance, state_appearance};
        let mut objects = std::collections::HashMap::new();
        let mut next = 39842;
        let mut def = vec![1, 128];
        def.extend(make_visual([255, 128, 128], "", "", 0., None));
        appearance(&def, &mut next, &mut objects);
        let mut reference = vec![255, 127];
        reference.extend(39842u32.to_le_bytes());
        let pink = Color::from_rgba8(255, 128, 128, 255);
        let color = appearance(&reference, &mut next, &mut objects);
        assert!(matches!(color, Appearance::Explicit(v) if v.color == pink));
        let mut pair = vec![2, 0, 0, 0, 1, 0, 0, 0];
        pair.extend(reference);
        pair.extend([2, 0, 0, 0, 0, 0]);
        let color = state_appearance(&pair, Some(1), &mut next, &mut objects);
        assert!(matches!(color, Appearance::Explicit(v) if v.color == pink));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  第二个显示状态直接复用第一个状态刚定义的外观，后续面也应使用同一颜色。
    #[test]
    fn second_state_reuses_first_inline_color() {
        use super::{Appearance, Color, face_appearance};
        for tail in [vec![1u32, 0x00fffeff, 0, 0], vec![u32::MAX, 0, 0]] {
            let mut data = vec![0; 192];
            data.extend([2u32, 1].into_iter().flat_map(u32::to_le_bytes));
            data.extend(0x8023u16.to_le_bytes());
            data.extend(make_visual([255, 128, 128], "", "", 0., None));
            data.extend(tail.into_iter().flat_map(u32::to_le_bytes));
            data.extend(2u32.to_le_bytes());
            data.extend(41u16.to_le_bytes());
            let mut objects = std::collections::HashMap::new();
            let mut next = 41;
            let pink = Color::from_rgba8(255, 128, 128, 255);
            let a = face_appearance(&data, Some(2), &mut next, &mut objects);
            assert!(matches!(a, Appearance::Explicit(v) if v.color == pink));
            let mut shared = data[..200].to_vec();
            shared.extend(41u16.to_le_bytes());
            shared.extend(2u32.to_le_bytes());
            shared.extend(41u16.to_le_bytes());
            let b = face_appearance(&shared, Some(1), &mut next, &mut objects);
            assert!(matches!(b, Appearance::Explicit(v) if v.color == pink));
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  多配置装配的双状态编号可从 3 或 18 开始，组件和面都使用文件中的实际编号。
    #[test]
    fn numbered_component_and_face_appearances() {
        use super::{Appearance, Color, component_color, face_appearance};
        let teal = [0, 150, 150];
        let red = [255, 0, 0];
        for (id, other) in [(3u32, teal), (18, red)] {
            let mut pair: Vec<_> = [2, id].into_iter().flat_map(u32::to_le_bytes).collect();
            pair.extend(0x8034u16.to_le_bytes());
            pair.extend(make_visual(teal, "", "", 0., None));
            pair.extend([u32::MAX, 0, 0, id + 1].into_iter().flat_map(u32::to_le_bytes));
            pair.extend(0x8034u16.to_le_bytes());
            pair.extend(make_visual(other, "", "", 0., None));
            let color = Color::from_rgba8(other[0], other[1], other[2], 255);
            assert_eq!(component_color(&pair, Some(id as usize + 1)), Some(color));
            assert_eq!(component_color(&pair, None), (other == teal).then_some(color));
            let mut objects = std::collections::HashMap::new();
            let mut next = 70;
            let face = face_appearance(&[vec![0; 192], pair.clone()].concat(), Some(id as usize + 1), &mut next, &mut objects);
            assert!(matches!(face, Appearance::Explicit(v) if v.color == color));
            // 下一张面直接复用上面的两个对象，状态号仍然是文档中的编号。
            let mut refs = pair[..8].to_vec();
            refs.extend(70u16.to_le_bytes());
            refs.extend((id + 1).to_le_bytes());
            refs.extend(71u16.to_le_bytes());
            let reused = face_appearance(&[vec![0; 192], refs].concat(), Some(id as usize), &mut next, &mut objects);
            assert!(matches!(reused, Appearance::Explicit(v) if v.color == Color::from_rgba8(0, 150, 150, 255)));
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  第二状态继承时，第一状态指定的金色仍可用于当前面和后续复用面。
    #[test]
    fn rendered_face_with_inherited_second_state() {
        use super::{Appearance, Color, appearance, state_appearance};
        let mut pair = vec![2, 0, 0, 0, 1, 0, 0, 0, 52, 128];
        pair.extend(make_visual([252, 188, 72], "", "", 0., None));
        // 渲染材质尾部的 -1 与状态编号之间还有两个零字段。
        pair.extend([255; 4]);
        pair.extend([0; 8]);
        pair.extend([2, 0, 0, 0, 0, 0]);
        let mut objects = std::collections::HashMap::new();
        let mut next = 94;
        let gold = Color::from_rgba8(252, 188, 72, 255);
        let first = state_appearance(&pair, Some(1), &mut next, &mut objects);
        assert!(matches!(first, Appearance::Explicit(v) if v.color == gold));
        let reused = appearance(&[94, 0], &mut next, &mut objects);
        assert!(matches!(reused, Appearance::Explicit(v) if v.color == gold));
        let second = state_appearance(&pair, Some(2), &mut next, &mut objects);
        assert!(matches!(second, Appearance::Inherit));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  旧版圆柱螺纹没有 UV 通道数据，条纹沿轴向按纹理比例重复，同一高度保持同相位。
    #[test]
    fn legacy_thread_without_uv() {
        let mut dl = b"\xff\xff\x01\x00\x14\x00moVisualProperties_c".to_vec();
        dl.extend(make_visual([69, 189, 203], "", "", 0., None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c\x01\0");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        let mut face = make_face_table(&[
            [0.015, 0., 0.], [0.015, 0.007, 0.], [0., 0., 0.015],
        ]);
        // 两条母线的内壁法向均垂直于孔轴。对照组为平面，无法从法向确定轴向。
        let normals = 44 + 3 * 12 + 12;
        let mut directions = 3u32.to_le_bytes().to_vec();
        for x in [-1f32, -1., 0.] {
            directions.extend([x, 0., -1. - x].into_iter().flat_map(f32::to_le_bytes));
        }
        face.splice(normals..normals + 4, directions);
        let normal_start = dl.len() + normals + 4;
        dl.extend(face);
        dl.extend([0; 136]);
        dl.extend([1u32, 8, 100, 2, 0, 1, 12, 100, 2, 0, 12, 100, 2, 0, 0]
            .into_iter().flat_map(u32::to_le_bytes));
        dl.extend(0x8022u16.to_le_bytes());
        dl.extend(make_visual([69, 189, 203], "Thread", "Steel", 0., Some(15. / 7.)));
        let mesh = decode("sldprt", &super::display_block(&dl)).unwrap();
        assert_eq!(mesh.thread_ranges, [0, 1, 0, 0]);
        assert!(((mesh.thread_v[1] - mesh.thread_v[0]).abs() - 59.055).abs() < 0.01);
        assert_eq!(mesh.thread_v[0], mesh.thread_v[2]);

        dl.copy_within(normal_start..normal_start + 12, normal_start + 24);
        let flat = decode("sldprt", &super::display_block(&dl)).unwrap();
        assert!(flat.thread_ranges.is_empty());
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  旧版带空纹理坐标和两个空附加通道的单实体，未指定外观的面沿用文档蓝色，独立面色优先。
    #[test]
    fn legacy_empty_channels_keep_part_color() {
        let mut dl = b"\xff\xff\x01\x00\x14\x00moVisualProperties_c".to_vec();
        dl.extend(make_visual([128, 128, 255], "Steel", "Steel", 0., None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c\x02\0");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        for z in [0., 0.01] {
            if z > 0. {
                dl.extend_from_slice(&[5, 128]);
            }
            dl.extend(make_face_table(&[[0., 0., z], [0.01, 0., z], [0., 0.01, z]]));
            dl.extend([0; 136]);
            dl.extend([1u32, 8, 100, 2, 0, 1, 12, 100, 2, 0, 12, 100, 2, 0]
                .into_iter().flat_map(u32::to_le_bytes));
            dl.extend([0; 6]);
        }
        let raw = super::display_block(&dl);
        let mesh = decode("sldprt", &raw).unwrap();
        assert_eq!(mesh.indices.len(), 6);
        assert_eq!(mesh.color_ranges, [0, 1]);
        assert_eq!(mesh.color_values, [128. / 255., 128. / 255., 1., 1.]);

        // 旧实体在末面的引用和两个 64 位编号后直接保存外观，后面才是文档默认外观。
        let mut body = dl.clone();
        body.extend([115414u64, 101].into_iter().flat_map(u64::to_le_bytes));
        body.extend(0x8022u16.to_le_bytes());
        body.extend(make_visual([232, 113, 8], "", "", 0., None));
        body.extend(0x8022u16.to_le_bytes());
        body.extend(make_visual([128, 128, 255], "", "", 0., None));
        let mesh = decode("sldprt", &super::display_block(&body)).unwrap();
        assert_eq!(mesh.color_values, [232. / 255., 113. / 255., 8. / 255., 1.]);

        dl.truncate(dl.len() - 2);
        dl.extend(0x8023u16.to_le_bytes());
        dl.extend(make_visual([255, 0, 0], "", "", 0., None));
        let mesh = decode("sldprt", &super::display_block(&dl)).unwrap();
        assert_eq!(mesh.color_ranges, [0, 0, 1, 1]);
        assert_eq!(mesh.color_values, [128. / 255., 128. / 255., 1., 1., 1., 0., 0., 1.]);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  带扩展外观的零件仅显示草图时，不能用建模分区补回隐藏实体。
    #[test]
    fn extended_empty_body_table_preserves_only_sketch() {
        let solid = include_bytes!("../../../tests/fixtures/revolved-fillet.sldprt");
        let sketch = include_bytes!("../../../tests/fixtures/sketch-only.sldprt");
        let (_, mut display) = super::prepare(sketch);
        let state = b"\0\0\x01\0\0\0\xff\xff\xff\xff\x31\x80";
        let at = display.data.windows(state.len()).position(|w| w == state).unwrap();
        let mut footer = b"\xff\xfe\xff\0\0\0\0\0\x01\0\0\0\xff\xfe\xff\0".to_vec();
        footer.extend([0u32, 1, u32::MAX, 0, 0].into_iter().flat_map(u32::to_le_bytes));
        display.data.splice(at - 28..at, footer);
        for count in [0, 1] {
            display.data[at + 8] = count;
            let block = super::display_block(&display.data);
            let mesh = decode("sldprt", &[&solid[..], &block[8..]].concat()).unwrap();
            assert_eq!(mesh.indices.is_empty(), count == 0);
            assert_eq!(mesh.line_ends.len(), decode("sldprt", sketch).unwrap().line_ends.len());
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  旧版零件没有显示状态表，只有完整外观和零实体计数才表示有意隐藏全部实体。
    #[test]
    fn compact_empty_body_table() {
        let mut data = b"moVisualProperties_c".to_vec();
        data.extend([240, 172, 30, 0, 0, 0, 0, 0, 192, 192, 192, 0]);
        data.extend_from_slice(b"\xff\xfe\xff\x05S\0t\0e\0e\0l\0\xff\xfe\xff\x05S\0t\0e\0e\0l\0");
        data.extend([1f64, 0.95, 0.6, 0.02, 0., 0.].into_iter().flat_map(f64::to_le_bytes));
        data.extend([0; 8]);
        data.extend([224, 241, 158, 37, 0, 0, 0, 0]);
        let mut display = super::Display { data, ..Default::default() };
        assert!(display.has_empty_body_table());
        display.data.pop();
        assert!(!display.has_empty_body_table());
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  两个旧式轮廓通道之后按面恢复颜色，空引用继承零件色，独立面保留覆盖色。
    #[test]
    fn compact_face_colors() {
        let mut dl = b"\xff\xff\x01\x00\x14\x00moVisualProperties_c".to_vec();
        dl.extend(make_visual([255, 128, 0], "Steel", "Steel", 0., None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c\x02\0");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        for z in [0., 0.01] {
            if z > 0. {
                dl.extend_from_slice(&[5, 128]);
            }
            dl.extend(make_face_table(&[[0., 0., z], [0.01, 0., z], [0., 0.01, z]]));
            dl.extend([12u32, 10, 2, 1, 0, 0, 0, 8, 10, 2, 1, 0, 0].into_iter().flat_map(u32::to_le_bytes));
            dl.extend([0; 108]);
            dl.extend([4u32, 8, 1, 1, 0, 1].into_iter().flat_map(u32::to_le_bytes));
            if z == 0. {
                dl.extend([0; 2]);
            } else {
                dl.extend(0x8018u16.to_le_bytes());
                dl.extend(make_visual([0, 255, 0], "", "", 0., None));
            }
        }
        let mesh = decode("sldprt", &super::display_block(&dl)).unwrap();
        assert_eq!(mesh.color_values, [1., 128. / 255., 0., 1., 0., 1., 0., 1.]);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证零件状态色替换文档底色，并保留显式面色。
    #[test]
    fn part_state_color_preserves_face_override() {
        let mut dl = b"\xff\xff\x01\x00\x14\x00moVisualProperties_c".to_vec();
        dl.extend(make_visual([255, 128, 0], "texture", "ABS", 0., None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c\x02\0");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        for z in [0., 0.01] {
            if z > 0. {
                dl.extend([5, 128]);
            }
            dl.extend(make_face_table(&[[0., 0., z], [0.01, 0., z], [0., 0.01, z]]));
            dl.extend([0; 192]);
            dl.extend([1u32, u32::MAX].into_iter().flat_map(u32::to_le_bytes));
            if z == 0. {
                dl.extend([0; 2]);
            } else {
                dl.extend(0x8018u16.to_le_bytes());
                dl.extend(make_visual([0, 255, 0], "", "", 0., None));
            }
        }

        // 文档底色为橙色，实体没有独立材质。当前显示状态的蓝色只替换继承色，保留绿色面。
        dl.extend([1u32, u32::MAX].into_iter().flat_map(u32::to_le_bytes));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c\0\0");
        dl.extend([1u32, 6, 0, 1, 0].into_iter().flat_map(u32::to_le_bytes));
        dl.extend_from_slice(b"\xff\xfe\xff\x01A\0");
        dl.extend([0u32, 1, u32::MAX].into_iter().flat_map(u32::to_le_bytes));
        dl.extend(0x8018u16.to_le_bytes());
        dl.extend(make_visual([4, 216, 255], "", "ABS", 0., None));
        let mesh = decode("sldprt", &super::display_block(&dl)).unwrap();
        assert_eq!(mesh.color_values, [4. / 255., 216. / 255., 1., 1., 0., 1., 0., 1.]);
    }

    fn make_face_table(verts: &[[f32; 3]]) -> Vec<u8> {
        let mut t = Vec::new();
        for w in [1u32, 1, 4, 8, 2, 1, verts.len() as u32, 12, 100, 2, verts.len() as u32] {
            t.extend_from_slice(&w.to_le_bytes());
        }
        for v in verts {
            for c in v {
                t.extend_from_slice(&c.to_le_bytes());
            }
        }
        for w in [12u32, 100, 2, 0, 4, 8, 2, 0, 4, 8, 2, 1, 4, 1, 8, 2, 0] {
            t.extend_from_slice(&w.to_le_bytes());
        }
        t
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  构造含本地块及目录的 SolidWorks 测试容器。
    //Params: [IN] entries 按写入顺序提供成员名和原始内容
    //Result: 可分别交给完整读取与范围读取入口的文件字节。
    pub(crate) fn native_zip_with_blocks(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = vec![1, 0, 0, 0, 0, 0, 0, 4];
        let mut locals = Vec::new();
        for &(name, data) in entries {
            let local_off = out.len();
            let comp = miniz_oxide::deflate::compress_to_vec(data, 1);
            let crc = super::crc32(data);
            let swapped: Vec<u8> = name.as_bytes().iter().map(|b| b.rotate_left(4)).collect();
            out.extend_from_slice(b"PK\x03\x04");
            let marker_off = out.len();
            out.extend_from_slice(super::BLOCK);
            for w in [0x41u32, crc, comp.len() as u32, data.len() as u32, swapped.len() as u32] {
                out.extend_from_slice(&w.to_le_bytes());
            }
            out.extend_from_slice(&swapped);
            out.extend_from_slice(&comp);
            locals.push((local_off, marker_off, swapped, crc, comp.len() as u32, data.len() as u32));
        }
        let cd_start = out.len();
        for (local_off, marker_off, swapped, crc, comp_len, uncomp_len) in &locals {
            out.extend_from_slice(b"PK\x01\x02");
            out.extend_from_slice(&[0x00, 0x00]); // version made by (native_layout requires 0)
            out.extend_from_slice(super::BLOCK);
            for w in [0x41u32, *crc, *comp_len, *uncomp_len] {
                out.extend_from_slice(&w.to_le_bytes());
            }
            out.extend_from_slice(&(swapped.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes()); // extra
            out.extend_from_slice(&0u16.to_le_bytes()); // comment
            out.extend_from_slice(&0u16.to_le_bytes()); // disk
            out.extend_from_slice(&0u16.to_le_bytes()); // internal
            out.extend_from_slice(&0u32.to_le_bytes()); // external
            // native_layout: local = relative + outer_hdr(8) + 4 => relative = marker_off - 12
            let _ = local_off;
            out.extend_from_slice(&((*marker_off - 12) as u32).to_le_bytes());
            out.extend_from_slice(swapped);
        }
        let cd_size = (out.len() - cd_start) as u32;
        out.extend_from_slice(b"PK\x05\x06");
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(locals.len() as u16).to_le_bytes());
        out.extend_from_slice(&(locals.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&(cd_start as u32 - 8).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证原生容器含 UTF-8 非 ASCII 成员名（如中文虚拟件）时可正常解码，且名不匹配时仍拒绝。
    #[test]
    fn non_ascii_utf8_member_name_decodes_with_matching_directory() {
        let mut dl = Vec::new();
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00moVisualProperties_c");
        dl.extend_from_slice(&make_visual([200, 100, 50], "", "Steel", 0.0, None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c");
        dl.extend_from_slice(&1u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        dl.extend_from_slice(&make_face_table(&[[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]));
        dl.extend_from_slice(&[0u8; 196]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 0, 0]);
        let valid = native_zip_with_blocks(&[
            ("Contents/DisplayLists", &dl),
            ("ImportedComp/Finger pad \u{6307}\u{8179} L5325.SLDPRT", b"dummy-imported-part"),
        ]);
        assert!(crate::preview::tests::accepts(&valid));
        let mesh = decode("sldprt", &valid).expect("含 UTF-8 中文成员名的原生容器应正常解码");
        assert_eq!(mesh.indices.len(), 3);

        // 篡改中央目录中中文成员名的其中一个字节，破坏本地头与目录一致性，解码器必须继续拒绝。
        let mut tampered = valid.clone();
        let needle: Vec<u8> = "\u{6307}\u{8179}".as_bytes().iter().map(|b| b.rotate_left(4)).collect();
        let last = tampered.windows(needle.len()).rposition(|w| w == needle.as_slice()).unwrap();
        tampered[last] ^= 0x10;
        assert!(!crate::preview::tests::accepts(&tampered));
        assert!(decode("sldprt", &tampered).is_err(), "本地头与中央目录名不一致时不得放行");
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证公制螺纹缩放和局部纹理拆分，未覆盖区域继承实体青色。
    #[test]
    fn metric_and_partial_cosmetic_threads_preserve_unthreaded_color() {
        let mut dl = Vec::new();
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00moVisualProperties_c");
        dl.extend_from_slice(&make_visual([0, 255, 255], "", "Steel", 0.0, None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c");
        dl.extend_from_slice(&2u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");

        // Face 0: 全长装饰螺纹，缩放系数为 2，轴向长度 10 毫米。
        dl.extend_from_slice(&make_face_table(&[[0.0, 0.0, 0.0], [0.01, 0.0, 0.0], [0.0, 0.01, 0.0]]));
        dl.extend_from_slice(&[0u8; 132]);
        for w in [8u32, 100, 2, 3] {
            dl.extend_from_slice(&w.to_le_bytes());
        }
        for uv in [[0.0f32, 0.0], [0.0, 0.01], [0.0, 0.0]] {
            dl.extend_from_slice(&uv[0].to_le_bytes());
            dl.extend_from_slice(&uv[1].to_le_bytes());
        }
        dl.extend_from_slice(&[0u8; 48]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([165, 158, 150], "Thread", "Steel", 0.0, Some(2.0)));

        // Face 1: 局部装饰螺纹，缩放系数为 4，附带 2 组拆分网格：组 0 攻丝，组 1 未攻丝
        dl.extend_from_slice(&[5, 0x80]);
        dl.extend_from_slice(&make_face_table(&[[0.0, 0.0, 0.0], [0.01, 0.0, 0.0], [0.0, 0.02, 0.0]]));
        dl.extend_from_slice(&[0u8; 132]);
        for w in [8u32, 100, 2, 6] {
            dl.extend_from_slice(&w.to_le_bytes());
        }
        // 组 0 (3 顶点): v=0.005..0.020m (5..20 turns)；组 1 (3 顶点): v=0
        for uv in [[0.0f32, 0.005], [0.0, 0.020], [0.0, 0.005], [0.0, 0.0], [0.0, 0.0], [0.0, 0.0]] {
            dl.extend_from_slice(&uv[0].to_le_bytes());
            dl.extend_from_slice(&uv[1].to_le_bytes());
        }
        // 拆分网格头与数据
        for w in [
            1u32, 12, 100, 2, 0, 12, 100, 2, 0, 0,
            1, 2, 2,
            4, 100, 2, 2, 1, 1,
            4, 100, 1, 2, 1, 0,
            2,
            4, 8, 2, 2, 3, 3,
            12, 100, 2, 6,
        ] {
            dl.extend_from_slice(&w.to_le_bytes());
        }
        let split_pos = [
            [0.0f32, 0.005, 0.0], [0.01, 0.005, 0.0], [0.0, 0.020, 0.0],
            [0.0, 0.0, 0.0], [0.01, 0.0, 0.0], [0.0, 0.005, 0.0],
        ];
        for p in &split_pos {
            for c in p {
                dl.extend_from_slice(&c.to_le_bytes());
            }
        }
        for w in [12u32, 100, 2, 6] {
            dl.extend_from_slice(&w.to_le_bytes());
        }
        for _ in 0..6 {
            for c in [0.0f32, 0.0, 1.0] {
                dl.extend_from_slice(&c.to_le_bytes());
            }
        }
        dl.extend_from_slice(&[0u8; 32]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        let split_visual = dl.len();
        dl.extend_from_slice(&make_visual([165, 158, 150], "Thread", "Steel", 0.0, Some(4.0)));
        let split_end = dl.len();

        dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c");
        dl.extend_from_slice(&[0, 0]);

        // 带单显示状态 VisualStates (state=1) 时，拆分网格头中的 [2,0,0,0,1,0,0,0] 不能被误判为双状态 PAIR。
        let mut vs = Vec::new();
        vs.extend_from_slice(b"visStateKeyData_c");
        vs.extend_from_slice(&[0u8; 8]);
        for w in [1u32, 0, 1, 0] {
            vs.extend_from_slice(&w.to_le_bytes());
        }
        let raw = native_zip_with_blocks(&[
            ("Contents/DisplayLists", &dl),
            ("ThirdPtyStore/VisualStates", &vs),
        ]);
        let mesh = decode("sldprt", &raw).expect("公制及局部装饰螺纹零件应正常解码");
        // Face 0 (1 攻丝三角形) + Face 1 (1 未攻丝三角形 + 1 攻丝三角形) = 3 个三角形
        assert_eq!(mesh.indices.len(), 9, "应输出 3 个三角形");
        assert_eq!(mesh.thread_ranges.len(), 8, "应包含 2 个装饰螺纹区间");
        assert!((mesh.thread_v[1] - 4.7267).abs() < 1e-3, "全长面应覆盖约 4.73 个纹理周期");
        let max_v1 = mesh.thread_v[3..].iter().copied().fold(0.0f32, f32::max);
        assert!((max_v1 - 18.9067).abs() < 1e-3, "拆分面的终点应在第 19 个纹理周期内");
        // 未攻丝三角形应继承零件青色 (0, 1, 1, 1)，而不是螺纹默认的钢灰色 A59E96
        let has_cyan = mesh.color_values.chunks_exact(4).any(|rgba| {
            rgba[0] < 0.05 && rgba[1] > 0.95 && rgba[2] > 0.95 && rgba[3] > 0.95
        });
        assert!(has_cyan, "局部装饰螺纹的未攻丝区域应继承青色，实际颜色: {:?}", mesh.color_values);

        // 同一拆分结构也可指定普通纹理。仅有纹理的分组使用橙色，另一组保持青色且不产生螺纹。
        dl.splice(split_visual..split_end, make_visual([255, 134, 45], "texture", "Steel", 0., Some(4.)));
        let raw = native_zip_with_blocks(&[
            ("Contents/DisplayLists", &dl),
            ("ThirdPtyStore/VisualStates", &vs),
        ]);
        let mesh = decode("sldprt", &raw).unwrap();
        assert_eq!(mesh.indices.len(), 9, "局部纹理不能覆盖整张面");
        assert_eq!(mesh.thread_ranges.len(), 4);
        assert_eq!(&mesh.color_values[4..8], &[0., 1., 1., 1.]);
        assert_eq!(&mesh.color_values[8..], &[1., 134. / 255., 45. / 255., 1.]);
        assert_eq!(mesh.positions[mesh.indices[3] as usize * 3 + 1], 0.);
        assert_eq!(mesh.positions[mesh.indices[6] as usize * 3 + 1], 5.);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  圆角和壳体的渲染外观可以分别使用标记 4 和 5，不能退回镀铬或钢材的基础色。
    #[test]
    fn rendered_color_on_fillet_and_housing() {
        for (tag, offset, id, name, base, rgb) in [
            (4, 158, 12, "chromiumplate", [229; 3], [255, 255, 0]),
            (5, 154, 10, "brushedsteel", [199, 194, 189], [64; 3]),
        ] {
            let mut data = make_visual(base, "", "", 0., Some(1.0));
            // 纹理标志和变换参数已占 36 字节，两种记录的外观头相差 4 字节。
            data.resize(data.len() + offset - 36, 0);
            data.extend([255, 254, 255, 0, 1, 0, 0, 0, 1, 0, 0, 0, id, 0, 0, 0, 0, 0, 0, 0]);
            push_utf16(&mut data, name);
            let [r, g, b] = rgb;
            data.extend([tag, r, g, b, 0]);
            assert_eq!(super::visual(&data).unwrap().color, super::Color::from_rgba8(r, g, b, 255));
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  同一镀铬外观切为透明后应透出灰色基础材质，不再以不透明时的青色渲染。
    #[test]
    fn transparent_visual_uses_base_color() {
        for (transparency, expected) in [
            (0., [0, 255, 255, 255]),
            (0.01, [229, 229, 229, 252]),
            (0.4, [229, 229, 229, 153]),
            (0.75, [229, 229, 229, 64]),
        ] {
            let mut data = make_visual([229; 3], "", "Steel", transparency, Some(35.75));
            // 纹理变换之后的 chromiumplate 外观使用颜色标记 3。
            data.extend([0; 122]);
            data.extend([255, 254, 255, 0, 1, 0, 0, 0, 1, 0, 0, 0, 16, 0, 0, 0, 0, 0, 0, 0]);
            push_utf16(&mut data, "chromiumplate");
            data.extend([3, 0, 255, 255, 0]);
            let [r, g, b, a] = expected;
            assert_eq!(super::visual(&data).unwrap().color, super::Color::from_rgba8(r, g, b, a));
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  旧版铝材的渲染颜色标记为 6，显示面应保留绿色覆盖而非浅灰色基础材质。
    #[test]
    fn legacy_satin_render_color() {
        let mut data = make_visual([228, 233, 237], "", "Aluminum", 0., None);
        data.extend([0; 20]);
        data.extend([255, 254, 255, 0, 1, 0, 0, 0, 1, 0, 0, 0, 44, 0, 0, 0, 0, 0, 0, 0]);
        push_utf16(&mut data, "satinfinishaluminum");
        data.extend([6, 76, 151, 123, 0]);
        assert_eq!(super::visual(&data).unwrap().color, super::Color::from_rgba8(76, 151, 123, 255));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证带非空 .p2m 路径的渲染外观颜色解析，以及无单显示状态时双状态一致 PAIR 面的继承色。
    #[test]
    fn render_color_after_p2m_path_and_unanimous_pair_without_state() {
        let mut vis = Vec::new();
        // 基础材质为纯黑 (0,0,0)，真实渲染外观在 flag=1 且 108 字节后的 .p2m 路径之后。
        vis.extend_from_slice(&[0, 0, 0, 0]);
        vis.extend_from_slice(&[0; 8]);
        push_utf16(&mut vis, "");
        push_utf16(&mut vis, "Steel");
        for s in [1.0f64, 1.0, 0.5, 0.3125, 0.0, 0.0] {
            vis.extend_from_slice(&s.to_le_bytes());
        }
        vis.extend_from_slice(&1u32.to_le_bytes()); // flag = 1
        vis.extend_from_slice(&[0u8; 104]); // 108 字节处为 .p2m 路径
        push_utf16(&mut vis, r"C:\data\graphics\materials\metal\steel\satin finish stainless steel.p2m");
        vis.extend_from_slice(&[0u8; 46]);
        vis.extend_from_slice(&[255, 254, 255, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
        vis.extend_from_slice(&51u32.to_le_bytes());
        vis.extend_from_slice(&0u32.to_le_bytes());
        push_utf16(&mut vis, "satinfinishstainlesssteel");
        vis.extend_from_slice(&[2, 0xff, 0xf2, 0xe8, 0]); // #FFF2E8

        let mut dl = Vec::new();
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00moVisualProperties_c");
        dl.extend_from_slice(&vis);
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c");
        dl.extend_from_slice(&1u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        dl.extend_from_slice(&make_face_table(&[[0.0, 0.0, 0.0], [0.01, 0.0, 0.0], [0.0, 0.01, 0.0]]));
        dl.extend_from_slice(&[0u8; 196]);
        // 双状态均继承 (0, 0)，即使多配置文档无单一 VisualStates 也应明确继承文档色 #FFF2E8。
        dl.extend_from_slice(&[2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0]);
        dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c");
        dl.extend_from_slice(&[0, 0]);

        let raw = super::display_block(&dl);
        let mesh = decode("sldprt", &raw).expect("带 p2m 路径与双状态一致 PAIR 面的零件应正常解码");
        let has_steel = mesh.color_values.chunks_exact(4).any(|rgba| {
            (rgba[0] - 1.0).abs() < 0.02
                && (rgba[1] - 242.0 / 255.0).abs() < 0.02
                && (rgba[2] - 232.0 / 255.0).abs() < 0.02
                && rgba[3] > 0.95
        });
        assert!(has_steel, "应提取 .p2m 后的渲染色 #FFF2E8，实际颜色: {:?}", mesh.color_values);
    }
}
