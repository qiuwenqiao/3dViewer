//////////////////////////////////////////////////////////////////////////
//Desc:  读取 SolidWorks 显示列表及外观引用，并补齐回退三角化所需的曲线边界。

use cadmpeg_ir::CadIr;
use cadmpeg_ir::geometry::{
    CurveGeometry, SolvedCurveGeometry, SolvedSurfaceGeometry, SurfaceGeometry,
    analytic::{SphereSurface, TorusSurface},
    pcurve::PcurveGeometry,
    procedural_curves::ProceduralCurveDefinition,
    procedural_surfaces::ProceduralSurfaceDefinition,
};
use cadmpeg_ir::math::Vector3;
use cadmpeg_ir::tessellation::{Tessellation, TessellationId};
use cadmpeg_ir::topology::{Color, EdgeCarrier, LoopBoundary, Sense};
use std::borrow::Cow;
use std::collections::HashMap;

use miniz_oxide::inflate::TINFLStatus;
use miniz_oxide::inflate::core::{DecompressorOxide, decompress, inflate_flags};

const BLOCK: &[u8] = &[0x14, 0, 6, 0, 8, 0];
const DISPLAY: &[u8] = b"Contents/DisplayLists";
const STATES: &[u8] = b"ThirdPtyStore/VisualStates";
const MAX_PAYLOAD: usize = 64 * 1024 * 1024;
const FACE: &[u8] = b"uoTempFaceTessData_c";
const VISUAL: &[u8] = b"moVisualProperties_c";
const ZLB: &[u8] = &[
    0x23, 0x1d, 0xd5, 0x71, 0xda, 0x81, 0x48, 0xa2, 0xa8, 0x58, 0x98, 0xb2, 0x1b, 0x89, 0xef, 0x99,
];

//////////////////////////////////////////////////////////////////////////
//Desc:  在逐面三角化前补齐曲面参数边界，消除圆柱接缝处的假绕圈。
//Params: [IN/OUT] ir 没有原生显示网格的 SolidWorks 零件
pub(super) fn restore_boundaries(ir: &mut CadIr) {
    let geometry = &mut ir.geometry;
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
            Some((&curve.id, *ranges.get(construction)?))
        })
        .collect();
    for edge in &mut geometry.edges {
        if let EdgeCarrier::Curve(id) = &edge.carrier
            && let Some(&range) = by_curve.get(id)
        {
            edge.carrier = EdgeCarrier::Bounded(id.clone(), range);
        }
    }

    // 极角曲线在 ±π 处跳变，网格器对已有参数曲线只做整体平移，无法展开曲线内部的跳变。
    // 对解码器从空间边推导的圆柱极角曲线，改由网格器沿原边逐点反求并连续展开。
    let polar: std::collections::HashSet<_> = geometry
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
//Desc:  将跨段的 OLE 显示列表封装成单个原生块，复用同一套三角带和通道校验。
//Params: [IN] data 已通过各段 zlib 校验的完整显示列表
//Result: 仅包含原始显示列表的内存文件，用于提取显示网格。
pub(super) fn display_block(data: &[u8]) -> Vec<u8> {
    let compressed = miniz_oxide::deflate::compress_to_vec(data, 1);
    // 原生块的 CRC-32 覆盖整个未压缩的列表，不能沿用任一 ZLB 段的 Adler-32。
    let mut crc = u32::MAX;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    let mut block = vec![1, 0, 0, 0, 0, 0, 0, 4];
    block.extend(BLOCK);
    for field in [
        0x41,
        !crc,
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
//Desc:  保存显示列表和与当前配置对应的外观信息。
#[derive(Default)]
pub(super) struct Display {
    pub data: Vec<u8>,
    state: Option<usize>,
    pitch: Option<f32>,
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
        if path != DISPLAY && path != STATES && config.is_none() && raw.last() != Some(&0) {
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
        if path == DISPLAY {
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
//Desc:  在已解码网格之间定位面外观，按存档对象序号还原复用的外观。
//Params: [IN] display 当前显示列表和配置
//        [IN] meshes 解码器输出的网格
//        [OUT] threads 带装饰螺纹的显示面及其逐顶点纹理重复次数
//Result: 以网格标识索引的面颜色。无法确认归属的面沿用原有绑定。
pub(super) fn face_colors<'a>(
    display: &Display,
    meshes: &'a [Tessellation],
    threads: &mut HashMap<&'a TessellationId, Vec<f32>>,
) -> HashMap<&'a TessellationId, Color> {
    let bytes = &display.data;
    let state = display.state;
    let mut colors = HashMap::new();
    let Some(marker) = bytes.windows(FACE.len()).position(|w| w == FACE) else {
        return colors;
    };
    let part = bytes[..marker]
        .windows(VISUAL.len())
        .position(|w| w == VISUAL)
        .and_then(|at| visual(&bytes[at + VISUAL.len()..]));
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
            return colors;
        }
        let Some(offset) = bytes[cursor..]
            .windows(12)
            .position(|w| w == [4, 0, 0, 0, 8, 0, 0, 0, 2, 0, 0, 0])
        else {
            return colors;
        };
        let start = cursor + offset;
        let Some(size) = table_size(&bytes[start..], mesh) else {
            return colors;
        };
        cursor = start + size;
        spans.push((start, cursor, mesh));
    }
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
                Appearance::Explicit(c) => Some(c),
                Appearance::Inherit => part,
                Appearance::Unknown => None,
            }
        } else {
            part
        };
        if let Some(c) = color {
            for id in &inherited {
                colors.insert(*id, c.color);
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
