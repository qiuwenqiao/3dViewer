// SPDX-License-Identifier: Apache-2.0
//! Typed `PmApp` document-default and rendering-style records.

use std::collections::BTreeMap;
use std::num::NonZeroUsize;

use cadmpeg_core::decode::{DecodeContext, View};
use cadmpeg_core::CodecError;
use cadmpeg_ir::appearance::{Appearance, AppearanceBinding, AppearanceTarget};
use cadmpeg_ir::ids::{AppearanceBindingId, AppearanceId, BodyId, FaceId, IdentityKey};
use cadmpeg_ir::native::native_record_id;
use cadmpeg_ir::scalar::FiniteReal;
use cadmpeg_ir::topology::Color;

use crate::assembly::count_unresolved;
use crate::pmdc::{PmDcPairedReferenceList, PmDcReference};
use crate::record_identity::{Located, RecordIdentity};
use crate::record_issue::{RecordIssue, RecordIssueFamily};
use crate::rse::{
    RecordFrameState, RecordReferenceTargets, RseInventory, SegmentBulkState, SegmentKind,
};

const DEFAULT_STYLE_TYPE: [u8; 16] = [
    0xcd, 0xec, 0xfb, 0x11, 0xd1, 0x11, 0x6b, 0x25, 0x00, 0x08, 0xeb, 0xbb, 0x21, 0xed, 0xdc, 0x09,
];
const RENDERING_STYLE_TYPE: [u8; 16] = [
    0x6f, 0xd8, 0x59, 0x67, 0xd2, 0x11, 0x38, 0x78, 0x60, 0x00, 0x94, 0xb7, 0x0b, 0x02, 0xec, 0xb0,
];
const GRAPHICS_FACE_TYPE: [u8; 16] = [
    0xa3, 0xe9, 0x94, 0x51, 0xd2, 0x11, 0x9b, 0x28, 0x60, 0x00, 0x6a, 0xb7, 0x2c, 0x39, 0xcd, 0xb0,
];
const GRAPHICS_STYLE_COLLECTION_TYPE: [u8; 16] = [
    0x07, 0x86, 0xeb, 0x48, 0xd2, 0x11, 0x0c, 0x07, 0x60, 0x00, 0xf9, 0x9a, 0xc5, 0x36, 0x1a, 0xb0,
];
const GRAPHICS_PRIMARY_COLOR_STYLE_TYPE: [u8; 16] = [
    0x0f, 0x56, 0x48, 0xaf, 0xd4, 0x11, 0xc7, 0x8d, 0x10, 0x00, 0xd5, 0x8d, 0xc0, 0x4a, 0x0a, 0xb5,
];

#[derive(Debug)]
pub(crate) struct PresentationInventory<'a> {
    pub(crate) default_styles: Vec<Located<PmAppDefaultStyle<'a>>>,
    pub(crate) rendering_styles: Vec<Located<PmAppRenderingStyle<'a>>>,
    pub(crate) graphics_faces: Vec<Located<PmGraphicsFace>>,
    pub(crate) graphics_style_collections: Vec<Located<PmGraphicsStyleCollection>>,
    pub(crate) graphics_primary_color_styles: Vec<Located<PmGraphicsPrimaryColorStyle>>,
    pub(crate) issues: Vec<RecordIssue>,
    pub(crate) reference_targets: RecordReferenceTargets,
}

#[derive(Debug)]
pub(crate) struct PmGraphicsPrimaryColorStyle {
    pub(crate) segment_version_major: u8,
    pub(crate) header_value: u32,
    pub(crate) controls: [u16; 7],
    pub(crate) color_header: [u8; 2],
    pub(crate) colors: [[cadmpeg_ir::scalar::FiniteBinary32; 4]; 4],
    pub(crate) color_tail: [u16; 2],
    pub(crate) state: u8,
    pub(crate) values: [u16; 2],
    pub(crate) terminal_state: u8,
}

#[derive(Debug)]
pub(crate) struct PmGraphicsStyleCollection {
    pub(crate) segment_version_major: u8,
    pub(crate) style_references: PmDcPairedReferenceList<[u32; 2]>,
}

#[derive(Debug)]
pub(crate) struct PmGraphicsFace {
    pub(crate) segment_version_major: u8,
    pub(crate) header_value: u32,
    pub(crate) header_id: u16,
    pub(crate) flags: u32,
    pub(crate) styles: PmDcReference,
    pub(crate) surface: PmDcReference,
    pub(crate) parent: PmDcReference,
    pub(crate) state: u32,
    pub(crate) edge_references: PmDcPairedReferenceList<[u32; 2]>,
    pub(crate) visibility_state: u8,
    pub(crate) bounds: [FiniteReal; 6],
    pub(crate) key: u32,
    pub(crate) values: [u32; 2],
}

#[derive(Debug)]
pub(crate) struct PmAppDefaultStyle<'a> {
    pub(crate) segment_version_major: u8,
    pub(crate) header_value: u32,
    pub(crate) header_id: u16,
    pub(crate) material_reference: u32,
    pub(crate) rendering_style_reference: u32,
    pub(crate) related_references: [u32; 7],
    pub(crate) state: u8,
    pub(crate) terminal_reference: u32,
    pub(crate) suffix: View<'a>,
}

#[derive(Debug)]
pub(crate) struct PmAppRenderingStyle<'a> {
    pub(crate) segment_version_major: u8,
    pub(crate) header_value: u32,
    pub(crate) header_id: u16,
    pub(crate) state: u8,
    pub(crate) flags: u16,
    pub(crate) values: [u16; 2],
    pub(crate) default_state: u32,
    pub(crate) value: u32,
    pub(crate) name_reference: u32,
    pub(crate) name: String,
    pub(crate) comment: String,
    pub(crate) long_name: String,
    pub(crate) extension: Option<RenderingStyleExtension>,
    pub(crate) suffix: View<'a>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RenderingStyleExtension {
    pub(crate) style_state: u16,
    pub(crate) style_label: String,
    pub(crate) asset_guid: String,
    pub(crate) material_id: String,
    pub(crate) asset_library_id: String,
    pub(crate) style_values: [u16; 2],
    pub(crate) guid: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum UnresolvedCause {
    GraphicsFace,
    FaceKey,
    StyleCollection,
    ColorStyle,
    Color,
}

impl UnresolvedCause {
    pub(crate) fn description(self) -> &'static str {
        match self {
            Self::GraphicsFace => "graphics face key is ambiguous",
            Self::FaceKey => "model face key is ambiguous",
            Self::StyleCollection => "style collection is missing or ambiguous",
            Self::ColorStyle => "primary color style is missing or ambiguous",
            Self::Color => "primary color is invalid",
        }
    }
}

pub(crate) struct PresentationProjection {
    pub(crate) appearances: Vec<Appearance>,
    pub(crate) bindings: Vec<AppearanceBinding>,
    pub(crate) unresolved_defaults: usize,
    pub(crate) assumed_diffuse_bindings: usize,
    pub(crate) additional_style_bindings: usize,
    pub(crate) unresolved_face_overrides: BTreeMap<UnresolvedCause, NonZeroUsize>,
}

pub(crate) fn project_bindings(
    ctx: &DecodeContext<'_>,
    inventory: &PresentationInventory<'_>,
    appearances: &[Appearance],
    bodies: &[BodyId],
    face_keys: &std::collections::HashMap<FaceId, u64>,
) -> Result<PresentationProjection, CodecError> {
    let mut projection = project_default_bindings(ctx, inventory, appearances, bodies)?;
    project_face_bindings(ctx, inventory, face_keys, &mut projection)?;
    Ok(projection)
}

/// The id of the native record of the document-default style at `identity`.
pub(crate) fn default_style_id(identity: &RecordIdentity) -> String {
    format!(
        "inventor:presentation:default-style#{}-{}",
        identity.segment_token, identity.record_ordinal
    )
}

/// The id of the native record of the graphics face at `identity`.
pub(crate) fn graphics_face_id(identity: &RecordIdentity) -> String {
    format!(
        "inventor:presentation:graphics-face#{}-{}",
        identity.segment_token, identity.record_ordinal
    )
}

// 零件浏览器中的实体条目包含独立的可见性位。历史节点和特征节点
// 也可能同名，仅使用带有效实体标记且能唯一匹配的条目。
const BROWSER_BODY_TYPE: [u8; 16] = [
    0x96, 0xdf, 0x1a, 0xdd, 0x8f, 0x4b, 0x62, 0x82, 0x09, 0x30, 0x74, 0xb9, 0xbe, 0xd6, 0xc9, 0x49,
];

// 返回是否存在浏览器明确标为可见的曲面组。
pub(crate) fn preview_bodies(
    ctx: &DecodeContext<'_>,
    document: &RseInventory<'_>,
    inventory: &PresentationInventory<'_>,
    ir: &mut cadmpeg_ir::CadIr,
    body_keys: &[cadmpeg_asm::brep::records::BodyNativeKey],
    face_keys: &std::collections::HashMap<FaceId, u64>,
) -> Result<bool, CodecError> {
    use cadmpeg_ir::topology::BodyKind;

    let mut entries = BTreeMap::new();
    let mut solid_ids = std::collections::BTreeSet::new();
    let mut solids_hidden = true;
    let mut sheet_entries = BTreeMap::new();
    let mut sheet_ids = std::collections::BTreeSet::new();
    let mut unique_ids = true;
    let mut all_hidden = true;
    for segment in &document.segments {
        if segment.kind != SegmentKind::PmBrowser {
            continue;
        }
        let SegmentBulkState::Framed(bulk) = &segment.bulk else {
            continue;
        };
        let RecordFrameState::Framed(table) = &bulk.records else {
            continue;
        };
        for record in &table.records {
            if record.type_id != BROWSER_BODY_TYPE {
                continue;
            }
            let mut cursor = Cursor::new(record.payload);
            let name = match cursor.utf16(ctx, "browser body name") {
                Ok(value) => value,
                Err(error @ CodecError::ResourceLimit(_)) => return Err(error),
                Err(_) => continue,
            };
            let Ok([flags, kind, 0, 0, numbered]) = cursor.take(5, "browser body state") else {
                continue;
            };
            let records = match (*kind, *numbered) {
                (2, 1) => {
                    unique_ids &= cursor
                        .u32("browser surface id")
                        .is_ok_and(|id| id != 0 && sheet_ids.insert(id));
                    all_hidden &= *flags == 4 && !name.is_empty();
                    &mut sheet_entries
                }
                // 未编号实体的编号槽为零，名称和隐藏位仍有效。
                // 曲面整组配对依赖唯一编号，不套用实体的名称规则。
                (4, 0) if matches!(cursor.u32("browser solid id"), Ok(0)) => {
                    solids_hidden = false;
                    &mut entries
                }
                (4, 1) => {
                    solids_hidden &= *flags == 4 && !name.is_empty()
                        && cursor.u32("browser solid id")
                            .is_ok_and(|id| id != 0 && solid_ids.insert(id));
                    &mut entries
                }
                (4, _) => {
                    solids_hidden = false;
                    continue;
                }
                _ => continue,
            };
            if matches!(*flags, 0 | 4) && !name.is_empty() {
                records
                    .entry(name)
                    .and_modify(|unique| *unique = None)
                    .or_insert(Some(*flags == 4));
            }
        }
    }
    if unique_ids && sheet_ids.is_empty() && sheet_entries.is_empty() {
        hide_construction_bodies(&mut ir.geometry, inventory, body_keys, face_keys, entries.len());
    }
    let mut counts = BTreeMap::new();
    for body in &ir.geometry.bodies {
        if let Some(name) = &body.name {
            *counts.entry(name.clone()).or_insert(0_usize) += 1;
        }
    }
    // 曲面闭合后可能具有实体拓扑。只接受唯一的浏览器曲面名，避免
    // 同名实体被误隐藏，也不能拿该曲面的编号去配对另一个无名片体。
    let is_surface = |body: &cadmpeg_ir::topology::Body| {
        body.kind == BodyKind::Sheet
            || (body.kind == BodyKind::Solid && body.name.as_ref().is_some_and(|name| {
                counts.get(name) == Some(&1)
                    && !entries.contains_key(name)
                    && sheet_entries.contains_key(name)
            }))
    };
    // 无法取得名称的片体只接受完整且一致的整组隐藏记录。
    let hide_sheets = all_hidden
        && !sheet_ids.is_empty()
        && sheet_ids.len()
            == ir.geometry.bodies.iter().filter(|b| is_surface(b)).count();
    // 改名后浏览器可能仍保存旧名。仅当编号完整唯一、数量吻合且全部隐藏时，
    // 才能脱离名称判断整组实体的状态。具有实体拓扑的曲面不参与配对。
    let hide_solids = solids_hidden && !solid_ids.is_empty()
        && solid_ids.len() == entries.len()
        && solid_ids.len() == ir.geometry.bodies.iter()
            .filter(|b| b.kind == BodyKind::Solid && !is_surface(b)).count();
    let fallback = library_style(inventory).and_then(rendering_diffuse);
    for body in &mut ir.geometry.bodies {
        let sheet = is_surface(body);
        let records = if sheet { &sheet_entries } else { &entries };
        let named_hidden = body.name.as_ref().is_some_and(|name| {
            counts.get(name) == Some(&1) && records.get(name) == Some(&Some(true))
        });
        let hidden = if sheet {
            unique_ids && (hide_sheets || named_hidden)
        } else {
            named_hidden || hide_solids && body.kind == BodyKind::Solid
                && body.name.as_ref().is_some_and(|name| counts.get(name) == Some(&1))
        };
        if hidden {
            body.visible = Some(false);
        }
        // 面覆盖及显式外观绑定在查看器中仍优先于实体色。
        body.color = body.color.or(fallback);
    }
    Ok(unique_ids && sheet_entries.values().any(|value| *value == Some(false)))
}

