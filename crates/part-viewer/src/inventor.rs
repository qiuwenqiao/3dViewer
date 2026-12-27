//////////////////////////////////////////////////////////////////////////
//Desc:  生成 Inventor 独立草图的线框，恢复不能直接三角化的参数曲面。
use super::*;
use cadmpeg_codec_inventor::SketchPreview;
use cadmpeg_ir::codec::CodecBackend;
use cadmpeg_ir::design::ops::sketch::PlanarCurve;
use cadmpeg_ir::eval::helix_nurbs::helix_surface_nurbs;
use cadmpeg_ir::geometry::procedural_surfaces::ProceduralSurfaceDefinition;
use cadmpeg_ir::scalar::PositiveLength;
use std::f64::consts::TAU;

//////////////////////////////////////////////////////////////////////////
//Desc:  本地原件与受控输入共用容器解析及草图读取逻辑。
//Params: [IN] bytes 未加密的 IPT 文件
//Result: 零件及独立草图，格式、预算或校验失败时返回解码错误。
pub(super) fn read(bytes: &[u8]) -> Result<(DecodeResult, SketchPreview), DecodeFailure> {
    let arena = DecodeArena::new();
    let policy = DecodePolicy::default();
    let demand = DecodeDemand::at(DecodeDepth::Geometry).with_native(NativeDemand::None);
    let (ctx, root) = DecodeContext::from_root_bytes_at(bytes, &arena, &policy, demand)?;
    let snapshot = cadmpeg_container::compound::CompoundSnapshot::new(&ctx, root)?;
    let (decoded, sketch) = InventorCodec::preview(&ctx, snapshot, root)?;
    let part = DecodeResult::from_decoded_with(
        &ctx, decoded, InventorCodec::FORMAT, &Default::default(), ContentDigest::Omit,
    )?;
    ctx.finish_session()?;
    Ok((part, sketch))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为失败面恢复可求值的支撑曲面，并用共享三维边界反求裁剪参数。
//Params: [IN/OUT] ir 当前预览使用的模型
//        [IN] missing 首轮没有生成三角形的面下标
//Note:  对已成功的面不再生成网格，拟合失败仍按缺面报告。
pub(super) fn restore_surfaces(ir: &mut CadIr, missing: &[usize]) {
    let g = &mut ir.geometry;
    let surfaces: HashSet<_> = missing.iter().map(|&i| &g.faces[i].surface).collect();
    let constructions: HashMap<_, _> = g.procedural_surfaces.iter()
        .map(|s| (&s.id, s.definition())).collect();
    let mut restored = HashSet::new();
    for surface in &mut g.surfaces {
        if !surfaces.contains(&surface.id) {
            continue;
        }
        let SurfaceGeometry::Procedural { construction, cache } = &mut surface.geometry else {
            continue;
        };
        // 无缓存的螺旋面不支持直接反求。按原始路径、截面和导程拟合，给三角化保留弦高余量。
        if cache.is_none()
            && let Some(ProceduralSurfaceDefinition::Helix { construction: helix }) = constructions.get(construction)
            && let Some(tolerance) = PositiveLength::new(Options::default().chord * 0.01)
            && let Ok(nurbs) = helix_surface_nurbs(helix, tolerance)
        {
            *cache = Some(SolvedSurfaceGeometry::Nurbs(nurbs));
        }
        if matches!(cache, Some(SolvedSurfaceGeometry::Nurbs(_))) {
            restored.insert(&surface.id);
        }
    }
    // 原参数曲线可能跨错周期或首尾不合。螺旋圆截面拟合后也由角度改为有理二次曲线参数。
    // 只去掉这些失败面上的二维参数，保留三维边、方向和所有环，不能直接填满曲面参数域。
    let faces: HashSet<_> = missing.iter().map(|&i| &g.faces[i])
        .filter(|face| restored.contains(&face.surface)).map(|face| &face.id).collect();
    let loops: HashSet<_> = g.loops.iter().filter(|l| faces.contains(&l.face)).map(|l| &l.id).collect();
    for edge in &mut g.coedges {
        if loops.contains(&edge.owner_loop) {
            edge.pcurves.clear();
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将圆、圆弧和椭圆按预览弦高及转角采样。
//Params: [IN] center 平面中心，毫米
//        [IN] axes 长轴方向的单位向量
//        [IN] radii 两个半轴长度，毫米
//        [IN] range 逆时针起止参数，弧度
//Result: 包含两个端点的折线，超过单面顶点预算时返回空序列。
fn arc(center: [f64; 2], axes: [f64; 2], radii: [f64; 2], range: [f64; 2]) -> Vec<[f64; 2]> {
    let options = Options::default();
    let radius = radii[0].max(radii[1]);
    let step = options.angle.min(2.0 * (1.0 - options.chord / radius).clamp(-1.0, 1.0).acos());
    let span = if range[1] < range[0] { range[1] - range[0] + TAU } else { range[1] - range[0] };
    let count = (span / step).ceil() as usize;
    if count == 0 || count >= options.max_vertices {
        return Vec::new();
    }
    (0..=count).map(|i| {
        let (sin, cos) = (range[0] + span * i as f64 / count as f64).sin_cos();
        let (u, v) = (radii[0] * cos, radii[1] * sin);
        [center[0] + u * axes[0] - v * axes[1], center[1] + u * axes[1] + v * axes[0]]
    }).collect()
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按草图自身坐标系生成独立折线，不给开放轮廓补面。
//Params: [IN] sketch 已定位的平面曲线及空间线段，单位毫米
//Result: 线框及显示限制，未读到可显示的线时返回明确原因。
pub(super) fn sketch_mesh(sketch: SketchPreview) -> Result<PartMesh, String> {
    let mut result = PartMesh::default();
    let mut incomplete = sketch.incomplete;
    for (frame, curve) in sketch.planar {
        let points = match curve {
            PlanarCurve::Point(_) => continue,
            PlanarCurve::Line { start, end } => vec![[start.u, start.v], [end.u, end.v]],
            PlanarCurve::Circle { center, radius } =>
                arc([center.u, center.v], [1.0, 0.0], [radius.get(); 2], [0.0, TAU]),
            PlanarCurve::Arc { center, radius, start, end } =>
                arc([center.u, center.v], [1.0, 0.0], [radius.get(); 2], [start.get(), end.get()]),
            PlanarCurve::Ellipse { center, major, radii, range } =>
                arc([center.u, center.v], major.get(), radii.map(|r| r.get()),
                    range.map_or([0.0, TAU], |angles| angles.map(|a| a.get()))),
            _ => Vec::new(),
        };
        if points.is_empty() {
            incomplete = true;
            continue;
        }
        for [u, v] in points {
            let p = frame.origin.get().translated(frame.x_axis.into(), u).translated(frame.y_axis.into(), v);
            result.positions.extend([p.x as f32, p.y as f32, p.z as f32]);
        }
        result.line_ends.push((result.positions.len() / 3) as u32);
    }
    for line in sketch.spatial {
        result.positions.extend(line.into_iter().flatten().map(|c| c as f32));
        result.line_ends.push((result.positions.len() / 3) as u32);
    }
    if result.line_ends.is_empty() {
        return Err("文件中没有可显示的三维零件或草图。".into());
    }
    result.warning = if incomplete {
        "文件中没有三维实体，部分草图元素无法显示。"
    } else {
        "文件中没有三维实体，仅显示草图线条。"
    }.into();
    Ok(result)
}
