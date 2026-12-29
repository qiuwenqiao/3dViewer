// SPDX-License-Identifier: Apache-2.0
// 守望者修改：为只读预览增加按逻辑偏移读取的入口，保留原有的编辑和内存输入路径。
//! Read-only decoder for Autodesk Inventor part (`.ipt`) and assembly (`.iam`)
//! documents into [`cadmpeg_ir::CadIr`].
//!
//! [`InventorCodec`] detects Inventor Compound File Binary containers from
//! directory evidence and decodes `RSe` databases, OLE properties, Protein
//! assets, external references, assembly occurrences, supported design
//! records, and embedded ASM/ACIS B-rep carriers.
//!
//! <!-- generated: capability inventor -->
//! Support: L3 ([ladder](https://github.com/cadmpeg/cadmpeg/blob/main/docs/format-support.md#autodesk-inventor-ipt-and-iam)).
//! <!-- /generated: capability inventor -->

mod annotation;
mod assembly;
mod compact_matrix;
mod container;
mod coverage;
mod database;
mod decode;
mod design;
mod design_v11;
mod dialect;
mod drawing;
mod external_reference;
mod feature;
#[doc(hidden)]
pub mod fuzz;
mod kernel;
/// Byte-offset constants generated from `docs/layouts/inventor.toml`.
mod layout;
mod loss;
mod materials;
mod native;
mod pmdc;
mod facets;
pub use facets::Facets;
mod presentation;
mod preview;
pub use preview::SketchPreview;
mod property_set;
mod protein;
mod reader;
mod record_identity;
mod record_issue;
mod records;
mod rse;
mod sketch;
mod validate;

use cadmpeg_container::compound::CompoundPrefixProbe;
use cadmpeg_core::decode::{DecodeContext, View};
use cadmpeg_core::CodecError;
use cadmpeg_ir::codec::{CodecBackend, Confidence, Decoded, FormatId};
use cadmpeg_ir::ContainerSummary;
use cadmpeg_ir::{report::check::Finding, CadIr};

fn issue_detail(error: CodecError) -> Result<String, CodecError> {
    if matches!(&error, CodecError::ResourceLimit(_) | CodecError::Io(_)) {
        Err(error)
    } else {
        Ok(error.to_string())
    }
}

/// Read-only Autodesk Inventor IPT and IAM codec.
#[derive(Debug, Default, Clone, Copy)]
pub struct InventorCodec;

impl InventorCodec {
    //////////////////////////////////////////////////////////////////////////
    ///Desc:  读取零件几何，仅在没有模型时提取独立草图，避免显示实体的构造历史。
    //Params: [IN] ctx 解码预算
    //        [IN] snapshot 明文或范围输入的容器索引
    //        [IN] root 明文原件或已验证的密文标识
    //Result: 几何解码结果及草图，容器或记录损坏时返回错误。
    pub fn preview<'a>(
        ctx: &DecodeContext<'a>,
        snapshot: cadmpeg_container::compound::CompoundSnapshot<'a>,
        root: View<'a>,
    ) -> Result<(Decoded, SketchPreview), CodecError> {
        let container = container::InventorContainer::from_snapshot(ctx, snapshot)?;
        let mut sketch = SketchPreview::default();
        let decoded = decode::decode_with_sketch(ctx, root, &container, Some(&mut sketch))?;
        Ok((decoded, sketch))
    }
}

impl CodecBackend for InventorCodec {
    const FORMAT: FormatId = FormatId::new(dialect::registry_ids::FORMAT);

    fn validate_native(
        ctx: &DecodeContext<'_>,
        ir: &CadIr,
        _source: Option<&cadmpeg_ir::SourceFidelity>,
    ) -> Result<Vec<Finding>, CodecError> {
        validate::validate_native(ctx, ir)
    }

    fn detect_impl(
        &self,
        ctx: &cadmpeg_core::decode::DecodeContext<'_>,
        prefix: cadmpeg_core::decode::View<'_>,
    ) -> Result<Confidence, cadmpeg_core::CodecError> {
        let prefix = prefix.window();
        let probe = CompoundPrefixProbe::inspect(ctx, View::over_retained(prefix))?;
        let CompoundPrefixProbe::DirectoryEvidence { paths, .. } = probe else {
            return Ok(Confidence::No);
        };
        if container::has_inventor_evidence(&paths) {
            Ok(Confidence::High)
        } else {
            Ok(Confidence::No)
        }
    }

    fn inspect_impl(
        &self,
        ctx: &DecodeContext<'_>,
        root: View<'_>,
    ) -> Result<ContainerSummary, CodecError> {
        container::InventorContainer::open(ctx, root)?.summary(ctx)
    }

    fn decode_impl(&self, ctx: &DecodeContext<'_>, root: View<'_>) -> Result<Decoded, CodecError> {
        decode::decode(ctx, root)
    }
}

#[cfg(test)]
mod golden_tests;
#[cfg(test)]
mod test_support;

#[cfg(test)]
mod integration_tests;