// ASM 还会保存倒圆等操作的中间体，体和面均为负键。仅当浏览器没有
// 独立曲面、当前实体的所有面都能与 PmGraphics 对应时，才排除这些中间体。
fn hide_construction_bodies(
    geometry: &mut cadmpeg_ir::document::Topology,
    inventory: &PresentationInventory<'_>,
    body_keys: &[cadmpeg_asm::brep::records::BodyNativeKey],
    face_keys: &std::collections::HashMap<FaceId, u64>,
    browser_solids: usize,
) {
    use cadmpeg_ir::topology::BodyKind;
    use std::collections::{HashMap, HashSet};

    if !body_keys.iter().any(|k| k.asm_body_key.is_none()) || face_keys.is_empty() {
        return;
    }
    let mut keyed: HashMap<_, _> = body_keys.iter()
        .map(|k| (&k.body, k.asm_body_key.is_some())).collect();
    if keyed.len() != geometry.bodies.len() {
        return;
    }
    for body in &geometry.bodies {
        if body.kind == BodyKind::Wire {
            keyed.remove(&body.id);
            continue;
        }
        match keyed.get(&body.id) {
            Some(true) if body.kind == BodyKind::Solid => {}
            Some(false) if body.name.is_none() && body.visible.is_none()
                && matches!(body.kind, BodyKind::Sheet | BodyKind::Solid) => {}
            _ => return,
        }
    }
    let current = keyed.values().filter(|v| **v).count();
    if current == 0 || current < browser_solids {
        return;
    }
    let displayed: HashSet<_> = inventory.graphics_faces.iter().map(|f| u64::from(f.key)).collect();
    let regions: HashMap<_, _> = geometry.regions.iter().map(|r| (&r.id, &r.body)).collect();
    let shells: HashMap<_, _> = geometry.shells.iter()
        .filter_map(|s| Some((&s.id, *regions.get(&s.region)?))).collect();
    let mut matched = HashSet::new();
    for face in &geometry.faces {
        let Some(&body) = shells.get(&face.shell) else { return };
        match (keyed.get(body), face_keys.get(&face.id)) {
            (Some(true), Some(key)) if displayed.contains(key) => {
                matched.insert(body);
            }
            (Some(false), None) => {}
            _ => return,
        }
    }
    if matched.len() == current {
        for body in &mut geometry.bodies {
            if keyed.get(&body.id) == Some(&false) {
                body.visible = Some(false);
            }
        }
    }
}

fn default_style<'a>(
    inventory: &'a PresentationInventory<'_>,
) -> Option<(&'a RecordIdentity, &'a PmAppRenderingStyle<'a>)> {
    let [default] = inventory.default_styles.as_slice() else {
        return None;
    };
    let ordinal = inventory.reference_targets.resolve(
        default.identity.segment_token.as_str(),
        default.rendering_style_reference,
    )?;
    let mut styles = inventory.rendering_styles.iter().filter(|style| {
        style.identity.segment_token == default.identity.segment_token
            && style.identity.record_ordinal == ordinal
    });
    let style = styles.next()?;
    styles.next().is_none().then_some((&default.identity, style))
}

// 库样式可只有材料标识而无内嵌 Protein 资产。
fn library_style<'a>(
    inventory: &'a PresentationInventory<'_>,
) -> Option<&'a PmAppRenderingStyle<'a>> {
    let (_, style) = default_style(inventory)?;
    if style.segment_version_major > 16 {
        let extension = style.extension.as_ref()?;
        if !extension.asset_guid.is_empty() || extension.material_id.is_empty() {
            return None;
        }
    }
    Some(style)
}

fn rendering_diffuse(style: &PmAppRenderingStyle<'_>) -> Option<Color> {
    let bytes = style.suffix.window();
    if legacy_block_len(style.segment_version_major) == 0 {
        return diffuse(bytes);
    }
    // 旧版每组 RGBA 后均保存本组长度，长度不能作为下一组的红色分量。
    let mut rgba = [0; 64];
    for (dst, group) in rgba.chunks_exact_mut(16).zip(bytes.get(..80)?.chunks_exact(20)) {
        if group[16..] != 16_u32.to_le_bytes() {
            return None;
        }
        dst.copy_from_slice(&group[..16]);
    }
    diffuse(&rgba)
}

// 镜面 RGB 独立于漫反射，不能通过提高深色零件的底色代替反射。
pub(crate) fn library_finish(inventory: &PresentationInventory<'_>) -> Option<([f32; 4], [f32; 4])> {
    let style = library_style(inventory)?;
    let color = rendering_diffuse(style)?;
    let bytes = style.suffix.window();
    let stride = 16 + legacy_block_len(style.segment_version_major);
    let read = |i: usize| Some(f32::from_le_bytes(bytes.get(i..i + 4)?.try_into().ok()?));
    let specular = [
        read(2 * stride)?,
        read(2 * stride + 4)?,
        read(2 * stride + 8)?,
        read(4 * stride)?,
    ];
    if !(0.0..=100.0).contains(&specular[3]) || specular[3] == 0.0
        || specular[..3].iter().all(|x| *x == 0.0)
    {
        return None;
    }
    Some(([color.r, color.g, color.b, color.a].map(|v| v.get() as f32), specular))
}

fn diffuse(bytes: &[u8]) -> Option<Color> {
    let rgba = bytes.get(..64)?;
    let mut values = [0.0; 16];
    for (value, bytes) in values.iter_mut().zip(rgba.chunks_exact(4)) {
        *value = f64::from(f32::from_le_bytes(bytes.try_into().ok()?));
        if !(0.0..=1.0).contains(value) {
            return None;
        }
    }
    Color::new(values[4], values[5], values[6], values[7])
}

// 组节点引用颜色集合，命名覆盖表通过 ASM 面键指定渲染样式。
// 显式覆盖优先于组色，同名样式与重复面键不猜测归属。
pub(crate) fn preview_colors(
    ctx: &DecodeContext<'_>,
    document: &RseInventory<'_>,
    inventory: &PresentationInventory<'_>,
    ir: &mut cadmpeg_ir::CadIr,
    keys: &std::collections::HashMap<FaceId, u64>,
    face_colors: &std::collections::HashMap<FaceId, Color>,
    visible_surfaces: bool,
) -> Result<(), CodecError> {
    const GROUP: [u8; 16] = [
        0xcf, 0xac, 0x9e, 0xa7, 0xd1, 0x11, 0x81, 0xc2, 0x60, 0x00, 0xa3, 0x8a, 0xb4, 0x6b, 0xce,
        0xb0,
    ];
    const COLOR: [u8; 16] = [
        0x08, 0x86, 0xeb, 0x48, 0xd2, 0x11, 0x0c, 0x07, 0x60, 0x00, 0xf9, 0x9a, 0xc5, 0x36, 0x1a,
        0xb0,
    ];
    const OVERRIDES: [u8; 16] = [
        0x38, 0xe5, 0xcb, 0x46, 0x14, 0x4e, 0xcf, 0x3c, 0x14, 0x2c, 0xa1, 0x82, 0x35, 0x82, 0xbf,
        0x31,
    ];
    let has_default = library_style(inventory).and_then(rendering_diffuse).or_else(|| {
        let binding = ir.model.appearance_bindings.iter().find(|binding| {
            matches!(binding.target.entity, AppearanceTarget::Body(_))
        })?;
        let appearance = ir.model.appearances.iter_mut().find(|a| a.id == binding.appearance)?;
        // 匹配到文档默认资产但缺少本色时，取绑定该资产的显示样式的漫反射色。
        if appearance.base_color.is_none() {
            appearance.base_color = default_style(inventory).and_then(|(_, s)| rendering_diffuse(s));
        }
        appearance.base_color
    }).is_some();
    let mut styles = BTreeMap::new();
    for style in &inventory.rendering_styles {
        // 表面处理保存内部样式名，显示名可能已随文档语言本地化。
        // 两个名字指向同一条记录时只登记一次，不猜测重名样式。
        let internal = style.extension.as_ref()
            .and_then(|ext| ext.style_label.strip_prefix("1:")?.strip_suffix('\n'))
            .filter(|name| !name.is_empty() && *name != style.name);
        let glazing = style.extension.as_ref()
            .is_some_and(|ext| ext.material_id.starts_with("Glazing-"));
        let finish = rendering_diffuse(style).map(|color| (color, glazing));
        for name in std::iter::once(style.name.as_str()).chain(internal) {
            styles.entry(name)
                .and_modify(|v| *v = None)
                .or_insert(finish);
        }
    }
    // 表面处理可以只引用 InventorMaterialLibrary 的内部名，文档没有
    // 对应的渲染样式。仅补齐已核实的库色，保留文档定义和重名冲突。
    const INVENTOR_LIBRARY: &str = "AFEFC330-5E61-4E24-814F-AE810148B79D";
    let mut libraries = inventory.rendering_styles.iter()
        .filter_map(|style| style.extension.as_ref())
        .map(|ext| ext.asset_library_id.as_str())
        .filter(|id| !id.is_empty());
    if libraries.next() == Some(INVENTOR_LIBRARY) && libraries.all(|id| id == INVENTOR_LIBRARY) {
        for (name, color) in [
            ("Red", Color::new(0.7, 0.0, 0.0, 1.0)), // Paint-046
            ("Yellow", Color::new(0.867, 0.867, 0.05, 1.0)), // Paint-079
        ] {
            styles.entry(name).or_insert(color.map(|c| (c, false)));
        }
    }
    let mut counts = BTreeMap::new();
    for key in keys.values() {
        *counts.entry(*key).or_insert(0_usize) += 1;
    }
    let mut mapped = BTreeMap::new();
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
        let resolve = |r| inventory.reference_targets.resolve(token, r);
        let mut groups = BTreeMap::new();
        let mut colors = BTreeMap::new();
        let mut named = BTreeMap::new();
        for record in &table.records {
            let data = record.payload.window();
            match record.type_id {
                GROUP if data.len() >= 26 && data[8..10] == [0, 16] => {
                    let style = u32::from_le_bytes([data[10], data[11], data[12], data[13]]);
                    if let Some(id) = resolve(style) {
                        groups.insert(record.ordinal, id);
                    }
                }
                COLOR if data.len() == 89 => {
                    if let Some(c) = group_color(data, has_default) {
                        colors.insert(record.ordinal, c);
                    }
                }
                OVERRIDES if data.starts_with(&[1, 0, 0, 0, 0]) => {
                    let version = segment.registry.map(|join| join.version_major);
                    match style_names(ctx, record.payload, version) {
                        Ok(pairs) => {
                            for (key, name) in pairs {
                                if let Some(&Some(c)) = styles.get(name.as_str()) {
                                    named
                                        .entry(key)
                                        .and_modify(|v| *v = None)
                                        .or_insert(Some(c));
                                }
                            }
                        }
                        Err(error @ CodecError::ResourceLimit(_)) => return Err(error),
                        Err(_) => continue,
                    }
                }
                _ => {}
            }
        }
        let mut inherited = BTreeMap::new();
        for collection in &inventory.graphics_style_collections {
            if collection.identity.segment_token.as_str() != token {
                continue;
            }
            let mut channels = collection
                .style_references
                .references()
                .iter()
                .filter_map(|r| colors.get(&resolve(r.index())?));
            if let (Some(&color), None) = (channels.next(), channels.next()) {
                inherited.insert(collection.identity.record_ordinal, color);
            }
        }
        for face in &inventory.graphics_faces {
            if face.identity.segment_token.as_str() != token {
                continue;
            }
            let group = resolve(face.parent.index())
                .and_then(|ord| groups.get(&ord))
                .and_then(|id| inherited.get(id))
                .copied();
            let local = named.get(&face.key).copied().flatten();
            mapped
                .entry(u64::from(face.key))
                .and_modify(|v| *v = None)
                .or_insert(Some((local, group, face.styles.index() != 0)));
        }
    }
    for face in &mut ir.geometry.faces {
        let Some(key) = keys.get(&face.id) else {
            continue;
        };
        if counts.get(key) == Some(&1) {
            if let Some(&Some((local, group, has_face_style))) = mapped.get(key) {
                // ASM 面可能保留导入时的旧色。预览优先使用当前面绑定，
                // 无独立样式才继承组色。未解析的面样式保留原几何色。
                let color = if has_face_style {
                    face_colors.get(&face.id).copied().or(face.color)
                } else {
                    group.or(face.color)
                };
                // 显式玻璃表面处理使用玻璃材质的不透明度，透过前镜片可以看到后镜片。
                // 普通面着色和实体组仍按原有的不透明度规则合成。
                face.color = match local {
                    Some((glass, true)) => Some(glass),
                    _ => preview_color(local.map(|(c, _)| c), color, group, visible_surfaces),
                };
            }
        }
    }
    Ok(())
}

fn group_color(data: &[u8], has_default: bool) -> Option<Color> {
    // 头值为 2、3 的组色都可能缓存切换材质前的颜色。有文档外观时
    // 由查看器解析当前颜色和独立存放的透明度，否则保留组色。
    if has_default && matches!(data, [2 | 3, 0, 0, 0, ..]) {
        return None;
    }
    diffuse(data.get(20..)?)
}

fn preview_color(
    local: Option<Color>,
    face: Option<Color>,
    group: Option<Color>,
    visible_surfaces: bool,
) -> Option<Color> {
    // Inventor 实体上的局部面/特征外观只提供颜色，不能单独把实体
    // 变透明。曲面组仍保留面自身的半透明外观。
    let mut color = local.or(face).or(group)?;
    if !visible_surfaces && color.a.get() < 1.0 {
        return Color::new(color.r.get(), color.g.get(), color.b.get(), group.map_or(1.0, |g| g.a.get()));
    }
    if let Some(group) = group.filter(|_| visible_surfaces && color.a.get() == 1.0) {
        color.a = group.a;
    }
    Some(color)
}

