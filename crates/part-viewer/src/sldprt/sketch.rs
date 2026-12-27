//////////////////////////////////////////////////////////////////////////
//Desc:  从 SolidWorks 当前显示列表读取已变换到文档坐标的可见草图、基准面边框和标注。

use super::{Vector3, length, read_utf16, tag};
use crate::{PartLabel, PartMesh};

//////////////////////////////////////////////////////////////////////////
//Desc:  读取一组三维坐标，圆弧法向量也采用相同的小端双精度布局。
//Params: [IN] data 从第一个分量开始的记录
//Result: 三个分量，截断或非有限值返回 None。
fn point(data: &[u8]) -> Option<Vector3> {
    let mut values = data
        .get(..24)?
        .chunks_exact(8)
        .map(|p| f64::from_le_bytes(p.try_into().unwrap()));
    let v = Vector3::new(values.next()?, values.next()?, values.next()?);
    v.is_finite().then_some(v)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按起终点、圆心及有向法线离散圆弧。
//Params: [IN] data 四组三维坐标，长度单位为米
//        [IN] chain 是否按中心线的整圆起点和方向排列长短划
//        [OUT] points 当前曲线上的有序顶点
//Result: 几何有效时返回 Some，半径或法线无效时返回 None。
fn arc(data: &[u8], chain: bool, points: &mut Vec<Vector3>) -> Option<()> {
    let start = point(data)?;
    let end = point(&data[24..])?;
    let center = point(&data[48..])?;
    let normal = point(&data[72..])?.unit()?;
    let mut u = start - center;
    let mut v = normal.cross(u);
    let last = end - center;
    if u.norm() <= f64::EPSILON || (v.norm() - u.norm()).abs() > u.norm() * 1e-6 {
        return None;
    }
    // 重合端点表示整圆。其余圆弧沿法线的正向扫过，不能总取较短的一段。
    let mut sweep = last.dot(v).atan2(last.dot(u));
    if (end - start).norm() < u.norm() * 1e-9 {
        sweep = std::f64::consts::TAU;
        if chain {
            // 整圆记录的重合端点只用于确定半径。中心线从局部横轴开始顺时针排划，
            // 否则存档接缝的任意角度会改变缺口位置。有明确端点的圆弧仍沿原方向。
            let axis = Vector3::new(0., 1., 0.).cross(normal);
            let right = if axis.norm() > 1e-9 { axis.unit()? } else { Vector3::new(1., 0., 0.) };
            u = right.scale(u.norm());
            v = u.cross(normal);
        }
    } else if sweep < 0. {
        sweep += std::f64::consts::TAU;
    }
    let steps = (sweep.to_degrees() / 3.).ceil().max(2.) as usize;
    for i in 0..steps {
        let (s, c) = (sweep * i as f64 / steps as f64).sin_cos();
        points.push(center + u.scale(c) + v.scale(s));
    }
    points.push(if chain && sweep == std::f64::consts::TAU { center + u } else { end });
    Some(())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  区分紧跟位置的基准面名称、带角度的尺寸文字和带独立坐标系的尺寸文字。
//Params: [IN] data 从文字命令头开始的数据
//Result: UTF-16 字符串的位置，截断或布局不符时返回 None。
fn text_offset(data: &[u8]) -> Option<usize> {
    if data.get(48..51)? == [255, 254, 255] {
        return Some(48);
    }
    match data[36] {
        0 => Some(82),
        1 => Some(154),
        _ => None,
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从显示列表字体命令读取字高，点数按每英寸 72 点换算。
//Params: [IN] record 完整字体命令
//Result: 字体名称及米制字高，无效时返回 None。
fn font(record: &[u8]) -> Option<(String, f64)> {
    let (name, _) = read_utf16(record.get(40..)?)?;
    let mut height = f64::from_le_bytes(record[8..16].try_into().ok()?);
    if height == -1. {
        height = length(&record[16..])? as f64 * 0.0254 / 72.;
    }
    (height.is_finite() && height > 0.).then_some((name, height))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  还原一行文字的起点和两个有向边，保留保存视角下的翻转和倾斜。
//Params: [IN] record 文字命令
//        [IN] style 当前字体及米制字高
//        [IN] view 保存视图的变换矩阵，文件不含视图时为空
//        [IN] color 当前线色，未指定时采用默认标注色
//Result: 可绘制的文字及其文档坐标，位置、字宽或方向无效时返回 None。
fn label(record: &[u8], style: &(String, f64), view: &[u8], color: u32) -> Option<PartLabel> {
    let offset = text_offset(record)?;
    let (text, used) = read_utf16(record.get(offset..)?)?;
    let widths = record.get(offset + used + 2..)?;
    let count = length(widths)?;
    if text.trim().is_empty() || count != text.encode_utf16().count() {
        return None;
    }
    let width: f64 = widths.get(4..4 + count * 4)?.chunks_exact(4)
        .map(|v| f32::from_le_bytes(v.try_into().unwrap()) as f64).sum();
    if !width.is_finite() || width <= 0. {
        return None;
    }
    let origin = point(&record[8..])?;
    let (x, y) = match offset {
        // 视图矩阵的前两列是屏幕右向和上向，不能直接采用基准面的边线方向。
        48 => {
            let a = point(view)?;
            let b = point(&view[24..])?;
            let c = point(&view[48..])?;
            (Vector3::new(a.x, b.x, c.x), Vector3::new(a.y, b.y, c.y))
        }
        // 尺寸矩阵逐行存放局部轴。没有矩阵时角度相对文档 XY 平面。
        154 => (point(&record[37..])?, point(&record[61..])?),
        _ => (Vector3::new(1., 0., 0.), Vector3::new(0., 1., 0.)),
    };
    if (x.norm() - 1.).abs() > 1e-6 || (y.norm() - 1.).abs() > 1e-6 || x.dot(y).abs() > 1e-6 {
        return None;
    }
    let angle = f64::from_le_bytes(record[offset - 12..offset - 4].try_into().ok()?);
    let (sin, cos) = angle.sin_cos();
    // 保存模型时缩小了视图，标注仍使用原来的纸面字号。只放大字宽和字高，
    // 起点已经是文档坐标。放大的视图不能反过来缩小模型中的标注。
    let mut scale = 1.;
    if let Some(bytes) = view.get(130..138) {
        let zoom = f64::from_le_bytes(bytes.try_into().ok()?);
        if zoom > 0. && zoom < 1. {
            scale = 1. / zoom;
        }
    }
    let right = (x.scale(cos) + y.scale(sin)).scale(width * scale);
    let up = (y.scale(cos) - x.scale(sin)).scale(style.1 * scale);
    let frame: Vec<_> = [origin, right, up].into_iter()
        .flat_map(|v| [v.x, v.y, v.z]).map(|v| (v * 1000.) as f32).collect();
    frame.iter().all(|v| v.is_finite()).then(|| PartLabel {
        text, font: style.0.clone(), color, frame, baseline: (0.22 / scale) as f32,
        pivot: Vec::new(), table: false,
    })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按显示命令的序列化布局定位下一条记录。
//Params: [IN] data 当前命令及后续内容
//        [IN] kind 显示命令类型
//Result: 含头的实际字节数，未知类型、截断或布局不符时返回 None。
//Note:  头部长度包括未写入文件的内存字段。文字宽度表按字符数保存，旧版没有末尾比例。
fn record_size(data: &[u8], kind: usize) -> Option<usize> {
    let size = length(data)?;
    match (kind, size) {
        (1, 56) => Some(40),
        (2, 128) => Some(108),
        (4, 80) => Some(57),
        (5 | 6, _) => size.checked_sub(32),
        (9, 56 | 60) => Some(size - 18),
        (10, _) => size.checked_sub(38),
        (12, _) => size.checked_sub(28),
        (18, _) => {
            let offset = text_offset(data)?;
            let text = data.get(offset..)?.strip_prefix(&[255, 254, 255])?;
            let chars = usize::from(*text.first()?);
            let tail = match size.checked_sub(10 * chars)? {
                114 => 10,
                138 => 14,
                146 => 22,
                _ => return None,
            };
            Some(offset + tail + 6 * chars)
        }
        (19, 146 | 164) if *data.get(36)? <= 1 => {
            let base = if size == 146 { 108 } else { 114 };
            Some(base + 72 * usize::from(data[36]))
        }
        // 表格和标注的范围记录与绘制线段的曲线命令分开存储。
        (23, 134) => Some(94),
        (25 | 26, 28) => Some(12),
        (27, 24) => Some(8),
        (28, 104) => Some(84),
        (29, _) => {
            // 尺寸引用有单对象、双对象两种布局。后者还可能包含一组变长的对象编号。
            let extra = match length(data.get(16..)?)? {
                1 if data.get(44..47)? == [255, 254, 255] => 16,
                2 if size == 48 && data.get(48..52)? == [255, 254, 255, 0] => 44,
                2 if data.get(40..44)? == [255, 254, 255, 0] => 64,
                2 if data.get(48..52)? == [255, 254, 255, 0] => {
                    64 + 4 * tag(data.get(90..)?)? as usize
                }
                _ => return None,
            };
            size.checked_add(extra)
        }
        (30, 56) => Some(36),
        (31, _) => size.checked_sub(54),
        _ => None,
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  只提取显示列表中实际绘制的曲线，避免将隐藏的建模草图带入预览。
//Params: [IN] data 完整显示列表
//        [IN/OUT] mesh 文档网格，曲线顶点追加在三角面顶点之后
//Note:  先核对命令数量和灯光段边界。未知记录不能按字节搜索下一条，否则可能把标注内容当成坐标。
pub(crate) fn append(data: &[u8], mesh: &mut PartMesh) {
    const LIGHT: &[u8] = b"\xff\xff\x01\x00\x10\x00moAmbientLight_c";
    const GROUP: &[u8] = &[255, 254, 255, 0, 1, 0, 0, 0, 3, 0, 0, 0];
    let Some(end) = data.windows(LIGHT.len()).position(|w| w == LIGHT) else {
        return;
    };
    // 灯光表之前的两字节是本文件的光源数量，各模板并不固定。
    let Some(prefix) = end
        .checked_sub(2)
        .and_then(|at| data[..at].strip_suffix(&[1, 0, 0, 0, 1, 0, 0, 0]))
    else {
        return;
    };
    // 同一组命令可带 0 或 1 两种文档标志，均由后面的计数和结束边界确认。
    let Some(start) = prefix.windows(18).rposition(|w| {
        w.starts_with(GROUP) && w[12] <= 1 && w[13..] == [0; 5]
    }) else {
        return;
    };
    let group = &prefix[start + 18..];
    let Some(count) = tag(group) else { return };
    let mut rest = &group[2..];
    // 命令组之前依次是 13 个双精度变换值、两字节标志、四个双精度取景参数和一字节标志。
    let view = start.checked_sub(104 + 2 + 32 + 1).map_or(&[][..], |at| &prefix[at..start]);
    let mut labels = Vec::new();
    let mut style = None;
    let mut chain = false;
    let mut curves = Vec::new();
    let mut color = u32::MAX;
    let mut hidden_dimension = false;
    let mut dimension_start = None;
    let mut label_start = 0;
    let mut table_start = None;
    for _ in 0..count {
        let Some(kind) = rest.get(4..).and_then(length) else {
            return;
        };
        let Some(size) = record_size(rest, kind).filter(|&n| n >= 8) else {
            return;
        };
        let Some((record, tail)) = rest.split_at_checked(size) else {
            return;
        };
        rest = tail;
        match kind {
            // 组切换后不沿用上一张草图的线色。一条线型命令可供多段折线共用。
            9 => {
                color = u32::MAX;
                style = None;
                chain = false;
            }
            10 => style = font(record),
            18 if !hidden_dimension => {
                if let Some(text) = style.as_ref().and_then(|f| label(record, f, view, color)) {
                    labels.push(text);
                }
            }
            12 => {
                color = length(&record[8..]).map_or(u32::MAX, |n| n as u32);
                chain = record.get(26..).and_then(read_utf16).is_some_and(|(name, _)| name == "CHAIN");
            }
            // 单引用尺寸的状态 2 保留编辑用引线，但当前视图不显示。
            // 只限制该尺寸内部的命令，不能丢弃同组的基准面和后续草图。
            29 => {
                hidden_dimension = length(&record[16..]) == Some(1)
                    && record.get(36..).and_then(length) == Some(2);
                dimension_start = Some(curves.len());
                label_start = labels.len();
            }
            // 锚点位于对应文字之后。正反两面共用锚点，文字起点不一定是尺寸中心。
            28 if dimension_start.is_some() && length(&record[80..]) == Some(1) => {
                if let Some(p) = point(&record[8..]).filter(|p| p.norm() * 1000. <= f32::MAX as f64) {
                    for label in &mut labels[label_start..] {
                        label.pivot = [p.x, p.y, p.z].map(|v| (v * 1000.) as f32).to_vec();
                    }
                }
                label_start = labels.len();
            }
            // 明细表跨多个线色组。只有起止标识一致的网格线才参与确定底板范围。
            25 => table_start = Some((&record[8..], curves.len(), labels.len())),
            26 => {
                if let Some((id, first_line, first_label)) = table_start.take()
                    && id == &record[8..]
                    && curves[first_line..].iter().all(|&(kind, _, _, _, _)| kind == 4)
                {
                    for (i, curve) in curves[first_line..].iter_mut().enumerate() {
                        curve.4 = if i == 0 { 3 } else { 4 };
                    }
                    for label in &mut labels[first_label..] {
                        label.table = true;
                    }
                }
            }
            30 => {
                // 标注结束记录才给出平面方向。尺寸线、圆弧及引线按同一平面一起显隐。
                if let (Some(start), Some(n)) = (dimension_start.take(), point(&record[8..]).and_then(|p| p.unit())) {
                    for (_, _, _, normal, _) in &mut curves[start..] {
                        *normal = Some(n);
                    }
                }
                hidden_dimension = false;
            }
            2 | 4 | 5 | 6 if !hidden_dimension => {
                // 同为多段线命令，只有带填充标志的三顶点图元表示实心箭头。
                let filled = kind == 6 && length(&record[8..]) == Some(1)
                    && record.get(12..).and_then(length) == Some(3);
                let line_style = if filled { 2 } else { u8::from(chain) };
                curves.push((kind, &record[8..], color, None, line_style));
            }
            _ => {}
        }
    }
    if !rest.is_empty() {
        return;
    }

    mesh.labels = labels;
    let mut points = Vec::new();
    mesh.line_start = (mesh.positions.len() / 3) as u32;
    for (kind, payload, color, normal, line_style) in curves {
        points.clear();
        if kind == 2 {
            if arc(payload, line_style == 1, &mut points).is_none() {
                continue;
            }
        } else {
            let coords = match kind {
                4 => &payload[..48],
                5 if payload.len() >= 8 => &payload[4..payload.len() - 4],
                6 if payload.len() >= 8 => &payload[8..],
                _ => continue,
            };
            if kind != 4
                && (coords.len() % 24 != 0
                    || length(&payload[(kind - 5) * 4..]) != Some(coords.len() / 24))
            {
                continue;
            }
            points.extend(coords.chunks_exact(24).filter_map(point));
            if points.len() < 2 || points.len() != coords.len() / 24 {
                continue;
            }
        }
        if points.iter().any(|p| p.norm() * 1000. > f32::MAX as f64) {
            continue;
        }
        for p in &points {
            mesh.positions
                .extend([p.x, p.y, p.z].map(|v| (v * 1000.) as f32));
        }
        if let Some(n) = normal {
            mesh.line_normals.resize(mesh.line_ends.len() * 3, 0.);
            mesh.line_normals.extend([n.x as f32, n.y as f32, n.z as f32]);
        } else if !mesh.line_normals.is_empty() {
            mesh.line_normals.extend([0.; 3]);
        }
        mesh.line_colors.push(color);
        mesh.line_styles.push(line_style);
        mesh.line_ends.push((mesh.positions.len() / 3) as u32);
    }
}
