//////////////////////////////////////////////////////////////////////////
//Desc:  用最小显示列表验证多版草图、基准面名称、尺寸引用和符号的可见几何。

use super::*;

//////////////////////////////////////////////////////////////////////////
//Desc:  用正视、半比例的紧凑视图包装命令，保留真实的计数和灯光边界。
//Params: [IN] records 按文件顺序排列的顶层命令，不包括符号的子命令
//Result: 将指定显示列表追加到空网格后的解析结果
fn read(records: &[Vec<u8>]) -> PartMesh {
    read_document(records, false)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用相同的保存比例验证独立零件和装配体中的文字排版。
//Params: [IN] records 按文件顺序排列的顶层命令
//        [IN] assembly 为 true 时按装配体处理
//Result: 含可见草图和标注的文档网格
fn read_document(records: &[Vec<u8>], assembly: bool) -> PartMesh {
    read_saved(records, assembly, &[])
}

fn read_saved(records: &[Vec<u8>], assembly: bool, saved: &[u8]) -> PartMesh {
    let mut data = vec![0u8; 68];
    data[25..33].copy_from_slice(&1f64.to_le_bytes());
    data[59..67].copy_from_slice(&0.5f64.to_le_bytes());
    data.splice(..0, saved.iter().copied());
    data.extend_from_slice(b"\xff\xfe\xff\0\x01\0\0\0\x03\0\0\0\x01\0\0\0\0\0");
    data.extend_from_slice(&(records.len() as u16).to_le_bytes());
    data.extend(records.concat());
    data.extend_from_slice(b"\x01\0\0\0\x01\0\0\0\x04\0\xff\xff\x01\0\x10\0moAmbientLight_c");
    let mut mesh = PartMesh::default();
    append(&data, &mut mesh, assembly, Vec::new());
    mesh
}

//////////////////////////////////////////////////////////////////////////
//Desc:  构造带独立存档长度的命令头。
//Params: [IN] size 原文件声明的长度
//        [IN] kind 命令编号
//        [IN] bytes 流中实际占用的字节数
//Result: 填好头部、其余字段为零的命令
fn record(size: u32, kind: u32, bytes: usize) -> Vec<u8> {
    let mut result = vec![0; bytes];
    result[..4].copy_from_slice(&size.to_le_bytes());
    result[4..8].copy_from_slice(&kind.to_le_bytes());
    result
}

//////////////////////////////////////////////////////////////////////////
//Desc:  旧版组头与命令声明长度不同，仍应显示两条原点轴线及各自的实心箭头。
#[test]
fn legacy_origin_arrows() {
    let mut records = vec![record(44, 9, 36)];
    for end in [[0.003, 0., 0.], [0., 0.006, 0.]] {
        let mut line = record(72, 4, 57);
        line[32..56].copy_from_slice(&end.into_iter().flat_map(f64::to_le_bytes).collect::<Vec<_>>());
        records.push(line);
    }
    for (tip, left, right) in [
        ([0.003, 0.], [0.002, -0.0004], [0.002, 0.0004]),
        ([0., 0.006], [-0.0004, 0.005], [0.0004, 0.005]),
    ] {
        let mut arrow = record(100, 6, 16);
        arrow[8] = 1;
        arrow[12] = 3;
        for [x, y] in [tip, left, right] {
            arrow.extend([x, y, 0.].into_iter().flat_map(f64::to_le_bytes));
        }
        records.push(arrow);
    }
    // 后续线型与点命令也必须准确越过，整组结束位置才与灯光表对齐。
    let mut style = record(62, 12, 24);
    style.extend_from_slice(b"\xff\xfe\xff\x0a");
    style.extend("CONTINUOUS".encode_utf16().flat_map(u16::to_le_bytes));
    records.extend([record(44, 9, 36), style, record(48, 1, 40), record(44, 9, 36)]);
    let mesh = read(&records);
    assert_eq!(mesh.line_ends, [2, 4, 7, 10]);
    assert_eq!(mesh.line_styles, [0, 0, 2, 2]);
    assert_eq!(&mesh.positions[3..6], &[3., 0., 0.]);
    assert_eq!(&mesh.positions[9..12], &[0., 6., 0.]);
    assert_eq!(&mesh.positions[12..15], &mesh.positions[3..6]);
    assert_eq!(&mesh.positions[21..24], &mesh.positions[9..12]);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  两版样式头中的线型 6 都绘制短点划线，切回普通组时恢复实线。
#[test]
fn legacy_centerline_style() {
    for (size, bytes, tag, line_size) in [(36, 36, 28, 64), (60, 42, 30, 80)] {
        let mut style = record(size, 9, bytes);
        style[8] = 15;
        style[12] = 15;
        style[tag] = 99;
        let mut center = style.clone();
        center[20] = 6;
        let mut line = record(line_size, 4, 57);
        line[48..56].copy_from_slice(&0.0225f64.to_le_bytes());
        let mesh = read(&[style.clone(), line.clone(), center, line.clone(), style, line]);
        assert_eq!(mesh.line_styles, [0, 1, 0]);
        assert_eq!(mesh.line_ends, [2, 4, 6]);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  正视图的整圆中心线从负 Y 轴顺时针起划，存档中的接缝不决定长短划的位置。
#[test]
fn xy_chain_starts_at_bottom() {
    let mut circle = record(128, 2, 8);
    let seam = [0.0012_f64, 0.0009, 0.];
    for p in [seam, seam, [0.; 3], [0., 0., 1.]] {
        circle.extend(p.into_iter().flat_map(f64::to_le_bytes));
    }
    circle.extend([0; 4]);
    for (name, expected) in [("CHAIN", 1), ("CENTER", 8)] {
        let mut style = record(58 + name.len() as u32 * 2, 12, 26);
        style.extend_from_slice(&[0xff, 0xfe, 0xff, name.len() as u8]);
        style.extend(name.encode_utf16().flat_map(u16::to_le_bytes));
        let mesh = read(&[style, circle.clone()]);
        assert_eq!(mesh.line_styles, [expected], "{name}");
        assert_eq!(&mesh.positions[..3], &[0., -1.5, 0.]);
        assert!(mesh.positions[3] < 0.);
        assert_eq!(mesh.positions.last_chunk::<3>(), mesh.positions.first_chunk::<3>());
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  俯视 XZ 平面时，中心线整圆从正 Z 起划并沿负 X 前进，不能从正 X 起划。
#[test]
fn xz_chain_starts_at_bottom() {
    let seam = [0.004_f64, 0., -0.003];
    let data: Vec<u8> = [seam, seam, [0.; 3], [0., 1., 0.]]
        .into_iter()
        .flatten()
        .flat_map(f64::to_le_bytes)
        .collect();
    let mut points = Vec::new();
    arc(&data, true, &mut points).unwrap();
    assert_eq!(points[0].x, 0.);
    assert!((points[0].z - 0.005).abs() < 1e-10);
    assert!(points[1].x < 0.);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  绕 X 轴倾斜的整圆仍从局部下方起划，两个法向的首段都沿负 X 方向。
#[test]
fn tilted_chain_keeps_local_origin() {
    let d = std::f64::consts::FRAC_1_SQRT_2;
    let seam = [0.01_f64, 0., 0.];
    for (y, z) in [(-d, -d), (d, d), (d, -d), (-d, d)] {
        let data: Vec<u8> = [seam, seam, [0.; 3], [0., y, z]]
            .into_iter()
            .flatten()
            .flat_map(f64::to_le_bytes)
            .collect();
        let mut points = Vec::new();
        arc(&data, true, &mut points).unwrap();
        assert!(points[0].x.abs() < 1e-10);
        assert!((points[0].y + 0.01 * z).abs() < 1e-10);
        assert!((points[0].z - 0.01 * y).abs() < 1e-10);
        assert!(points[1].x < 0.);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  紧凑视图省略旋转，名称应沿正 X 排列，并保留按保存比例换算的字宽。
#[test]
fn compact_view_keeps_plane_name() {
    let mut font = record(126, 10, 40);
    font[8..16].copy_from_slice(&0.003f64.to_le_bytes());
    font.extend_from_slice(b"\xff\xfe\xff\x0e");
    font.extend("Century Gothic".encode_utf16().flat_map(u16::to_le_bytes));
    font.extend([0; 16]);
    // 名称在不同版本中有无额外的单精度比例字段。
    for (size, extra) in [(124, 0), (140, 4), (84, 0)] {
        let mut name = record(size, 18, 48);
        name.extend_from_slice(b"\xff\xfe\xff\x01X\0\x01\0\x01\0\0\0");
        name.extend(0.002f32.to_le_bytes());
        if extra != 0 {
            name.extend((-1f32).to_le_bytes());
        }
        let mut face = font.clone();
        if size == 84 {
            face[0] = 102;
        }
        let mesh = read(&[face, name.clone()]);
        if size == 140 {
            // 多行注释以文档坐标给出行距和物理字高，保存缩放不能放大字框。
            let mut note = record(40, 29, 40);
            note[12] = 2;
            note[16] = 1;
            note[24] = 1;
            let mut screen = record(48, 29, 52);
            screen[12] = 2;
            screen[16] = 1;
            screen[24] = 1;
            screen[28..32].copy_from_slice(&(-555i32).to_le_bytes());
            screen[48..].copy_from_slice(&[255, 254, 255, 0]);
            let text = read(&[screen.clone(), font.clone(), name.clone()]);
            assert_eq!(text.labels[0].view_axes.len(), 6);
            screen[8] = 233;
            screen[28..32].copy_from_slice(&123i32.to_le_bytes());
            let mut saved = Vec::new();
            for title in ["C1", "name=C1", "templatewidth=1"] {
                saved.extend([255, 254, 255, title.len() as u8]);
                saved.extend(title.encode_utf16().flat_map(u16::to_le_bytes));
                if title == "C1" {
                    saved.extend([233u32, 0, 0, 0].into_iter().flat_map(u32::to_le_bytes));
                } else if title == "name=C1" {
                    saved.extend([0; 68]);
                }
            }
            let records = [screen, font.clone(), name.clone()];
            assert!(read_saved(&records, false, &saved).labels.is_empty());
            saved[12] = 1;
            let label = &read_saved(&records, false, &saved).labels[0];
            assert_eq!(label.view_normal, [0., 0., 1.]);
            assert_eq!(label.frame[3], 4.);
            let text = read(&[note, font.clone(), name.clone(), record(56, 30, 36)]);
            assert_eq!(&text.labels[0].frame[3..], &[2., 0., 0., 0., 3., 0.]);
            // 明细表的单元格和文字都使用文档坐标，表后的基准面名称仍按视图比例换算。
            let table = read(&[
                record(28, 25, 12), record(80, 4, 57), font.clone(), name.clone(),
                record(28, 26, 12), name.clone(),
            ]);
            assert!(table.labels[0].table);
            assert_eq!(&table.labels[0].frame[3..], &[2., 0., 0., 0., 3., 0.]);
            assert_eq!(table.labels[0].baseline, 0.22);
            assert!(!table.labels[1].table);
            assert_eq!(&table.labels[1].frame[3..], &[4., 0., 0., 0., 6., 0.]);

            // 隐藏的明细表仍保留全部文字和网格，不能画出表格或丢掉前后的独立图元。
            let mut header = record(94, 23, 20);
            header[8] = 1;
            header[16] = 1;
            header.extend([255, 254, 255, 18]);
            header.extend("Bill of Materials1".encode_utf16().flat_map(u16::to_le_bytes));
            let hidden = read_document(&[
                record(80, 4, 57), header, record(28, 25, 12), record(80, 4, 57),
                font.clone(), name.clone(), record(28, 26, 12), name.clone(),
            ], true);
            assert_eq!(hidden.line_ends, [2]);
            assert_eq!(hidden.labels.len(), 1);
            assert!(!hidden.labels[0].table);
        }
        assert_eq!(mesh.labels.len(), 1);
        assert_eq!(mesh.labels[0].text, "X");
        assert_eq!(mesh.labels[0].color, u32::MAX);
        // 旧版基准轴使用短组头和编号 29，轴线及名称与新版相同。
        for (size, id) in [(56, 29), (60, 33), (60, 34)] {
            let mut group = record(size, 9, size as usize - 18);
            group[8..16].fill(255);
            group[20] = 2;
            group[30] = id;
            let axis = read(&[group, font.clone(), name.clone(), record(80, 4, 57)]);
            assert_eq!(axis.line_colors, [0]);
            assert_eq!(axis.labels[0].color, 0);
        }
        // 老版的字宽已在文档坐标中；新版基准面名称按纸面大小换算。
        let expected = if size == 84 { [2., 0., 0., 0., 3., 0.] } else { [4., 0., 0., 0., 6., 0.] };
        assert_eq!(&mesh.labels[0].frame[3..], &expected);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  装配组件的参考名称按文档尺寸保存，单独打开零件时仍按纸面字号显示。
#[test]
fn assembly_reference_label_scale() {
    let mut font = record(126, 10, 40);
    font[8..16].copy_from_slice(&(-1f64).to_le_bytes());
    font[16] = 12;
    font.extend_from_slice(b"\xff\xfe\xff\x0e");
    font.extend("Century Gothic".encode_utf16().flat_map(u16::to_le_bytes));
    font.extend([0; 16]);
    // 旧版点数字体的基准名称在字宽表后直接结束，仍按视口字号选择字符步进。
    let mut short = record(124, 18, 48);
    short.extend_from_slice(b"\xff\xfe\xff\x01P\0\x01\0\x01\0\0\0");
    let mut explicit = short.clone();
    explicit.extend(0.002f32.to_le_bytes());
    let fixed = read(&[font.clone(), explicit]);
    assert!(!fixed.labels[0].natural_width);
    assert_eq!(fixed.labels[0].frame[3], 4.);
    short.extend((426. * 0.0254f32 / 4320.).to_le_bytes());
    let mut old_axis = record(60, 9, 42);
    old_axis[8..16].fill(255);
    old_axis[20] = 2;
    old_axis[30] = 33;
    let axis = read(&[old_axis, font.clone(), short.clone()]);
    assert!(axis.labels[0].axis_name && !axis.labels[0].plane_name);
    let mesh = read(&[font.clone(), short]);
    assert!(mesh.labels[0].plane_name && mesh.labels[0].natural_width);
    assert!((mesh.labels[0].frame[7] - 8.466667).abs() < 0.00001);

    for size in [148, 156] {
        let mut name = record(size, 18, 48);
        name.extend_from_slice(b"\xff\xfe\xff\x01X\0\x01\0\x01\0\0\0");
        name.extend(0.002f32.to_le_bytes());
        name.extend(0u32.to_le_bytes());
        if size == 156 {
            name.extend(1f64.to_le_bytes());
        }
        let commands = [font.clone(), name];
        let part = read(&commands);
        assert_eq!(part.labels[0].frame[3], 4.);
        let assembly = read_document(&commands, true);
        assert_eq!(assembly.labels[0].frame[3], 2.);
        assert!((assembly.labels[0].frame[7] - 4.233333).abs() < 1e-5);
        assert_eq!(assembly.labels[0].baseline, 0.22);
        assert!(part.labels[0].plane_name && assembly.labels[0].plane_name);
        assert!(!part.labels[0].axis_name && !assembly.labels[0].axis_name);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  基准轴的物理字高是大写字高，字宽表已包含完整字框的宽度。
#[test]
fn reference_axis_cap_height() {
    let mut group = record(60, 9, 42);
    group[8..16].fill(255);
    group[20] = 2;
    group[30] = 34;
    let mut font = record(126, 10, 40);
    font[8..16].copy_from_slice(&0.00635f64.to_le_bytes());
    font.extend_from_slice(b"\xff\xfe\xff\x0e");
    font.extend("Century Gothic".encode_utf16().flat_map(u16::to_le_bytes));
    font.extend([0; 16]);
    let mut name = record(156, 18, 48);
    name.extend_from_slice(b"\xff\xfe\xff\x01Z\0\x01\0\x01\0\0\0");
    name.extend(0.004065764f32.to_le_bytes());
    // 独立零件可把宽度表后的标志保存为 0，轴组的物理字高仍表示大写字高。
    for (assembly, flag, scale) in [(true, 1u32, 1.), (false, 0, 2.)] {
        let mut label = name.clone();
        label.extend(flag.to_le_bytes());
        label.extend(1f64.to_le_bytes());
        let mesh = read_document(&[group.clone(), font.clone(), label], assembly);
        let axis = &mesh.labels[0];
        assert!((axis.frame[7] * 0.75 - 6.35 * scale).abs() < 1e-5, "轴字框高度 {}", axis.frame[7]);
        assert!((axis.frame[3] - 4.065764 * scale).abs() < 1e-5);
        assert_eq!(axis.baseline, 0.22 / scale);
        assert!(axis.axis_name);
        assert!(!axis.plane_name);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  旧版尺寸头没有引用数组，不能把下一条字体记录的长度误读为引用数并丢弃整组草图。
#[test]
fn legacy_dimension_keeps_sketch_and_text() {
    // 引线沿 Z 方向延伸，结束记录的固定 Z 向量并非该尺寸的平面法线。
    let mut edge = record(80, 4, 57);
    edge[48..56].copy_from_slice(&0.010f64.to_le_bytes());
    let mut font = record(126, 10, 40);
    font[8..16].copy_from_slice(&0.003f64.to_le_bytes());
    font.extend_from_slice(b"\xff\xfe\xff\x0e");
    font.extend("Century Gothic".encode_utf16().flat_map(u16::to_le_bytes));
    font.extend([0; 16]);
    let mut text = record(134, 18, 82);
    text.extend_from_slice(b"\xff\xfe\xff\x021\x000\x00\x01\x00\x02\x00\x00\x00");
    text.extend([0.002f32; 2].into_iter().flat_map(f32::to_le_bytes));
    let mut end = record(56, 30, 36);
    end[24..32].copy_from_slice(&1f64.to_le_bytes());
    for kind in 200..=202 {
        let mut start = record(32, 29, 16);
        start[8] = kind;
        start[12] = 1;
        let commands = [edge.clone(), start, font.clone(), text.clone(), edge.clone(), end.clone()];
        for assembly in [false, true] {
            let mesh = read_document(&commands, assembly);
            assert_eq!(mesh.line_ends, [2, 4]);
            assert!(mesh.line_normals.is_empty());
            assert_eq!(mesh.labels[0].text, "10");
            if assembly {
                // 装配尺寸已按文档给出 4 mm 的宽度与字框高度，半比例保存不能再放大。
                assert_eq!(&mesh.labels[0].frame[3..], &[4., 0., 0., 0., 4., 0.]);
                assert_eq!(mesh.labels[0].baseline, 0.22);
            }
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  物理字高应换算为字框高度，字符宽度和旋转基向量保持原值。
#[test]
fn dimension_preserves_physical_cap_height() {
    let mut font = record(126, 10, 40);
    font[8..16].copy_from_slice(&0.003f64.to_le_bytes());
    font.extend_from_slice(b"\xff\xfe\xff\x0e");
    font.extend("Century Gothic".encode_utf16().flat_map(u16::to_le_bytes));
    font.extend([0; 16]);
    // 毫米制尺寸的 3 mm 是字形高度，渲染字框还要为字体留出降部。
    let mut number = record(156, 18, 82);
    number[32] = 1;
    number.extend_from_slice(b"\xff\xfe\xff\x016\0\x01\0\x01\0\0\0");
    number.extend(0.002f32.to_le_bytes());
    number.extend([0; 12]);
    let mesh = read(&[font.clone(), number]);
    assert_eq!(&mesh.labels[0].frame[3..], &[4., 0., 0., 0., 8., 0.]);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  旧版分组、灰色线型和参考点后的直线与实心箭头必须同时保留。
#[test]
fn legacy_group_keeps_line_and_arrow() {
    let mut style = record(54, 12, 24);
    style[8..12].copy_from_slice(&0x808080u32.to_le_bytes());
    style.extend_from_slice(b"\xff\xfe\xff\x0a");
    style.extend("CONTINUOUS".encode_utf16().flat_map(u16::to_le_bytes));
    let mut line = record(64, 4, 57);
    line[32..40].copy_from_slice(&0.01f64.to_le_bytes());
    let mut arrow = record(92, 6, 88);
    arrow[8] = 1;
    arrow[12] = 3;
    arrow[40..48].copy_from_slice(&0.001f64.to_le_bytes());
    arrow[72..80].copy_from_slice(&0.002f64.to_le_bytes());
    let mesh = read(&[record(36, 9, 36), style, record(40, 1, 40), line, arrow]);
    assert_eq!(mesh.line_ends, [2, 5]);
    assert_eq!(mesh.line_styles, [0, 2]);
    assert_eq!(mesh.line_colors, [0x808080; 2]);
    assert_eq!(mesh.positions[3], 10.);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  抛物线只绘制两端点之间的弧段，焦点不参与连线，后续基准线仍能读取。
#[test]
fn parabola_keeps_following_geometry() {
    let mut curve = record(168, 13, 8);
    curve.extend([
        0.001f64, 0., 0., 0., 0., 0.,
        0.004, 0.004, 0., 0.004, -0.004, 0., 0., 0., 1.,
    ].into_iter().flat_map(f64::to_le_bytes));
    curve.extend(0u32.to_le_bytes());
    curve.extend([1f64, 0.5].into_iter().flat_map(f64::to_le_bytes));
    let mut line = record(80, 4, 8);
    line.extend([0f64, 0., 0., 0., 0., 0.006].into_iter().flat_map(f64::to_le_bytes));
    line.push(0);
    let mesh = read(&[curve, line]);
    assert_eq!(mesh.line_ends.len(), 2);
    let end = mesh.line_ends[0] as usize * 3;
    let pts = &mesh.positions[..end];
    assert_eq!(&pts[..3], &[4., 4., 0.]);
    assert_eq!(&pts[end - 3..], &[4., -4., 0.]);
    assert!(pts.chunks_exact(3).any(|p| p[0].abs() < 1e-5 && p[1].abs() < 1e-5));
    assert!(pts.chunks_exact(3).all(|p| (4. * p[0] - p[1] * p[1]).abs() < 1e-5));
    assert_eq!(&mesh.positions[end + 3..], &[0., 0., 6.]);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  非圆形椭圆的两个半径不可互换，旋转后首尾仍应在保存的起点闭合。
#[test]
fn ellipse_respects_axes_and_start() {
    let mut curve = record(160, 3, 8);
    curve.extend([
        0.002f64, 0., 0., 0.002, 0., 0., 0., 0., 0.,
        0., 1., 0., 1., 0., 0., 0.005, 0.002,
    ].into_iter().flat_map(f64::to_le_bytes));
    let mesh = read(&[curve]);
    assert_eq!(mesh.line_ends.len(), 1);
    let pts = &mesh.positions;
    assert!((pts[0] - 2.).abs() < 1e-5 && pts[1].abs() < 1e-5);
    assert_eq!(&pts[..3], &pts[pts.len() - 3..]);
    assert_eq!(pts.chunks_exact(3).map(|p| p[1]).fold(0., f32::max), 5.);
    assert_eq!(pts.chunks_exact(3).map(|p| p[0]).fold(0., f32::max), 2.);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  验证装配尺寸结束后基准面继承的线色与下一条显式线色相互独立。
#[test]
fn assembly_plane_color_after_dimension() {
    let mut refs = record(48, 29, 56);
    refs[8] = 202;
    refs[12] = 1;
    refs[16] = 1;
    refs[24] = 2;
    refs[44] = 3;
    refs[52..].copy_from_slice(b"\xff\xfe\xff\0");
    let mut frame = record(60, 9, 42);
    frame[8] = 15;
    frame[12] = 15;
    let mut line = record(80, 4, 57);
    line[32..40].copy_from_slice(&0.01f64.to_le_bytes());
    let mut style = record(78, 12, 26);
    style[8..12].copy_from_slice(&0x008080u32.to_le_bytes());
    style.extend_from_slice(b"\xff\xfe\xff\x0a");
    style.extend("CONTINUOUS".encode_utf16().flat_map(u16::to_le_bytes));
    let mut point_style = style.clone();
    point_style[10] = 128;
    let mut points = frame.clone();
    points[8] = 5;
    points[12] = 5;
    let mut end = record(56, 30, 36);
    end[24..32].copy_from_slice(&1f64.to_le_bytes());
    // 组间的辅助点有自己的颜色，不能改变后续基准面沿用的尺寸线颜色。
    let mesh = read_document(&[
        frame.clone(), line.clone(), refs, style, line.clone(), end, frame.clone(), line.clone(),
        points, point_style.clone(), record(56, 1, 40), frame, line.clone(), point_style, line,
    ], true);
    assert_eq!(mesh.line_colors, [0xc0c0c0, 0x008080, 0x008080, 0x008080, 0x808080]);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  确认带直径符号的尺寸子曲线使用尺寸的平面法线。
#[test]
fn diameter_child_curves_keep_dimension_normal() {
    let mut refs = record(48, 29, 56);
    refs[8] = 202;
    refs[12] = 1;
    refs[16] = 1;
    refs[24] = 2;
    refs[44] = 3;
    refs[52..].copy_from_slice(b"\xff\xfe\xff\0");
    let mut diameter = record(370, 19, 86);
    diameter.extend_from_slice(b"\xff\xfe\xff\x03M\0O\0D\0\xff\xfe\xff\x04D\0I\0A\0M\0\x02\0\0\0");
    let mut circle = record(128, 101, 108);
    circle[8..16].copy_from_slice(&0.002f64.to_le_bytes());
    circle[32..40].copy_from_slice(&0.002f64.to_le_bytes());
    circle[96..104].copy_from_slice(&1f64.to_le_bytes());
    diameter.extend(circle);
    let mut line = record(80, 4, 57);
    line[40..48].copy_from_slice(&0.005f64.to_le_bytes());
    diameter.extend(&line);
    let mut end = record(56, 30, 36);
    end[24..32].copy_from_slice(&1f64.to_le_bytes());
    // 两个引用各有一组编号，第一组的字符串长度决定第二组编号的位置。
    let mut pair = record(242, 29, 52);
    pair[8] = 200;
    pair[12] = 1;
    pair[16] = 2;
    pair[24] = 2;
    pair[36] = 2;
    pair[44] = 3;
    pair[48] = 1;
    pair.extend_from_slice(b"\xff\xfe\xff\0\xff\xfe\xff\0\xff\xfe\xff\x01X\0\xff\xfe\xff\0");
    pair.extend(0u32.to_le_bytes());
    pair.extend(2u32.to_le_bytes());
    pair.resize(318, 0);
    // 第一组没有编号时，连续两个空串分别位于 44 和 48，不能把第二个当成旧版起点。
    let mut unnumbered = pair.clone();
    unnumbered[24] = 0;
    unnumbered.drain(28..36);
    let mut single = refs.clone();
    single[0] = 66;
    single[36] = 2;
    single.resize(90, 0);
    let mut short = record(40, 29, 40);
    short[12] = 2;
    short[16] = 1;
    short[24] = 1;
    for reference in [refs, pair, unnumbered, short, single] {
        let mesh = read(&[reference, diameter.clone(), line.clone(), end.clone()]);
        assert_eq!(mesh.line_ends, [121, 123, 125]);
        assert_eq!(mesh.positions[0], 2.);
        assert_eq!(mesh.positions[122 * 3 + 1], 5.);
        assert_eq!(mesh.line_normals, [0., 0., 1.].repeat(3));
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  带缓存圆和斜线的直径符号按前一段文字的字体排版，符号角度仅旋转留边。
#[test]
fn diameter_with_cached_curves_uses_text_orientation() {
    let mut symbol = record(370, 19, 158);
    symbol[32] = 1;
    symbol[36] = 1;
    let plane = [-1f64, 0., 0., 0., 0., 1., 0., 1., 0.];
    symbol[37..109].copy_from_slice(&plane.into_iter().flat_map(f64::to_le_bytes).collect::<Vec<_>>());
    symbol[142..150].copy_from_slice(&std::f64::consts::FRAC_PI_2.to_le_bytes());
    symbol[150..158].copy_from_slice(&0.01f64.to_le_bytes());
    symbol.extend_from_slice(b"\xff\xfe\xff\x03M\0O\0D\0\xff\xfe\xff\x04D\0I\0A\0M\0\x02\0\0\0");
    // 缓存曲线随外框转过 90°，圆心在 (5, 0, 5) 毫米处。
    let mut circle = record(128, 101, 108);
    for (at, coords) in [
        (8, [0.005f64, 0., 0.0078]), (32, [0.005, 0., 0.0078]),
        (56, [0.005, 0., 0.005]), (80, [0., 1., 0.]),
    ] {
        circle[at..at + 24].copy_from_slice(&coords.into_iter().flat_map(f64::to_le_bytes).collect::<Vec<_>>());
    }
    symbol.extend(circle);
    let mut line = record(80, 4, 57);
    let endpoints = [0.001f64, 0., 0.0034, 0.009, 0., 0.0066];
    line[8..56].copy_from_slice(&endpoints.into_iter().flat_map(f64::to_le_bytes).collect::<Vec<_>>());
    symbol.extend(line);

    let mut font = record(110, 10, 40);
    font[8..16].copy_from_slice(&0.0035f64.to_le_bytes());
    font[20..28].copy_from_slice(&std::f64::consts::FRAC_PI_2.to_le_bytes());
    font.extend_from_slice(b"\xff\xfe\xff\x06S\0y\0m\0b\0o\0l\0");
    font.extend([0; 16]);
    let mut space = record(156, 18, 82);
    space.extend_from_slice(b"\xff\xfe\xff\x01 \0\x01\0\x01\0\0\0");
    space.extend(0.001f32.to_le_bytes());
    space.extend([0; 12]);

    for assembly in [false, true] {
        // 只有字体设置、没有前置文字时，留边仍旋转，字形沿显式平面。圆心应为 (-3, 0, 5)。
        let mesh = read_document(&[font.clone(), symbol.clone()], assembly);
        assert_eq!(mesh.line_ends, [121, 123]);
        assert_eq!(&mesh.positions[121 * 3..], &[-1.4, 0., 1., -4.6, 0., 9.]);
        assert_eq!(&mesh.positions[..3], &[-5.8, 0., 5.]);
        // 空格也是文字。改变缓存端点后，斜线仍按空格的字体角度定位。
        let mut symbol = symbol.clone();
        let line = symbol.len() - 57;
        symbol[line + 8..line + 16].copy_from_slice(&0.002f64.to_le_bytes());
        let mesh = read_document(&[font.clone(), space.clone(), symbol], assembly);
        assert_eq!(&mesh.positions[121 * 3..], &[1., 0., 3.4, 9., 0., 6.6]);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  角焊缝标记在引线上方保留闭合的直角三角形，不能将其他焊缝类型画成角焊缝。
#[test]
fn fillet_weld_symbol() {
    let mut weld = record(164, 19, 86);
    weld[8..16].copy_from_slice(&0.02f64.to_le_bytes());
    weld[78..86].copy_from_slice(&0.01f64.to_le_bytes());
    weld.extend_from_slice(b"\xff\xfe\xff\x04W\0E\0L\0D\0\xff\xfe\xff\x04F\0I\0L\0L\0\0\0\0\0");
    let mut other = weld.clone();
    other[102] = b'X';
    let mesh = read_document(&[weld, other], true);
    assert_eq!(mesh.line_ends, [4]);
    assert_eq!(mesh.positions, [21.8, 1., 0., 21.8, 8.2, 0., 28.2, 1., 0., 21.8, 1., 0.]);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  直径符号优先使用显式平面，否则沿用紧邻文字的字体方向，Symbol 字体中的求和符号按希腊字母显示。
#[test]
fn dimension_symbols_keep_orientation() {
    let mut diameter = record(146, 19, 86);
    diameter[70..78].copy_from_slice(&std::f64::consts::FRAC_PI_2.to_le_bytes());
    diameter[78..86].copy_from_slice(&0.008f64.to_le_bytes());
    diameter.extend_from_slice(b"\xff\xfe\xff\x03M\0O\0D\0\xff\xfe\xff\x04D\0I\0A\0M\0");
    // 无平面矩阵时文字转过 90°，符号的斜线仍保持原斜率。
    let flat = read_document(&[diameter.clone()], true);
    assert_eq!(flat.line_ends, [121, 123]);
    assert_eq!(&flat.positions[..3], &[4.64, 4., 0.]);
    assert_eq!(&flat.positions[121 * 3..], &[1.12, 0.8, 0., 3.68, 7.2, 0.]);

    // 无平面矩阵时，前一段空格采用的字体方向决定圆心和斜线。符号自身的角度只控制留边。
    let mut rotated = record(110, 10, 40);
    rotated[8..16].copy_from_slice(&0.0035f64.to_le_bytes());
    rotated[20..28].copy_from_slice(&std::f64::consts::FRAC_PI_2.to_le_bytes());
    rotated.extend_from_slice(b"\xff\xfe\xff\x06S\0y\0m\0b\0o\0l\0");
    rotated.extend([0; 16]);
    let mut space = record(156, 18, 82);
    space.extend_from_slice(b"\xff\xfe\xff\x01 \0\x01\0\x01\0\0\0");
    space.extend(0.001f32.to_le_bytes());
    space.extend([0; 12]);
    let mut upright = diameter.clone();
    upright[70..78].fill(0);
    let tilted = read(&[rotated, space, upright]);
    assert!(tilted.labels.is_empty());
    assert_eq!(tilted.line_ends, [121, 123]);
    assert_eq!(&tilted.positions[..3], &[-2.4, 6.24, 0.]);
    assert_eq!(&tilted.positions[121 * 3..], &[0.8, 2.72, 0., -5.6, 5.28, 0.]);

    diameter[36] = 1;
    let plane = [1f64, 0., 0., 0., 1., 0., 0., 0., 1.];
    diameter.splice(37..37, plane.into_iter().flat_map(f64::to_le_bytes));
    let mut font = record(110, 10, 40);
    font[8..16].copy_from_slice(&(-1f64).to_le_bytes());
    font[16] = 14;
    font.extend_from_slice(b"\xff\xfe\xff\x06S\0y\0m\0b\0o\0l\0");
    font.extend([0; 16]);
    // 独立的字体命令后直接跟直径符号。即使显式给出平面，转角也只改变留边。
    let explicit = read(&[font.clone(), diameter.clone()]);
    assert_eq!(&explicit.positions[..3], &[4.64, 4., 0.]);
    assert_eq!(&explicit.positions[121 * 3..], &[1.12, 0.8, 0., 3.68, 7.2, 0.]);
    let mut sum = record(156, 18, 82);
    sum.extend_from_slice(b"\xff\xfe\xff\x01S\0\x01\0\x01\0\0\0");
    sum.extend(15f32.to_le_bytes());
    sum.extend([0; 12]);
    // 同一标注的字体与字符之间有一条沿用样式的记录，普通分组则必须清除旧字体。
    let mut inherited = record(60, 9, 42);
    inherited[8..16].copy_from_slice(&(-2i32).to_le_bytes().repeat(2));
    let group = record(60, 9, 42);
    let mut short = sum[..98].to_vec();
    short[0] = 140;
    short.extend((-1f32).to_le_bytes());
    let mesh = read_document(&[short.clone(), font.clone(), short], true);
    assert_eq!(mesh.labels.len(), 1);
    assert!((mesh.labels[0].frame[3] - 9.878).abs() < 0.001);
    let mesh = read_document(&[diameter, font, inherited, sum.clone(), group, sum], true);
    assert_eq!(mesh.labels.len(), 1);
    assert_eq!(mesh.labels[0].text, "Σ");
    // 半比例视图下 14 磅的字框约 9.88 毫米，原始整数 15 不能按米换算。
    assert!((mesh.labels[0].frame[3] - 9.878).abs() < 0.001);
    assert_eq!(mesh.line_ends, [121, 123]);
    assert_eq!(&mesh.positions[..3], &[-4., 6.24, 0.]);
    assert_eq!(&mesh.positions[121 * 3..], &[-0.8, 2.72, 0., -7.2, 5.28, 0.]);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  装配中引用组件的引线侧向投影仍可见，同一状态的本地隐藏尺寸仍应排除。
#[test]
fn component_dimension_keeps_leader() {
    for (assembly, component) in [(true, true), (true, false), (false, false)] {
        let mut header = record(0, 29, 44);
        header[8] = 200;
        header[12] = 1;
        header[16] = 1;
        header[36] = 2;
        let target = if component { "<objID=11><component Name=plate.SLDPRT>" } else { "<objID=11>" };
        for text in ["", ";<1.000000>", "", target] {
            header.extend([255, 254, 255, text.len() as u8]);
            header.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
        }
        let size = header.len() as u32 - 16;
        header[..4].copy_from_slice(&size.to_le_bytes());
        let mut line = record(80, 4, 57);
        line[32..40].copy_from_slice(&0.042f64.to_le_bytes());
        let mut end = record(56, 30, 36);
        end[24..32].copy_from_slice(&1f64.to_le_bytes());
        let mesh = read_document(&[header, line, end], assembly);
        if component {
            assert_eq!(mesh.positions, [0., 0., 0., 42., 0., 0.]);
            assert!(mesh.line_normals.is_empty());
        } else {
            assert!(mesh.positions.is_empty());
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  无编号的双引用各自只保存两个空字符串，下一条尺寸线及其方向不得被引用头吞掉。
#[test]
fn compact_double_reference_keeps_dimension() {
    let mut header = record(48, 29, 20);
    header[8] = 202;
    header[12] = 1;
    header[16] = 2;
    for _ in 0..2 {
        header.extend([0u32, 0, 0, 0, 3, 1].into_iter().flat_map(u32::to_le_bytes));
        header.extend([255, 254, 255, 0].repeat(2));
    }
    let mut line = record(80, 4, 57);
    line[40..48].copy_from_slice(&0.04f64.to_le_bytes());
    let mut end = record(56, 30, 36);
    end[8..16].copy_from_slice(&1f64.to_le_bytes());
    let mesh = read(&[header, line, end]);
    assert_eq!(mesh.positions, [0., 0., 0., 0., 40., 0.]);
    assert_eq!(mesh.line_normals, [1., 0., 0.]);
}

#[test]
fn annotation_variants_preserve_following_geometry() {
    let mut line = record(80, 4, 57);
    line[32..40].copy_from_slice(&0.01f64.to_le_bytes());
    let mut note = record(40, 29, 8);
    note.extend([199u32, 2, 1, 1, 2, 20684, 0, 2].into_iter().flat_map(u32::to_le_bytes));
    note.extend([0; 48]);
    note.extend([1, 0, 0, 0, 255, 254, 255, 0]);
    let mut dimension = record(40, 29, 36);
    dimension[8] = 199;
    dimension[12] = 1;
    dimension[16] = 1;
    let mut end = record(56, 30, 36);
    end[16..24].copy_from_slice(&1f64.to_le_bytes());
    let projection = read(&[dimension.clone(), line.clone(), end]);
    let mut top = record(56, 30, 36);
    top[24..32].copy_from_slice(&1f64.to_le_bytes());
    let leader = read(&[note.clone(), line.clone(), top]);
    assert_eq!(leader.line_ends, [2]);
    assert!(leader.line_normals.is_empty());
    assert_eq!(projection.line_ends, [2]);
    assert!(projection.line_normals.is_empty());
    let mut state = dimension.clone();
    state[8] = 203;
    state.extend([1, 0, 0, 0, 0, 0, 0, 0]);
    let mut pair = record(48, 29, 20);
    pair[12] = 2;
    pair[16] = 2;
    for _ in 0..2 {
        pair.extend([0u32, 1, 703966, 0, 0, 3, 0].into_iter().flat_map(u32::to_le_bytes));
        pair.extend([255, 254, 255, 0]);
    }
    let mut datum = record(156, 18, 48);
    datum.extend([255, 254, 255, 1, b'A', 0]);
    datum.extend([0; 6]);
    datum.extend(1f64.to_le_bytes());
    for header in [note, dimension, state, pair, datum] {
        let mesh = read(&[header.clone(), line.clone()]);
        assert_eq!(mesh.positions, [0., 0., 0., 10., 0., 0.], "{header:?}");
        assert!(read(&[line.clone(), header[..16].to_vec()]).positions.is_empty());
    }
}

#[test]
fn dimension_baseline_uses_local_scale_without_resizing_text() {
    let mut font = record(126, 10, 40);
    font[8..16].copy_from_slice(&0.003f64.to_le_bytes());
    font.extend_from_slice(b"\xff\xfe\xff\x0e");
    font.extend("Century Gothic".encode_utf16().flat_map(u16::to_le_bytes));
    font.extend([0; 16]);
    for scale in [1., 2., 4f64] {
        let mut text = record(156, 18, 82);
        text.extend_from_slice(b"\xff\xfe\xff\x01A\0\x01\0\x01\0\0\0");
        text.extend(0.003f32.to_le_bytes());
        text.extend(1u32.to_le_bytes());
        text.extend(scale.to_le_bytes());
        let mesh = read(&[font.clone(), text]);
        let label = &mesh.labels[0];
        assert_eq!(label.frame[7], 8.);
        assert!((label.baseline * label.frame[7] - 0.88 * scale as f32).abs() < 1e-5);
    }
}

#[test]
fn tolerance_symbols_use_their_own_span_and_filled_heads() {
    let symbol = |name: &str, angle: f64| {
        let mut data = record(140 + name.len() as u32 * 2, 19, 86);
        data[70..78].copy_from_slice(&angle.to_le_bytes());
        data[78..86].copy_from_slice(&0.01f64.to_le_bytes());
        for text in ["GTOL", name] {
            data.extend([255, 254, 255, text.len() as u8]);
            data.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
        }
        read(&[data])
    };
    let between = symbol("BETW", 0.);
    assert_eq!(between.line_styles, [0, 2, 2]);
    assert_eq!(between.line_ends, [2, 5, 8]);
    assert_eq!(&between.positions[6..9], &[1., 5., 0.]);
    assert_eq!(&between.positions[15..18], &[25., 5., 0.]);
    let profile = symbol("SPROF", 0.);
    assert_eq!(&profile.positions[..3], &[17., 1., 0.]);
    assert_eq!(&profile.positions[90..93], &[9., 9., 0.]);
    assert_eq!(&profile.positions[180..183], &[1., 1., 0.]);
    let position = symbol("POSI", std::f64::consts::FRAC_PI_2);
    assert_eq!(&position.positions[..3], &[-5., 11., 0.]);
    assert_eq!(&position.positions[363..369], &[-5., 1., 0., -5., 13., 0.]);
    let runout = symbol("SRUN", 0.);
    assert_eq!(runout.line_styles, [0, 2]);
    assert_eq!(&runout.positions[6..9], &[13., 11., 0.]);
}

#[test]
fn annotation_symbols_and_extended_diameter() {
    for (size, group, name) in [(142, "MOD", "PM"), (148, "GTOL", "POSI"), (154, "MOD", "DIAM")] {
        let mut symbol = record(size, 19, 86);
        symbol[78..86].copy_from_slice(&0.01f64.to_le_bytes());
        for text in [group, name] {
            symbol.extend([255, 254, 255, text.len() as u8]);
            symbol.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
        }
        let mesh = read(&[symbol]);
        assert!(mesh.line_ends.len() >= 2, "{name}");
        if name == "DIAM" {
            assert_eq!(mesh.line_ends, [121, 123]);
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  旧版具名组使用多种内存长度，同一整圆在零件和装配中都应保留半径和点划线。
#[test]
fn named_legacy_circle_and_chain() {
    for (group, bytes, size) in [(36, 36, 112), (48, 38, 120)] {
        let mut style = record(56, 12, 26);
        style.extend_from_slice(b"\xff\xfe\xff\x05C\0H\0A\0I\0N\0");
        let mut circle = record(size, 2, 8);
        for p in [[0.002, 0., 0.], [0.002, 0., 0.], [0., 0., 0.], [0., 0., 1.]] {
            circle.extend(p.into_iter().flat_map(f64::to_le_bytes));
        }
        circle.extend([0; 4]);
        let mesh = read_document(&[record(group, 9, bytes), style, circle], size == 120);
        assert_eq!(mesh.line_styles, [1]);
        assert_eq!(&mesh.positions[..3], &[0., -2., 0.]);
        assert_eq!(mesh.positions.last_chunk::<3>(), mesh.positions.first_chunk::<3>());
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  旧版具名组的实心箭头、基准面框和无尾部状态的平面名应完整显示。
#[test]
fn legacy_named_plane_with_arrow() {
    let mut arrow = record(104, 6, 88);
    arrow[8] = 1;
    arrow[12] = 3;
    arrow[40..48].copy_from_slice(&0.001f64.to_le_bytes());
    arrow[72..80].copy_from_slice(&0.002f64.to_le_bytes());
    let mut border = record(148, 6, 16);
    border[12] = 5;
    for (x, y) in [(0., 0.), (0.01, 0.), (0.01, 0.02), (0., 0.02), (0., 0.)] {
        border.extend([x, y, 0.].into_iter().flat_map(f64::to_le_bytes));
    }
    let mut font = record(110, 10, 40);
    font[8..16].copy_from_slice(&(-1f64).to_le_bytes());
    font[16] = 12;
    font.extend_from_slice(b"\xff\xfe\xff\x0e");
    font.extend("Century Gothic".encode_utf16().flat_map(u16::to_le_bytes));
    font.extend([0; 16]);
    let mut text = record(208, 18, 48);
    text.extend_from_slice(b"\xff\xfe\xff\x0b");
    text.extend("Right Plane".encode_utf16().flat_map(u16::to_le_bytes));
    text.extend([1, 0, 11, 0, 0, 0]);
    text.extend(0.002f32.to_le_bytes().repeat(11));
    let mesh = read(&[record(48, 9, 38), arrow, border, font, text]);
    assert_eq!(mesh.line_styles, [2, 0]);
    assert_eq!(mesh.line_ends, [3, 8]);
    assert_eq!(mesh.labels[0].text, "Right Plane");
}

//////////////////////////////////////////////////////////////////////////
//Desc:  隐藏的本地化明细表仅隐藏表内线条，前后独立线条仍然可见。
#[test]
fn localized_hidden_table_preserves_sketch() {
    let mut table = record(138, 23, 20);
    table[8] = 1;
    table[16] = 1;
    table.extend_from_slice(b"\xff\xfe\xff\x14");
    table.extend("Lista de materiales1".encode_utf16().flat_map(u16::to_le_bytes));
    table.extend([199u32, 0].into_iter().flat_map(u32::to_le_bytes));
    table.extend_from_slice(b"\xff\xfe\xff\x0b");
    table.extend(";<1.000000>".encode_utf16().flat_map(u16::to_le_bytes));
    let mut line = record(80, 4, 57);
    line[32..40].copy_from_slice(&0.01f64.to_le_bytes());
    let mut grid = line.clone();
    grid[40..48].copy_from_slice(&0.25f64.to_le_bytes());
    let mesh = read_document(&[line.clone(), table, record(28, 25, 12), grid, record(28, 26, 12), line], true);
    assert_eq!(mesh.line_ends, [2, 4]);
    assert_eq!(mesh.positions, [0., 0., 0., 10., 0., 0.].repeat(2));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  短组头的旧文档仍要保留原点轴、实心箭头和后续的基准面轮廓。
#[test]
fn compact_origin_group() {
    let mut data = [1f64, 0., 0., 0., 1., 0., 0., 0., 1.].into_iter().flat_map(f64::to_le_bytes).collect::<Vec<_>>();
    data.resize(139, 0);
    data.extend([1, 0, 0, 0, 3, 0, 0, 0, 0, 0, 6, 0]);
    let mut style = record(32, 9, 32);
    style[8] = 15;
    style[12] = 15;
    data.extend(style);
    let mut line = record(64, 4, 60);
    line[32..40].copy_from_slice(&0.005f64.to_le_bytes());
    data.extend(line);
    let mut arrow = record(92, 6, 88);
    arrow[8] = 1;
    arrow[12] = 3;
    arrow[16..24].copy_from_slice(&0.005f64.to_le_bytes());
    arrow[40..48].copy_from_slice(&0.004f64.to_le_bytes());
    arrow[64..72].copy_from_slice(&0.004f64.to_le_bytes());
    arrow[72..80].copy_from_slice(&0.001f64.to_le_bytes());
    data.extend(arrow);
    let mut plane = record(116, 6, 112);
    plane[12] = 4;
    plane[40..48].copy_from_slice(&0.01f64.to_le_bytes());
    plane[72..80].copy_from_slice(&0.02f64.to_le_bytes());
    data.extend(plane);
    let mut font = record(94, 14, 40);
    font[8..16].copy_from_slice(&(-1f64).to_le_bytes());
    font[16] = 12;
    font.extend_from_slice(b"\xff\xfe\xff\x0e");
    font.extend("Century Gothic".encode_utf16().flat_map(u16::to_le_bytes));
    font.extend(1f64.to_le_bytes());
    data.extend(font);
    let mut name = record(102, 15, 56);
    name.extend_from_slice(b"\xff\xfe\xff\x06P\0l\0a\0n\0e\0\x31\0");
    name.extend([0; 20]);
    data.extend(name);
    data.extend_from_slice(b"\x01\0\0\0\x01\0\0\0\x02\0\xff\xff\x01\0\x10\0moAmbientLight_c");
    let mut mesh = PartMesh::default();
    append(&data, &mut mesh, false, Vec::new());
    assert_eq!(mesh.line_styles, [0, 2, 0]);
    assert_eq!(&mesh.positions[3..6], &[5., 0., 0.]);
    assert_eq!(mesh.positions[18], 10.);
    assert_eq!(mesh.line_ends, [2, 5, 10]);
    assert_eq!(mesh.labels[0].text, "Plane1");
    assert!((mesh.labels[0].frame[1] + 4.233).abs() < 0.001);
}