fn style_names(
    ctx: &DecodeContext<'_>,
    payload: View<'_>,
    version: Option<u8>,
) -> Result<Vec<(u32, String)>, CodecError> {
    let mut cursor = Cursor::new(payload);
    cursor.skip(9, "override header")?;
    if cursor.u32("override list")? != 0x30000002 || cursor.u32("override state")? != 0 {
        return Err(CodecError::malformed("unsupported face override list"));
    }
    let mut pairs = Vec::new();
    for _ in 0..cursor.u32("override count")? {
        let key = cursor.u32("override face")?;
        let name = cursor.utf16(ctx, "override style name")?;
        pairs.push((key, name));
    }
    // PmGraphics 28 的列表在最后一个名字结束，29 多一个状态字节。
    let footer = match version {
        Some(28) => 0,
        Some(29) => 5,
        _ => 4,
    };
    cursor.zeroes(footer, "override footer")?;
    if !cursor.remainder()?.window().is_empty() {
        return Err(CodecError::malformed("trailing face override bytes"));
    }
    Ok(pairs)
}

fn project_default_bindings(
    ctx: &DecodeContext<'_>,
    inventory: &PresentationInventory<'_>,
    appearances: &[Appearance],
    bodies: &[BodyId],
) -> Result<PresentationProjection, CodecError> {
    let Some((identity, style)) = default_style(inventory) else {
        return Ok(PresentationProjection {
            appearances: Vec::new(),
            bindings: Vec::new(),
            assumed_diffuse_bindings: 0,
            additional_style_bindings: 0,
            unresolved_defaults: usize::from(!inventory.default_styles.is_empty()),
            unresolved_face_overrides: BTreeMap::new(),
        });
    };
    let Some(asset_guid) = style
        .extension
        .as_ref()
        .map(|extension| extension.asset_guid.as_str())
        .filter(|value| !value.is_empty())
    else {
        return Ok(PresentationProjection {
            appearances: Vec::new(),
            bindings: Vec::new(),
            assumed_diffuse_bindings: 0,
            additional_style_bindings: 0,
            unresolved_defaults: 1,
            unresolved_face_overrides: BTreeMap::new(),
        });
    };
    let library_id = style
        .extension
        .as_ref()
        .map(|extension| extension.asset_library_id.as_str());
    let matches = appearances
        .iter()
        .filter(|appearance| {
            appearance
                .asset_guid
                .as_deref()
                .is_some_and(|value| value.eq_ignore_ascii_case(asset_guid))
        })
        .filter(|appearance| match library_id {
            Some(value) if !value.is_empty() => appearance
                .library_id
                .as_deref()
                .is_some_and(|library| library.eq_ignore_ascii_case(value)),
            _ => true,
        })
        .collect::<Vec<_>>();
    if matches.len() != 1 {
        return Ok(PresentationProjection {
            appearances: Vec::new(),
            bindings: Vec::new(),
            assumed_diffuse_bindings: 0,
            additional_style_bindings: 0,
            unresolved_defaults: 1,
            unresolved_face_overrides: BTreeMap::new(),
        });
    }
    let appearance = &matches[0].id;
    let mut bindings = Vec::new();
    for body in bodies {
        ctx.charge_entities(1, "project Inventor default appearance binding")?;
        bindings.push(AppearanceBinding {
            id: AppearanceBindingId::compose(
                &cadmpeg_ir::identity_namespace!("inventor", "presentation", "body-default"),
                short_digest_key(body.as_str().as_bytes()),
            ),
            target: AppearanceTarget::Body(body.clone()).into(),
            appearance: appearance.clone(),
            precedence: None,
            source_entity_id: None,
            visible: None,
            channels: BTreeMap::default(),
            native_ref: native_record_id(default_style_id(identity)),
        });
    }
    Ok(PresentationProjection {
        appearances: Vec::new(),
        bindings,
        assumed_diffuse_bindings: 0,
        additional_style_bindings: 0,
        unresolved_defaults: 0,
        unresolved_face_overrides: BTreeMap::new(),
    })
}

fn project_face_bindings(
    ctx: &DecodeContext<'_>,
    inventory: &PresentationInventory<'_>,
    face_keys: &std::collections::HashMap<FaceId, u64>,
    projection: &mut PresentationProjection,
) -> Result<(), CodecError> {
    if face_keys.is_empty() {
        return Ok(());
    }
    let mut key_counts = std::collections::HashMap::new();
    for key in face_keys.values() {
        *key_counts.entry(*key).or_insert(0_usize) += 1;
    }
    let mut appearance_ids = std::collections::HashMap::<(&str, u32), AppearanceId>::new();
    let mut ordered_face_keys = face_keys.iter().collect::<Vec<_>>();
    ordered_face_keys.sort_unstable_by_key(|(left, _)| *left);
    // Keep a unique face or a duplicate tombstone. Duplicate groups also keep
    // whether any record has a style, which determines the reported omission.
    let mut graphics_faces =
        std::collections::HashMap::<u64, (Option<&Located<PmGraphicsFace>>, bool)>::new();
    for face in &inventory.graphics_faces {
        let has_style = face.styles.index() != 0;
        graphics_faces
            .entry(u64::from(face.key))
            .and_modify(|(unique, any_style)| {
                *unique = None;
                *any_style |= has_style;
            })
            .or_insert((Some(face), has_style));
    }
    for (face_id, key) in ordered_face_keys {
        let Some((graphics_face, any_style)) = graphics_faces.get(key) else {
            continue;
        };
        let Some(graphics_face) = graphics_face else {
            if *any_style {
                count_unresolved(
                    &mut projection.unresolved_face_overrides,
                    UnresolvedCause::GraphicsFace,
                )?;
            }
            continue;
        };
        if graphics_face.styles.index() == 0 {
            continue;
        }
        let collection_ordinal = inventory.reference_targets.resolve(
            graphics_face.identity.segment_token.as_str(),
            graphics_face.styles.index(),
        );
        if key_counts.get(key) != Some(&1) {
            count_unresolved(
                &mut projection.unresolved_face_overrides,
                UnresolvedCause::FaceKey,
            )?;
            continue;
        }
        let mut collections = Vec::new();
        for collection in &inventory.graphics_style_collections {
            if collection.identity.segment_token == graphics_face.identity.segment_token
                && Some(collection.identity.record_ordinal) == collection_ordinal
            {
                collections.push(collection);
            }
        }
        if collections.len() != 1 {
            count_unresolved(
                &mut projection.unresolved_face_overrides,
                UnresolvedCause::StyleCollection,
            )?;
            continue;
        }
        let collection = collections[0];
        let mut color_styles = Vec::new();
        let mut additional_styles = false;
        for ordinal in collection
            .style_references
            .references()
            .iter()
            .filter_map(|reference| {
                inventory.reference_targets.resolve(
                    collection.identity.segment_token.as_str(),
                    reference.index(),
                )
            })
        {
            let mut primary = false;
            for style in &inventory.graphics_primary_color_styles {
                if style.identity.segment_token == collection.identity.segment_token
                    && style.identity.record_ordinal == ordinal
                {
                    primary = true;
                    color_styles.push(style);
                }
            }
            additional_styles |= !primary;
        }
        if color_styles.len() != 1 {
            count_unresolved(
                &mut projection.unresolved_face_overrides,
                UnresolvedCause::ColorStyle,
            )?;
            continue;
        }
        let style = color_styles[0];
        let [r, g, b, a] = style.colors[1].map(cadmpeg_ir::scalar::FiniteBinary32::get);
        let Some(color) = Color::new(f64::from(r), f64::from(g), f64::from(b), f64::from(a)) else {
            count_unresolved(
                &mut projection.unresolved_face_overrides,
                UnresolvedCause::Color,
            )?;
            continue;
        };
        let appearance_key = (
            style.identity.segment_token.as_str(),
            style.identity.record_ordinal,
        );
        let appearance_id = if let Some(id) = appearance_ids.get(&appearance_key) {
            id.clone()
        } else {
            ctx.charge_entities(1, "project Inventor face appearance")?;
            let id = AppearanceId::compose(
                &cadmpeg_ir::identity_namespace!("inventor", "presentation", "face-color"),
                style.identity.key()?,
            );
            projection.appearances.push(Appearance {
                id: id.clone(),
                name: None,
                asset_guid: None,
                library_id: None,
                visual_guid: None,
                physical_token: None,
                schema: Some("InventorPrimaryColorStyle".into()),
                category: None,
                base_color: Some(color),
                properties: BTreeMap::new(),
                textures: Vec::new(),
            });
            appearance_ids.insert(appearance_key, id.clone());
            id
        };
        ctx.charge_entities(1, "project Inventor face appearance binding")?;
        projection.assumed_diffuse_bindings += 1;
        projection.additional_style_bindings += usize::from(additional_styles);
        projection.bindings.push(AppearanceBinding {
            id: AppearanceBindingId::compose(
                &cadmpeg_ir::identity_namespace!("inventor", "presentation", "face-override"),
                short_digest_key(face_id.as_str().as_bytes()),
            ),
            target: AppearanceTarget::Face(face_id.clone()).into(),
            appearance: appearance_id,
            precedence: None,
            source_entity_id: None,
            visible: None,
            channels: BTreeMap::new(),
            native_ref: native_record_id(graphics_face_id(&graphics_face.identity)),
        });
    }
    Ok(())
}

pub(crate) fn inventory<'a>(
    ctx: &DecodeContext<'a>,
    document: &RseInventory<'a>,
) -> Result<PresentationInventory<'a>, CodecError> {
    let mut default_styles = Vec::new();
    let mut rendering_styles = Vec::new();
    let mut graphics_faces = Vec::new();
    let mut graphics_style_collections = Vec::new();
    let mut graphics_primary_color_styles = Vec::new();
    let mut issues = Vec::new();
    let mut reference_targets = RecordReferenceTargets::default();
    for segment in &document.segments {
        if !matches!(segment.kind, SegmentKind::PmApp | SegmentKind::PmGraphics) {
            continue;
        }
        let Some(version) = segment.registry.map(|join| join.version_major) else {
            continue;
        };
        let SegmentBulkState::Framed(bulk) = &segment.bulk else {
            continue;
        };
        let RecordFrameState::Framed(table) = &bulk.records else {
            continue;
        };
        reference_targets.add_segment(
            segment.pair.token.as_str(),
            version,
            table.records.iter().map(|record| record.ordinal),
        );
        for record in &table.records {
            let token = segment.pair.token.key();
            let ordinal = record.ordinal;
            let parsed = match record.type_id {
                DEFAULT_STYLE_TYPE => parse_default_style(record.payload, version).map(|value| {
                    push_presentation_record(
                        &mut default_styles,
                        value,
                        record.type_id,
                        token,
                        ordinal,
                    );
                }),
                RENDERING_STYLE_TYPE => {
                    parse_rendering_style(ctx, record.payload, version).map(|value| {
                        push_presentation_record(
                            &mut rendering_styles,
                            value,
                            record.type_id,
                            token,
                            ordinal,
                        );
                    })
                }
                GRAPHICS_FACE_TYPE if segment.kind == SegmentKind::PmGraphics => {
                    parse_graphics_face(record.payload, version).map(|value| {
                        push_presentation_record(
                            &mut graphics_faces,
                            value,
                            record.type_id,
                            token,
                            ordinal,
                        );
                    })
                }
                GRAPHICS_STYLE_COLLECTION_TYPE if segment.kind == SegmentKind::PmGraphics => {
                    parse_graphics_style_collection(record.payload, version).map(|value| {
                        push_presentation_record(
                            &mut graphics_style_collections,
                            value,
                            record.type_id,
                            token,
                            ordinal,
                        );
                    })
                }
                GRAPHICS_PRIMARY_COLOR_STYLE_TYPE if segment.kind == SegmentKind::PmGraphics => {
                    parse_graphics_primary_color_style(record.payload, version).map(|value| {
                        push_presentation_record(
                            &mut graphics_primary_color_styles,
                            value,
                            record.type_id,
                            token,
                            ordinal,
                        );
                    })
                }
                _ => continue,
            };
            if let Err(error) = parsed {
                if matches!(error, CodecError::ResourceLimit(_)) {
                    return Err(error);
                }
                ctx.charge_entities(1, "admit Inventor presentation issue")?;
                issues.push(RecordIssue {
                    family: RecordIssueFamily::Presentation,
                    segment_token: segment.pair.token.key().clone(),
                    record_ordinal: record.ordinal,
                    detail: crate::issue_detail(error)?,
                });
            }
        }
    }
    Ok(PresentationInventory {
        default_styles,
        rendering_styles,
        graphics_faces,
        graphics_style_collections,
        graphics_primary_color_styles,
        issues,
        reference_targets,
    })
}

fn push_presentation_record<T>(
    records: &mut Vec<Located<T>>,
    value: T,
    type_id: [u8; 16],
    token: &IdentityKey,
    ordinal: u32,
) {
    records.push(Located::new(
        value,
        crate::record_identity::RecordTypeId::from_bytes(type_id),
        token.clone(),
        ordinal,
    ));
}

