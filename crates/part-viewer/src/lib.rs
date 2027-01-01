//////////////////////////////////////////////////////////////////////////
//Desc:  在浏览器工作线程中读取 Inventor 和 SolidWorks 零件，输出毫米制三角网格与面颜色。

use std::collections::{HashMap, HashSet};

#[cfg(feature = "inventor")]
use cadmpeg_codec_inventor::InventorCodec;
#[cfg(feature = "solidworks")]
use cadmpeg_codec_sldprt::SldprtCodec;
#[cfg(feature = "solidworks")]
use cadmpeg_container::compound::{CompoundEntry, CompoundSnapshot};
use cadmpeg_core::decode::{
    DecodeArena, DecodeContext, DecodeDemand, DecodeDepth, DecodePolicy, NativeDemand,
};
use cadmpeg_ir::appearance::AppearanceTarget;
use cadmpeg_ir::codec::ContentDigest;
use cadmpeg_ir::geometry::analytic::SphereSurface;
use cadmpeg_ir::geometry::{SolvedSurfaceGeometry, SurfaceGeometry};
use cadmpeg_ir::ids::{AppearanceId, BodyId, FaceId, ProductDefinitionId};
use cadmpeg_ir::report::Severity;
use cadmpeg_ir::tessellation::{ColorAddressing, Meshed, Tessellation, TessellationId};
use cadmpeg_ir::topology::{Color, Sense};
#[cfg(feature = "solidworks")]
use cadmpeg_ir::codec::CodecBackend;
use cadmpeg_ir::{CadIr, DecodeFailure, DecodeResult};
use cadmpeg_tessellate::{Options, Tessellator};
use wasm_bindgen::prelude::*;

#[cfg(not(any(feature = "solidworks", feature = "inventor")))]
compile_error!("请指定零件解析器 solidworks 或 inventor");

#[cfg(feature = "inventor")]
mod inventor;
#[cfg(feature = "inventor")]
mod rolling;
#[cfg(feature = "inventor")]
mod strips;
#[cfg(feature = "inventor")]
mod trimmed;
#[cfg(feature = "inventor")]
mod vertex_blend;
mod view;
mod rims;
mod sphere;
mod tolerance;
#[cfg(feature = "solidworks")]
mod sldasm;
#[cfg(feature = "solidworks")]
mod sldprt;

//////////////////////////////////////////////////////////////////////////
//Desc:  保存可见标注的文字、字体及毫米制局部坐标，独立于可测量的实体三角面。
#[cfg(feature = "solidworks")]
#[wasm_bindgen(getter_with_clone)]
#[derive(Clone)]
pub struct PartLabel {
    pub text: String,
    pub font: String,
    pub bold: bool,
    /// 保存视图缩小时，字形放大而文字原点相对基线的距离保持不变。
    pub baseline: f32,
    /// 背向观察时文字围绕此尺寸锚点翻转。普通标签为空。
    pub pivot: Vec<f32>,
    /// 尺寸锚点的法向决定近侧视时文字的显隐，独立于标注视图和排版轴。
    pub pivot_normal: Vec<f32>,
    /// 无引线注释保存视图的屏幕右向、上向。附着于几何的标注为空。
    pub view_axes: Vec<f32>,
    /// 尺寸关联标注视图的文档法向，未指定视图时为空。
    pub view_normal: Vec<f32>,
    /// 使用字体自然字距，适用于无逐字宽度的基准面和仅用字宽定位的扩展标注。
    pub natural_width: bool,
    /// 扩展基准轴组中的名称，区别于平面名称和带独立坐标的尺寸。
    pub axis_name: bool,
    /// 带保存视图的扩展基准面名称。尺寸、注释、表格及旧版名称不使用该排版。
    pub plane_name: bool,
    pub table: bool,
    pub color: u32,
    /// 左下角、整行宽度向量、字高向量，均为文档坐标中的三个分量。
    pub frame: Vec<f32>,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  内嵌图片及其三角面纹理坐标或屏幕显示范围。
#[cfg(feature = "solidworks")]
#[wasm_bindgen(getter_with_clone)]
#[derive(Clone)]
pub struct PartImage {
    name: String,
    pub bytes: Vec<u8>,
    /// 屏幕中心为原点的左、上、右、下坐标，以视口短边为单位。实体纹理为空。
    pub screen_rect: Vec<f32>,
    /// 每段依次为三角形起止（右开）、首顶点和首个 UV 对序号。
    pub ranges: Vec<u32>,
    pub uv: Vec<f32>,
}

#[wasm_bindgen(getter_with_clone)]
#[derive(Clone, Default)]
pub struct PartMesh {
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
    pub indices: Vec<u32>,
    /// 曲线可与三角面共存，首条折线从独立的顶点区间开始。
    #[cfg(feature = "solidworks")]
    pub line_start: u32,
    /// 每条曲线的 COLORREF，未指定线色时沿用查看器默认线材质。
    #[cfg(feature = "solidworks")]
    pub line_colors: Vec<u32>,
    /// 显示列表中的图元样式，0 为实线，1 为长短交替中心线，2 为实心三角形，3、4 为表格首线和续线，5 至 7 为黑白、黄、绿单点质心标记，8 为基准轴长点划线，9 至 16 为 2 至 9 像素宽的实线。
    #[cfg(feature = "solidworks")]
    pub line_styles: Vec<u8>,
    /// 按折线编号保存装饰焊缝半径（毫米），普通线为零，末尾连续零省略。
    #[cfg(feature = "solidworks")]
    pub weld_radii: Vec<f32>,
    /// 每条尺寸线的标注平面单位法向量，普通草图用零向量，没有标注时整表为空。
    #[cfg(feature = "solidworks")]
    pub line_normals: Vec<f32>,
    /// 直径符号每笔的尺寸锚点（毫米）、横轴和法向，普通线为零，省略末尾连续零。
    #[cfg(feature = "solidworks")]
    pub line_pivots: Vec<f32>,
    #[cfg(feature = "solidworks")]
    pub labels: Vec<PartLabel>,
    #[cfg(feature = "solidworks")]
    pub images: Vec<PartImage>,
    /// 独立零件的显示灯表。缺失或不完整时保留查看器默认照明，空表表示所有灯都已关闭。
    #[cfg(feature = "solidworks")]
    #[wasm_bindgen(readonly)]
    pub lights: Option<Vec<sldasm::lights::AssemblyLight>>,
    /// 每条折线结束顶点下标（右开）。
    pub line_ends: Vec<u32>,
    /// 连续同色三角形闭区间 [first0, last0, first1, last1, ...]，对应 Online3DViewer brep_faces。
    pub color_ranges: Vec<u32>,
    /// 与 color_ranges 一一对应的 RGBA 浮点颜色 [r, g, b, a, ...]，分量范围 0.0..=1.0。
    pub color_values: Vec<f32>,
    #[cfg_attr(feature = "inventor", doc = "IPT 统一库样式的镜面 RGB 和光泽指数，没有可靠绑定时为空。")]
    #[cfg_attr(feature = "solidworks", doc = "SolidWorks 按颜色区间存储漫反射系数、镜面强度和光泽度。")]
    pub specular: Vec<f32>,
    /// 每个装饰螺纹面的三角形起止（右开）、首顶点及其在 thread_v 中的偏移。
    pub thread_ranges: Vec<u32>,
    /// 螺纹面逐顶点的轴向距离，以螺距为单位。
    pub thread_v: Vec<f32>,
    /// 仅在 SolidWorks 零件的所有体均为封闭实体时启用透明材质背面剔除。
    pub solid: bool,
    /// 零件显示状态附加的不透明度（0 到 1），不改写面本身的材质。
    #[cfg(feature = "solidworks")]
    pub display_opacity: Option<f32>,
    pub warning: String,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  索引当前配置下的外观绑定、面色、体色和拓扑归属，用于按优先级解析面颜色。
struct ColorPalette<'a> {
    tess_colors: HashMap<&'a TessellationId, Color>,
    group_colors: HashMap<(&'a TessellationId, &'a str), Color>,
    face_binding_colors: HashMap<&'a FaceId, Color>,
    body_binding_colors: HashMap<&'a BodyId, Color>,
    definition_binding_colors: HashMap<&'a ProductDefinitionId, Color>,
    face_colors: HashMap<&'a FaceId, Color>,
    body_colors: HashMap<&'a BodyId, Color>,
    face_to_body: HashMap<&'a FaceId, &'a BodyId>,
    default_definition_color: Option<Color>,
}

fn color_rgb8(c: Color) -> [u8; 3] {
    [
        (c.r.get().clamp(0.0, 1.0) * 255.0).round() as u8,
        (c.g.get().clamp(0.0, 1.0) * 255.0).round() as u8,
        (c.b.get().clamp(0.0, 1.0) * 255.0).round() as u8,
    ]
}

impl<'a> ColorPalette<'a> {
    fn from_ir(ir: &'a CadIr) -> Self {
        let appearances: HashMap<&AppearanceId, Color> = ir
            .model
            .appearances
            .iter()
            .filter_map(|appearance| {
                let mut color = appearance.base_color?;
                if color.a.get() >= 0.999
                    && let Some(transp) = appearance
                        .properties
                        .iter()
                        .find(|(k, _)| k.as_str() == "generic_transparency")
                        .map(|(_, v)| v.get())
                    && (0.0..=1.0).contains(&transp)
                    && transp > 1e-4
                {
                    let [r, g, b] = color_rgb8(color);
                    let alpha = ((1.0 - transp).clamp(0.0, 1.0) * 255.0).round() as u8;
                    color = Color::from_rgba8(r, g, b, alpha);
                }
                Some((&appearance.id, color))
            })
            .collect();

        let mut tess_colors = HashMap::new();
        let mut group_colors = HashMap::new();
        let mut face_binding_colors = HashMap::new();
        let mut body_binding_colors = HashMap::new();
        let mut definition_binding_colors = HashMap::new();

        for binding in &ir.model.appearance_bindings {
            if binding.target.state.is_some() || binding.target.path.is_some() {
                continue;
            }
            let Some(&color) = appearances.get(&binding.appearance) else {
                continue;
            };
            match &binding.target.entity {
                AppearanceTarget::Tessellation(id) => {
                    tess_colors.insert(id, color);
                }
                AppearanceTarget::TriangleGroup {
                    tessellation,
                    group,
                } => {
                    group_colors.insert((tessellation, group.as_str()), color);
                }
                AppearanceTarget::Face(id) => {
                    face_binding_colors.insert(id, color);
                }
                AppearanceTarget::Body(id) => {
                    body_binding_colors.insert(id, color);
                }
                AppearanceTarget::Definition(id) => {
                    definition_binding_colors.insert(id, color);
                }
                _ => {}
            }
        }

        let face_colors: HashMap<&FaceId, Color> = ir
            .geometry
            .faces
            .iter()
            .filter_map(|face| Some((&face.id, face.color?)))
            .collect();
        let body_colors: HashMap<&BodyId, Color> = ir
            .geometry
            .bodies
            .iter()
            .filter_map(|body| Some((&body.id, body.color?)))
            .collect();

        let region_to_body: HashMap<_, _> = ir
            .geometry
            .regions
            .iter()
            .map(|region| (&region.id, &region.body))
            .collect();
        let shell_to_body: HashMap<_, _> = ir
            .geometry
            .shells
            .iter()
            .filter_map(|shell| Some((&shell.id, *region_to_body.get(&shell.region)?)))
            .collect();
        let face_to_body: HashMap<_, _> = ir
            .geometry
            .faces
            .iter()
            .filter_map(|face| Some((&face.id, *shell_to_body.get(&face.shell)?)))
            .collect();

        let default_definition_color = if definition_binding_colors.len() == 1 {
            definition_binding_colors.values().next().copied()
        } else {
            None
        };

        Self {
            tess_colors,
            group_colors,
            face_binding_colors,
            body_binding_colors,
            definition_binding_colors,
            face_colors,
            body_colors,
            face_to_body,
            default_definition_color,
        }
    }

