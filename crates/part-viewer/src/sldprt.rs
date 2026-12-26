//////////////////////////////////////////////////////////////////////////
//Desc:  读取 SolidWorks 显示列表及外观引用，并补齐回退三角化所需的曲线边界。

mod helix;
mod intersection;
mod ruled;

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
const MAX_PAYLOAD: usize = 64 * 1024 * 1024;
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
    state: Option<usize>,
    pitch: Option<f32>,
    pub empty_graphics_folder: Option<bool>,
}

impl Display {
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
fn thread_pitch(bytes: &[u8], index: usize) -> Option<f32> {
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
    let mut corrected = HashMap::new();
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
            && let Some(&(used, moved)) = corrected.get(&local)
            && bytes.get(local..local + 26) == Some(header)
        {
            input.to_mut()[at + 14..at + 18].copy_from_slice(&u32::to_le_bytes(used));
            input.to_mut()[at + 36..at + 40].copy_from_slice(&u32::to_le_bytes(moved));
            continue;
        }
        let compressed = length(&header[14..]).unwrap();
        let size = length(&header[18..]).unwrap();
        let prefix = length(&header[22..]).unwrap();
        let tail = &bytes[at + 26..];
        let Some(name) = tail.get(..prefix) else {
            continue;
        };
        let Some(raw) = tail[prefix..].get(..compressed) else {
            continue;
        };
        // 目录和缓存单元也使用块标记，只有带有效流名的本地成员才可能需要调整。
        if size == 0
            || size > MAX_PAYLOAD
            || name.is_empty()
            || !name.iter().all(|b| (32..127).contains(&b.rotate_left(4)))
            || (compressed == size / 2 && length(&header[10..]) == Some(size * 2))
        {
            continue;
        }
        let path: Vec<_> = name.iter().map(|b| b.rotate_left(4)).collect();
        let config = path
            .strip_prefix(b"Contents/Config-")
            .and_then(|v| std::str::from_utf8(v).ok()?.parse::<usize>().ok());
        let cache = faces.is_some() && path.starts_with(b"FaceTessellations/") && size <= remaining;
        if !cache && path != DISPLAY && path != STATES && config.is_none() && raw.last() != Some(&0) {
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
        if used != compressed {
            let moved = at + compressed - used;
            let view = input.to_mut();
            view[at..at + 26 + prefix + compressed].rotate_right(compressed - used);
            view[moved + 14..moved + 18].copy_from_slice(&(used as u32).to_le_bytes());
            if at >= 12 {
                corrected.insert(at, (used as u32, (moved - 12) as u32));
            }
        }
        if cache && let Some(store) = &mut faces && length(&header[10..]) == Some(crc32(&decoded) as usize) {
            remaining -= size;
            store.insert(String::from_utf8(path).unwrap(), decoded);
        } else if path == DISPLAY {
            display.data = decoded;
        } else if let Some(id) = config {
            configs.push((id, thread_pitch(&decoded, id)));
        } else if path == STATES {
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
        }
        cursor = at + 26 + prefix + compressed;
    }
    if let [(config, pitch)] = configs.as_slice() {
        display.state = states.get(config).copied();
        display.pitch = *pitch;
    } else if states.len() == 1 {
        display.state = states.values().next().copied();
    }
    (input, display)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取 MFC 存档中的短对象编号或类标记。
//Params: [IN] bytes 对象记录起始处
//Result: 返回小端编号，数据不足时返回 None。
fn tag(bytes: &[u8]) -> Option<u16> {
    Some(u16::from_le_bytes(bytes.get(..2)?.try_into().ok()?))
}

#[derive(Clone, Copy)]
struct Visual {
    color: Color,
    thread: bool,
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
//Result: 当前组件的默认颜色，未保存此属性时为空
pub(super) fn component_color(data: &[u8]) -> Option<Color> {
    data.windows(8).enumerate().rev().find_map(|(i, fields)| {
        if fields != [1, 0, 0, 0, 255, 255, 255, 255] && fields != [255, 255, 255, 255, 2, 0, 0, 0] {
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
//Desc:  读取显示外观的 COLORREF、纹理类型和同一条记录中的透明度。
//Params: [IN] bytes 从颜色字段开始的外观记录
//Result: 返回 sRGB 和不透明度，字符串或属性不完整时返回 None。
fn visual(bytes: &[u8]) -> Option<Visual> {
    let &[r, g, b, 0] = bytes.first_chunk::<4>()? else {
        return None;
    };
    // 两个连续的 MFC 字符串依次是纹理名和材质名，纹理名并不总是空串。
    let mut fields = bytes.get(12..)?;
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
    // 基础材质与渲染外观可以分别设色。材质标量之后有普通、带纹理变换的
    // 不同版本，只有完整的外观头、非空名称和 COLORREF 同时存在才取覆盖色。
    let [r, g, b] = fields.get(48..).and_then(render_color).unwrap_or([r, g, b]);
    Some(Visual {
        thread,
        color: Color::from_rgba8(r, g, b, ((1.0 - transparency) * 255.0).round() as u8),
    })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取渲染外观中指定的颜色，避免将钢材等基础材质色当成最终显示色。
//Params: [IN] data 六个材质标量之后的外观数据
//Result: 返回渲染外观的 sRGB，未指定或格式不完整时返回 None。
fn render_color(data: &[u8]) -> Option<[u8; 3]> {
    let offsets: &[usize] = match length(data)? {
        0 => &[44],
        1 => &[174, 178],
        _ => return None,
    };
    for &offset in offsets {
        if !data
            .get(offset - 20..)?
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
        if let [2 | 3, r, g, b, 0, ..] = name.get(1 + count * 2..)? {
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
                objects.insert(id, c);
                Appearance::Explicit(c)
            } else {
                Appearance::Unknown
            }
        }
        Some(id) => objects
            .get(&usize::from(id))
            .copied()
            .map_or(Appearance::Unknown, Appearance::Explicit),
        None => Appearance::Unknown,
    }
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
    // 前面的附加通道描述也包含 1 和 -1，不能将其当成外观数量和状态编号。
    const SINGLE: [u8; 8] = [1, 0, 0, 0, 255, 255, 255, 255];
    const PAIR: [u8; 8] = [2, 0, 0, 0, 1, 0, 0, 0];
    let Some(fields) = meta.get(192..) else {
        return Appearance::Unknown;
    };
    let Some(pos) = fields
        .windows(8)
        .position(|w| w == SINGLE || (matches!(state, Some(1 | 2)) && w == PAIR))
    else {
        return Appearance::Unknown;
    };
    let first = &fields[pos + 8..];
    if fields[pos..].starts_with(&SINGLE) {
        return appearance(first, next, objects);
    }
    // 两个状态共用对象表，未选中的内联定义也要占用序号。
    let second = if tag(first).is_some_and(|v| v >= 0x8000) {
        first
            .windows(8)
            .position(|w| w == [255, 255, 255, 255, 2, 0, 0, 0])
            .map(|p| &first[p + 8..])
    } else {
        first.get(2..).and_then(|s| s.strip_prefix(&[2, 0, 0, 0]))
    };
    let Some(second) = second else {
        return Appearance::Unknown;
    };
    let a = appearance(first, next, objects);
    let b = appearance(second, next, objects);
    if state == Some(2) { b } else { a }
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
//Desc:  在已解码网格之间定位面外观，按存档对象序号还原复用的外观。
//Params: [IN] display 当前显示列表和配置
//        [IN] meshes 解码器输出的网格
//        [IN] use_part 独立零件允许继承文档外观，装配体使用各自组件的颜色
//        [OUT] threads 带装饰螺纹的显示面及其逐顶点纹理重复次数
//Result: 以网格标识索引的面颜色。无法确认归属的面沿用原有绑定。
pub(super) fn face_colors<'a>(
    display: &Display,
    meshes: &'a [Tessellation],
    use_part: bool,
    threads: &mut HashMap<&'a TessellationId, Vec<f32>>,
) -> HashMap<&'a TessellationId, Color> {
    let bytes = &display.data;
    let state = display.state;
    let mut colors = HashMap::new();
    let Some(marker) = bytes.windows(FACE.len()).position(|w| w == FACE) else {
        return colors;
    };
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
    let mut next = usize::from(class.unwrap_or(0)) + 1;
    let mut objects = HashMap::new();
    let mut body_end = marker
        .checked_sub(8)
        .filter(|&p| bytes[..p].ends_with(b"uoTempBodyTessData_c"))
        .and_then(|p| tag(&bytes[p..]))
        .map(usize::from)
        .unwrap_or(spans.len());
    let mut property_class = None;
    let mut inherited = Vec::new();
    for (i, &(_, end, mesh)) in spans.iter().enumerate() {
        let limit = spans.get(i + 1).map_or(bytes.len(), |s| s.0 - header - 2);
        let Some(meta) = bytes.get(end..limit) else {
            break;
        };
        next += 1;
        const PROP: &[u8] = b"\xff\xff\x01\0\x10\0uoBodyPropInfo_c";
        let property = if i + 1 != body_end {
            None
        } else if let Some(id) = property_class {
            meta.windows(2)
                .rposition(|w| w == u16::to_le_bytes(id))
                .map(|p| (p, p + 2))
        } else {
            meta.windows(PROP.len())
                .position(|w| w == PROP)
                .map(|p| (p, p + PROP.len()))
        };
        let face = &meta[..property.map_or(meta.len(), |(p, _)| p)];
        match face_appearance(face, state, &mut next, &mut objects) {
            Appearance::Explicit(c) => {
                colors.insert(&mesh.id, c.color);
                // Thread 是系统装饰纹理，UV 的 V 分量为轴向距离（米）。
                // 仅在逐顶点通道和规格同时有效时按真实螺距重复，保留圆柱网格。
                if c.thread
                    && let Some(pitch) = display.pitch
                    && let Some(channel) = face.get(132..)
                    && channel.starts_with(&[8, 0, 0, 0, 100, 0, 0, 0, 2, 0, 0, 0])
                    && let Some(count) = channel.get(12..).and_then(length)
                    && count == mesh.vertices().len()
                    && let Some(uv) = channel[16..].get(..count * 8)
                {
                    let turns: Vec<_> = uv
                        .chunks_exact(8)
                        .map(|p| f32::from_le_bytes(p[4..].try_into().unwrap()) / pitch)
                        .collect();
                    if turns.iter().all(|v| v.is_finite()) {
                        threads.insert(&mesh.id, turns);
                    }
                }
            }
            Appearance::Inherit => inherited.push(&mesh.id),
            Appearance::Unknown => {}
        }
        if i + 1 != body_end {
            continue;
        }
        // 实体外观保存在最后一张面的后面，面、实体、零件依次优先。
        let color = if let Some((_, p)) = property {
            if property_class.is_none() {
                property_class = Some(next as u16 | 0x8000);
                next += 1;
            }
            next += 1;
            match appearance(&meta[p..], &mut next, &mut objects) {
                Appearance::Explicit(c) => Some(c.color),
                Appearance::Inherit => part,
                Appearance::Unknown => None,
            }
        } else {
            part
        };
        if let Some(c) = color {
            for id in &inherited {
                colors.insert(*id, c);
            }
        }
        inherited.clear();
        if i + 1 == spans.len() {
            break;
        }
        let Some(tail) = meta.last_chunk::<4>() else {
            break;
        };
        if property.is_none()
            || tag(tail) != class.and_then(|c| c.checked_sub(2)).map(|c| c | 0x8000)
        {
            break;
        }
        body_end += usize::from(tag(&tail[2..]).unwrap());
        next += 1;
    }
    colors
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
mod tests {
    use crate::decode;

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
    //Desc:  只有草图的零件含显示列表但没有三维面，不能把线框误读成可显示的实体。
    #[test]
    fn sketch_only_reports_no_3d_part() {
        let raw = include_bytes!("../../../tests/fixtures/sketch-only.sldprt");
        assert_eq!(decode("sldprt", raw).err().as_deref(), Some("文件中没有可显示的三维零件。"));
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
        let mesh = crate::mesh_faces(&ir, true);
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
        let mesh = crate::mesh_faces(&ir, true);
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
        let mesh = crate::mesh_faces(&ir, true);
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
        let mesh = crate::mesh_faces(&ir, true);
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
        let mesh = crate::mesh_faces(&ir, true);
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
        let mesh = crate::mesh_faces(&ir, true);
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
}