fn parse_graphics_primary_color_style(
    source: View<'_>,
    version: u8,
) -> Result<PmGraphicsPrimaryColorStyle, CodecError> {
    let mut cursor = Cursor::new(source);
    cursor.skip(
        legacy_block_len(version),
        "graphics primary-color legacy prefix",
    )?;
    let header_value = cursor.u32("graphics primary-color header value")?;
    cursor.skip(
        legacy_block_len(version),
        "graphics primary-color legacy header padding",
    )?;
    let mut controls = [0; 7];
    for value in &mut controls {
        *value = cursor.u16("graphics primary-color control")?;
    }
    cursor.skip(
        legacy_block_len(version),
        "graphics primary-color legacy color prefix",
    )?;
    let color_header = [
        cursor.u8("graphics primary-color header 0")?,
        cursor.u8("graphics primary-color header 1")?,
    ];
    let mut colors = [[cadmpeg_ir::scalar::FiniteBinary32::ZERO; 4]; 4];
    for color in &mut colors {
        for component in color {
            *component = cursor.finite_f32("graphics primary-color component")?;
        }
        cursor.skip(
            legacy_block_len(version),
            "graphics primary-color legacy component padding",
        )?;
    }
    let color_tail = [
        cursor.u16("graphics primary-color tail 0")?,
        cursor.u16("graphics primary-color tail 1")?,
    ];
    cursor.skip(
        legacy_block_len(version),
        "graphics primary-color legacy tail padding",
    )?;
    let state = cursor.u8("graphics primary-color state")?;
    let values = [
        cursor.u16("graphics primary-color value 0")?,
        cursor.u16("graphics primary-color value 1")?,
    ];
    cursor.skip(
        legacy_block_len(version),
        "graphics primary-color legacy value padding",
    )?;
    let terminal_state = cursor.u8("graphics primary-color terminal state")?;
    let suffix = cursor.remainder()?;
    if !suffix.window().is_empty() {
        return Err(CodecError::malformed(format_args!(
            "PmGraphics primary-color record has {} trailing bytes",
            suffix.window().len()
        )));
    }
    Ok(PmGraphicsPrimaryColorStyle {
        segment_version_major: version,
        header_value,
        controls,
        color_header,
        colors,
        color_tail,
        state,
        values,
        terminal_state,
    })
}

fn parse_graphics_style_collection(
    source: View<'_>,
    version: u8,
) -> Result<PmGraphicsStyleCollection, CodecError> {
    let mut cursor = Cursor::new(source);
    cursor.skip(
        legacy_block_len(version),
        "graphics-style collection legacy prefix",
    )?;
    let style_references = cursor.reference_list("graphics-style collection")?;
    let suffix = cursor.remainder()?;
    if !suffix.window().is_empty() {
        return Err(CodecError::malformed(format_args!(
            "PmGraphics style-collection record has {} trailing bytes",
            suffix.window().len()
        )));
    }
    Ok(PmGraphicsStyleCollection {
        segment_version_major: version,
        style_references,
    })
}

fn parse_graphics_face(source: View<'_>, version: u8) -> Result<PmGraphicsFace, CodecError> {
    let mut cursor = Cursor::new(source);
    let header_value = cursor.u32("graphics-face header value")?;
    let header_id = cursor.u16("graphics-face header id")?;
    cursor.skip(
        legacy_block_len(version),
        "graphics-face legacy header padding",
    )?;
    let flags = cursor.u32("graphics-face flags")?;
    let styles = cursor.node_reference("graphics-face styles reference")?;
    let surface = cursor.node_reference("graphics-face surface reference")?;
    let parent = cursor.node_reference("graphics-face parent reference")?;
    let state = cursor.u32("graphics-face state")?;
    cursor.skip(
        legacy_block_len(version),
        "graphics-face legacy object padding",
    )?;
    let edge_references = cursor.reference_list("graphics-face edge list")?;
    let visibility_state = cursor.u8("graphics-face visibility state")?;
    cursor.skip(
        legacy_block_len(version) * 2,
        "graphics-face legacy visibility padding",
    )?;
    let mut bounds = [FiniteReal::ZERO; 6];
    for value in &mut bounds {
        *value = cursor.finite_f64("graphics-face bound")?;
    }
    cursor.skip(
        legacy_block_len(version),
        "graphics-face legacy bounds padding",
    )?;
    let key = cursor.u32("graphics-face key")?;
    // 图形面到版本 12 仍只有一个尾值，默认样式的版本分界不同。
    let values = [
        cursor.u32("graphics-face value 0")?,
        if version <= 12 {
            0
        } else {
            cursor.u32("graphics-face value 1")?
        },
    ];
    let suffix = cursor.remainder()?;
    if !suffix.window().is_empty() {
        return Err(CodecError::malformed(format_args!(
            "PmGraphics face record has {} trailing bytes",
            suffix.window().len()
        )));
    }
    Ok(PmGraphicsFace {
        segment_version_major: version,
        header_value,
        header_id,
        flags,
        styles,
        surface,
        parent,
        state,
        edge_references,
        visibility_state,
        bounds,
        key,
        values,
    })
}

/// Field names of the seven related references a default style states, in
/// wire order.
const RELATED_REFERENCE_FIELDS: [&str; 7] = [
    "default-style related reference 0",
    "default-style related reference 1",
    "default-style related reference 2",
    "default-style related reference 3",
    "default-style related reference 4",
    "default-style related reference 5",
    "default-style related reference 6",
];

fn parse_default_style(source: View<'_>, version: u8) -> Result<PmAppDefaultStyle<'_>, CodecError> {
    let mut cursor = Cursor::new(source);
    let header_value = cursor.u32("default-style header value")?;
    let header_id = cursor.u16("default-style header id")?;
    cursor.skip(
        legacy_block_len(version),
        "default-style legacy header padding",
    )?;
    let material_reference = cursor.reference("default-style material reference")?;
    let rendering_style_reference = cursor.reference("default-style rendering reference")?;
    let mut related_references = [0; RELATED_REFERENCE_FIELDS.len()];
    for (field, reference) in RELATED_REFERENCE_FIELDS
        .into_iter()
        .zip(related_references.iter_mut())
    {
        *reference = cursor.reference(field)?;
    }
    let state = cursor.u8("default-style state")?;
    // Segment major versions 11 through 14 store one more record reference
    // after the state. Major versions 10 and below do not.
    if version > COMPACT_FORM_MAX_MAJOR {
        cursor.skip(
            legacy_block_len(version),
            "default-style legacy state reference",
        )?;
    }
    if version == 15 {
        cursor.skip(4, "default-style version-15 padding")?;
    }
    let terminal_reference = cursor.reference("default-style terminal reference")?;
    if version > 19 {
        cursor.zeroes(8, "default-style suffix padding")?;
    }
    let suffix = cursor.remainder()?;
    if !suffix.window().is_empty() {
        return Err(CodecError::malformed(format_args!(
            "PmApp default-style record has {} trailing bytes",
            suffix.window().len()
        )));
    }
    Ok(PmAppDefaultStyle {
        segment_version_major: version,
        header_value,
        header_id,
        material_reference,
        rendering_style_reference,
        related_references,
        state,
        terminal_reference,
        suffix,
    })
}

fn parse_rendering_style<'a>(
    ctx: &DecodeContext<'a>,
    source: View<'a>,
    version: u8,
) -> Result<PmAppRenderingStyle<'a>, CodecError> {
    let mut cursor = Cursor::new(source);
    let header_value = cursor.u32("rendering-style header value")?;
    let header_id = cursor.u16("rendering-style header id")?;
    cursor.skip(
        legacy_block_len(version),
        "rendering-style legacy header padding",
    )?;
    let state = cursor.u8("rendering-style state")?;
    let flags = cursor.u16("rendering-style flags")?;
    if version > 23 {
        cursor.zeroes(2, "rendering-style alignment padding")?;
    }
    let values = [
        cursor.u16("rendering-style value 0")?,
        cursor.u16("rendering-style value 1")?,
    ];
    let default_state = cursor.u32("rendering-style default state")?;
    let value = cursor.u32("rendering-style value")?;
    let name_reference = cursor.reference("rendering-style name reference")?;
    let name = cursor.utf16(ctx, "rendering-style name")?;
    let comment = if version < 17 {
        let value = cursor.utf16(ctx, "rendering-style comment")?;
        let _comment_state = cursor.u16("rendering-style comment state")?;
        value
    } else {
        String::new()
    };
    let long_name = cursor.utf16(ctx, "rendering-style long name")?;
    cursor.skip(
        legacy_block_len(version),
        "rendering-style legacy name padding",
    )?;
    let extension = if version > 16 {
        let style_state = cursor.u16("rendering-style style state")?;
        let style_label = cursor.utf16(ctx, "rendering-style text 0")?;
        let asset_guid = cursor.utf16(ctx, "rendering-style text 1")?;
        let material_id = cursor.utf16(ctx, "rendering-style text 2")?;
        let asset_library_id = cursor.utf16(ctx, "rendering-style text 3")?;
        let style_values = [
            cursor.u16("rendering-style style value 0")?,
            cursor.u16("rendering-style style value 1")?,
        ];
        let guid = cursor.guid("rendering-style guid")?;
        Some(RenderingStyleExtension {
            style_state,
            style_label,
            asset_guid,
            material_id,
            asset_library_id,
            style_values,
            guid,
        })
    } else {
        None
    };
    let suffix = cursor.remainder()?;
    Ok(PmAppRenderingStyle {
        segment_version_major: version,
        header_value,
        header_id,
        state,
        flags,
        values,
        default_state,
        value,
        name_reference,
        name,
        comment,
        long_name,
        extension,
        suffix,
    })
}

/// The highest segment major version whose default styles store no record
/// reference after the state.
const COMPACT_FORM_MAX_MAJOR: u8 = 10;

pub(crate) const fn legacy_block_len(version: u8) -> usize {
    if version <= 14 {
        4
    } else {
        0
    }
}

struct Cursor<'a> {
    source: View<'a>,
}

impl<'a> Cursor<'a> {
    const fn new(source: View<'a>) -> Self {
        Self { source }
    }

    fn take(&mut self, len: usize, field: &'static str) -> Result<&'a [u8], CodecError> {
        crate::reader::take(&mut self.source, len, field)
    }

    fn skip(&mut self, len: usize, field: &'static str) -> Result<(), CodecError> {
        self.take(len, field).map(|_| ())
    }

    fn zeroes(&mut self, len: usize, field: &'static str) -> Result<(), CodecError> {
        if self.take(len, field)?.iter().any(|byte| *byte != 0) {
            return Err(CodecError::malformed(format_args!(
                "Inventor presentation {field} is not zero-filled"
            )));
        }
        Ok(())
    }

    fn u8(&mut self, field: &'static str) -> Result<u8, CodecError> {
        crate::reader::u8(&mut self.source, field)
    }

    fn u16(&mut self, field: &'static str) -> Result<u16, CodecError> {
        crate::reader::u16(&mut self.source, field)
    }

    fn u32(&mut self, field: &'static str) -> Result<u32, CodecError> {
        crate::reader::u32(&mut self.source, field)
    }

    fn finite_f64(&mut self, field: &'static str) -> Result<FiniteReal, CodecError> {
        let value = self
            .source
            .req_f64_le()
            .map_err(|error| error.during(field))?;
        FiniteReal::new(value).ok_or_else(|| {
            CodecError::malformed(format_args!("Inventor presentation {field} is not finite"))
        })
    }

    fn finite_f32(
        &mut self,
        field: &'static str,
    ) -> Result<cadmpeg_ir::scalar::FiniteBinary32, CodecError> {
        let value = self
            .source
            .req_f32_le()
            .map_err(|error| error.during(field))?;
        cadmpeg_ir::scalar::FiniteBinary32::new(value).ok_or_else(|| {
            CodecError::malformed(format_args!("Inventor presentation {field} is not finite"))
        })
    }

    fn reference(&mut self, field: &'static str) -> Result<u32, CodecError> {
        let value = self.u32(field)?;
        if value != 0 && value & 0x8000_0000 == 0 {
            return Err(CodecError::malformed(format_args!(
                "Inventor presentation {field} lacks its reference qualifier"
            )));
        }
        Ok(value & 0x7fff_ffff)
    }

    fn node_reference(&mut self, field: &'static str) -> Result<PmDcReference, CodecError> {
        crate::reader::pmdc_reference(&mut self.source, field)
    }

    fn reference_list(
        &mut self,
        field: &'static str,
    ) -> Result<PmDcPairedReferenceList<[u32; 2]>, CodecError> {
        let mut cursor = crate::pmdc::Cursor::new(self.source);
        let list = crate::pmdc::reference_list(&mut cursor, 2, field)?;
        self.source = cursor.into_view();
        let (_, metadata, references) = list.into_parts();
        let metadata = match metadata {
            None => None,
            Some(crate::pmdc::PmDcListMetadata::U32(values)) => Some(values),
            Some(crate::pmdc::PmDcListMetadata::U16(_)) => {
                return Err(CodecError::malformed(
                    "graphics reference metadata must be u32",
                ));
            }
        };
        PmDcPairedReferenceList::new(metadata, references).ok_or_else(|| {
            CodecError::malformed("graphics reference metadata disagrees with length")
        })
    }

    fn utf16(
        &mut self,
        ctx: &DecodeContext<'_>,
        field: &'static str,
    ) -> Result<String, CodecError> {
        let units = usize::try_from(self.u32(field)?).map_err(|_| {
            CodecError::Malformed("Inventor numeric value exceeds target range".into())
        })?;
        if units > 1_048_576 {
            return Err(CodecError::malformed(format_args!(
                "Inventor presentation {field} UTF-16 length {units} exceeds 1048576"
            )));
        }
        let byte_len = units.checked_mul(2).ok_or_else(|| {
            CodecError::malformed(format_args!(
                "Inventor presentation {field} byte length overflows"
            ))
        })?;
        let bytes = crate::reader::take(&mut self.source, byte_len, field)?;
        let mut length = bytes.len();
        while length >= 2 && bytes.get(length - 2..length) == Some(&[0, 0]) {
            length -= 2;
        }
        ctx.utf16le_text(
            &bytes[..length],
            length / 2,
            false,
            "retain Inventor PmApp UTF-16 string",
        )
    }

    fn guid(&mut self, field: &'static str) -> Result<String, CodecError> {
        let first = self.u32(field)?;
        let second = self.u16(field)?;
        let third = self.u16(field)?;
        let tail: [u8; 8] = self.source.array().ok_or_else(|| {
            CodecError::malformed(format_args!("truncated Inventor presentation {field}"))
        })?;
        Ok(format!(
            "{first:08x}-{second:04x}-{third:04x}-{:02x}{:02x}-{}",
            tail[0],
            tail[1],
            hex(&tail[2..])
        ))
    }

    fn remainder(&mut self) -> Result<View<'a>, CodecError> {
        let start = self.source.position();
        let end = self.source.end();
        self.source.seek(end).ok_or_else(|| {
            CodecError::Malformed("Inventor presentation suffix range is invalid".into())
        })?;
        self.source.child(start, end).ok_or_else(|| {
            CodecError::Malformed("Inventor presentation suffix range is invalid".into())
        })
    }
}