    fn resolve_body(&self, body: &BodyId) -> Option<Color> {
        self.body_binding_colors
            .get(body)
            .copied()
            .or_else(|| self.body_colors.get(body).copied())
            .or(self.default_definition_color)
    }

    fn resolve_face(&self, face: &FaceId) -> Option<Color> {
        self.face_binding_colors
            .get(face)
            .copied()
            .or_else(|| self.face_colors.get(face).copied())
            .or_else(|| {
                self.face_to_body
                    .get(face)
                    .and_then(|body| self.resolve_body(body))
            })
            .or(self.default_definition_color)
    }

    fn resolve_mesh(&self, mesh: &Tessellation) -> Option<Color> {
        if let Some(&color) = self.tess_colors.get(&mesh.id) {
            return Some(color);
        }
        match &mesh.of {
            Meshed::Body { body, faces } => {
                if let [face] = faces.as_slice() {
                    return self
                        .face_binding_colors
                        .get(face)
                        .copied()
                        .or_else(|| self.face_colors.get(face).copied())
                        .or_else(|| self.resolve_body(body));
                }
                if !faces.is_empty() {
                    let mut iter = faces.iter().map(|face| {
                        self.face_binding_colors
                            .get(face)
                            .copied()
                            .or_else(|| self.face_colors.get(face).copied())
                    });
                    if let Some(Some(first)) = iter.next()
                        && iter.all(|other| other == Some(first))
                    {
                        return Some(first);
                    }
                }
                self.resolve_body(body)
            }
            Meshed::Definition {
                definition, color, ..
            } => color
                .or_else(|| self.definition_binding_colors.get(definition).copied())
                .or(self.default_definition_color),
            Meshed::Display { definition } => self
                .definition_binding_colors
                .get(definition)
                .copied()
                .or(self.default_definition_color),
            Meshed::Presentation { .. } | Meshed::Unresolved => self.default_definition_color,
        }
    }
}

const DEFAULT_LIGHTING: [f32; 3] = [1., 0., 0.];

//////////////////////////////////////////////////////////////////////////
//Desc:  记录一段连续三角形的颜色，自动合并相邻且完全同色的区间以减少材质查找和传输量。
fn push_color_range(result: &mut PartMesh, first: u32, last: u32, color: Option<Color>) {
    push_surface_range(result, first, last, color, DEFAULT_LIGHTING);
}

fn push_surface_range(result: &mut PartMesh, first: u32, last: u32, color: Option<Color>, lighting: [f32; 3]) {
    let Some(color) = color else {
        return;
    };
    if first > last {
        return;
    }
    let rgba = [
        color.r.get() as f32,
        color.g.get() as f32,
        color.b.get() as f32,
        color.a.get() as f32,
    ];
    if let (Some(prev_last), true) = (result.color_ranges.last_mut(), result.color_values.len() >= 4)
    {
        let tail = &result.color_values[result.color_values.len() - 4..];
        let previous = result.specular.last_chunk::<3>().copied().unwrap_or(DEFAULT_LIGHTING);
        if *prev_last + 1 == first && tail == rgba && previous == lighting {
            *prev_last = last;
            return;
        }
    }
    if lighting != DEFAULT_LIGHTING || !result.specular.is_empty() {
        // 首次出现非默认参数时才为之前的颜色区间补齐，纯色网格不分配额外数组。
        if result.specular.is_empty() {
            for _ in 0..result.color_ranges.len() / 2 {
                result.specular.extend(DEFAULT_LIGHTING);
            }
        }
        result.specular.extend(lighting);
    }
    result.color_ranges.push(first);
    result.color_ranges.push(last);
    result.color_values.extend(rgba);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取当前零件的几何数据，沿用解析器的资源限制和完整性检查。
//Params: [IN] codec 对应文件格式的解析器
//        [IN] bytes 原文件字节
//Result: 成功返回模型与解析报告，失败返回格式或资源错误。
#[cfg(feature = "solidworks")]
fn read_part(codec: &SldprtCodec, bytes: &[u8]) -> Result<DecodeResult, DecodeFailure> {
    read_part_with_display(codec, bytes, None)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  共享本地零件和装配的解码预算，按需补齐预读未取得的原生显示列表。
//Params: [IN] codec SolidWorks 解码器
//        [IN] bytes 原件或修正过压缩边界的容器
//        [IN/OUT] display 组件和面外观使用的显示记录，仅读几何时为空
//Result: 成功返回模型和报告，失败保留容器校验或资源错误。
#[cfg(feature = "solidworks")]
fn read_part_with_display(
    codec: &SldprtCodec, bytes: &[u8], display: Option<&mut Vec<u8>>,
) -> Result<DecodeResult, DecodeFailure> {
    let arena = DecodeArena::new();
    let demand = DecodeDemand::at(DecodeDepth::Geometry).with_native(NativeDemand::None);
    let policy = DecodePolicy::default();
    let (ctx, root) = DecodeContext::from_root_bytes_at(bytes, &arena, &policy, demand)?;
    let result = ctx.with_arena(&DecodeArena::new(), |ctx| codec.preview_bytes(ctx, root, display))
        .map_err(DecodeFailure::from)
        .and_then(|decoded| DecodeResult::from_decoded_with(
            &ctx, decoded, SldprtCodec::FORMAT, &Default::default(), ContentDigest::Omit,
        ));
    ctx.finish_session()?;
    result
}

//////////////////////////////////////////////////////////////////////////
//Desc:  合并当前配置保存的显示网格，保留每个面的独立顶点和对应的面/体颜色区间。
//Params: [IN] ir 解析得到的零件模型
//        [IN] display SolidWorks 原生显示列表和配置，无显示列表时为空
//Result: 没有可用的显示三角形时返回空网格。
#[cfg(feature = "solidworks")]
fn display_mesh(ir: &CadIr, display: &sldprt::Display) -> PartMesh {
    let mut result = PartMesh::default();
    display_groups(ir, display, &[], &[], None, std::slice::from_mut(&mut result), &mut HashMap::new());
    result
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在原显示列表中统一解析面外观，再按组件归属输出独立的局部网格。
//Params: [IN] ir 解码后的模型
//        [IN] display 与网格配套的显示数据
//        [IN] groups 各面所属的网格下标，独立零件传空切片
//        [IN] colors 各组件的默认外观，独立零件传空切片
//        [IN] stub_faces 独立面缓存装配中由主 DisplayLists 解析出的逐面外观
//        [OUT] results 按组件排列的网格
//        [OUT] inline_parts 内联零件对象号与面表偏移
#[cfg(feature = "solidworks")]
fn display_groups(
    ir: &CadIr,
    display: &sldprt::Display,
    groups: &[usize],
    colors: &[Option<sldprt::Finish>],
    stub_faces: Option<&[sldprt::StubFace]>,
    results: &mut [PartMesh],
    inline_parts: &mut HashMap<usize, usize>,
) -> HashSet<usize> {
    let palette = ColorPalette::from_ir(ir);
    let mut textures = HashMap::new();
    let mut face_colors = HashMap::new();
    let mut hidden = HashSet::new();
    if let Some(stubs) = stub_faces {
        // 独立面缓存模式：主 DisplayLists 提供逐面外观与螺纹缩放，缓存流提供几何与 UV 通道。
        let spans = display
            .data
            .windows(sldprt::FACE.len())
            .position(|w| w == sldprt::FACE)
            .map(|marker| sldprt::face_spans(&display.data, marker, &ir.model.tessellations))
            .unwrap_or_default();
        for (idx, &(_, end, mesh)) in spans.iter().enumerate() {
            let Some(stub) = stubs.get(idx) else {
                continue;
            };
            if stub.hidden {
                hidden.insert(&mesh.id);
                continue;
            }
            let limit = spans.get(idx + 1).map_or(display.data.len(), |s| s.0);
            let meta = display.data.get(end..limit).unwrap_or_default();
            if let Some(vis) = &stub.visual {
                let texture = sldprt::face_texture(meta, mesh.vertices().len(), vis, display.pitch);
                let split = matches!(texture, Some(sldprt::FaceTexture::Split(..)));
                if let Some(texture) = texture {
                    textures.insert(&mesh.id, texture);
                }
                if split {
                    if let Some(bc) = stub.body_color {
                        face_colors.insert(&mesh.id, bc);
                    }
                } else {
                    face_colors.insert(&mesh.id, vis.finish);
                }
            } else if let Some(bc) = stub.body_color {
                face_colors.insert(&mesh.id, bc);
            }
        }
    } else {
        face_colors = sldprt::face_colors(
            display,
            &ir.model.tessellations,
            if colors.is_empty() { results.first_mut() } else { None },
            &mut textures,
            &mut hidden,
            inline_parts,
        );
    }
    for (i, mesh) in ir.model.tessellations.iter().enumerate() {
        let group = groups.get(i).copied().unwrap_or(0);
        let result = &mut results[group];
        if mesh.state.is_some() || mesh.triangle_count() == 0 || hidden.contains(&mesh.id) {
            continue;
        }
        let component = colors.get(group).copied().flatten();
        // 组件的默认透明度也作用于独立面色。装配的实例覆盖要等共享网格解析完后再应用。
        let surface_color = |mut face: Color| {
            if face.a.get() == 1. && let Some(color) = component {
                face.a = color.color.a;
            }
            face
        };
        let finish = face_colors.get(&mesh.id).copied().or(component);
        let lighting = finish.map(|f| f.lighting).unwrap_or(DEFAULT_LIGHTING);
        let fallback_color = finish.map(|f| surface_color(f.color))
            .or_else(|| palette.resolve_mesh(mesh));
        let face_texture = textures.remove(&mesh.id);
        if let Some(sldprt::FaceTexture::Split(split, texture)) = face_texture {
            let base = (result.positions.len() / 3) as u32;
            result.positions.extend(&split.positions);
            result.normals.extend(&split.normals);
            if !split.plain_indices.is_empty() {
                let tri_start = (result.indices.len() / 3) as u32;
                result
                    .indices
                    .extend(split.plain_indices.iter().map(|&idx| base + idx));
                let tri_end = (result.indices.len() / 3) as u32;
                if tri_end > tri_start {
                    push_surface_range(result, tri_start, tri_end - 1, fallback_color, lighting);
                }
            }
            if !split.textured_indices.is_empty() {
                let tri_start = (result.indices.len() / 3) as u32;
                result
                    .indices
                    .extend(split.textured_indices.iter().map(|&idx| base + idx));
                let tri_end = (result.indices.len() / 3) as u32;
                if tri_end > tri_start {
                    match texture {
                        sldprt::SurfaceTexture::Color(c) => {
                            push_surface_range(result, tri_start, tri_end - 1, Some(surface_color(c.color)), c.lighting);
                        }
                        sldprt::SurfaceTexture::Thread(turns) => {
                            push_surface_range(result, tri_start, tri_end - 1, fallback_color, lighting);
                            result.thread_ranges.extend([
                                tri_start, tri_end, base, result.thread_v.len() as u32,
                            ]);
                            result.thread_v.extend(turns);
                        }
                    }
                }
            }
            continue;
        }
        let base = (result.positions.len() / 3) as u32;
        let tri_start = (result.indices.len() / 3) as u32;
        append_mesh(result, mesh, &palette, fallback_color, lighting);
        if let Some(sldprt::FaceTexture::Image(mapping)) = face_texture {
            mapping.append(display, result, tri_start, base);
        } else if let Some(sldprt::FaceTexture::Full(turns)) = face_texture {
            result.thread_ranges.extend([
                tri_start,
                (result.indices.len() / 3) as u32,
                base,
                result.thread_v.len() as u32,
            ]);
            result.thread_v.extend(turns);
        }
    }
    // 全部面都有明确隐藏标志的组件无需读取外部文件。无面、部分损坏或缺网格不在此列。
    let mut fully_hidden = HashMap::new();
    if !hidden.is_empty() && !colors.is_empty() {
        for (i, mesh) in ir.model.tessellations.iter().enumerate() {
            let group = groups.get(i).copied().unwrap_or(0);
            *fully_hidden.entry(group).or_insert(true) &= hidden.contains(&mesh.id);
        }
    }
    fully_hidden.into_iter().filter_map(|(i, all)| all.then_some(i)).collect()
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将两种解码器输出的显示网格追加到零件，保留逐面与逐顶点颜色。
//Params: [IN/OUT] result 目标网格，[IN] mesh 已解析的三角网格
//        [IN] palette 当前模型的外观表，[IN] fallback_color 缺少局部外观时的颜色
fn append_mesh(
    result: &mut PartMesh,
    mesh: &Tessellation,
    palette: &ColorPalette<'_>,
    fallback_color: Option<Color>,
    lighting: [f32; 3],
) {
    let base = (result.positions.len() / 3) as u32;
    let tri_start = (result.indices.len() / 3) as u32;
    for p in mesh.vertices() {
        result
            .positions
            .extend([p.x as f32, p.y as f32, p.z as f32]);
    }
    for n in mesh.vertex_normals() {
        result.normals.extend([n.x as f32, n.y as f32, n.z as f32]);
    }
    if let Some(mesh_colors) = mesh.colors() {
        for (tri_idx, triangle) in mesh.triangles().into_iter().enumerate() {
            let global_tri = tri_start + tri_idx as u32;
            result.indices.extend(triangle.map(|i| base + i));
            let color = match mesh_colors.addressing {
                ColorAddressing::Triangle => mesh_colors.values.get(tri_idx).copied(),
                ColorAddressing::Corner => mesh_colors.values.get(tri_idx * 3).copied(),
                ColorAddressing::Vertex => {
                    mesh_colors.values.get(triangle[0] as usize).copied()
                }
            }
            .or(fallback_color);
            push_surface_range(result, global_tri, global_tri, color, lighting);
        }
    } else if !mesh.triangle_groups().is_empty() {
        let triangles = mesh.triangles();
        for group in mesh.triangle_groups() {
            let group_start = (result.indices.len() / 3) as u32;
            for &ordinal in &group.triangles {
                if let Some(&triangle) = triangles.get(ordinal as usize) {
                    result.indices.extend(triangle.map(|i| base + i));
                }
            }
            let group_end = (result.indices.len() / 3) as u32;
            if group_end > group_start {
                let group_color = group
                    .source_id
                    .as_deref()
                    .and_then(|sid| palette.group_colors.get(&(&mesh.id, sid)).copied())
                    .or_else(|| group.face.as_ref().and_then(|f| palette.resolve_face(f)))
                    .or(fallback_color);
                push_surface_range(result, group_start, group_end - 1, group_color, lighting);
            }
        }
    } else {
        for triangle in mesh.triangles() {
            result.indices.extend(triangle.map(|i| base + i));
        }
        let tri_end = (result.indices.len() / 3) as u32;
        if tri_end > tri_start {
            push_surface_range(result, tri_start, tri_end - 1, fallback_color, lighting);
        }
    }
}

// 负半径的球面参数 (u,v) 在正半径下对应 (u+π,-v)。对 NURBS 控制点
// 做同一仿射变换，保持三维裁剪曲线、节点、权重和参数方向。
// 只有该球面的全部用法都可转换且没有其他曲面共享参数曲线时才整体替换。
fn remap_sphere_trim(
    geometry: &cadmpeg_ir::document::Topology,
    surface: &cadmpeg_ir::ids::SurfaceId,
) -> Option<Vec<(usize, cadmpeg_ir::geometry::pcurve::PcurveGeometry)>> {
    use cadmpeg_ir::geometry::pcurve::PcurveGeometry;
    use cadmpeg_ir::math::Point2;
    use cadmpeg_ir::units::FinitePoint2;
    let faces: HashSet<_> = geometry.faces.iter().filter(|f| &f.surface == surface)
        .map(|f| &f.id).collect();
    let loops: HashSet<_> = geometry.loops.iter().filter(|l| faces.contains(&l.face))
        .map(|l| &l.id).collect();
    let mut ids = HashSet::new();
    let mut other = HashSet::new();
    for (owner, curve) in geometry.coedges.iter()
        .flat_map(|c| c.pcurves.iter().map(|p| (&c.owner_loop, &p.pcurve)))
        .chain(geometry.loops.iter().flat_map(|l| l.vertex_pcurves().map(|p| (&l.id, &p.pcurve))))
    {
        if loops.contains(owner) { ids.insert(curve); } else { other.insert(curve); }
    }
    if ids.is_empty() || !ids.is_disjoint(&other) { return None; }
    let mut edits = Vec::new();
    for (i, p) in geometry.pcurves.iter().enumerate().filter(|(_, p)| ids.contains(&p.id)) {
        let PcurveGeometry::Nurbs { mut nurbs } = p.geometry.clone() else { return None };
        nurbs.try_map_control_points_in_place(|p| {
            let uv = p.get();
            FinitePoint2::new(Point2::new(uv.u + std::f64::consts::PI, -uv.v)).ok_or(())
        }).ok()?;
        edits.push((i, PcurveGeometry::Nurbs { nurbs }));
    }
    (edits.len() == ids.len()).then_some(edits)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  校正空间边界反求参数时的球面极轴与半径符号，保持原来的面法向。
//Params: [IN/OUT] ir 仅用于生成预览的模型
//Note:  cadmpeg 0.7.10 的球面求值使用带符号半径，反求经纬度却按正半径计算，
//       导致凹圆角的采样点落在球面另一侧，误差恰好为直径。
fn normalize_spheres(ir: &mut CadIr) {
    let geometry = &mut ir.geometry;
    // 球极处经度不唯一。SolidWorks 解码器从圆弧推导的经纬线改由网格器
    // 沿共享空间点统一反求。跨极点的子午线被拆为两段，经度相差半周。
    let mut crossing = HashSet::new();
    for edge in &mut geometry.coedges {
        let count = edge.pcurves.len();
        edge.pcurves.retain(|p| !p.pcurve.as_str().starts_with("sldprt:brep:pcurve#sphere:"));
        if count > 1 && edge.pcurves.is_empty() {
            crossing.insert(&edge.owner_loop);
        }
    }
    let crossing_faces: HashSet<_> = geometry.loops.iter()
        .filter(|ring| crossing.contains(&ring.id)).map(|ring| &ring.face).collect();
    let rotate: HashSet<_> = geometry.faces.iter()
        .filter(|f| crossing_faces.contains(&f.id)).map(|f| &f.surface).collect();
    // 有原生二维参数曲线的面依赖原球面参数系，不能只改半径或换轴。
    let parametrized_loops: HashSet<_> = geometry
        .coedges
        .iter()
        .filter(|edge| !edge.pcurves.is_empty())
        .map(|edge| &edge.owner_loop)
        .collect();
    let parametrized_faces: HashSet<_> = geometry
        .loops
        .iter()
        .filter(|ring| {
            parametrized_loops.contains(&ring.id) || ring.vertex_pcurves().next().is_some()
        })
        .map(|ring| &ring.face)
        .collect();
    let mut preserved: HashSet<_> = geometry
        .faces
        .iter()
        .filter(|face| parametrized_faces.contains(&face.id))
        .map(|face| face.surface.clone())
        .collect();
    let mut reversed = HashSet::new();
    let mut spheres = HashSet::new();
    for surface in &geometry.surfaces {
        if !rotate.contains(&surface.id) && preserved.contains(&surface.id)
            && matches!(&surface.geometry, SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s))
                if s.radius().get() < 0.)
            && let Some(edits) = remap_sphere_trim(geometry, &surface.id)
        {
            for (i, curve) in edits { geometry.pcurves[i].geometry = curve; }
            preserved.remove(&surface.id);
        }
    }
    for surface in &mut geometry.surfaces {
        if let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(sphere)) =
            &mut surface.geometry
        {
            spheres.insert(&surface.id);
            if preserved.contains(&surface.id) {
                continue;
            }
            // 交换极轴与零经线方向，让跨极圆弧内部的经度保持连续。
            if rotate.contains(&surface.id)
                && let Ok(rotated) = SphereSurface::try_with_radius(
                    sphere.center().get(),
                    *sphere.frame().reference().as_raw(),
                    *sphere.frame().axis().as_raw(),
                    sphere.radius(),
                )
            {
                *sphere = rotated;
            }
            if sphere.radius().get() > 0.0 {
                continue;
            }
            *sphere = SphereSurface::new(
                sphere.center(),
                *sphere.frame(),
                sphere.radius().abs().into(),
            );
            reversed.insert(&surface.id);
        }
    }
    // 滚珠接触弧在同一环内沿同一条边往返，不围出裁剪区域。只有球面
    // 的全部环都如此时才按整球采样。接触边仍由相邻的滚道面使用。
    let contacts = std::cell::OnceCell::new();
    for face in &mut geometry.faces {
        if spheres.contains(&face.surface) && face.loops.boundary().is_some_and(|b| b.len() > 0) {
            let rings = contacts.get_or_init(|| {
                let edges: HashMap<_, _> = geometry.coedges.iter().map(|e| (&e.id, e)).collect();
                geometry.loops.iter().filter_map(|ring| {
                    let cadmpeg_ir::topology::LoopBoundary::Ring(path) = &ring.boundary else { return None };
                    let [a, b] = path.coedges() else { return None };
                    let (a, b) = (edges.get(a)?, edges.get(b)?);
                    (a.edge == b.edge && a.sense != b.sense).then_some(&ring.id)
                }).collect::<HashSet<_>>()
            });
            if face.loops.stated().all(|id| rings.contains(id)) {
                face.loops = cadmpeg_ir::topology::FaceLoops::unspecified(Vec::new());
            }
        }
        if reversed.contains(&face.surface) {
            face.sense = match face.sense {
                Sense::Forward => Sense::Reversed,
                Sense::Reversed => Sense::Forward,
            };
        }
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  对没有显示网格的零件逐面三角化，记录无法还原的面并保留面/体颜色。
//Params: [IN/OUT] ir 预览模型，IPT 失败面会重新构造参数边界
//        [IN] solidworks 是否校正 SolidWorks 解析曲面的边界和细分
//Result: 返回预览网格和缺面提示，所有面均失败时返回空网格。
#[cfg(any(test, feature = "solidworks"))]
fn mesh_faces(ir: &mut CadIr, solidworks: bool) -> PartMesh {
    mesh_with_display(ir, solidworks, #[cfg(feature = "inventor")] &HashMap::new())
}

fn mesh_with_display(
    ir: &mut CadIr, solidworks: bool,
    #[cfg(feature = "inventor")] display: &HashMap<FaceId, cadmpeg_codec_inventor::Facets>,
) -> PartMesh {
    let mut result = PartMesh::default();
    let mut uncertain = 0;
    #[cfg(feature = "inventor")]
    if !solidworks { inventor::shared_chords(ir, display); }
    let missing = append_faces(ir, solidworks, 0..ir.geometry.faces.len(), &mut result, &mut uncertain,
        #[cfg(feature = "inventor")] display, #[cfg(feature = "inventor")] false);
    #[cfg(feature = "inventor")]
    let missing = if !solidworks && !missing.is_empty() {
        inventor::restore_surfaces(ir, &missing);
        append_faces(ir, false, missing, &mut result, &mut uncertain, display, true)
    } else {
        missing
    };
    if !missing.is_empty() {
        result.warning = format!("有 {} 个面无法显示，模型不完整。", missing.len());
    }
    if uncertain != 0 {
        result.warning.push_str(&format!("有 {uncertain} 个面的预览精度未确认。"));
    }
    result
}

//////////////////////////////////////////////////////////////////////////
//Desc:  追加成功三角化的面，让重算的面与首轮共用同一套精度和退化检查。
//Params: [IN] ir 当前预览模型
//        [IN] solidworks 是否应用 SolidWorks 边界修正
//        [IN] faces 待处理的面下标
//        [IN/OUT] result 已生成的网格及颜色区间
//        [IN/OUT] uncertain 累计未达预览精度的面数
//Result: 未能生成有效三角形的面下标。
fn append_faces(
    ir: &CadIr, solidworks: bool, faces: impl IntoIterator<Item = usize>,
    result: &mut PartMesh, uncertain: &mut usize,
    #[cfg(feature = "inventor")] display: &HashMap<FaceId, cadmpeg_codec_inventor::Facets>,
    #[cfg(feature = "inventor")] retried: bool,
) -> Vec<usize> {
    let palette = ColorPalette::from_ir(ir);
    let options = Options::default();
    let hidden: HashSet<_> = ir.geometry.bodies.iter()
        .filter(|body| !solidworks && body.visible == Some(false))
        .map(|body| &body.id).collect();
    let mut builder = Tessellator::new(ir, tolerance::sampling(ir, options));
    let index = std::cell::OnceCell::new();
    #[cfg(feature = "inventor")]
    let mut threads = if solidworks || !ir.geometry.procedural_surfaces.iter().any(|s| matches!(
        s.definition(), cadmpeg_ir::geometry::procedural_surfaces::ProceduralSurfaceDefinition::Helix { .. }
    )) {
        HashMap::new()
    } else {
        let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
        trimmed::round_threads(ir, model, &mut builder, options, retried)
    };
    if ir.geometry.loops.iter().any(|l| matches!(&l.boundary,
        cadmpeg_ir::topology::LoopBoundary::Ring(r) if r.coedges().len() == 2))
    {
        let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
        tolerance::sample_narrow_walls(ir, model, &mut builder);
    }
    #[cfg(feature = "inventor")]
    if !solidworks && ir.geometry.surfaces.iter().any(|s| matches!(
        &s.geometry,
        SurfaceGeometry::Procedural { cache: Some(SolvedSurfaceGeometry::Nurbs(n)), .. }
            if trimmed::strip_candidate(n)
    )) {
        let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
        trimmed::sample_strips(ir, model, &mut builder, options);
    }
    #[cfg(feature = "inventor")]
    if !solidworks && ir.geometry.surfaces.iter().any(|s| {
        matches!(s.geometry, SurfaceGeometry::Solved(
            SolvedSurfaceGeometry::Sphere(_) | SolvedSurfaceGeometry::Torus(_) | SolvedSurfaceGeometry::Cone(_)))
    }) {
        let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
        tolerance::sample_trim(ir, model, &mut builder, options);
    }
    #[cfg(not(feature = "solidworks"))]
    debug_assert!(!solidworks);
    #[cfg(feature = "solidworks")]
    if solidworks {
        sldprt::sample_sphere_edges(ir, &mut builder);
    }
    #[cfg(feature = "inventor")]
    let planar = std::cell::OnceCell::new();
    #[cfg(feature = "inventor")]
    let mut plane_repair = inventor::PlaneRepair::default();
    #[cfg(feature = "inventor")]
    let corners = if !solidworks && ir.geometry.vertices.iter()
        .any(|v| v.tolerance.is_some_and(|t| t.get() > options.chord))
    {
        let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
        inventor::folded_corners(ir, model, options.chord)
    } else {
        HashSet::new()
    };
    let mut missing = Vec::new();
    for i in faces {
        let face = &ir.geometry.faces[i];
        if !hidden.is_empty() && palette.face_to_body.get(&face.id).is_some_and(|id| hidden.contains(*id)) {
            continue;
        }
        if face.loops.boundary().is_some_and(|rings| rings.len() == 2) {
            let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
            if let Some(band) = sphere::band(model, face, &mut builder, options) {
                let start = (result.indices.len() / 3) as u32;
                let base = (result.positions.len() / 3) as u32;
                result.positions.extend(band.positions);
                result.normals.extend(band.normals);
                result.indices.extend(band.indices.into_iter().map(|i| i + base));
                let color = if solidworks { None } else { face.color }
                    .or_else(|| palette.resolve_face(&face.id));
                push_color_range(result, start, (result.indices.len() / 3) as u32 - 1, color);
                continue;
            }
        }
        let ball = if face.loops.boundary().is_some_and(|rings| rings.len() == 0) {
            let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
            sphere::whole(model, face, options)
        } else {
            None
        };
        #[cfg(feature = "inventor")]
        let mut built = if let Some(mesh) = ball {
            Ok(mesh)
        } else if let Some(mesh) = threads.remove(&face.id) {
            Ok(mesh)
        } else if solidworks {
            builder.face(&face.id)
        } else {
            let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
            if let Some(mesh) = rolling::tip(model, face, &mut builder, options) {
                Ok(mesh)
            } else if let Some(strip) = strips::mesh(model, face, options) {
                let edges = planar.get_or_init(|| strips::planar_edges(ir, model));
                Ok(strips::shared_rim(model, face, edges, &strip, &mut builder).unwrap_or(strip))
            } else if let Some(m) = trimmed::mesh(model, face, options, true, ir) {
                Ok(m)
            } else {
                let mut original = builder.face(&face.id);
                // cadmpeg 用弦高判定整圈是否退化为极点。小圆锥的底径也可能
                // 小于弦高，复用共享边，以圆边跨度的一半重新判断锥尖。
                if original.as_ref().map_or(true, |m| m.triangles.is_empty())
                    && let Some(radius) = inventor::cone_rim_radius(model, face)
                    && 2. * radius <= builder.options().chord
                {
                    let saved = builder.options();
                    builder.set_options(Options { chord: radius, ..saved });
                    original = builder.face(&face.id);
                    builder.set_options(saved);
                }
                strips::repair(ir, model, face, original.as_ref().ok(), options)
                    .map_or(original, Ok)
            }
        };
        #[cfg(not(feature = "inventor"))]
        let built = ball.map_or_else(|| builder.face(&face.id), Ok);
        #[cfg(feature = "inventor")]
        if !solidworks && let Ok(mesh) = &mut built
            && let Some(model) = index.get()
        {
            let rings = face.loops.stated().count();
            if mesh.refinement_exhausted || rings == 2 {
                strips::refine_torus(ir, model, face, mesh, &mut builder, options);
            }
            // 圆柱也必须在读取存储网格之前重建。存储网格没有可配对的共边。
            if mesh.refinement_exhausted && mesh.deviation <= options.chord
                && face.loops.boundary().is_some_and(|rings| rings.len() == 2)
                && let Some(surface) = model.surfaces(face.surface.as_str(), cadmpeg_ir::index::StandardIndex)
                && matches!(surface.geometry, SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(_)))
            {
                rims::mesh_rims(model, &surface.geometry, face.sense, mesh, options);
            }
            // 窄锥带在周期缝附近可能反复细分，也可能在未报错时留下裂缝或反向三角形。
            // 双环先按母线配对，单环螺纹和回折边界保留原始有向裁剪段。
            if (1..=2).contains(&rings) && mesh.deviation <= options.chord
                && let Some(surface) = model.surfaces(face.surface.as_str(), cadmpeg_ir::index::StandardIndex)
                && let SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cone(c)) = &surface.geometry
                && (mesh.refinement_exhausted || !sphere::matches_trim(mesh)
                    || mesh.triangles.iter().any(|t| {
                        let [a, b, d] = t.map(|i| sphere::rounded(mesh.positions[i], c.origin().get()));
                        let [x, y, z] = t.map(|i| mesh.normals[i]);
                        (b - a).cross(d - a).dot(x + y + z) <= 0.
                    }))
            {
                if (rings == 1 || rims::mesh_rims(model, &surface.geometry, face.sense, mesh, options).is_none())
                    && rims::trimmed_band(&surface.geometry, face.sense, rings, mesh, options).is_some()
                    && mesh.refinement_exhausted
                    && inventor::cone_edges_confirmed(model, mesh, &mut builder, options.chord).is_some()
                {
                    mesh.refinement_exhausted = false;
                }
            }
        }
        #[cfg(feature = "inventor")]
        let built = if !solidworks && let Some(data) = display.get(&face.id) {
            let surface = index.get().and_then(|m| {
                m.surfaces(face.surface.as_str(), cadmpeg_ir::index::StandardIndex)
            }).map(|s| &s.geometry);
            let multiple = face.loops.stated().count() > 1;
            let sphere = match surface {
                Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s))) if multiple => Some(s),
                _ => None,
            };
            let complex = built.as_ref().is_ok_and(|m| m.coedges.len() >= 8) && match surface {
                Some(SurfaceGeometry::Procedural { .. } | SurfaceGeometry::Solved(
                    SolvedSurfaceGeometry::Nurbs(_) | SolvedSurfaceGeometry::Unknown { .. }
                )) => true,
                Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(_))) => multiple,
                _ => false,
            };
            // 参数环退化时网格器也可能返回 Ok，空网格没有可保留的解析三角形。
            let existing = built.as_ref().ok().filter(|m| !m.triangles.is_empty());
            let uncertain = existing.is_none_or(|m| m.refinement_exhausted || m.deviation > options.chord);
            if complex || sphere.is_some() || uncertain {
                let offset = multiple && surface.is_some_and(|s| inventor::is_offset(ir, s));
                let stored = inventor::display_mesh(data, existing, sphere, offset, complex);
                let model = index.get().unwrap();
                if stored.is_none()
                    && matches!(surface, Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Plane(_))))
                    && let Some(old) = existing
                    && let Some(m) = inventor::straighten(
                        &mut plane_repair, ir, face, model, &corners, old, data, display, options,
                    )
                {
                    Ok(m)
                } else if existing.is_none()
                    && let Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Torus(t))) = surface
                    && let Some(data) = &stored
                    && let Some(m) = strips::closed_spindle(model, face, t, data, options)
                {
                    Ok(m)
                } else if stored.is_some()
                    && let Some(m) = vertex_blend::mesh(ir, model, face, display, options)
                {
                    Ok(m)
                } else if stored.is_some() && complex
                    && let Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(c))) = surface
                    && let Some(old) = existing
                    && old.deviation <= options.chord
                    && let Some(m) = strips::perforated_cylinder(model, face, c, options, Some(old))
                {
                    Ok(m)
                } else if (stored.is_some() || uncertain)
                    && let Some(m) = trimmed::mesh(model, face, options, false, ir)
                    && inventor::similar_area(&m, data)
                {
                    Ok(m)
                } else if !retried && existing.is_none() && matches!(surface, Some(
                    SurfaceGeometry::Solved(SolvedSurfaceGeometry::Cylinder(_) | SolvedSurfaceGeometry::Nurbs(_))
                    | SurfaceGeometry::Procedural { .. }
                )) {
                    // 首轮缺面先用三维边界恢复参数环。直接采用原存网格会让
                    // restore_surfaces 漏掉可重建的窄圆柱壁，留下粗糙的显示三角形。
                    missing.push(i);
                    continue;
                } else {
                    stored.map_or(built, Ok)
                }
            } else {
                built
            }
        } else {
            built
        };
        let Ok(mut mesh) = built else {
            missing.push(i);
            continue;
        };
        #[cfg(feature = "inventor")]
        if !corners.is_empty() && let Some(model) = index.get() {
            inventor::join_corner(model, &corners, &mut mesh, options);
        }
        #[cfg(feature = "solidworks")]
        if solidworks && mesh.refinement_exhausted && mesh.deviation <= options.chord {
            let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
            sldprt::mesh_band(ir, model, face, &mut mesh, options);
        } else if solidworks && face.loops.boundary().is_some_and(|rings| rings.len() > 1) {
            // 每个三角形贡献三条边，内部边成对。三角形和边界段奇偶性不同，
            // 说明即使弦高达标，展开缝两侧也没有使用同一组边。
            let segments: usize = mesh.coedges.iter().map(|e| e.points.len().saturating_sub(1)).sum();
            if (segments + mesh.triangles.len()) % 2 != 0 {
                let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
                sldprt::restore_seam(ir, model, face, &mut mesh, options);
            }
        }
        if !mesh.refinement_exhausted && mesh.deviation <= options.chord && !mesh.coedges.is_empty() {
            let model = index.get_or_init(|| cadmpeg_ir::index::ModelIndex::new_model_only(ir));
            if let Some(SurfaceGeometry::Solved(SolvedSurfaceGeometry::Sphere(s))) = model
                .surfaces(face.surface.as_str(), cadmpeg_ir::index::StandardIndex).map(|s| &s.geometry)
            {
                sphere::check_trimmed(s, face.sense, &mut mesh, options);
            }
        }
        // 三角化会剔除退化片却保留其采样点，密集细分时单个面可遗留数十万个点。
        // 以实际输出的单精度坐标判定零面积，不丢弃仍有面积的小三角形。
        let mut indices = vec![u32::MAX; mesh.positions.len()];
        mesh.triangles.retain_mut(|tri| {
            let [a, b, c] = tri.map(|i| {
                let p = mesh.positions[i];
                cadmpeg_ir::math::Point3::new(p.x as f32 as f64, p.y as f32 as f64, p.z as f32 as f64)
            });
            let normal = b.vector_from(a).cross(c.vector_from(a));
            if normal.norm() == 0.0 {
                return false;
            }
            // 极窄片在坐标舍入后可能翻转。仅纠正原本与曲面法线同向的片，
            // 不改变三角化阶段已经反向的片，便于继续定位源曲面的错误。
            let [u, v, w] = tri.map(|i| mesh.normals[i]);
            let rounded = |n: cadmpeg_ir::math::Vector3| {
                cadmpeg_ir::math::Vector3::new(n.x as f32 as f64, n.y as f32 as f64, n.z as f32 as f64)
            };
            if normal.dot(rounded(u) + rounded(v) + rounded(w)) < 0. {
                let [x, y, z] = tri.map(|i| mesh.positions[i]);
                if y.vector_from(x).cross(z.vector_from(x)).dot(u + v + w) > 0. {
                    tri.swap(1, 2);
                }
            }
            for &i in tri.iter() {
                indices[i] = 0;
            }
            true
        });
        if mesh.triangles.is_empty() {
            missing.push(i);
            continue;
        }
        if mesh.refinement_exhausted || mesh.deviation > options.chord {
            *uncertain += 1;
        }
        for (i, slot) in indices.iter_mut().enumerate() {
            if *slot == u32::MAX {
                continue;
            }
            *slot = (result.positions.len() / 3) as u32;
            let p = mesh.positions[i];
            let n = mesh.normals[i];
            result.positions.extend([p.x as f32, p.y as f32, p.z as f32]);
            result.normals.extend([n.x as f32, n.y as f32, n.z as f32]);
        }
        let tri_start = (result.indices.len() / 3) as u32;
        for triangle in mesh.triangles {
            result.indices.extend(triangle.map(|i| indices[i]));
        }
        let tri_end = (result.indices.len() / 3) as u32;
        let color = if solidworks { None } else { face.color }
            .or_else(|| palette.resolve_face(&face.id));
        push_color_range(result, tri_start, tri_end - 1, color);
    }
    missing
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从 SolidWorks 原生块或 OLE2 流中提取 moVisualProperties_c 材质透明度，补齐 cadmpeg 0.7.10 丢弃的 Alpha。
#[cfg(feature = "solidworks")]
fn scan_visual_payload_alphas(
    payload: &[u8],
    by_name_rgb: &mut HashMap<(String, [u8; 3]), u8>,
    by_rgb: &mut HashMap<[u8; 3], u8>,
) {
    const CLASS_TAG: &[u8] = b"moVisualProperties_c";
    if payload.len() < 72 {
        return;
    }
    for name_hdr in 16..payload.len().saturating_sub(52) {
        if payload.get(name_hdr..name_hdr + 3) != Some(&[0xff, 0xfe, 0xff]) {
            continue;
        }
        let p_off = name_hdr - 16;
        let is_class = p_off >= CLASS_TAG.len()
            && &payload[p_off - CLASS_TAG.len()..p_off] == CLASS_TAG;
        let is_inline = if p_off >= 2 {
            let tag = u16::from_le_bytes([payload[p_off - 2], payload[p_off - 1]]);
            let idx = tag & 0x00ff;
            (tag & 0xff00) == 0x8000 && idx != 0 && idx != 0xff
        } else {
            false
        };
        if !is_class && !is_inline {
            continue;
        }
        let packed = u32::from_le_bytes([
            payload[p_off],
            payload[p_off + 1],
            payload[p_off + 2],
            payload[p_off + 3],
        ]);
        let [r, g, b, hi] = packed.to_le_bytes();
        if hi != 0 {
            continue;
        }
        let char_count = usize::from(payload[name_hdr + 3]);
        let Some(name_bytes_len) = char_count.checked_mul(2) else {
            continue;
        };
        let name_start = name_hdr + 4;
        let Some(after) = name_start.checked_add(name_bytes_len) else {
            continue;
        };
        if after + 48 > payload.len() {
            continue;
        }
        // SolidWorks 材质标量紧跟在 UTF-16LE 名称之后：6 个 f64 依次为 [ambient, diffuse, specular, shininess, transparency, emission]
        let mut scalars = [0.0f64; 6];
        let mut valid = true;
        for (k, slot) in scalars.iter_mut().enumerate() {
            let off = after + k * 8;
            let val = f64::from_le_bytes(payload[off..off + 8].try_into().unwrap());
            if !val.is_finite() || !(-1e-3..=2.0).contains(&val) {
                valid = false;
                break;
            }
            *slot = val;
        }
        if !valid {
            continue;
        }
        let transparency = scalars[4].clamp(0.0, 1.0);
        let alpha = ((1.0 - transparency) * 255.0).round() as u8;

        let u16_units: Vec<u16> = payload[name_start..after]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let Ok(decoded) = String::from_utf16(&u16_units) else {
            continue;
        };
        let trimmed = decoded.trim();
        let norm_name = if trimmed.is_empty() {
            "SolidWorks appearance".to_owned()
        } else {
            trimmed.to_owned()
        };

        let rgb = [r, g, b];
        by_name_rgb
            .entry((norm_name, rgb))
            .and_modify(|prev| {
                if alpha < *prev {
                    *prev = alpha;
                }
            })
            .or_insert(alpha);
        by_rgb
            .entry(rgb)
            .and_modify(|prev| {
                if alpha < *prev {
                    *prev = alpha;
                }
            })
            .or_insert(alpha);
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  收集零件透明度，并保留 OLE 显示列表供面外观解析。
//Params: [IN] bytes 原文件
//        [IN/OUT] display 显示列表和图形体目录核对结果
//        [OUT] segmented 是否需要重新解码跨段网格
//Result: 返回按名称及颜色索引的透明度表，分段损坏时返回错误。
#[cfg(feature = "solidworks")]
fn extract_sldprt_alphas(
    bytes: &[u8],
    display: &mut sldprt::Display,
    segmented: &mut bool,
) -> Result<(HashMap<(String, [u8; 3]), u8>, HashMap<[u8; 3], u8>), String> {
    const NATIVE_MARKER: [u8; 6] = [0x14, 0x00, 0x06, 0x00, 0x08, 0x00];
    const OLE_MAGIC: [u8; 8] = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
    const ZLB_MAGIC: [u8; 16] = [
        0x23, 0x1d, 0xd5, 0x71, 0xda, 0x81, 0x48, 0xa2, 0xa8, 0x58, 0x98, 0xb2, 0x1b, 0x89, 0xef,
        0x99,
    ];

    let mut by_name_rgb = HashMap::new();
    let mut by_rgb = HashMap::new();

    if bytes.starts_with(&OLE_MAGIC) {
        let arena = DecodeArena::new();
        let demand = DecodeDemand::at(DecodeDepth::Geometry).with_native(NativeDemand::None);
        let policy = DecodePolicy::default();
        if let Ok((ctx, root)) =
            DecodeContext::from_root_bytes_at(bytes, &arena, &policy, demand)
            && let Ok(cfb) = CompoundSnapshot::new(&ctx, root)
        {
            for entry in cfb.entries() {
                let CompoundEntry::Stream(stream) = entry else {
                    continue;
                };
                let Ok(view) = cfb.open_part(&ctx, stream) else {
                    continue;
                };
                let raw = view.window();
                if stream.path().trim_start_matches('/') == "Contents/DisplayLists__Zip" {
                    // 几何解码器只交付网格，面外观、装配记录和草图还要读取同一份解压数据。
                    display.data = cadmpeg_container::compression::explode_dcl_owned(&ctx, view)
                        .map_err(|e| format!("旧版显示列表解压失败，{e}"))?;
                    scan_visual_payload_alphas(&display.data, &mut by_name_rgb, &mut by_rgb);
                    continue;
                }
                if stream.path().ends_with("/DisplayLists__ZLB") && raw.starts_with(&ZLB_MAGIC) {
                    let (list, count) = sldprt::unpack_display(raw)
                        .ok_or("零件显示列表压缩段不完整。")?;
                    scan_visual_payload_alphas(&list, &mut by_name_rgb, &mut by_rgb);
                    // 单段网格也需要原始外观表才能还原面之间的对象引用。
                    *segmented = count > 1;
                    display.data = list;
                    continue;
                }
                if raw.len() > 24
                    && raw.starts_with(&ZLB_MAGIC)
                    && let Ok(dec) = miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(&raw[24..], 64 * 1024 * 1024)
                {
                    if stream.path().ends_with("ResolvedFeatures__ZLB") {
                        display.inspect_features(&dec);
                    }
                    scan_visual_payload_alphas(&dec, &mut by_name_rgb, &mut by_rgb);
                } else {
                    if stream.path().ends_with("ResolvedFeatures") {
                        display.inspect_features(raw);
                    }
                    scan_visual_payload_alphas(raw, &mut by_name_rgb, &mut by_rgb);
                }
            }
        }
    } else {
        // 大显示列表不参与下方辅助流解压，直接从容器校验过的内容读取透明度。
        if display.data.len() > sldprt::MAX_PAYLOAD {
            scan_visual_payload_alphas(&display.data, &mut by_name_rgb, &mut by_rgb);
        }
        let feature_suffix = (*b"ResolvedFeatures").map(|b| b.rotate_left(4));
        let mut i = 0;
        while i + 26 <= bytes.len() {
            if bytes[i..i + 6] == NATIVE_MARKER {
                let comp_sz =
                    u32::from_le_bytes(bytes[i + 14..i + 18].try_into().unwrap()) as usize;
                let uncomp_sz =
                    u32::from_le_bytes(bytes[i + 18..i + 22].try_into().unwrap()) as usize;
                let pre_sz =
                    u32::from_le_bytes(bytes[i + 22..i + 26].try_into().unwrap()) as usize;
                if comp_sz > 0
                    && uncomp_sz > 0
                    && uncomp_sz <= sldprt::MAX_PAYLOAD
                    && let Some(start) = (i + 26).checked_add(pre_sz)
                    && let Some(end) = start.checked_add(comp_sz)
                    && end <= bytes.len()
                    && let Ok(dec) = miniz_oxide::inflate::decompress_to_vec_with_limit(&bytes[start..end], uncomp_sz)
                {
                    if bytes[i + 26..start].ends_with(&feature_suffix) {
                        display.inspect_features(&dec);
                    }
                    scan_visual_payload_alphas(&dec, &mut by_name_rgb, &mut by_rgb);
                }
            }
            i += 1;
        }
    }
    Ok((by_name_rgb, by_rgb))
}

#[cfg(feature = "solidworks")]
enum AppearanceInput<'a> {
    Local(&'a [u8]),
    Parsed(view::Appearance),
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为没有独立显示面外观的网格补充透明度。
//Params: [IN/OUT] ir 已解析的零件
//        [IN] source 本地文件或按流提取的透明度
//        [IN/OUT] display 供面外观解析的完整显示列表及图形体目录核对结果
//Result: 是否需要重新解码跨段网格，分段损坏时返回错误。
#[cfg(feature = "solidworks")]
fn apply_sldprt_visual_transparency(ir: &mut CadIr, source: AppearanceInput, display: &mut sldprt::Display) -> Result<bool, String> {
    let (by_name_rgb, by_rgb, segmented) = match source {
        AppearanceInput::Local(bytes) => {
            let mut segmented = false;
            let (names, colors) = extract_sldprt_alphas(bytes, display, &mut segmented)?;
            (names, colors, segmented)
        }
        AppearanceInput::Parsed(data) => (data.names, data.colors, data.segmented),
    };
    if by_rgb.values().all(|&a| a == 255) {
        return Ok(segmented);
    }
    for appearance in &mut ir.model.appearances {
        let Some(c) = appearance.base_color else {
            continue;
        };
        if c.a.get() < 0.999 {
            continue;
        }
        let rgb = color_rgb8(c);
        let alpha = appearance
            .name
            .as_ref()
            .and_then(|n| by_name_rgb.get(&(n.clone(), rgb)).copied())
            .or_else(|| by_rgb.get(&rgb).copied())
            .unwrap_or(255);
        if alpha < 255 {
            appearance.base_color = Some(Color::from_rgba8(rgb[0], rgb[1], rgb[2], alpha));
        }
    }
    for face in &mut ir.geometry.faces {
        if let Some(c) = face.color
            && c.a.get() >= 0.999
        {
            let rgb = color_rgb8(c);
            if let Some(&alpha) = by_rgb.get(&rgb)
                && alpha < 255
            {
                face.color = Some(Color::from_rgba8(rgb[0], rgb[1], rgb[2], alpha));
            }
        }
    }
    for body in &mut ir.geometry.bodies {
        if let Some(c) = body.color
            && c.a.get() >= 0.999
        {
            let rgb = color_rgb8(c);
            if let Some(&alpha) = by_rgb.get(&rgb)
                && alpha < 255
            {
                body.color = Some(Color::from_rgba8(rgb[0], rgb[1], rgb[2], alpha));
            }
        }
    }
    Ok(segmented)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  为 Online3DViewer 解码单个零件，优先使用原软件保存的显示网格。
//Params: [IN] extension 小写扩展名，不含点号
//        [IN] bytes 原文件字节
//Result: 成功返回网格与颜色区间或独立草图，不支持、文件损坏或没有可显示几何时返回错误。
#[wasm_bindgen]
pub fn decode(extension: &str, bytes: &[u8]) -> Result<PartMesh, String> {
    match extension {
        #[cfg(feature = "inventor")]
        "ipt" => {
            let (part, sketch) = inventor::read(bytes).map_err(|e| format!("零件解析失败，{e}"))?;
            finish_inventor(part, sketch)
        }
        #[cfg(feature = "solidworks")]
        "sldprt" => {
            let (input, mut display) = if bytes.starts_with(&[0xd0, 0xcf]) {
                (std::borrow::Cow::Borrowed(bytes), sldprt::Display::default())
            } else {
                sldprt::prepare(bytes)
            };
            let part = read_part_with_display(&SldprtCodec, &input, Some(&mut display.data))
                .map_err(|e| format!("零件解析失败，{e}"))?;
            finish_sldprt(AppearanceInput::Local(bytes), display, part)
        }
        _ => Err("不支持的零件格式".into()),
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按容器请求的目录和成员范围读取三维零件。
//Params: [IN] extension 零件扩展名，[IN] source 由当前解析实例接管的文件读取器
//Result: 返回可渲染的网格，超限、读取或解析失败时拒绝打开。
#[wasm_bindgen]
pub fn decode_source(
    extension: &str,
    source: file_io::FileSource,
) -> Result<PartMesh, JsValue> {
    let file = source.bounded(256 << 20)?;
    view::part(extension, file).map_err(Into::into)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取 Inventor 自带的三角网格与外观，缺少显示网格时再细分曲面。
//Params: [IN] part 本地或受控输入解码得到的零件
//        [IN] sketch 无实体时读取的独立草图
//Result: 返回网格或草图折线，缺少可显示几何时返回错误。
#[cfg(feature = "inventor")]
fn finish_inventor(part: DecodeResult, sketch: cadmpeg_codec_inventor::SketchPreview) -> Result<PartMesh, String> {
    let (mut ir, report, _) = part.into_parts();
    if ir.geometry.faces.is_empty() && ir.model.tessellations.is_empty() && ir.geometry.bodies.is_empty() {
        return inventor::sketch_mesh(sketch);
    }
    let mut result = PartMesh::default();
    let palette = ColorPalette::from_ir(&ir);
    for mesh in &ir.model.tessellations {
        if mesh.state.is_none() && mesh.triangle_count() != 0 {
            append_mesh(&mut result, mesh, &palette, palette.resolve_mesh(mesh), DEFAULT_LIGHTING);
        }
    }
    if result.indices.is_empty() {
        normalize_spheres(&mut ir);
        result = mesh_with_display(&mut ir, false, &sketch.facets);
        // 只有完整三角形区间都使用库样式的 RGBA 才传递镜面参数，排除局部改色。
        if let Some((diffuse, specular)) = sketch.library_finish
            && result.color_values.as_slice() == diffuse
            && result.color_ranges.as_slice() == [0, (result.indices.len() / 3).saturating_sub(1) as u32]
        {
            result.specular.extend(specular);
        }
    }
    finish_mesh(result, report.losses.iter().any(|loss| loss.severity >= Severity::Error))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  恢复 SolidWorks 显示属性并生成网格。
//Params: [IN] source 外观数据，[IN] display 显示列表，[IN] part 已解析的几何和报告
//Result: 成功返回网格及告警，几何无效时返回错误。
#[cfg(feature = "solidworks")]
fn finish_sldprt(source: AppearanceInput, mut display: sldprt::Display, part: DecodeResult) -> Result<PartMesh, String> {
    let (mut ir, report, _) = part.into_parts();
    if apply_sldprt_visual_transparency(&mut ir, source, &mut display)? {
        // OLE 读取器只交付首段中的完整面，必须以整条流重新建表，不能追加分段网格。
        let (full, _, _) = read_part(&SldprtCodec, &sldprt::display_block(&display.data))
            .map_err(|e| format!("零件显示列表解析失败，{e}"))?.into_parts();
        ir.model.tessellations = full.model.tessellations;
    }
    let mut result = display_mesh(&ir, &display);
    let has_display = !display.data.is_empty() && !result.indices.is_empty();
    let incomplete = report
        .losses
        .iter()
        .any(|loss| {
            // 解码器仅凭目录类就报告未转移。只排除已显示的图形或证实为空的目录，
            // 同码的 Parasolid 网格转移失败仍需提示。
            let empty_folder = display.empty_graphics_folder == Some(true)
                && !ir.geometry.bodies.is_empty()
                && loss.message == "SolidWorks graphics body feature(s) do not transfer as B-rep geometry";
            loss.severity >= Severity::Error && !((has_display || empty_folder)
                && loss.code.namespace() == "sldprt"
                && loss.code.local_code() == "geometry.mesh-body-not-transferred")
        });
    // 显示状态可只保留原点或草图。仅在实体表明确为空且命令完整时尊重它，
    // 缓存缺失、损坏或未识别时仍从建模分区构造三角面并保留告警。
    if result.indices.is_empty() && !ir.geometry.bodies.is_empty() && !incomplete && display.has_empty_body_table() {
        sldprt::sketch::append(&display.data, &mut result, false, std::mem::take(&mut display.pictures));
        if !result.line_ends.is_empty() {
            return Ok(result);
        }
    }
    if result.indices.is_empty() {
        sldprt::restore_boundaries(&mut ir);
        normalize_spheres(&mut ir);
        result = mesh_faces(&mut ir, true);
    }
    result.solid = !ir.geometry.bodies.is_empty()
        && ir.geometry.bodies.iter().all(|body| body.kind == cadmpeg_ir::topology::BodyKind::Solid);
    if result.indices.is_empty() && ir.geometry.bodies.is_empty() && ir.geometry.faces.is_empty() {
        sldprt::sketch::append(&display.data, &mut result, false, std::mem::take(&mut display.pictures));
        if !result.line_ends.is_empty() {
            return Ok(result);
        }
        if !display.data.is_empty() && ir.model.tessellations.is_empty() {
            return Err("文件中没有可显示的三维零件或草图。".into());
        }
    }
    // 正常面网格的法线只对应三角面顶点，在添加额外的折线顶点之前检查。
    let mut result = finish_mesh(result, incomplete)?;
    result.lights = sldasm::lights::read(&display.data);
    sldprt::sketch::append(&display.data, &mut result, false, std::mem::take(&mut display.pictures));
    Ok(result)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  统一校验零件输出，缺失部分几何时向查看器传递告警。
//Params: [IN] result 解码网格，[IN] incomplete 是否存在尚未处理的解析错误
//Result: 没有三角形时返回错误，法线不完整时交给查看器重建。
fn finish_mesh(mut result: PartMesh, incomplete: bool) -> Result<PartMesh, String> {
    if result.indices.is_empty() {
        return Err("文件中没有可显示的三维零件。".into());
    }
    if incomplete {
        result.warning.push_str("部分数据无法解析，请核对原图。");
    }
    if result.normals.len() != result.positions.len() {
        result.normals.clear();
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_adjacent_same_color_ranges() {
        let mut mesh = PartMesh::default();
        let gold = Color::from_rgba8(251, 205, 68, 255);
        let red = Color::from_rgba8(255, 0, 0, 255);
        push_color_range(&mut mesh, 0, 9, Some(gold));
        push_color_range(&mut mesh, 10, 19, Some(gold));
        push_color_range(&mut mesh, 20, 24, Some(red));
        push_color_range(&mut mesh, 30, 35, Some(red));
        assert_eq!(mesh.color_ranges, vec![0, 19, 20, 24, 30, 35]);
        assert_eq!(mesh.color_values.len(), 12);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证外观记录中的透明度转换为玻璃材质的 alpha 通道。
    #[cfg(feature = "solidworks")]
    #[test]
    fn decodes_sldprt_glass_and_surface_transparency() {
        let mut payload = Vec::new();
        payload.extend_from_slice(b"moVisualProperties_c");
        payload.extend_from_slice(&0x00ff_0000u32.to_le_bytes()); // RGB(0, 0, 255)
        payload.extend_from_slice(&[0u8; 12]);
        payload.extend_from_slice(&[0xff, 0xfe, 0xff, 5]);
        for ch in "Glass".encode_utf16() {
            payload.extend_from_slice(&ch.to_le_bytes());
        }
        for scalar in [1.0f64, 1.0, 0.5, 0.4, 0.63, 0.0] {
            payload.extend_from_slice(&scalar.to_le_bytes());
        }
        payload.extend_from_slice(&[0u8; 16]);

        let mut by_name = HashMap::new();
        let mut by_rgb = HashMap::new();
        scan_visual_payload_alphas(&payload, &mut by_name, &mut by_rgb);
        assert_eq!(by_name.get(&("Glass".to_owned(), [0, 0, 255])), Some(&94));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  通过玻璃箱的显示列表、外观和配置分区校验玻璃与金属支架的透明度。
    #[cfg(feature = "solidworks")]
    #[test]
    fn glass_box_preserves_transparent_and_opaque_faces() {
        let bytes = include_bytes!("../../../tests/fixtures/glass-box.sldprt");
        let mesh = decode("sldprt", bytes).expect("玻璃箱应加载成功");
        assert_eq!(mesh.warning, "");
        let mut alphas = mesh.color_values.chunks_exact(4).map(|rgba| rgba[3]);
        assert!(alphas.clone().any(|a| (a - 0.37).abs() < 0.03), "玻璃面透明度丢失");
        assert!(alphas.any(|a| (a - 1.0).abs() < 1e-4), "金属支架应保持不透明");
    }
}
