//////////////////////////////////////////////////////////////////////////
//Desc:  从 SolidWorks 当前显示列表读取已变换到文档坐标的可见草图、基准面边框和标注。

use super::{Vector3, length, read_utf16, tag};
use crate::{PartLabel, PartMesh};

#[cfg(test)]
mod tests;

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
            // 包含 X 轴方向的圆平面以 X 为局部横轴，包括绕 X 倾斜的草图。
            // 长划从局部下方起步，沿负 X 前进，存档接缝只决定半径。
            let axis = if normal.x.abs() < 1e-9 {
                Vector3::new(1., 0., 0.).cross(normal)
            } else {
                Vector3::new(0., 1., 0.).cross(normal)
            };
            u = axis.unit()?.scale(u.norm());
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
//Desc:  按椭圆的两条有向主轴和起终点离散可见草图。
//Params: [IN] data 起点、终点、中心、两条单位轴向量及对应的米制半径
//        [OUT] points 沿参数递增方向排列的顶点
//Result: 有效曲线返回 Some，轴或半径无效时返回 None。
fn ellipse(data: &[u8], points: &mut Vec<Vector3>) -> Option<()> {
    let start = point(data)?;
    let end = point(&data[24..])?;
    let center = point(&data[48..])?;
    let u = point(&data[72..])?.unit()?;
    let v = point(&data[96..])?.unit()?;
    let a = f64::from_le_bytes(data.get(120..128)?.try_into().ok()?);
    let b = f64::from_le_bytes(data.get(128..136)?.try_into().ok()?);
    if !a.is_finite() || !b.is_finite() || a <= 0. || b <= 0. || u.dot(v).abs() > 1e-6 {
        return None;
    }
    // 椭圆的参数角不同于极角，投影到两条轴后要分别除以半径。
    let angle = |r: Vector3| (r.dot(v) / b).atan2(r.dot(u) / a);
    let first = angle(start - center);
    let sweep = if (end - start).norm() < a.max(b) * 1e-9 {
        std::f64::consts::TAU
    } else {
        (angle(end - center) - first).rem_euclid(std::f64::consts::TAU)
    };
    let steps = (sweep.to_degrees() / 3.).ceil().max(2.) as usize;
    points.push(start);
    for i in 1..steps {
        let (s, c) = (first + sweep * i as f64 / steps as f64).sin_cos();
        points.push(center + u.scale(a * c) + v.scale(b * s));
    }
    points.push(end);
    Some(())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按焦点、顶点、起终点和所在平面的法线还原抛物线段。
//Params: [IN] data 命令头之后的坐标，[OUT] points 按参数顺序排列的顶点
//Result: 退化焦距或法线无效时返回 None。
fn parabola(data: &[u8], points: &mut Vec<Vector3>) -> Option<()> {
    let focus = point(data)?;
    let vertex = point(&data[24..])?;
    let start = point(&data[48..])?;
    let end = point(&data[72..])?;
    let axis = focus - vertex;
    let side = point(&data[96..])?.cross(axis).unit()?;
    let diameter = 4. * axis.norm();
    let forward = axis.unit()?;
    let a = (start - vertex).dot(side);
    let b = (end - vertex).dot(side);
    // 按切线转角取样。保留文件中的端点，避免相邻曲线出现缝隙。
    let angle = |y: f64| (2. * y).atan2(diameter);
    points.push(start);
    // 跨顶点时分段取样，确保顶点落在曲线上，且不会遗漏包围盒的极值。
    let segment = |from: f64, to: f64, points: &mut Vec<Vector3>| {
        let sweep = angle(to) - angle(from);
        let steps = (sweep.abs().to_degrees() / 3.).ceil().max(2.) as usize;
        for i in 1..steps {
            let y = (angle(from) + sweep * i as f64 / steps as f64).tan() * diameter / 2.;
            points.push(vertex + side.scale(y) + forward.scale(y * y / diameter));
        }
    };
    if a * b < 0. {
        segment(a, 0., points);
        points.push(vertex);
        segment(0., b, points);
    } else {
        segment(a, b, points);
    }
    points.push(end);
    Some(())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  区分紧跟位置的基准面名称、带角度的尺寸文字和带独立坐标系的尺寸文字。
//Params: [IN] data 从文字命令头开始的数据
//Result: UTF-16 字符串的位置，截断或布局不符时返回 None。
fn text_offset(data: &[u8]) -> Option<usize> {
    if data.get(44..47)? == [255, 254, 255] {
        return Some(44);
    }
    if data.get(48..51)? == [255, 254, 255] {
        return Some(48);
    }
    match data[36] {
        0 => Some(82),
        1 => Some(154),
        _ => None,
    }
}

// 字体命令对后续同组标注生效。物理字高与点数的换算规则不同。
struct LabelFont {
    name: String,
    height: f64,
    physical: bool,
    angle: f64,
    axis_group: bool,
    bold: bool,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从显示列表字体命令读取字高，点数按每英寸 72 点换算。
//Params: [IN] record 完整字体命令
//        [IN] axis_group 当前样式组是否为基准轴
//Result: 包含米制字高、字号来源和字重的字体样式，无效时返回 None。
fn font(record: &[u8], axis_group: bool) -> Option<LabelFont> {
    let (name, _) = read_utf16(record.get(40..)?)?;
    let mut height = f64::from_le_bytes(record[8..16].try_into().ok()?);
    let angle = f64::from_le_bytes(record[20..28].try_into().ok()?);
    let physical = height != -1.;
    if !physical {
        height = length(&record[16..])? as f64 * 0.0254 / 72.;
    }
    // 同一行标注在字体标志 0x08 下使用粗体，字宽仍由后续文字记录给出。
    let bold = length(record.get(36..)?)? & 8 != 0;
    (height.is_finite() && height > 0.).then_some(LabelFont { name, height, physical, angle, axis_group, bold })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  还原一行文字的起点和两个有向边，保留保存视角下的翻转和倾斜。
//Params: [IN] record 文字命令
//        [IN] style 当前字体、字重、米制字高和物理字高标志
//        [IN] view 保存视图的变换矩阵，文件不含视图时为空
//        [IN] color 当前线色，未指定时采用默认标注色
//        [IN] note 是否为按文档物理尺寸排版的注释
//        [IN] table 是否为与表格线共用文档尺寸的单元格文字
//        [IN] assembly 是否读取装配体的显示列表
//        [IN] pictures 文档内 OLE 对象的布局和 PNG 字节，无图片时为空
//Result: 可绘制的文字及其文档坐标，位置、字宽或方向无效时返回 None。
fn label(record: &[u8], style: &LabelFont, view: &[u8], color: u32, note: bool, linked: bool, table: bool, assembly: bool) -> Option<PartLabel> {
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
    // Symbol 的大写 S 是求和符号。浏览器回退字体按 Unicode 排版时会误画为拉丁字母。
    let text = if style.name == "Symbol" && text == "S" { "Σ".to_owned() } else { text };
    let origin = point(&record[8..])?;
    let (x, y) = match offset {
        // 视图矩阵的前两列是屏幕右向和上向，不能直接采用基准面的边线方向。
        44 | 48 if view.len() == 139 => {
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
    let layout = length(record)?.checked_sub(10 * count)?;
    // 扩展格式的装配组件参考名称已按文档尺寸保存，独立零件的名称仍按纸面字号换算。
    let reference = offset == 48 && matches!(layout, 138 | 146);
    let mut scale = 1.;
    if let Some(bytes) = view.last_chunk::<9>().map(|tail| &tail[..8]) {
        let zoom = f64::from_le_bytes(bytes.try_into().ok()?);
        // 明细表的行列间距和多行注释的行距已由文档坐标确定，放大字框会导致串行串列。
        // 旧版文字的宽度表已按文档尺寸保存，不能再乘以纸面缩放。
        // 装配中带独立尺寸坐标的物理字号和字宽同样按文档保存，不能随视图缩小而放大。
        let physical_dimension = offset != 48 && style.physical;
        // 独立标注视图中的公差文字与尺寸共用纸面比例，屏幕注释才沿用文档行距。
        let document_size = (note && !linked) || table || matches!(layout, 66 | 74) || (assembly && (reference || physical_dimension));
        if !document_size && zoom > 0. && zoom < 1. {
            scale = 1. / zoom;
        }
    }
    // 尺寸和基准轴直接指定的物理字高是大写字高。CreateThreeLabel 的字形占字框的
    // 3/4，换算到完整字框后，保留文件逐字指定的宽度。点数本身表示字框高度。
    // 零件中的轴名称可能没有逐条标志，仍可从基准轴样式组识别。相邻的管路连接点另用点数。
    let axis = reference && (style.axis_group || length(&widths[4 + count * 4..]) == Some(1));
    let height = if (offset != 48 || axis) && style.physical { style.height * 4. / 3. } else { style.height };
    // 单字符符号的非米制宽度表保存整数字距。给字形保留一个字框，实际笔画宽度由字体决定。
    let intrinsic = matches!(style.name.as_str(), "Symbol" | "SWLink") && count == 1
        && matches!(length(&widths[8..]), Some(0 | 0xbf800000)) && width.fract() == 0.;
    let width = if intrinsic { height } else { width };
    let right = (x.scale(cos) + y.scale(sin)).scale(width * scale);
    let up = (y.scale(cos) - x.scale(sin)).scale(height * scale);
    let frame: Vec<_> = [origin, right, up].into_iter()
        .flat_map(|v| [v.x, v.y, v.z]).map(|v| (v * 1000.) as f32).collect();
    // 扩展文字记录的宽度只定位字框，旧版物理字高仍按文档宽度排版。
    // 旧版基准名称没有尾部比例字段。字体度量的步进以 1/60 点保存，
    // 任一字宽不能还原为整数步进时保留文档给出的实际宽度。
    let short_reference = offset == 48 && layout == 114 && !style.physical && !note && !table
        && style.name.eq_ignore_ascii_case("Century Gothic")
        && widths[4..4 + count * 4].chunks_exact(4).all(|v| {
            let width = f32::from_le_bytes(v.try_into().unwrap());
            let steps = width * (72. * 60. / 0.0254);
            (steps - steps.round()).abs() <= f32::EPSILON * steps.abs()
        });
    let reference_name = (reference || short_reference) && !note && !table;
    let natural_width = short_reference || matches!(layout, 138 | 146)
        && ["Arial", "Times New Roman", "Century Gothic"].iter().any(|font| style.name.eq_ignore_ascii_case(font));
    // 尺寸字宽表后的局部比例只改变基线到起点的距离。字框高度仍由字体和保存视图决定。
    let tail = &widths[4 + count * 4..];
    let baseline_scale = if layout == 146 && matches!(offset, 82 | 154) && length(tail) == Some(1) {
        f64::from_le_bytes(tail.get(4..12)?.try_into().ok()?)
    } else {
        1.
    };
    let baseline = (0.22 * baseline_scale / scale) as f32;
    (baseline.is_finite() && frame.iter().all(|v| v.is_finite())).then(|| PartLabel {
        text, font: style.name.clone(), bold: style.bold, color, frame, baseline,
        pivot: Vec::new(), pivot_normal: Vec::new(), natural_width,
        axis_name: reference_name && style.axis_group,
        plane_name: reference_name && !style.axis_group, table: false, view_normal: Vec::new(),
        view_axes: if note && offset == 48 {
            [x.x, x.y, x.z, y.x, y.y, y.z].map(|v| v as f32).to_vec()
        } else {
            Vec::new()
        },
    })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在标注平面按符号参数展开直径或角焊缝符号。
//Params: [IN] record 完整符号命令
//        [IN] text_angle 符号平面内的排版角度，单位为弧度
//        [OUT] points 圆周或闭合三角形的折线顶点
//Result: 实心箭头与线条分别输出，直径符号另返回一条独立斜线。未知符号和无效尺寸不输出图元。
fn dimension_symbol(record: &[u8], text_angle: f64, points: &mut Vec<Vector3>, strokes: &mut Vec<Vec<Vector3>>, heads: &mut Vec<[Vector3; 3]>) -> Option<[Vector3; 2]> {
    let weld = if record.ends_with(b"\xff\xfe\xff\x04W\0E\0L\0D\0\xff\xfe\xff\x04F\0I\0L\0L\0\0\0\0\0") {
        Some((0.18, 0.64, 0.72))
    } else if record.ends_with(b"\xff\xfe\xff\x04A\0W\0L\0D\0\xff\xfe\xff\x04F\0I\0L\0L\0\0\0\0\0") {
        Some((0.1, 1., 1.))
    } else {
        None
    };
    let origin = point(&record[8..])?;
    let (x, y, at) = if record[36] == 1 {
        (point(&record[37..])?, point(&record[61..])?, 142)
    } else {
        (Vector3::new(1., 0., 0.), Vector3::new(0., 1., 0.), 70)
    };
    let (sin, cos) = f64::from_le_bytes(record.get(at..at + 8)?.try_into().ok()?).sin_cos();
    let size = f64::from_le_bytes(record.get(at + 8..at + 16)?.try_into().ok()?);
    if let Some((left, width, height)) = weld {
        // 同一引线两侧的焊缝尺寸符号相反，只翻转竖向，避免下侧标记压到左边的文字。
        let right = (x.scale(cos) + y.scale(sin)).scale(size.abs());
        let up = (y.scale(cos) - x.scale(sin)).scale(size);
        let corner = origin + right.scale(left) + up.scale(0.1);
        if size != 0. && right.is_finite() && up.is_finite() {
            points.extend([corner, corner + up.scale(height), corner + right.scale(width), corner]);
        }
        return None;
    }
    let right = (x.scale(cos) + y.scale(sin)).scale(size);
    let up = (y.scale(cos) - x.scale(sin)).scale(size);
    if size <= 0. || !right.is_finite() || !up.is_finite() {
        return None;
    }
    let start = at + 16;
    let (group, used) = read_utf16(record.get(start..)?)?;
    let (name, _) = read_utf16(record.get(start + used..)?)?;
    if group != "MOD" || name != "DIAM" {
        // 符号与文字使用同一个局部方框，各笔画独立，不能把相邻线段的端点连接起来。
        let pos = |u, v| origin + right.scale(u) + up.scale(v);
        let stroke = |xy: &[(f64, f64)]| xy.iter().map(|&(u, v)| pos(u, v)).collect::<Vec<_>>();
        // 记录中的尺寸是符号的排版单位，并非外框宽度。按局部坐标生成各笔画后再随平面旋转。
        let circle = |cx: f64, cy: f64, radius: f64, steps| (0..=steps).map(|i| {
            let (s, c) = (std::f64::consts::TAU * i as f64 / 120.).sin_cos();
            pos(cx + radius * c, cy + radius * s)
        }).collect::<Vec<_>>();
        match (group.as_str(), name.as_str()) {
            ("MOD", "PM") => {
                *points = stroke(&[(0.18, 0.5), (0.5, 0.5)]);
                strokes.push(stroke(&[(0.34, 0.34), (0.34, 0.66)]));
                strokes.push(stroke(&[(0.18, 0.18), (0.5, 0.18)]));
            }
            ("GTOL" | "IGTOL", "POSI") => {
                *points = circle(0.7, 0.5, 0.4, 120);
                strokes.push(stroke(&[(0.1, 0.5), (1.3, 0.5)]));
                strokes.push(stroke(&[(0.7, -0.1), (0.7, 1.1)]));
            }
            ("GTOL", "FLAT") => {
                let shift = 0.8 / 3f64.sqrt();
                *points = stroke(&[(0.1, 0.1), (1.3, 0.1), (1.3 + shift, 0.9), (0.1 + shift, 0.9), (0.1, 0.1)]);
            }
            ("GTOL", "PERP") => {
                *points = stroke(&[(0.1, -0.1), (1.7, -0.1)]);
                strokes.push(stroke(&[(0.9, -0.1), (0.9, 1.1)]));
            }
            ("GTOL", "CIRC") => *points = circle(0.5, 0.5, 0.6, 120),
            ("GTOL", "SPROF") => {
                *points = circle(0.9, 0.1, 0.8, 60);
                points.push(points[0]);
            }
            ("GTOL", "SRUN") => {
                *points = stroke(&[(0.1, -0.1), (0.9, 0.7)]);
                heads.push([pos(1.3, 1.1), pos(0.75, 0.8), pos(1.05, 0.55)]);
            }
            ("GTOL", "BETW") => {
                *points = stroke(&[(0.74, 0.5), (1.86, 0.5)]);
                heads.push([pos(0.1, 0.5), pos(0.74, 0.26), pos(0.74, 0.74)]);
                heads.push([pos(2.5, 0.5), pos(1.86, 0.74), pos(1.86, 0.26)]);
            }
            ("MOD", "MMC" | "PTZ" | "FREES") => {
                *points = circle(0.5, 0.5, 0.6, 120);
                let letter = match name.as_str() {
                    "MMC" => stroke(&[(0.3, 0.27), (0.3, 0.73), (0.5, 0.4), (0.7, 0.73), (0.7, 0.27)]),
                    "PTZ" => stroke(&[(0.38, 0.24), (0.38, 0.76), (0.61, 0.76), (0.69, 0.69), (0.69, 0.56), (0.61, 0.5), (0.38, 0.5)]),
                    _ => {
                        strokes.push(stroke(&[(0.38, 0.5), (0.59, 0.5)]));
                        stroke(&[(0.38, 0.24), (0.38, 0.76), (0.68, 0.76)])
                    }
                };
                strokes.push(letter);
            }
            _ => return None,
        }
        return None;
    }
    // MOD DIAM 的完整记录以符号框中心为圆心，半径为边长的 28%，斜线为另一笔。
    // 留边随符号自身旋转。带缓存曲线的符号即使有显式平面，也在平面内沿用前一段文字的字体方向。
    let inset = origin + (right + up).scale(0.1);
    let (sin, cos) = text_angle.sin_cos();
    let right = (x.scale(cos) + y.scale(sin)).scale(size);
    let up = (y.scale(cos) - x.scale(sin)).scale(size);
    let center = inset + (right + up).scale(0.4);
    for i in 0..=120 {
        let (sin, cos) = (std::f64::consts::TAU * i as f64 / 120.).sin_cos();
        points.push(center + (right.scale(cos) + up.scale(sin)).scale(0.28));
    }
    let offset = right.scale(0.16) + up.scale(0.4);
    Some([center - offset, center + offset])
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按标注视图编号读取显示开关和文档坐标中的观察方向。
//Params: [IN] saved 当前显示组之前的视图数据
//Result: 可识别的标注视图。无关联记录的尺寸仍使用自身平面。
fn annotation_views(saved: &[u8]) -> std::collections::HashMap<usize, (bool, Vector3)> {
    // 标注视图与普通保存视图共用矩阵布局。用前后的名称属性和模板属性确认记录边界，
    // 不靠本地化的视图名称或编号判断方向。
    saved.windows(3).enumerate().filter_map(|(at, bytes)| {
        if bytes != [255, 254, 255] {
            return None;
        }
        let (name, size) = read_utf16(&saved[at..])?;
        let (fields, rest) = saved[at + size..].split_at_checked(16)?;
        let id = length(fields)?;
        let enabled = length(&fields[4..])?;
        if enabled > 1 || length(&fields[8..])? > 1 || length(&fields[12..])? != 0 {
            return None;
        }
        let (property, size) = read_utf16(rest)?;
        if property.strip_prefix("name=")? != name {
            return None;
        }
        let matrix = &rest[size..];
        // 单位旋转省略九个双精度数，完整矩阵的第三列才是视图法向。
        let (normal, end) = match matrix.first()? {
            0 => (Vector3::new(0., 0., 1.), 68),
            1 => {
                let n = Vector3::new(point(&matrix[1..])?.z, point(&matrix[25..])?.z, point(&matrix[49..])?.z);
                (n.unit()?, 140)
            }
            _ => return None,
        };
        let (template, _) = read_utf16(matrix.get(end..)?)?;
        template.strip_prefix("templatewidth=")?;
        Some((id, (enabled == 1, normal)))
    }).collect()
}

//////////////////////////////////////////////////////////////////////////
//Desc:  定位尺寸引用中跟在对象编号之后的状态字。
//Params: [IN] data 从尺寸引用命令头开始的数据
//Result: 状态字偏移，编号数组越界时返回 None。
fn reference_state(data: &[u8]) -> Option<usize> {
    let ids = length(data.get(24..)?)?;
    36usize.checked_add(ids.checked_mul(4)?).filter(|&at| at <= data.len())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  区分状态 2 的本地隐藏引用和可侧向投影的装配组件引用。
//Params: [IN] record 完整尺寸命令
//        [IN] assembly 是否为装配文档
//Result: 依次为是否隐藏、是否保留组件引线侧向投影。其他引用沿用标注平面规则。
fn reference_visibility(record: &[u8], assembly: bool) -> (bool, bool) {
    let Some(at) = reference_state(record) else { return (false, false) };
    if length(&record[16..]) != Some(1) || length(&record[at..]) != Some(2) {
        return (false, false);
    }
    // 装配的组件引用也会写入状态 2。目标在第四个字符串中，不能用尺寸正文判断。
    if assembly && let Some(mut rest) = record.get(at + 8..) {
        for _ in 0..3 {
            let Some((_, size)) = read_utf16(rest) else { return (true, false) };
            rest = &rest[size..];
        }
        if let Some((target, _)) = read_utf16(rest)
            && target.contains("<component Name=")
        {
            return (false, true);
        }
    }
    (true, false)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按引用对象和可变长度字符串还原尺寸命令的实际长度。
//Params: [IN] data 尺寸命令及剩余显示列表
//        [IN] size 文件声明的内存长度
//Result: 从命令头到下一条命令的字节数，未知布局或字段不完整时返回 None。
fn dimension_size(data: &[u8], size: usize) -> Option<usize> {
    // 旧版尺寸头只写入尺寸类型和标注类别。16 字节后已是下一条命令，不能再读引用数量。
    if size == 32 && matches!(length(data.get(8..)?), Some(200..=202))
        && length(data.get(12..)?) == Some(1)
    {
        return Some(16);
    }
    // 只有一个空引用时，零编号数组后直接接字体命令，没有引用状态和字符串。
    if size == 40
        && data.get(12..20)? == [1, 0, 0, 0, 1, 0, 0, 0] && data.get(20..36)? == [0; 16]
    {
        // 旧尺寸允许在空引用后附加启用标志与空状态。
        return Some(if data.get(36..44) == Some(&[1, 0, 0, 0, 0, 0, 0, 0]) { 44 } else { 36 });
    }
    let count = length(data.get(16..)?)?;
    if length(data.get(12..)?) == Some(2) {
        // 带引线的注释在编号后附有两组三维坐标，随后才是引用状态及空字符串。
        if count == 1 && length(data.get(20..)?) == Some(1)
            && length(data.get(24..)?) == Some(2) && length(data.get(36..)?) == Some(2)
            && data.get(88..96)? == [1, 0, 0, 0, 255, 254, 255, 0]
        {
            if size == 40 { return Some(96); }
            if size == 48 && data.get(96..112)? == [4, 0, 0, 0, 1, 0, 0, 0, 255, 254, 255, 0, 255, 254, 255, 0] {
                return Some(112);
            }
        }
        // 紧凑公差框的两个引用独立存储编号数组，各以一个空串结束。
        if size == 48 && count == 2 && length(data.get(24..)?)? > 0 {
            let next = |at: usize| {
                let ids = length(data.get(at + 4..)?)?;
                let tail = (at + 16).checked_add(ids.checked_mul(4)?)?;
                data.get(tail..)?.starts_with(&[3, 0, 0, 0, 0, 0, 0, 0, 255, 254, 255, 0]).then_some(tail + 12)
            };
            if let Some(end) = next(20).and_then(next) {
                return Some(end);
            }
        }
        if size == 48 && count == 1 && data.get(36..60) == Some(&[
            1, 0, 0, 0, 255, 254, 255, 0, 4, 0, 0, 0, 1, 0, 0, 0, 255, 254, 255, 0, 255, 254, 255, 0,
        ]) {
            return Some(60);
        }
    }
    let empty = [255, 254, 255, 0];
    let extra = match count {
        1 if size == 40 && length(data.get(12..)?)? == 2 => 0,
        // 无编号的短双引用只存两组各两个空串。第二个空串同样位于 48，
        // 须先确认两组边界，否则会把紧随的字体或几何命令头算进尺寸。
        2 if size == 48 && data.get(24..28)? == [0; 4] && data.get(56..60)? == [0; 4]
            && [44, 48, 76, 80].iter().all(|&at| data.get(at..at + 4) == Some(&empty)) => 36,
        2 if size == 48 && data.get(48..52)? == empty => 44,
        2 if data.get(40..44)? == empty => 64,
        // 无编号的新布局从 44 开始，第二个空串也落在 48，不能当作旧布局。
        2 if data.get(48..52)? == empty && data.get(44..47)? != &empty[..3] => 64 + 4 * tag(data.get(90..)?)? as usize,
        1 | 2 => {
            let state = reference_state(data)?;
            let strings = data.get(state + 8..)?;
            let ids = state - 36;
            strings.strip_prefix(&[255, 254, 255])?;
            if count == 1 {
                match length(&data[state + 4..])? {
                    0 if size == 48 && strings.starts_with(&empty) => ids,
                    0 => 16 + ids,
                    1 => 20 + ids,
                    _ => return None,
                }
            } else {
                // 第一组的四个字符串可变长，不能按固定偏移读取第二组编号数。
                let mut rest = strings;
                for _ in 0..4 {
                    let (_, used) = read_utf16(rest)?;
                    rest = &rest[used..];
                }
                let second = length(rest.get(4..)?)?.checked_mul(4)?;
                rest.get(8..)?.get(..second)?;
                // 声明长度不含组件路径的字符数据。第二组编号和四个状态字段之后
                // 可以没有路径，只有存在 MFC 字符串标记时才读取并校验它的长度。
                let (_, first_name) = read_utf16(strings)?;
                let path = rest.get(24 + second..)?;
                let path_bytes = if path.starts_with(&[255, 254, 255]) {
                    read_utf16(path)?.1 - 4
                } else {
                    0
                };
                60 + ids + second + (first_name - 4) + path_bytes
            }
        }
        _ => return None,
    };
    size.checked_add(extra)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按显示命令的序列化布局定位下一条记录。
//Params: [IN] data 当前命令及后续内容
//        [IN] kind 显示命令类型
//        [IN] legacy 是否为无组名、使用四字节线段标志的早期布局
//Result: 含头的实际字节数，未知类型、截断或布局不符时返回 None。
//Note:  头部长度包括未写入文件的内存字段。文字宽度表按字符数保存，旧版没有末尾比例。
fn record_size(data: &[u8], kind: usize, legacy: bool) -> Option<usize> {
    let size = length(data)?;
    match (kind, size) {
        // 旧版头部的内存长度不同，流中坐标仍为双精度。
        (1, 40 | 48 | 56) => Some(40),
        (9, 32) if legacy => Some(32),
        (4, 64) if legacy => Some(60),
        (12, _) if legacy => Some(16 + read_utf16(data.get(16..)?)?.1),
        (2, 112 | 120 | 128) => Some(108),
        (3, 160) => Some(144),
        (13, 168) => Some(148),
        (4, 64 | 72 | 80) => Some(57),
        (6, 116) if legacy && length(data.get(12..)?) == Some(4) => Some(112),
        // 旧基准面的字体与名称均带变长 UTF-16 字符串，名称后没有逐字宽度表。
        (14, _) if legacy => Some(48 + read_utf16(data.get(40..)?)?.1),
        (15, _) if legacy => Some(76 + read_utf16(data.get(56..)?)?.1),
        (6, 92 | 140) => Some(size - 4),
        (6, 100 | 104) if length(data.get(12..)?) == Some(3) => Some(88),
        (6, 148) if length(data.get(12..)?) == Some(5) => Some(136),
        (5 | 6, _) => size.checked_sub(32),
        (9, 36 | 44) => Some(36),
        (9, 48) => Some(38),
        (9, 56 | 60) => Some(size - 18),
        // 同一声明长度也用于新版短字体名，按 UTF-16 字符数区分。
        (10, 102 | 110) if data.get(40..44)? == [255, 254, 255, 14] => Some(88),
        (10, _) => size.checked_sub(38),
        (12, 54) => Some(48),
        // 旧具名组的线型声明长度比实际字节数多 16，字符串起点与新版相同。
        (12, 56 | 66) if data.get(26..29)? == [255, 254, 255] => Some(26 + read_utf16(&data[26..])?.1),
        // 旧版 CONTINUOUS 名称从 24 开始，新版短线型也可能声明 62 字节。
        (12, 62) if data.get(24..28)? == [255, 254, 255, 10] => Some(48),
        (12, _) => size.checked_sub(28),
        (18, _) => {
            let offset = text_offset(data)?;
            let text = data.get(offset..)?.strip_prefix(&[255, 254, 255])?;
            let chars = usize::from(*text.first()?);
            // 基准代号只有空字宽表及末尾比例，不要读入下一条命令。
            let widths = offset + 6 + 2 * chars;
            if offset == 48 && size == 146 + 10 * chars && data.get(widths..widths + 4)? == [0; 4] {
                return Some(widths + 12);
            }
            let tail = match size.checked_sub(10 * chars)? {
                66 if legacy && offset == 44 => 10,
                74 | 98 | 114 => 10,
                130 | 138 => 14,
                146 => 22,
                _ => return None,
            };
            Some(offset + tail + 6 * chars)
        }
        (19, 142 | 144 | 148 | 150 | 154) if *data.get(36)? <= 1 => {
            let at = 86 + 72 * usize::from(data[36]);
            let (group, first) = read_utf16(data.get(at..)?)?;
            let (name, second) = read_utf16(data.get(at + first..)?)?;
            // 新版直径声明多出八字节，流中的 MOD / DIAM 仍紧接下一条命令。
            let overhead = if size == 154 && group == "MOD" && name == "DIAM" { 132 } else { 124 };
            (size == overhead + first + second).then_some(at + first + second)
        }
        (19, 146 | 164) if *data.get(36)? <= 1 => {
            let base = if size == 146 { 108 } else { 114 };
            Some(base + 72 * usize::from(data[36]))
        }
        (19, 370) if *data.get(36)? <= 1 => {
            // 直径符号的圆和斜线属于符号内部，不占顶层命令数量。
            let base = 86 + 72 * usize::from(data[36]);
            let children = data.get(base..)?.strip_prefix(
                b"\xff\xfe\xff\x03M\0O\0D\0\xff\xfe\xff\x04D\0I\0A\0M\0\x02\0\0\0"
            )?;
            if length(children)? != 128 || length(&children[4..])? != 101
                || length(children.get(108..)?)? != 80 || length(&children[112..])? != 4
            {
                return None;
            }
            Some(base + 26 + 108 + 57)
        }
        // 表格和标注的范围记录与绘制线段的曲线命令分开存储。
        // 无格式串的明细表头只写三个整数字段和表名。
        (23, 94) => Some(20 + read_utf16(data.get(20..)?)?.1),
        // 表名随文档语言变化。两串之间是视图编号和状态，不能用固定的英文表名长度定位表格。
        (23, _) => {
            let end = 20 + read_utf16(data.get(20..)?)?.1;
            let format = end + 8;
            let bytes = format + read_utf16(data.get(format..)?)?.1;
            (size == bytes + 40).then_some(bytes)
        },
        (25 | 26, 28) => Some(12),
        (27, 24) => Some(8),
        (28, 104) => Some(84),
        (29, _) => dimension_size(data, size),
        (30, 56) => Some(36),
        (31, _) => size.checked_sub(54),
        (33, 80) => Some(56),
        _ => None,
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  旧基准面从左上角排字，字距由字体决定，两个方向来自保存时的视图。
//Params: [IN] record 名称命令
//        [IN] style 名称使用的字体和字高
//        [IN] view 完整保存视图
//        [IN] color 基准面边框颜色
//Result: 有效的名称标注，缺少文字或旋转矩阵时返回 None。
fn plane_name(record: &[u8], style: &LabelFont, view: &[u8], color: u32) -> Option<PartLabel> {
    let (text, _) = read_utf16(record.get(56..)?)?;
    if text.is_empty() || view.len() != 139 {
        return None;
    }
    let a = point(view)?;
    let b = point(&view[24..])?;
    let c = point(&view[48..])?;
    let right = Vector3::new(a.x, b.x, c.x).scale(style.height);
    let up = Vector3::new(a.y, b.y, c.y).scale(style.height);
    let origin = point(&record[8..])? - up;
    let frame: Vec<_> = [origin, right, up].into_iter()
        .flat_map(|v| [v.x, v.y, v.z]).map(|v| (v * 1000.) as f32).collect();
    frame.iter().all(|v| v.is_finite()).then(|| PartLabel {
        text, font: style.name.clone(), bold: style.bold, color, frame, baseline: 0.,
        pivot: Vec::new(), pivot_normal: Vec::new(), natural_width: true,
        axis_name: false, plane_name: false, table: false, view_normal: Vec::new(), view_axes: Vec::new(),
    })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  同一文档中的 OLE 图片共用保存视角的中心和跨度，旋转实体时不再变换。
//Params: [IN] view 保存视图，完整视图含旋转矩阵，紧凑视图省略单位矩阵
//        [IN] positions 可见几何的毫米坐标，包含参与初始取景的草图线
fn picture_frame(view: &[u8], positions: &[f32]) -> Option<(f64, f64, f64)> {
    if positions.is_empty() {
        return None;
    }
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for v in positions.chunks_exact(3) {
        for i in 0..3 {
            min[i] = min[i].min(f64::from(v[i]));
            max[i] = max[i].max(f64::from(v[i]));
        }
    }
    // 按保存矩阵投影包围盒的三条边，较大跨度另留 5% 的适配余量。
    let span = Vector3::new(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    let extent = match view.len() {
        139 => {
            let projected = |v: Vector3| v.x.abs() * span.x + v.y.abs() * span.y + v.z.abs() * span.z;
            projected(point(view)?).max(projected(point(&view[24..])?))
        }
        67 => span.x.max(span.y),
        _ => return None,
    };
    if !extent.is_finite() || extent <= 0. {
        return None;
    }
    let x = (min[0] + max[0]) / 2.;
    let y = (min[1] + max[1]) / 2.;
    Some((x, y, extent))
}

// 将两个对角点换算为相对于视口中心的左上角和右下角。
fn picture_rect(rect: &[u8; 48], (x, y, extent): (f64, f64, f64)) -> Option<Vec<f32>> {
    let a = point(rect)?.scale(1000.);
    let b = point(&rect[24..])?.scale(1000.);
    if a.x >= b.x || a.y <= b.y {
        return None;
    }
    let screen = [a.x - x, a.y - y, b.x - x, b.y - y].map(|v| (v / (extent * 1.05)) as f32);
    screen.iter().all(|v| v.is_finite()).then(|| screen.to_vec())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  只提取显示列表中实际绘制的曲线，避免将隐藏的建模草图带入预览。
//Params: [IN] data 完整显示列表
//        [IN/OUT] mesh 文档网格，曲线顶点追加在三角面顶点之后
//        [IN] assembly 是否读取装配体的显示列表
//        [IN] pictures 文档内 OLE 对象的布局和 PNG 字节，无图片时为空
//Note:  先核对命令数量和灯光段边界。未知记录不能按字节搜索下一条，否则可能把标注内容当成坐标。
pub(crate) fn append(data: &[u8], mesh: &mut PartMesh, assembly: bool, pictures: Vec<([u8; 48], Vec<u8>)>) {
    const LIGHT: &[u8] = b"\xff\xff\x01\x00\x10\x00moAmbientLight_c";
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
    // 组头两个标志都可为 0 或 1。原点箭头也会用零开头的组，仍须核对命令数和结束边界。
    let named = prefix.windows(18).rposition(|w| {
        w[..4] == [255, 254, 255, 0] && w[4] <= 1 && w[5..12] == [0, 0, 0, 3, 0, 0, 0]
            && w[12] <= 1 && w[13..] == [0; 5]
    });
    // 早期显示组没有 UTF-16 空组名。须同时匹配组头、非零命令数和首条样式命令，
    // 防止将保存视图或几何中的普通整数序列当作命令流。
    let (start, header) = if let Some(at) = named {
        (at, 18)
    } else if let Some(at) = prefix.windows(24).rposition(|w| {
        w[..8] == [1, 0, 0, 0, 3, 0, 0, 0] && w[8] <= 1 && w[9..14] == [0; 5]
            && w[14..16] != [0, 0] && w[16..] == [32, 0, 0, 0, 9, 0, 0, 0]
    }) {
        (at, 14)
    } else if let Some(at) = prefix.windows(20).rposition(|w| {
        // 更早的原点组没有最后四字节保留位，命令计数紧跟两字节开关。
        w[..8] == [1, 0, 0, 0, 3, 0, 0, 0] && w[8] <= 1 && w[9] == 0
            && w[10..12] != [0, 0] && w[12..] == [32, 0, 0, 0, 9, 0, 0, 0]
    }) {
        (at, 10)
    } else {
        return;
    };
    let legacy = header != 18;
    let group = &prefix[start + header..];
    let Some(count) = tag(group) else { return };
    let mut rest = &group[2..];
    // 单位旋转可省去九个矩阵元素。完整矩阵的最后一个元素也可能为零，
    // 完整视图可以直接从流首开始，也可以带矩阵标志。仅在两者均不成立时
    // 才检查紧凑标志和单位比例。两种布局的取景参数在相同尾部。
    let saved = &prefix[..start];
    let full_view = saved.len() == 139 || saved.last_chunk::<140>().is_some_and(|v| v[0] == 1);
    let view = if !full_view
        && saved.last_chunk::<68>().is_some_and(|v| v[0] == 0 && v[25..33] == 1f64.to_le_bytes())
    {
        &saved[start - 67..]
    } else {
        saved.last_chunk::<139>().map_or(&[][..], |v| &v[..])
    };
    let mut labels = Vec::new();
    let mut style = None;
    let mut text_angle = None;
    let mut axis_group = false;
    let mut stroke_style = 0;
    let mut plane_color = 0xc0c0c0;
    let mut curves = Vec::new();
    let mut color = u32::MAX;
    let mut hidden_dimension = false;
    let mut note = false;
    let mut screen_note = false;
    let mut views = None;
    let mut dimension_normal: Option<Vector3> = None;
    let mut dimension_start = None;
    let mut label_start = 0;
    let mut table_start = None;
    let mut hidden_table = false;
    for _ in 0..count {
        let Some(kind) = rest.get(4..).and_then(length) else {
            return;
        };
        let Some(size) = record_size(rest, kind, legacy).filter(|&n| n >= 8) else {
            return;
        };
        let Some((record, tail)) = rest.split_at_checked(size) else {
            return;
        };
        rest = tail;
        let previous_angle = text_angle.take().unwrap_or(0.);
        match kind {
            // 两个样式编号均为 -2 时沿用当前样式。符号字体与字符之间也有此命令。
            9 if record[8..16] == [254, 255, 255, 255, 254, 255, 255, 255] => continue,
            // 组切换后不沿用上一张草图的线色。一条线型命令可供多段折线共用。
            9 => {
                // 未另发线型时，组头的两个样式编号共同决定初始色。基准面框与名称
                // 默认浅灰，圆弧组和基准轴用黑色。后续 12 号命令仍可显式覆盖。
                color = match (length(&record[8..]), length(&record[12..])) {
                    (Some(15), Some(15)) => plane_color,
                    (Some(48), Some(48)) => 0,
                    _ if record[8..16] == [255; 8] && length(&record[20..]) == Some(2)
                        && matches!(length(&record[30..]), Some(29 | 33 | 34)) => 0,
                    _ => u32::MAX,
                };
                style = None;
                axis_group = record[8..16] == [255; 8] && length(&record[20..]) == Some(2)
                    && matches!(length(&record[30..]), Some(33 | 34));
                // 参考轴及同组的平面框共用长点划线。显式线型可覆盖组默认值。
                // 两版中心线都可能仅在样式头指定线型 6，未附加 CHAIN 名称。
                stroke_style = if matches!(length(record), Some(36 | 60)) && length(&record[20..]) == Some(6) {
                    1
                } else if record[8..16] == [255; 8] && length(&record[20..]) == Some(2)
                    && matches!(length(&record[30..]), Some(33 | 34))
                {
                    8
                } else {
                    0
                };
            }
            10 | 14 => style = font(record, axis_group),
            15 => {
                if let Some(name) = style.as_ref().and_then(|f| plane_name(record, f, view, color)) {
                    labels.push(name);
                }
            }
            19 if !hidden_dimension && matches!(length(record), Some(142 | 144 | 146 | 148 | 150 | 154 | 164)) => {
                // 字体控制的直径符号沿用紧邻文字的方向。只有独立平面且没有字体时才直接使用符号角度。
                let angle = if style.is_none() && record[36] == 1 {
                    f64::from_le_bytes(record[142..150].try_into().unwrap())
                } else {
                    previous_angle
                };
                curves.push((kind, record, color, None, 0, angle, None));
            }
            18 if !hidden_dimension => {
                // 尺寸开头的空格不产生可见标签，但紧随其后的直径符号仍需沿用字体方向。
                text_angle = style.as_ref().map(|f| f.angle).filter(|a| a.is_finite());
                let text = style.as_ref().and_then(|f| label(record, f, view, color, note, dimension_normal.is_some(), table_start.is_some(), assembly));
                if let Some(mut text) = text {
                    if !screen_note || table_start.is_some() {
                        text.view_axes.clear();
                    }
                    if let Some(n) = dimension_normal {
                        text.view_normal = vec![n.x as f32, n.y as f32, n.z as f32];
                    }
                    labels.push(text);
                }
            }
            12 => {
                color = length(&record[8..]).map_or(u32::MAX, |n| n as u32);
                let offset = if legacy { 16 } else if record.get(24..27) == Some(&[255, 254, 255]) { 24 } else { 26 };
                // CENTER 和基准轴共用 15.24 mm 长划，CHAIN 的长划只有 6.35 mm。
                let pattern = record.get(offset..).and_then(read_utf16);
                stroke_style = match pattern.as_ref().map(|(name, _)| name.as_str()) {
                    Some("CHAIN") => 1,
                    Some("CENTER") => 8,
                    Some("PHANTOM") => 17,
                    // 78 号长度的连续线记录在颜色后保存线宽编号。编号 0 为普通细线，
                    // 1 至 8 分别对应 2 至 9 个屏幕像素，与模型尺寸和缩放无关。
                    Some("CONTINUOUS") if length(record) == Some(78) => match length(&record[12..]) {
                        Some(width @ 1..=8) => 8 + width as u8,
                        _ => 0,
                    },
                    _ => 0,
                };
            }
            // 只限制该尺寸内部的命令，不能丢弃同组的基准面和后续草图。
            29 => {
                note = length(&record[12..]) == Some(2);
                // 无引线注释的 40 字节记录没有几何引用，行间偏移属于保存视图。
                // 新版无引线注释的唯一引用为屏幕标识 -555。
                screen_note = note && (record.len() == 40 || (record.len() == 52
                    && length(&record[24..]) == Some(1) && record[28..32] == (-555i32).to_le_bytes()));
                let (hidden, component) = reference_visibility(record, assembly);
                // 斜面上的尺寸可归属正视等独立标注视图，文字排版轴和尺寸所在平面均不决定视图显隐。
                let linked = if record.len() > 16 && !screen_note && matches!(length(&record[12..]), Some(1 | 2)) {
                    let views = views.get_or_insert_with(|| annotation_views(saved));
                    length(&record[8..]).and_then(|id| views.get(&id))
                } else {
                    None
                };
                hidden_dimension = hidden || linked.is_some_and(|&(enabled, _)| !enabled);
                dimension_normal = linked.map(|&(_, normal)| normal);
                // 未绑定独立视图的组件引线在侧视图中仍可见，不能按结束记录的平面剔除。
                let leader = note && record.len() == 96 && length(record) == Some(40);
                let project = record.len() == 16 || ((record.len() == 36 || leader || component) && linked.is_none());
                dimension_start = Some((curves.len(), project));
                label_start = labels.len();
            }
            // 锚点位于对应文字之后。正反两面共用锚点，文字起点不一定是尺寸中心。
            28 if let Some((start, _)) = dimension_start && length(&record[80..]) == Some(1) => {
                if let Some(p) = point(&record[8..]).filter(|p| p.norm() * 1000. <= f32::MAX as f64) {
                    let normal = point(&record[32..]).and_then(|n| n.unit());
                    // 文字、修饰符号和形位公差共用翻转轴。引线、独立箭头和焊缝不随文字翻转。
                    // 同一尺寸可含多个锚点，不得覆盖前一组已经绑定的符号。
                    if let Some(n) = normal
                        && let Some(x) = point(&record[56..]).and_then(|up| up.cross(n).unit())
                    {
                        for (kind, payload, _, _, _, _, pivot) in curves.iter_mut().skip(start) {
                            if *kind != 19 || pivot.is_some() { continue; }
                            let at = 86 + 72 * usize::from(payload[36]);
                            if read_utf16(&payload[at..]).is_some_and(|(group, _)| matches!(group.as_str(), "MOD" | "GTOL" | "IGTOL")) {
                                *pivot = Some((p, x, n));
                            }
                        }
                    }
                    for label in &mut labels[label_start..] {
                        label.pivot = [p.x, p.y, p.z].map(|v| (v * 1000.) as f32).to_vec();
                        if let Some(n) = normal {
                            label.pivot_normal = vec![n.x as f32, n.y as f32, n.z as f32];
                        }
                    }
                }
                label_start = labels.len();
            }
            // 隐藏表也存有完整的表格范围和绘图命令，必须读到对应的结束标识。
            23 => hidden_table = length(&record[12..]) == Some(0),
            25 => table_start = Some((&record[8..], curves.len(), labels.len())),
            26 => {
                if let Some((id, first_line, first_label)) = table_start.take()
                    && id == &record[8..]
                {
                    if hidden_table {
                        curves.truncate(first_line);
                        labels.truncate(first_label);
                        hidden_table = false;
                        continue;
                    }
                    // 只有网格线才能参与确定明细表底板范围。
                    if !curves[first_line..].iter().all(|&(kind, ..)| kind == 4) {
                        continue;
                    }
                    for (i, curve) in curves[first_line..].iter_mut().enumerate() {
                        curve.4 = if i == 0 { 3 } else { 4 };
                    }
                    for label in &mut labels[first_label..] {
                        label.table = true;
                    }
                }
            }
            30 => {
                // 装配后续基准面沿用已绘尺寸的末段线色。辅助点自己的线型不改变此默认色。
                if assembly && !hidden_dimension && !note
                    && let Some((start, _)) = dimension_start
                    && let Some((_, _, last_color, ..)) = curves[start..].last()
                {
                    plane_color = *last_color;
                }
                // 旧版短头尺寸在各个标注平面的结束记录里都写固定 Z 方向，侧视时仍绘制投影。
                // 有关联视图时线和箭头与文字同步显隐，否则沿用结束记录的平面法线。
                if let Some((start, false)) = dimension_start.take()
                    && let Some(n) = dimension_normal.or_else(|| point(&record[8..]).and_then(|p| p.unit()))
                {
                    for (_, _, _, normal, ..) in &mut curves[start..] {
                        *normal = Some(n);
                    }
                }
                dimension_normal = None;
                hidden_dimension = false;
                note = false;
                screen_note = false;
            }
            19 if !hidden_dimension && length(record) == Some(370) => {
                // MOD DIAM 的缓存圆和斜线可能按外框角度预旋转。符号尺寸有效时，
                // 用外层参数排版。没有可用尺寸的记录仍按保存的子曲线绘制。
                let (symbol, children) = record.split_at(size - 108 - 57);
                let at = 78 + 72 * usize::from(record[36]);
                let height = f64::from_le_bytes(record[at..at + 8].try_into().unwrap());
                if height.is_finite() && height > 0. {
                    curves.push((kind, &symbol[..symbol.len() - 4], color, None, 0, previous_angle, None));
                } else {
                    curves.push((2, &children[8..108], color, None, 0, 0., None));
                    curves.push((4, &children[116..], color, None, 0, 0., None));
                }
            }
            31 if !hidden_dimension => curves.push((kind, record, 0, None, 0, 0., None)),
            33 if !hidden_dimension => {
                // 质心符号只存一个文档坐标。保留已知的黑白、黄色及绿色样式，未知样式不影响后续草图。
                if let Some(style @ (0 | 2 | 4)) = length(&record[32..]) {
                    curves.push((kind, &record[8..], color, None, 5 + style as u8 / 2, 0., None));
                }
            }
            2..=6 | 13 if !hidden_dimension => {
                // 同为多段线命令，只有带填充标志的三顶点图元表示实心箭头。
                let filled = kind == 6 && length(&record[8..]) == Some(1)
                    && record.get(12..).and_then(length) == Some(3);
                let line_style = if filled { 2 } else { stroke_style };
                curves.push((kind, &record[8..], color, None, line_style, 0., None));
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
    for (kind, payload, color, normal, line_style, angle, pivot) in curves {
        points.clear();
        let mut slash = None;
        let mut strokes = Vec::new();
        let mut heads = Vec::new();
        let mut weld_radius = None;
        if kind == 19 {
            slash = dimension_symbol(payload, angle, &mut points, &mut strokes, &mut heads);
            if points.is_empty() { continue; }
        } else if kind == 31 {
            // 装饰焊缝依次存放路径采样点、同数目的切向量和特征名。
            // 切向量不是下一段坐标，不能参与包围盒或作为折线延伸到原点。
            let Some(n) = length(&payload[8..]).filter(|&n| n >= 3 && n <= payload.len() / 48) else { continue };
            let Some(name) = payload.get(24 + n * 48..) else { continue };
            if !read_utf16(name).is_some_and(|(_, used)| used == name.len()) {
                continue;
            }
            let radius = (f64::from_le_bytes(payload[12..20].try_into().unwrap()) * 1000.) as f32;
            points.extend(payload[24..24 + n * 24].chunks_exact(24).filter_map(point));
            if !radius.is_finite() || radius <= 0. || points.len() != n {
                continue;
            }
            weld_radius = Some(radius);
        } else if kind == 33 {
            let Some(position) = point(payload) else { continue };
            points.push(position);
        } else if kind == 2 {
            if arc(payload, matches!(line_style, 1 | 8 | 17), &mut points).is_none() {
                continue;
            }
        } else if kind == 13 {
            if parabola(payload, &mut points).is_none() {
                continue;
            }
        } else if kind == 3 {
            if ellipse(payload, &mut points).is_none() {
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
        // 旧式基准面只保存四个角点，最后一条边由查看器闭合。
        if legacy && kind == 6 && payload.len() == 104 && length(payload) == Some(0) {
            points.push(points[0]);
        }
        let lines = std::iter::once(points.as_slice()).chain(slash.as_ref().map(|s| s.as_slice())).chain(strokes.iter().map(Vec::as_slice));
        for (stroke, line_style) in lines.map(|s| (s, line_style)).chain(heads.iter().map(|h| (h.as_slice(), 2))) {
            if stroke.iter().any(|p| !p.is_finite() || p.norm() * 1000. > f32::MAX as f64) {
                continue;
            }
            for p in stroke {
                mesh.positions
                    .extend([p.x, p.y, p.z].map(|v| (v * 1000.) as f32));
            }
            if let Some((p, x, n)) = pivot {
                mesh.line_pivots.resize(mesh.line_ends.len() * 9, 0.);
                for v in [p.scale(1000.), x, n] {
                    mesh.line_pivots.extend([v.x as f32, v.y as f32, v.z as f32]);
                }
            }
            if let Some(n) = normal {
                mesh.line_normals.resize(mesh.line_ends.len() * 3, 0.);
                mesh.line_normals.extend([n.x as f32, n.y as f32, n.z as f32]);
            } else if !mesh.line_normals.is_empty() {
                mesh.line_normals.extend([0.; 3]);
            }
            if let Some(radius) = weld_radius {
                mesh.weld_radii.resize(mesh.line_ends.len(), 0.);
                mesh.weld_radii.push(radius);
            }
            mesh.line_colors.push(color);
            mesh.line_styles.push(line_style);
            mesh.line_ends.push((mesh.positions.len() / 3) as u32);
        }
    }
    if !pictures.is_empty() && let Some(frame) = picture_frame(view, &mesh.positions) {
        for (rect, bytes) in pictures {
            let Some(screen_rect) = picture_rect(&rect, frame) else { continue };
            mesh.images.push(crate::PartImage {
                name: String::new(), bytes, screen_rect, ranges: Vec::new(), uv: Vec::new(),
            });
        }
    }
}