/// The first eight digest bytes of `bytes`, as sixteen lowercase hex digits.
///
/// A hexadecimal digit is identity-key text, so the key is built from the
/// digest bytes rather than sliced back out of a rendered string.
fn short_digest_key(bytes: &[u8]) -> cadmpeg_ir::ids::IdentityKey {
    let digest = cadmpeg_ir::hash::sha256(bytes);
    cadmpeg_ir::ids::IdentityKey::hex_byte(digest[0]).with_hex_bytes(&digest[1..8])
}

fn hex(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    crate::pmdc::push_hex(&mut text, bytes);
    text
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::num::NonZeroUsize;

    use cadmpeg_core::decode::{DecodeArena, DecodePolicy, ResourceDimension};
    use cadmpeg_core::CodecError;
    use cadmpeg_ir::appearance::AppearanceTarget;
    use cadmpeg_ir::ids::AppearanceId;
    use cadmpeg_ir::scalar::FiniteReal;

    use super::{
        inventory, parse_default_style, parse_graphics_face, parse_graphics_primary_color_style,
        parse_graphics_style_collection, parse_rendering_style, project_bindings,
        project_default_bindings, Cursor, PmGraphicsFace, PmGraphicsPrimaryColorStyle,
        PmGraphicsStyleCollection, PresentationInventory, UnresolvedCause, DEFAULT_STYLE_TYPE,
        GRAPHICS_FACE_TYPE, GRAPHICS_PRIMARY_COLOR_STYLE_TYPE, GRAPHICS_STYLE_COLLECTION_TYPE,
        RENDERING_STYLE_TYPE,
    };
    use crate::container::InventorContainer;
    use crate::pmdc::{PmDcPairedReferenceList, PmDcReference};
    use crate::record_identity::Located;
    use crate::rse::{RecordFrameState, SegmentBulkState, SegmentKind};
    use crate::test_support::test_fixtures::primary_envelope_fixture;
    use crate::test_support::truncation::displayed_truncation;
    use cadmpeg_core::decode::{DecodeContext, View};
    use cadmpeg_ir::appearance::Appearance;
    use cadmpeg_ir::ids::{BodyId, FaceId};
    use cadmpeg_ir::topology::Color;

    #[test]
    fn browser_visibility_requires_complete_unambiguous_sheet_records() {
        use cadmpeg_ir::topology::{Body, BodyKind};

        for (flags, kind, id, sheets, expected) in [
            (4, 2, 1, 1, Some(false)),
            (0, 2, 1, 1, None),
            (4, 2, 1, 2, None),
            (4, 4, 1, 1, None),
            (4, 4, 0, 1, None),
            (0, 4, 0, 1, None),
        ] {
            let bytes = primary_envelope_fixture();
            let mut payload = 4_u32.to_le_bytes().to_vec();
            payload.extend("Srf1".encode_utf16().flat_map(u16::to_le_bytes));
            payload.extend([flags, kind, 0, 0, id, id, 0, 0, 0]);
            let arena = DecodeArena::new();
            let (ctx, source) =
                DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::service()).unwrap();
            let mut container = InventorContainer::open(&ctx, source).unwrap();
            let segment = &mut container.rse.segments[0];
            segment.kind = SegmentKind::PmBrowser;
            let SegmentBulkState::Framed(bulk) = &mut segment.bulk else {
                panic!("framed bulk fixture");
            };
            let RecordFrameState::Framed(table) = &mut bulk.records else {
                panic!("framed record fixture");
            };
            table.records[0].type_id = super::BROWSER_BODY_TYPE;
            table.records[0].payload = View::over_retained(&payload);
            let mut ir = cadmpeg_ir::CadIr::empty();
            for i in 0..=sheets {
                ir.geometry.bodies.push(Body {
                    id: BodyId::mint(format!("inventor:test:body#{i}")).unwrap(),
                    kind: if i == 0 { BodyKind::Solid } else { BodyKind::Sheet },
                    name: None,
                    color: None,
                    transform: None,
                    visible: None,
                    unstated: None,
                });
            }
            let styles = inventory(&ctx, &container.rse).unwrap();
            let visible = super::preview_bodies(
                &ctx, &container.rse, &styles, &mut ir, &[], &Default::default(),
            ).unwrap();
            assert_eq!(visible, kind == 2 && flags == 0);
            assert_eq!(ir.geometry.bodies[0].visible, None);
            assert!(ir.geometry.bodies[1..].iter().all(|body| body.visible == expected));
            if kind == 4 {
                // 实体可由唯一名称匹配，省略编号的记录仍有独立的隐藏位。
                ir.geometry.bodies[0].name = Some("Srf1".into());
                super::preview_bodies(
                    &ctx, &container.rse, &styles, &mut ir, &[], &Default::default(),
                ).unwrap();
                assert_eq!(ir.geometry.bodies[0].visible, (flags == 4).then_some(false));
                assert_eq!(ir.geometry.bodies[1].visible, None);

                // 浏览器保留旧名，实体已改名，另一片体不应受到实体隐藏位影响。
                ir.geometry.bodies[0].name = Some("Srf2".into());
                ir.geometry.bodies[0].visible = None;
                super::preview_bodies(
                    &ctx, &container.rse, &styles, &mut ir, &[], &Default::default(),
                ).unwrap();
                assert_eq!(ir.geometry.bodies[0].visible, (flags == 4 && id != 0).then_some(false));
                assert_eq!(ir.geometry.bodies[1].visible, None);

                // 只有一条记录却有两个实体时，不能推定整组隐藏。
                ir.geometry.bodies[0].visible = None;
                ir.geometry.bodies[1].kind = BodyKind::Solid;
                ir.geometry.bodies[1].name = Some("Srf3".into());
                super::preview_bodies(
                    &ctx, &container.rse, &styles, &mut ir, &[], &Default::default(),
                ).unwrap();
                assert!(ir.geometry.bodies.iter().all(|body| body.visible.is_none()));
            }
            if kind == 2 && sheets == 1 {
                // 浏览器唯一命名的闭合曲面也是实体拓扑。另一实体不能随之隐藏。
                ir.geometry.bodies[1].kind = BodyKind::Solid;
                ir.geometry.bodies[1].visible = None;
                ir.geometry.bodies[1].name = Some("Srf1".into());
                ir.geometry.bodies[0].name = Some("Solid1".into());
                super::preview_bodies(
                    &ctx, &container.rse, &styles, &mut ir, &[], &Default::default(),
                ).unwrap();
                assert_eq!(ir.geometry.bodies[0].visible, None);
                assert_eq!(ir.geometry.bodies[1].visible, expected);
            }
            if sheets == 2 {
                // 浏览器中的隐藏记录指向第二个片体，不能按遍历顺序配对。
                ir.geometry.bodies[1].name = Some("Srf2".into());
                ir.geometry.bodies[2].name = Some("Srf1".into());
                super::preview_bodies(
                    &ctx, &container.rse, &styles, &mut ir, &[], &Default::default(),
                ).unwrap();
                assert_eq!(ir.geometry.bodies[1].visible, None);
                assert_eq!(ir.geometry.bodies[2].visible, Some(false));
            }
        }
    }

    #[test]
    fn unkeyed_construction_faces_do_not_overlay_the_current_solid() {
        use cadmpeg_asm::brep::records::{identity::NativeRecordNamespace, BodyNativeKey};
        use cadmpeg_ir::ids::{RegionId, ShellId, SurfaceId};
        use cadmpeg_ir::topology::{Body, BodyKind, Face, FaceLoops, Region, Sense, Shell};

        let bytes = primary_envelope_fixture();
        let arena = DecodeArena::new();
        let (ctx, source) =
            DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::service()).unwrap();
        let container = InventorContainer::open(&ctx, source).unwrap();
        let mut ir = cadmpeg_ir::CadIr::empty();
        let mut keys = Vec::new();
        for (i, kind) in [BodyKind::Solid, BodyKind::Sheet].into_iter().enumerate() {
            let id = BodyId::mint(format!("inventor:test:body#{i}")).unwrap();
            let region = RegionId::mint(format!("inventor:test:region#{i}")).unwrap();
            let shell = ShellId::mint(format!("inventor:test:shell#{i}")).unwrap();
            keys.push(BodyNativeKey {
                source_namespace: NativeRecordNamespace::new(cadmpeg_asm::asm_format!("inventor")),
                record_index: i as u32,
                body_ordinal: i as u32,
                body: id.clone(),
                source_brep: Some("Bseg:record:0".into()),
                asm_body_key: (i == 0).then_some(0),
            });
            ir.geometry.bodies.push(Body {
                id: id.clone(), kind, name: None, color: None, transform: None,
                visible: None, unstated: None,
            });
            ir.geometry.regions.push(Region::new(region.clone(), id, vec![shell.clone()]));
            ir.geometry.shells.push(Shell::new(shell.clone(), region));
            ir.geometry.faces.push(Face {
                id: FaceId::mint(format!("inventor:test:face#{i}")).unwrap(),
                shell,
                surface: SurfaceId::mint(format!("inventor:test:surface#{i}")).unwrap(),
                sense: Sense::Forward,
                loops: FaceLoops::Unspecified { loops: Vec::new() },
                name: None, color: None, tolerance: None,
            });
        }
        let faces = std::collections::HashMap::from([(ir.geometry.faces[0].id.clone(), 42)]);
        for (graphics_key, other_key, expected) in [
            (17, None, None),
            (42, Some(7), None),
            (42, None, Some(false)),
        ] {
            keys[1].asm_body_key = other_key;
            let styles = face_override_inventory(graphics_key, false);
            super::preview_bodies(&ctx, &container.rse, &styles, &mut ir, &keys, &faces).unwrap();
            assert_eq!(ir.geometry.bodies[0].visible, None);
            assert_eq!(ir.geometry.bodies[1].visible, expected);
        }
        // 有些零件还保留独立线框，它没有面，不能参与显示面归属判定。
        ir.geometry.bodies[1].visible = None;
        ir.geometry.bodies[1].kind = BodyKind::Solid;
        let mut wire = ir.geometry.bodies[1].clone();
        wire.id = BodyId::mint("inventor:test:body#wire").unwrap();
        wire.kind = BodyKind::Wire;
        let mut key = keys[1].clone();
        key.body = wire.id.clone();
        key.record_index = 2;
        key.body_ordinal = 2;
        keys.push(key);
        ir.geometry.bodies.push(wire);
        let styles = face_override_inventory(42, false);
        super::preview_bodies(&ctx, &container.rse, &styles, &mut ir, &keys, &faces).unwrap();
        assert_eq!(ir.geometry.bodies[1].visible, Some(false));
        assert_eq!(ir.geometry.bodies[2].visible, None);
    }

    #[test]
    fn cached_group_red_does_not_replace_clear_document_material() {
        let mut bytes = vec![0; 89];
        bytes[36..40].copy_from_slice(&0.8_f32.to_le_bytes());
        bytes[48..52].copy_from_slice(&1.0_f32.to_le_bytes());
        let clear = Color::from_rgba8(255, 255, 255, 106);
        let red = Color::new(f64::from(0.8_f32), 0.0, 0.0, 1.0).unwrap();
        for header in [2, 3] {
            bytes[0] = header;
            assert_eq!(super::group_color(&bytes, true).or(Some(clear)), Some(clear));
            assert_eq!(super::group_color(&bytes, false), Some(red));
        }
        bytes[0] = 1;
        assert_eq!(super::group_color(&bytes, true), Some(red));
    }

    #[test]
    fn opaque_face_rgb_preserves_translucent_group_opacity() {
        let group = Color::from_rgba8(240, 120, 0, 61);
        let face = Color::from_rgba8(109, 109, 163, 255);
        let blue = Color::from_rgba8(109, 109, 163, 61);
        let glass = Color::from_rgba8(42, 69, 84, 37);
        assert_eq!(super::preview_color(None, Some(face), Some(group), true), Some(blue));
        assert_eq!(super::preview_color(Some(face), None, Some(group), true), Some(blue));
        assert_eq!(super::preview_color(Some(glass), Some(face), Some(group), true), Some(glass));
        assert_eq!(super::preview_color(None, Some(face), None, true), Some(face));
        assert_eq!(super::preview_color(None, Some(face), Some(group), false), Some(face));
        let opaque = Color::from_rgba8(42, 69, 84, 255);
        let tinted = Color::from_rgba8(42, 69, 84, 61);
        assert_eq!(super::preview_color(None, Some(glass), None, false), Some(opaque));
        assert_eq!(super::preview_color(Some(glass), None, Some(face), false), Some(opaque));
        assert_eq!(super::preview_color(None, Some(glass), Some(group), false), Some(tinted));
        assert_eq!(super::preview_color(None, None, Some(group), false), Some(group));
    }

    #[test]
    fn presentation_utf16_local_ceiling_is_malformed_for_complete_payload() {
        let units = 1_048_577_u32;
        let mut bytes = units.to_le_bytes().to_vec();
        bytes.extend(std::iter::repeat_n(
            0_u8,
            usize::try_from(units).expect("length") * 2,
        ));
        crate::test_support::test_fixtures::parse(&bytes, |ctx, root| {
            let error = Cursor::new(root)
                .utf16(ctx, "name")
                .expect_err("local string ceiling");
            assert!(matches!(&error, CodecError::Malformed(detail)
                if detail.contains("UTF-16 length 1048577 exceeds 1048576")));
            assert!(ctx.resource_refusal().is_none());
        });
        crate::test_support::test_fixtures::parse(&units.to_le_bytes(), |ctx, root| {
            assert!(matches!(
                Cursor::new(root).utf16(ctx, "name"),
                Err(CodecError::Malformed(_))
            ));
        });
    }

    #[test]
    fn presentation_utf16_text_trims_trailing_nul_and_keeps_interior_nul() {
        let mut bytes = Vec::new();
        utf16(&mut bytes, "ࠀ\0A\0\0");
        crate::test_support::test_fixtures::parse(&bytes, |ctx, root| {
            assert_eq!(
                Cursor::new(root)
                    .utf16(ctx, "label")
                    .expect("trimmed text decodes"),
                "ࠀ\0A"
            );
        });
    }

    #[test]
    fn graphics_reference_lists_prove_extent() {
        let mut bytes = vec![2_u8, 0, 0, 0x30];
        bytes.extend_from_slice(&1_000_000_u32.to_le_bytes());
        bytes.extend_from_slice(&[0; 8]);
        crate::test_support::test_fixtures::parse(&bytes, |_, root| {
            assert!(matches!(
                super::Cursor::new(root).reference_list("test"),
                Err(CodecError::Malformed(_))
            ));
        });
        bytes[4..8].copy_from_slice(&1_u32.to_le_bytes());
        bytes.extend_from_slice(&[0; 4]);
        crate::test_support::test_fixtures::parse(&bytes, |_, root| {
            assert_eq!(
                super::Cursor::new(root)
                    .reference_list("test")
                    .expect("one reference")
                    .references()
                    .len(),
                1
            );
        });
    }

    #[test]
    fn presentation_projection_without_graphics_binds_nothing() {
        let inventory = super::PresentationInventory {
            default_styles: Vec::new(),
            rendering_styles: Vec::new(),
            graphics_faces: Vec::new(),
            graphics_style_collections: Vec::new(),
            graphics_primary_color_styles: Vec::new(),
            issues: Vec::new(),
            reference_targets: crate::rse::RecordReferenceTargets::default(),
        };
        let face = FaceId::mint("inventor:test:face#1").expect("face id");
        let face_keys = std::collections::HashMap::from([(face, 42)]);
        let arena = DecodeArena::new();
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("build the decode context");
        assert!(
            super::project_bindings(&ctx, &inventory, &[], &[], &face_keys)
                .expect("presentation projection")
                .bindings
                .is_empty()
        );
    }

    #[test]
    fn default_binding_projection_refuses_entity_limit_before_creation() {
        let default_bytes = default_style_fixture();
        let style_bytes = rendering_style_fixture();
        let arena = DecodeArena::new();
        let (parse_ctx, default_root) =
            DecodeContext::from_root_bytes(&default_bytes, &arena, &DecodePolicy::service())
                .expect("default style view");
        let (_, style_root) =
            DecodeContext::from_root_bytes(&style_bytes, &arena, &DecodePolicy::service())
                .expect("rendering style view");
        let (inventory, appearance, body) =
            default_binding_projection_fixture(&parse_ctx, default_root, style_root, 26);
        let mut policy = DecodePolicy::service();
        policy.limits.max_entities = 0;
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &policy)
            .expect("limited projection context");
        assert!(matches!(
            project_default_bindings(&ctx, &inventory, std::slice::from_ref(&appearance), std::slice::from_ref(&body)),
            Err(CodecError::ResourceLimit(limit))
                if limit.dimension == ResourceDimension::Entities
                    && limit.operation == "project Inventor default appearance binding"
        ));
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("build the decode context");
        assert_eq!(
            project_default_bindings(&ctx, &inventory, &[appearance], &[body])
                .expect("default binding projection")
                .bindings
                .len(),
            1
        );
    }

    #[test]
    fn legacy_rendering_style_preserves_diffuse_and_specular_channels() {
        let default = legacy_default_style_fixture(true);
        let mut bytes = vec![0; 29];
        utf16(&mut bytes, "Yellow (Flat)");
        utf16(&mut bytes, "");
        bytes.extend(0_u16.to_le_bytes());
        utf16(&mut bytes, "1:Yellow (Flat)\n");
        bytes.extend(101_u32.to_le_bytes());
        let yellow = [0.83137256_f32, 0.8117647, 0.0, 1.0];
        for rgba in [
            [0.61960787, 0.6039216, 0.0, 1.0],
            yellow,
            [1.0, 0.9843137, 0.45882353, 1.0],
            [0.0, 0.0, 0.0, 1.0],
        ] {
            for value in rgba {
                bytes.extend(value.to_le_bytes());
            }
            bytes.extend(16_u32.to_le_bytes());
        }
        bytes.extend(20_f32.to_le_bytes());
        let arena = DecodeArena::new();
        let (ctx, root) = DecodeContext::from_root_bytes(&default, &arena, &DecodePolicy::service())
            .expect("legacy default");
        let (_, style) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::service())
            .expect("legacy rendering style");
        let (inventory, _, _) = default_binding_projection_fixture(&ctx, root, style, 12);
        assert_eq!(
            super::library_finish(&inventory),
            Some((yellow, [1.0, 0.9843137, 0.45882353, 20.0]))
        );
    }

    fn default_binding_projection_fixture<'a>(
        parse_ctx: &DecodeContext<'a>,
        default_root: View<'a>,
        style_root: View<'a>,
        version: u8,
    ) -> (PresentationInventory<'a>, Appearance, BodyId) {
        let default = parse_default_style(default_root, version).expect("default style");
        let style = parse_rendering_style(parse_ctx, style_root, version).expect("rendering style");
        let inventory = PresentationInventory {
            default_styles: vec![Located::new(
                default,
                crate::record_identity::RecordTypeId::from_bytes(DEFAULT_STYLE_TYPE),
                cadmpeg_ir::identity_key!("segment"),
                0,
            )],
            rendering_styles: vec![Located::new(
                style,
                crate::record_identity::RecordTypeId::from_bytes(RENDERING_STYLE_TYPE),
                cadmpeg_ir::identity_key!("segment"),
                8,
            )],
            graphics_faces: Vec::new(),
            graphics_style_collections: Vec::new(),
            graphics_primary_color_styles: Vec::new(),
            issues: Vec::new(),
            reference_targets: crate::rse::RecordReferenceTargets::default(),
        };
        let appearance = Appearance {
            id: AppearanceId::mint("inventor:test:appearance#1").expect("appearance id"),
            name: None,
            asset_guid: Some("d3c6130d-6c0f-4525-b268-53517ab46a78".into()),
            library_id: Some("afefc330-5e61-4e24-814f-ae810148b79d".into()),
            visual_guid: None,
            physical_token: None,
            schema: None,
            category: None,
            base_color: None,
            properties: BTreeMap::new(),
            textures: Vec::new(),
        };
        let body = BodyId::mint("inventor:test:body#1").expect("body id");
        (inventory, appearance, body)
    }

    fn inventory_with_record(
        kind: SegmentKind,
        type_id: [u8; 16],
        payload: &[u8],
        policy: DecodePolicy,
    ) -> Result<(usize, Vec<crate::record_issue::RecordIssue>), CodecError> {
        let bytes = primary_envelope_fixture();
        let payload = payload.to_vec();
        let arena = DecodeArena::new();
        let (setup_ctx, source) =
            DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::service())
                .expect("envelope view");
        let mut container = InventorContainer::open(&setup_ctx, source).expect("framed envelope");
        let segment = &mut container.rse.segments[0];
        segment.kind = kind;
        let SegmentBulkState::Framed(bulk) = &mut segment.bulk else {
            panic!("framed bulk fixture");
        };
        let RecordFrameState::Framed(table) = &mut bulk.records else {
            panic!("framed record fixture");
        };
        table.records[0].type_id = type_id;
        table.records[0].payload = View::over_retained(&payload);
        let (ctx, _) = DecodeContext::from_root_bytes(&bytes, &arena, &policy).expect("input view");
        let result = inventory(&ctx, &container.rse)?;
        Ok((
            result.default_styles.len()
                + result.rendering_styles.len()
                + result.graphics_faces.len()
                + result.graphics_style_collections.len()
                + result.graphics_primary_color_styles.len(),
            result.issues,
        ))
    }

    #[test]
    fn presentation_record_forms_are_admitted() {
        let mut default = default_style_fixture();
        default.truncate(default.len() - 8);
        let mut rendering = Vec::new();
        rendering.extend_from_slice(&0u32.to_le_bytes());
        rendering.extend_from_slice(&0u16.to_le_bytes());
        rendering.push(0);
        rendering.extend_from_slice(&[0; 2 + 4 + 4 + 4 + 4]);
        utf16(&mut rendering, "a");
        utf16(&mut rendering, "b");
        rendering.extend_from_slice(&0u16.to_le_bytes());
        for _ in 0..4 {
            utf16(&mut rendering, "");
        }
        rendering.extend_from_slice(&[0; 4 + 16]);
        let mut collection = Vec::new();
        collection.extend_from_slice(&2u16.to_le_bytes());
        collection.extend_from_slice(&0x3000u16.to_le_bytes());
        collection.extend_from_slice(&0u32.to_le_bytes());
        for (kind, type_id, payload, operation) in [
            (
                SegmentKind::PmApp,
                DEFAULT_STYLE_TYPE,
                default,
                "admit Inventor default style record",
            ),
            (
                SegmentKind::PmApp,
                RENDERING_STYLE_TYPE,
                rendering,
                "admit Inventor rendering style record",
            ),
            (
                SegmentKind::PmGraphics,
                GRAPHICS_FACE_TYPE,
                graphics_face_fixture([1.0; 6]),
                "admit Inventor graphics face record",
            ),
            (
                SegmentKind::PmGraphics,
                GRAPHICS_STYLE_COLLECTION_TYPE,
                collection,
                "admit Inventor graphics style collection record",
            ),
            (
                SegmentKind::PmGraphics,
                GRAPHICS_PRIMARY_COLOR_STYLE_TYPE,
                primary_color_fixture([0.4; 4]),
                "admit Inventor graphics primary color style record",
            ),
        ] {
            let admitted = inventory_with_record(kind, type_id, &payload, DecodePolicy::service())
                .expect("presentation record is admitted");
            assert_eq!(admitted.0, 1, "{operation}");
            assert!(admitted.1.is_empty());
        }
    }

    #[test]
    fn presentation_parse_issue_refuses_entity_limit_before_push() {
        let mut policy = DecodePolicy::service();
        policy.limits.max_entities = 0;
        assert!(matches!(
            inventory_with_record(SegmentKind::PmApp, DEFAULT_STYLE_TYPE, &[], policy),
            Err(CodecError::ResourceLimit(limit))
                if limit.dimension == ResourceDimension::Entities
                    && limit.operation == "admit Inventor presentation issue"
        ));
        assert_eq!(
            inventory_with_record(
                SegmentKind::PmApp,
                DEFAULT_STYLE_TYPE,
                &[],
                DecodePolicy::service()
            )
            .expect("build the record inventory")
            .1
            .len(),
            1
        );
    }

    #[test]
    fn parses_current_default_style_and_one_based_rendering_reference() {
        let bytes = default_style_fixture();
        let arena = DecodeArena::new();
        let (_, root) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
            .expect("synthetic default style fits policy");

        let style = parse_default_style(root, 26).expect("default style parses");

        assert_eq!(style.material_reference, 8);
        assert_eq!(style.rendering_style_reference, 9);
        assert_eq!(style.related_references, [10, 11, 12, 13, 14, 15, 16]);
        assert_eq!(style.terminal_reference, 17);
        assert!(style.suffix.window().is_empty());
    }

    #[test]
    fn rejects_nonzero_unqualified_record_reference() {
        let mut bytes = default_style_fixture();
        bytes[10..14].copy_from_slice(&9_u32.to_le_bytes());
        let arena = DecodeArena::new();
        let (_, root) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
            .expect("synthetic default style fits policy");

        let error = parse_default_style(root, 26).expect_err("reference must be qualified");

        assert!(error.to_string().contains("lacks its reference qualifier"));
    }

    #[test]
    fn parses_current_rendering_style_asset_identity_and_retains_suffix() {
        let bytes = rendering_style_fixture();
        let arena = DecodeArena::new();
        let (ctx, root) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
            .expect("synthetic rendering style fits policy");

        let style = parse_rendering_style(&ctx, root, 26).expect("rendering style parses");

        assert_eq!(style.name, "Steel");
        let extension = style
            .extension
            .as_ref()
            .expect("version 26 stores the rendering-style extension");
        assert_eq!(extension.style_label, "1:Steel");
        assert_eq!(extension.asset_guid, "d3c6130d-6c0f-4525-b268-53517ab46a78");
        assert_eq!(extension.material_id, "InvGen-066");
        assert_eq!(
            extension.asset_library_id,
            "afefc330-5e61-4e24-814f-ae810148b79d"
        );
        assert_eq!(style.suffix.window(), &[0xaa, 0x55]);
    }

    #[test]
    fn projects_only_the_exact_default_style_asset_join() {
        let default_bytes = default_style_fixture();
        let style_bytes = rendering_style_fixture();
        let arena = DecodeArena::new();
        let (ctx, default_root) =
            DecodeContext::from_root_bytes(&default_bytes, &arena, &DecodePolicy::default())
                .expect("synthetic default style fits policy");
        let (_, style_root) =
            DecodeContext::from_root_bytes(&style_bytes, &arena, &DecodePolicy::default())
                .expect("synthetic rendering style fits policy");
        let default = parse_default_style(default_root, 26).expect("default parses");
        let style = parse_rendering_style(&ctx, style_root, 26).expect("style parses");
        let inventory = PresentationInventory {
            default_styles: vec![Located::new(
                default,
                crate::record_identity::RecordTypeId::from_bytes(DEFAULT_STYLE_TYPE),
                cadmpeg_ir::identity_key!("segment"),
                0,
            )],
            rendering_styles: vec![Located::new(
                style,
                crate::record_identity::RecordTypeId::from_bytes(RENDERING_STYLE_TYPE),
                cadmpeg_ir::identity_key!("segment"),
                8,
            )],
            graphics_faces: Vec::new(),
            graphics_style_collections: Vec::new(),
            graphics_primary_color_styles: Vec::new(),
            issues: Vec::new(),
            reference_targets: crate::rse::RecordReferenceTargets::default(),
        };
        let appearance = Appearance {
            id: AppearanceId::mint("inventor:test:appearance#1").expect("identity grammar"),
            name: None,
            asset_guid: Some("d3c6130d-6c0f-4525-b268-53517ab46a78".into()),
            library_id: Some("afefc330-5e61-4e24-814f-ae810148b79d".into()),
            visual_guid: None,
            physical_token: None,
            schema: None,
            category: None,
            base_color: None,
            properties: BTreeMap::new(),
            textures: Vec::new(),
        };

        let arena = DecodeArena::new();
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("projection context");
        let projection = project_default_bindings(
            &ctx,
            &inventory,
            &[appearance],
            &[BodyId::mint("inventor:test:body#1").expect("identity grammar")],
        )
        .expect("default binding projection");

        assert_eq!(projection.unresolved_defaults, 0);
        let [binding] = projection.bindings.as_slice() else {
            panic!("one body binding must be projected");
        };
        assert_eq!(
            binding.appearance,
            AppearanceId::mint("inventor:test:appearance#1").expect("identity grammar")
        );
        assert_eq!(
            binding.target,
            AppearanceTarget::Body(BodyId::mint("inventor:test:body#1").expect("identity grammar"))
                .into()
        );
        assert_eq!(binding.source_entity_id, None);
        assert_eq!(
            binding
                .native_ref
                .as_ref()
                .map(cadmpeg_ir::ids::Identity::as_str),
            Some("inventor:presentation:default-style#segment-0")
        );
    }

    fn default_style_fixture() -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend(0_u32.to_le_bytes());
        bytes.extend(1_u16.to_le_bytes());
        for reference in 8_u32..=16 {
            bytes.extend((reference | 0x8000_0000).to_le_bytes());
        }
        bytes.push(0);
        bytes.extend(0x8000_0011_u32.to_le_bytes());
        bytes.extend([0; 8]);
        bytes
    }

    /// A current graphics-face record with qualified references and `bounds`.
    fn graphics_face_fixture(bounds: [f64; 6]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend(4_u32.to_le_bytes());
        bytes.extend(5_u16.to_le_bytes());
        bytes.extend(6_u32.to_le_bytes());
        for reference in 7_u32..=9 {
            bytes.extend((reference | 0x8000_0000).to_le_bytes());
        }
        bytes.extend(10_u32.to_le_bytes());
        bytes.extend(2_u16.to_le_bytes());
        bytes.extend(0x3000_u16.to_le_bytes());
        bytes.extend(2_u32.to_le_bytes());
        bytes.extend(11_u32.to_le_bytes());
        bytes.extend(12_u32.to_le_bytes());
        bytes.extend(0x8000_000d_u32.to_le_bytes());
        bytes.extend(0x8000_000e_u32.to_le_bytes());
        bytes.push(1);
        for value in bounds {
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(15_u32.to_le_bytes());
        bytes.extend(16_u32.to_le_bytes());
        bytes.extend(17_u32.to_le_bytes());
        bytes
    }

    #[test]
    fn parses_current_graphics_face_with_qualified_references() {
        let bytes = graphics_face_fixture([1.0, 2.0, 3.0, 4.0, 5.0, 6.0]);
        let arena = DecodeArena::new();
        let (_, root) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
            .expect("synthetic graphics face fits policy");

        let face = parse_graphics_face(root, 26).expect("graphics face parses");

        assert_eq!(face.styles.index(), 7);
        assert!(face.styles.qualified());
        assert_eq!(face.surface.index(), 8);
        assert!(face.surface.qualified());
        assert_eq!(face.parent.index(), 9);
        assert!(face.parent.qualified());
        assert_eq!(
            face.edge_references.references(),
            [
                PmDcReference::new(13, true).expect("test reference index fits 31 bits"),
                PmDcReference::new(14, true).expect("test reference index fits 31 bits")
            ]
        );
        assert_eq!(face.edge_references.metadata().copied(), Some([11, 12]));
        assert_eq!(
            FiniteReal::raw_array(face.bounds),
            [1.0, 2.0, 3.0, 4.0, 5.0, 6.0]
        );
        assert_eq!(face.key, 15);
        assert_eq!(face.values, [16, 17]);
    }

    #[test]
    fn a_non_finite_graphics_face_bound_is_refused() {
        let bytes = graphics_face_fixture([1.0, 2.0, f64::NAN, 4.0, 5.0, 6.0]);
        let arena = DecodeArena::new();
        let (_, root) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
            .expect("synthetic graphics face fits policy");

        let error = parse_graphics_face(root, 26).expect_err("a NaN bound is refused");
        assert_eq!(
            error.to_string(),
            "malformed container: Inventor presentation graphics-face bound is not finite"
        );
    }

    #[test]
    fn parses_current_graphics_style_collection() {
        let mut bytes = Vec::new();
        bytes.extend(2_u16.to_le_bytes());
        bytes.extend(0x3000_u16.to_le_bytes());
        bytes.extend(2_u32.to_le_bytes());
        bytes.extend(21_u32.to_le_bytes());
        bytes.extend(22_u32.to_le_bytes());
        bytes.extend(0x8000_0017_u32.to_le_bytes());
        bytes.extend(24_u32.to_le_bytes());
        let arena = DecodeArena::new();
        let (_, root) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
            .expect("synthetic graphics style collection fits policy");

        let styles =
            parse_graphics_style_collection(root, 26).expect("graphics style collection parses");

        assert_eq!(
            styles.style_references.references(),
            [
                PmDcReference::new(23, true).expect("test reference index fits 31 bits"),
                PmDcReference::new(24, false).expect("test reference index fits 31 bits")
            ]
        );
        assert_eq!(styles.style_references.metadata().copied(), Some([21, 22]));
    }

    #[test]
    fn parses_current_graphics_primary_color_style() {
        let bytes = primary_color_fixture([0.2, 0.4, 0.6, 0.8]);
        let arena = DecodeArena::new();
        let (_, root) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
            .expect("synthetic primary-color style fits policy");

        let style = parse_graphics_primary_color_style(root, 26)
            .expect("graphics primary-color style parses");

        assert_eq!(style.header_value, 31);
        assert_eq!(style.controls, [32, 33, 34, 35, 36, 37, 38]);
        assert_eq!(style.color_header, [39, 40]);
        assert_eq!(
            style.colors[1].map(cadmpeg_ir::scalar::FiniteBinary32::get),
            [0.2, 0.4, 0.6, 0.8]
        );
        assert_eq!(style.color_tail, [41, 42]);
        assert_eq!(style.state, 43);
        assert_eq!(style.values, [44, 45]);
        assert_eq!(style.terminal_state, 46);
    }

    #[test]
    fn primary_color_reader_refuses_nonfinite_component() {
        let bytes = primary_color_fixture([0.2, f32::NAN, 0.6, 0.8]);
        let arena = DecodeArena::new();
        let (_, root) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
            .expect("synthetic primary-color style fits policy");
        let error = parse_graphics_primary_color_style(root, 26)
            .expect_err("a nonfinite primary-color component is refused by the reader");
        assert!(error
            .to_string()
            .contains("graphics primary-color component is not finite"));
    }

    fn face_override_inventory(key: u32, has_style: bool) -> PresentationInventory<'static> {
        face_override_inventory_with(key, if has_style { 5 } else { 0 }, 7)
    }

    /// A face at ordinal 2, a style collection at 4, and a primary-color
    /// style at 6, with the face `styles` index and the collection `style_index`.
    fn face_override_inventory_with(
        key: u32,
        styles: u32,
        style_index: u32,
    ) -> PresentationInventory<'static> {
        let face = Located::new(
            PmGraphicsFace {
                segment_version_major: 26,
                header_value: 0,
                header_id: 0,
                flags: 0,
                styles: PmDcReference::new(styles, true)
                    .expect("test reference index fits 31 bits"),
                surface: PmDcReference::new(0, false).expect("test reference index fits 31 bits"),
                parent: PmDcReference::new(0, false).expect("test reference index fits 31 bits"),
                state: 0,
                edge_references: PmDcPairedReferenceList::default(),
                visibility_state: 0,
                bounds: [FiniteReal::ZERO; 6],
                key,
                values: [0; 2],
            },
            crate::record_identity::RecordTypeId::from_bytes(GRAPHICS_FACE_TYPE),
            cadmpeg_ir::identity_key!("graphics").clone(),
            2,
        );
        let collection = Located::new(
            PmGraphicsStyleCollection {
                segment_version_major: 26,
                style_references: PmDcPairedReferenceList::new(
                    Some([1, 2]),
                    vec![PmDcReference::new(style_index, true)
                        .expect("test reference index fits 31 bits")],
                )
                .expect("valid reference list"),
            },
            crate::record_identity::RecordTypeId::from_bytes(GRAPHICS_STYLE_COLLECTION_TYPE),
            cadmpeg_ir::identity_key!("graphics").clone(),
            4,
        );
        let style = Located::new(
            PmGraphicsPrimaryColorStyle {
                segment_version_major: 26,
                header_value: 0,
                controls: [0; 7],
                color_header: [0; 2],
                colors: [[0.0; 4], [0.2, 0.4, 0.6, 0.8], [0.0; 4], [0.0; 4]].map(|color| {
                    color.map(|value| {
                        cadmpeg_ir::scalar::FiniteBinary32::new(value).expect("finite")
                    })
                }),
                color_tail: [0; 2],
                state: 0,
                values: [0; 2],
                terminal_state: 0,
            },
            crate::record_identity::RecordTypeId::from_bytes(GRAPHICS_PRIMARY_COLOR_STYLE_TYPE),
            cadmpeg_ir::identity_key!("graphics").clone(),
            6,
        );
        PresentationInventory {
            default_styles: Vec::new(),
            rendering_styles: Vec::new(),
            graphics_faces: vec![face],
            graphics_style_collections: vec![collection],
            graphics_primary_color_styles: vec![style],
            issues: Vec::new(),
            reference_targets: crate::rse::RecordReferenceTargets::default(),
        }
    }

    #[test]
    fn projects_face_override_through_native_key_and_style_graph() {
        let inventory = face_override_inventory(42, true);
        let face_id = FaceId::mint("inventor:test:face#1").expect("identity grammar");
        let face_keys = std::collections::HashMap::from([(face_id.clone(), 42)]);

        let arena = DecodeArena::new();
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("projection context");
        let projection = project_bindings(&ctx, &inventory, &[], &[], &face_keys)
            .expect("face binding projection");

        assert!(projection.unresolved_face_overrides.is_empty());
        assert_eq!(projection.assumed_diffuse_bindings, 1);
        assert_eq!(projection.additional_style_bindings, 0);
        let [appearance] = projection.appearances.as_slice() else {
            panic!("one primary-color appearance must be projected");
        };
        assert_eq!(
            appearance.base_color,
            Some(
                Color::new(
                    f64::from(0.2_f32),
                    f64::from(0.4_f32),
                    f64::from(0.6_f32),
                    f64::from(0.8_f32)
                )
                .expect("valid color")
            )
        );
        let [binding] = projection.bindings.as_slice() else {
            panic!("one face binding must be projected");
        };
        assert_eq!(binding.target, AppearanceTarget::Face(face_id).into());
        assert_eq!(binding.appearance, appearance.id);
        assert!(binding.channels.is_empty());
        assert_eq!(binding.source_entity_id, None);
        assert_eq!(
            binding
                .native_ref
                .as_ref()
                .map(cadmpeg_ir::ids::Identity::as_str),
            Some("inventor:presentation:graphics-face#graphics-2")
        );
    }

    #[test]
    fn additional_style_keeps_diffuse_binding_and_reports_partial_transfer() {
        let mut inventory = face_override_inventory(42, true);
        inventory.graphics_style_collections[0].edit(|collection| {
            collection.style_references = PmDcPairedReferenceList::new(
                Some([1, 2]),
                vec![
                    PmDcReference::new(7, true).expect("primary reference"),
                    PmDcReference::new(9, false).expect("additional reference"),
                ],
            )
            .expect("paired references");
        });
        let face_id = FaceId::mint("inventor:test:face#1").expect("identity grammar");
        let face_keys = std::collections::HashMap::from([(face_id, 42)]);
        let arena = DecodeArena::new();
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("projection context");
        let projection = project_bindings(&ctx, &inventory, &[], &[], &face_keys)
            .expect("face binding projection");
        assert_eq!(projection.bindings.len(), 1);
        assert_eq!(projection.assumed_diffuse_bindings, 1);
        assert_eq!(projection.additional_style_bindings, 1);
        assert!(projection.unresolved_face_overrides.is_empty());
    }

    #[test]
    fn unstyled_face_has_no_channel_assumption() {
        let inventory = face_override_inventory(42, false);
        let face_id = FaceId::mint("inventor:test:face#1").expect("identity grammar");
        let face_keys = std::collections::HashMap::from([(face_id, 42)]);
        let arena = DecodeArena::new();
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("projection context");
        let projection = project_bindings(&ctx, &inventory, &[], &[], &face_keys)
            .expect("face binding projection");
        assert!(projection.bindings.is_empty());
        assert_eq!(projection.assumed_diffuse_bindings, 0);
        assert_eq!(projection.additional_style_bindings, 0);
    }

    #[test]
    fn invalid_diffuse_color_has_no_transferred_channel_assumption() {
        let mut inventory = face_override_inventory(42, true);
        inventory.graphics_primary_color_styles[0].edit(|style| {
            style.colors[1][0] = cadmpeg_ir::scalar::FiniteBinary32::new(-0.5)
                .expect("finite synthetic color component");
        });
        let face_id = FaceId::mint("inventor:test:face#1").expect("identity grammar");
        let face_keys = std::collections::HashMap::from([(face_id, 42)]);
        let arena = DecodeArena::new();
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("projection context");
        let projection = project_bindings(&ctx, &inventory, &[], &[], &face_keys)
            .expect("face binding projection");
        assert!(projection.bindings.is_empty());
        assert_eq!(projection.assumed_diffuse_bindings, 0);
        assert_eq!(projection.additional_style_bindings, 0);
        assert_eq!(
            projection
                .unresolved_face_overrides
                .get(&super::UnresolvedCause::Color)
                .map(|count| count.get()),
            Some(1)
        );
    }

    #[test]
    fn face_binding_projection_refuses_entity_limits_before_creations() {
        let inventory = face_override_inventory(42, true);
        let face_id = FaceId::mint("inventor:test:face#1").expect("identity grammar");
        let face_keys = std::collections::HashMap::from([(face_id, 42)]);
        let arena = DecodeArena::new();
        for (max_entities, operation) in [
            (0, "project Inventor face appearance"),
            (1, "project Inventor face appearance binding"),
        ] {
            let mut policy = DecodePolicy::service();
            policy.limits.max_entities = max_entities;
            let (ctx, _) =
                DecodeContext::from_root_bytes(&[], &arena, &policy).expect("projection context");
            assert!(matches!(
                project_bindings(&ctx, &inventory, &[], &[], &face_keys),
                Err(CodecError::ResourceLimit(limit))
                    if limit.dimension == ResourceDimension::Entities
                        && limit.operation == operation
            ));
        }
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("build the decode context");
        assert_eq!(
            project_bindings(&ctx, &inventory, &[], &[], &face_keys)
                .expect("face binding projection")
                .bindings
                .len(),
            1
        );
    }

    #[test]
    fn face_binding_projection_indexes_large_unstyled_inventory() {
        let mut inventory = face_override_inventory(42, true);
        inventory.graphics_faces.clear();
        let mut face_keys = std::collections::HashMap::new();
        for key in 0..4096_u32 {
            let mut source = face_override_inventory(key, false);
            let face = source
                .graphics_faces
                .pop()
                .expect("synthetic graphics face");
            inventory.graphics_faces.push(face);
            face_keys.insert(
                FaceId::mint(format!("inventor:test:face#{key}")).expect("identity grammar"),
                u64::from(key),
            );
        }
        let arena = DecodeArena::new();
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("projection context");
        let projection = project_bindings(&ctx, &inventory, &[], &[], &face_keys)
            .expect("indexed face projection");
        assert!(projection.bindings.is_empty());
        assert!(projection.appearances.is_empty());
        assert!(projection.unresolved_face_overrides.is_empty());
    }

    #[test]
    fn face_binding_projection_keeps_duplicate_graphics_keys_ambiguous() {
        for has_style in [false, true] {
            let mut inventory = face_override_inventory(42, true);
            inventory.graphics_faces.clear();
            for index in 0..3 {
                let mut source = face_override_inventory(42, has_style && index == 1);
                let face = source
                    .graphics_faces
                    .pop()
                    .expect("synthetic graphics face");
                inventory.graphics_faces.push(face);
            }
            let face_keys = std::collections::HashMap::from([(
                FaceId::mint("inventor:test:face#1").expect("identity grammar"),
                42,
            )]);
            let arena = DecodeArena::new();
            let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
                .expect("projection context");
            let projection = project_bindings(&ctx, &inventory, &[], &[], &face_keys)
                .expect("ambiguous face projection");
            assert!(projection.bindings.is_empty());
            assert!(projection.appearances.is_empty());
            assert_eq!(
                projection.unresolved_face_overrides,
                if has_style {
                    BTreeMap::from([(
                        UnresolvedCause::GraphicsFace,
                        NonZeroUsize::new(1).expect("one is nonzero"),
                    )])
                } else {
                    BTreeMap::new()
                }
            );
        }
    }

    /// A graphics-face record of a segment major version at or below 14, with
    /// the four-byte legacy blocks and the `trailing` values after the key.
    fn legacy_graphics_face_fixture(trailing: &[u32]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend(4_u32.to_le_bytes());
        bytes.extend(5_u16.to_le_bytes());
        bytes.extend(6_u32.to_le_bytes());
        bytes.extend(7_u32.to_le_bytes());
        for reference in [3_u32, 8, 9] {
            bytes.extend((reference | 0x8000_0000).to_le_bytes());
        }
        bytes.extend(10_u32.to_le_bytes());
        bytes.extend(30_u32.to_le_bytes());
        bytes.extend(2_u16.to_le_bytes());
        bytes.extend(0x3000_u16.to_le_bytes());
        bytes.extend(1_u32.to_le_bytes());
        bytes.extend(11_u32.to_le_bytes());
        bytes.extend(12_u32.to_le_bytes());
        bytes.extend(0x8000_000d_u32.to_le_bytes());
        bytes.push(1);
        bytes.extend(31_u32.to_le_bytes());
        bytes.extend(32_u32.to_le_bytes());
        for value in [1.0_f64, 2.0, 3.0, 4.0, 5.0, 6.0] {
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(33_u32.to_le_bytes());
        bytes.extend(15_u32.to_le_bytes());
        for value in trailing {
            bytes.extend(value.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn compact_graphics_face_stores_one_trailing_value() {
        let compact = legacy_graphics_face_fixture(&[16]);
        let arena = DecodeArena::new();
        let (_, root) = DecodeContext::from_root_bytes(&compact, &arena, &DecodePolicy::default())
            .expect("synthetic graphics face fits policy");
        let face = parse_graphics_face(root, 10).expect("compact graphics face parses");
        assert_eq!(face.styles.index(), 3);
        assert_eq!(face.surface.index(), 8);
        assert_eq!(face.parent.index(), 9);
        assert_eq!(face.edge_references.references().len(), 1);
        assert_eq!(face.key, 15);
        assert_eq!(face.values, [16, 0]);
        let face = parse_graphics_face(root, 12).expect("version 12 graphics face parses");
        assert_eq!(face.key, 15);
        assert_eq!(face.values, [16, 0]);
        assert!(parse_graphics_face(root, 13).is_err());

        let legacy = legacy_graphics_face_fixture(&[16, 17]);
        let (_, root) = DecodeContext::from_root_bytes(&legacy, &arena, &DecodePolicy::default())
            .expect("synthetic graphics face fits policy");
        let face = parse_graphics_face(root, 13).expect("legacy graphics face parses");
        assert_eq!(face.key, 15);
        assert_eq!(face.values, [16, 17]);
        assert!(parse_graphics_face(root, 10).is_err());
        assert!(parse_graphics_face(root, 12).is_err());
    }

    /// A default-style record of a segment major version at or below 14, with
    /// or without the record reference after the state.
    fn legacy_default_style_fixture(state_reference: bool) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend(0_u32.to_le_bytes());
        bytes.extend(1_u16.to_le_bytes());
        bytes.extend(6_u32.to_le_bytes());
        for reference in 8_u32..=16 {
            bytes.extend((reference | 0x8000_0000).to_le_bytes());
        }
        bytes.push(1);
        if state_reference {
            bytes.extend(0x8000_0011_u32.to_le_bytes());
        }
        bytes.extend(0x8000_0012_u32.to_le_bytes());
        bytes
    }

    #[test]
    fn compact_default_style_stores_no_state_reference() {
        let arena = DecodeArena::new();
        for (version, state_reference) in [(10, false), (13, true)] {
            let bytes = legacy_default_style_fixture(state_reference);
            let (_, root) =
                DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
                    .expect("synthetic default style fits policy");
            let style = parse_default_style(root, version).expect("default style parses");
            assert_eq!(style.material_reference, 8);
            assert_eq!(style.rendering_style_reference, 9);
            assert_eq!(style.related_references, [10, 11, 12, 13, 14, 15, 16]);
            assert_eq!(style.state, 1);
            assert_eq!(style.terminal_reference, 0x12);
            assert!(style.suffix.window().is_empty());
        }
        let bytes = legacy_default_style_fixture(false);
        let (_, root) = DecodeContext::from_root_bytes(&bytes, &arena, &DecodePolicy::default())
            .expect("synthetic default style fits policy");
        assert!(parse_default_style(root, 13).is_err());
    }

    #[test]
    fn compact_face_override_resolves_through_stored_record_positions() {
        // The face is at ordinal 2, the collection at 4, and the style at 6.
        // With stored records at ordinals 2, 4, and 6, the collection is the
        // second and the style the third stored record.
        let mut inventory = face_override_inventory_with(42, 2, 3);
        let face_id = FaceId::mint("inventor:test:face#1").expect("identity grammar");
        let face_keys = std::collections::HashMap::from([(face_id, 42)]);
        let arena = DecodeArena::new();
        let (ctx, _) = DecodeContext::from_root_bytes(&[], &arena, &DecodePolicy::service())
            .expect("projection context");
        let unresolved = project_bindings(&ctx, &inventory, &[], &[], &face_keys)
            .expect("face binding projection");
        assert!(unresolved.bindings.is_empty());
        inventory
            .reference_targets
            .count_segment(cadmpeg_ir::identity_key!("graphics").as_str(), [2, 4, 6]);
        let projection = project_bindings(&ctx, &inventory, &[], &[], &face_keys)
            .expect("face binding projection");
        assert!(projection.unresolved_face_overrides.is_empty());
        assert_eq!(projection.bindings.len(), 1);
    }

    fn rendering_style_fixture() -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend(0_u32.to_le_bytes());
        bytes.extend(7_u16.to_le_bytes());
        bytes.push(0);
        bytes.extend(3_u16.to_le_bytes());
        bytes.extend([0; 2]);
        bytes.extend(0_u16.to_le_bytes());
        bytes.extend(0_u16.to_le_bytes());
        bytes.extend(1_u32.to_le_bytes());
        bytes.extend(0_u32.to_le_bytes());
        bytes.extend(0x8000_0016_u32.to_le_bytes());
        utf16(&mut bytes, "Steel");
        utf16(&mut bytes, "Generic material");
        bytes.extend(0_u16.to_le_bytes());
        utf16(&mut bytes, "1:Steel");
        utf16(&mut bytes, "d3c6130d-6c0f-4525-b268-53517ab46a78");
        utf16(&mut bytes, "InvGen-066");
        utf16(&mut bytes, "afefc330-5e61-4e24-814f-ae810148b79d");
        bytes.extend(0_u16.to_le_bytes());
        bytes.extend(2_u16.to_le_bytes());
        bytes.extend([
            0xf0, 0x23, 0x1c, 0x26, 0xcd, 0x46, 0x2d, 0x79, 0x3e, 0x2d, 0x3d, 0x21, 0x13, 0xbd,
            0x6b, 0xac,
        ]);
        bytes.extend([0xaa, 0x55]);
        bytes
    }

    fn primary_color_fixture(diffuse: [f32; 4]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend(31_u32.to_le_bytes());
        for value in 32_u16..=38 {
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend([39, 40]);
        for color in [[0.1; 4], diffuse, [0.7; 4], [0.9; 4]] {
            for component in color {
                bytes.extend(component.to_le_bytes());
            }
        }
        bytes.extend(41_u16.to_le_bytes());
        bytes.extend(42_u16.to_le_bytes());
        bytes.push(43);
        bytes.extend(44_u16.to_le_bytes());
        bytes.extend(45_u16.to_le_bytes());
        bytes.push(46);
        bytes
    }

    fn utf16(bytes: &mut Vec<u8>, value: &str) {
        let units = value.encode_utf16().collect::<Vec<_>>();
        bytes.extend((u32::try_from(units.len()).expect("fixture value fits u32")).to_le_bytes());
        for unit in units {
            bytes.extend(unit.to_le_bytes());
        }
    }

    #[test]
    fn truncated_presentation_reads_name_the_field() {
        let empty = &[];
        for (field, text) in [
            (
                "graphics primary-color state",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty)).u8("graphics primary-color state"),
                ),
            ),
            (
                "graphics-face header id",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty)).u16("graphics-face header id"),
                ),
            ),
            (
                "graphics-face key",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty)).u32("graphics-face key"),
                ),
            ),
            (
                "graphics-face bound",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty)).finite_f64("graphics-face bound"),
                ),
            ),
            (
                "graphics primary-color component",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty))
                        .finite_f32("graphics primary-color component"),
                ),
            ),
            (
                "graphics-face legacy object padding",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty))
                        .take(4, "graphics-face legacy object padding"),
                ),
            ),
            (
                "default-style suffix padding",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty))
                        .zeroes(8, "default-style suffix padding"),
                ),
            ),
            (
                "default-style material reference",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty))
                        .reference("default-style material reference"),
                ),
            ),
            (
                "graphics-face styles reference",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty))
                        .node_reference("graphics-face styles reference"),
                ),
            ),
            (
                "rendering-style guid",
                displayed_truncation(
                    Cursor::new(View::over_retained(empty)).guid("rendering-style guid"),
                ),
            ),
        ] {
            assert_eq!(
                text,
                format!("truncated input during {field} at space 0 offset 0")
            );
        }
    }

    #[test]
    fn a_truncated_graphics_record_names_the_field_it_stopped_in() {
        let mut bytes = Vec::new();
        bytes.extend(31_u32.to_le_bytes());
        bytes.extend(32_u16.to_le_bytes());
        assert_eq!(
            displayed_truncation(parse_graphics_primary_color_style(
                View::over_retained(&bytes),
                26
            )),
            "truncated input during graphics primary-color control at space 0 offset 6"
        );
    }
}
