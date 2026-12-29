//////////////////////////////////////////////////////////////////////////
//Desc:  将范围读取器交给零件容器，提取几何、外观和装配关系。
use super::*;
use cadmpeg_container::compound::RangeInput;
use cadmpeg_core::CodecError;
use cadmpeg_ir::codec::CodecBackend;
use std::sync::Mutex;

struct File {
    size: usize,
    drawing: Mutex<file_io::FileSource>,
}

impl std::fmt::Debug for File {
    //////////////////////////////////////////////////////////////////////////
    //Desc:  仅输出长度，避免诊断暴露底层数据。
    //Params: [IN/OUT] f 诊断信息的接收端
    //Result: 写入结果。
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("File").field("size", &self.size).finish()
    }
}

impl RangeInput for File {
    //////////////////////////////////////////////////////////////////////////
    //Desc:  查询容器可寻址的原图长度。
    //Result: 原图字节数。
    fn byte_len(&self) -> usize {
        self.size
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  串行访问同一文件源，直接写入容器请求的目标区。
    //Params: [IN] offset 正文偏移，[OUT] output 本次所需的字节
    //Result: 范围非法、上下文失效时拒绝继续读取。
    fn read_at(&self, offset: usize, output: &mut [u8]) -> std::io::Result<()> {
        self.drawing
            .lock()
            .map_err(|_| std::io::Error::other("读取上下文失效"))?
            .read(offset, output)
    }
}

#[cfg(feature = "solidworks")]
#[derive(Default)]
pub(super) struct Appearance {
    pub names: HashMap<(String, [u8; 3]), u8>,
    pub colors: HashMap<[u8; 3], u8>,
    pub segmented: bool,
}

#[cfg(not(feature = "solidworks"))]
#[derive(Default)]
struct Attributes {
    sketch: cadmpeg_codec_inventor::SketchPreview,
}

#[cfg(feature = "solidworks")]
#[derive(Default)]
struct Attributes {
    #[cfg(feature = "inventor")]
    sketch: cadmpeg_codec_inventor::SketchPreview,
    alpha: Appearance,
    display: sldprt::Display,
    streams: HashMap<String, Vec<u8>>,
    configs: Vec<(usize, Option<f32>)>,
    states: HashMap<usize, usize>,
    remaining: usize,
}

#[cfg(feature = "solidworks")]
impl Attributes {
    //////////////////////////////////////////////////////////////////////////
    //Desc:  在容器释放当前成员前提取显示参数、内嵌图片和装配中另存的面片。
    //Params: [IN] path 目录路径，[IN] data 成员内容，多段显示列表保留压缩边界
    //        [IN] assembly 仅装配需要收集独立面缓存
    //Result: 显示列表不完整时拒绝输出残缺网格。
    fn inspect(&mut self, path: &str, data: &[u8], assembly: bool) -> Result<(), CodecError> {
        let path = path.trim_start_matches('/');
        if path.ends_with("/DisplayLists__ZLB") {
            let (list, count) = sldprt::unpack_display(data)
                .ok_or_else(|| CodecError::malformed("零件显示列表压缩段不完整"))?;
            self.alpha.segmented = count > 1;
            self.display.data = list;
            scan_visual_payload_alphas(
                &self.display.data,
                &mut self.alpha.names,
                &mut self.alpha.colors,
            );
            return Ok(());
        }
        scan_visual_payload_alphas(data, &mut self.alpha.names, &mut self.alpha.colors);
        if path.ends_with("ResolvedFeatures__ZLB") || path.ends_with("ResolvedFeatures") {
            self.display.inspect_features(data);
        } else if matches!(path, "Contents/DisplayLists" | "Contents/DisplayLists__Zip") {
            // 范围读取的回调已经收到 DCL 解压结果，保留原始记录供外观和组件定位。
            self.display.data = data.to_vec();
        } else if let Some(id) = path
            .strip_prefix("Contents/Config-")
            .and_then(|s| s.parse().ok())
        {
            self.configs.push((id, sldprt::thread_pitch(data, id)));
        } else if path == "ThirdPtyStore/VisualStates" {
            sldprt::read_states(data, &mut self.states, &mut self.display);
        } else if ((assembly && path.starts_with("FaceTessellations/")) || sldprt::image_member(path.as_bytes()))
            && data.len() <= self.remaining
        {
            self.remaining -= data.len();
            self.streams.insert(path.to_owned(), data.to_vec());
        }
        Ok(())
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用文件长度设置资源预算，按实际目录读取几何，跳过通用解码入口的整文件装载。
//Params: [IN] extension 格式，[IN] file 可随机读取的正文，[IN] identity 文件来源标识
//Result: 返回模型和外观，读取、格式或资源校验失败时返回解析错误。
fn parse(
    extension: &str,
    file: &dyn RangeInput,
    identity: &[u8],
) -> Result<(DecodeResult, Attributes), DecodeFailure> {
    let arena = DecodeArena::new();
    let demand = DecodeDemand::at(DecodeDepth::Geometry).with_native(NativeDemand::None);
    let ctx = DecodeContext::for_loaded_input_with_demand(
        &arena,
        &DecodePolicy::default(),
        file.byte_len() as u64,
        demand,
    )?;
    let (decoded, format, attrs) = match extension {
        #[cfg(feature = "inventor")]
        "ipt" => {
            let snapshot = cadmpeg_container::compound::CompoundSnapshot::from_input(&ctx, file)?;
            let (decoded, sketch) = InventorCodec::preview(
                &ctx, snapshot, cadmpeg_core::decode::View::over_retained(identity),
            )?;
            (decoded, InventorCodec::FORMAT, Attributes { sketch, ..Default::default() })
        }
        #[cfg(feature = "solidworks")]
        "sldprt" | "sldasm" => {
            let mut attrs = Attributes { remaining: sldprt::MAX_PAYLOAD, ..Default::default() };
            let model = SldprtCodec::preview(&ctx, file, identity, &mut |name, data| {
                attrs.inspect(name, data, extension == "sldasm")
            })?;
            attrs.display.read_images(&mut attrs.streams);
            if let [(config, pitch)] = attrs.configs.as_slice() {
                attrs.display.state = attrs.states.get(config).copied();
                attrs.display.pitch = *pitch;
            } else if attrs.states.len() == 1 {
                attrs.display.state = attrs.states.values().next().copied();
            }
            (model, SldprtCodec::FORMAT, attrs)
        }
        _ => return Err(CodecError::malformed("不支持的零件格式").into()),
    };
    let part = DecodeResult::from_decoded_with(
        &ctx,
        decoded,
        format,
        &Default::default(),
        ContentDigest::Omit,
    )?;
    ctx.finish_session()?;
    Ok((part, attrs))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在生成网格前释放密钥和文件，防止可选流的容错逻辑掩盖读取失败。
//Params: [IN] extension 格式，[IN] drawing 已授权的密文输入
//Result: 成功返回模型和外观，任何读取错误均中止预览。
fn open(
    extension: &str,
    drawing: file_io::FileSource,
) -> Result<(DecodeResult, Attributes), String> {
    let identity = *drawing.fingerprint();
    let file = File {
        size: drawing.size(),
        drawing: Mutex::new(drawing),
    };
    let result = parse(extension, &file, &identity);
    if file
        .drawing
        .into_inner()
        .map_err(|_| "读取上下文失效")?
        .failed()
    {
        return Err("受控文件读取失败".into());
    }
    result.map_err(|e| format!("模型解析失败，{e}"))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从受控零件生成网格和颜色。
//Params: [IN] extension 零件扩展名，[IN] drawing 已授权的密文输入
//Result: 成功返回零件，读取失败或缺少几何时返回错误。
pub(super) fn part(extension: &str, drawing: file_io::FileSource) -> Result<PartMesh, String> {
    match extension {
        #[cfg(feature = "inventor")]
        "ipt" => {
            let (part, attrs) = open(extension, drawing)?;
            finish_inventor(part, attrs.sketch)
        }
        #[cfg(feature = "solidworks")]
        "sldprt" => {
            let (part, attrs) = open(extension, drawing)?;
            finish_sldprt(AppearanceInput::Parsed(attrs.alpha), attrs.display, part)
        }
        _ => Err("不支持的零件格式".into()),
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从受控装配生成零件实例与引用。
//Params: [IN] drawing 已授权的装配输入
//Result: 成功返回场景，文件或装配关系损坏时返回错误。
#[cfg(feature = "solidworks")]
pub(super) fn assembly(drawing: file_io::FileSource) -> Result<sldasm::Assembly, String> {
    let (part, attrs) = open("sldasm", drawing)?;
    sldasm::assemble(
        part,
        AppearanceInput::Parsed(attrs.alpha),
        attrs.display,
        attrs.streams,
    )
}

#[cfg(all(test, feature = "solidworks"))]
pub(crate) mod tests {
    use super::*;

    // 测试输入拒绝整图借用，可指定任何不应被读取的区间。
    #[derive(Debug)]
    struct Probe<'a> {
        bytes: &'a [u8],
        forbidden: std::ops::Range<usize>,
        largest: std::sync::atomic::AtomicUsize,
    }

    impl RangeInput for Probe<'_> {
        //////////////////////////////////////////////////////////////////////////
        //Desc:  提供测试原件长度。
        //Result: 原件字节数。
        fn byte_len(&self) -> usize {
            self.bytes.len()
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  记录最大请求并拦截任何越界、整图读取或落入禁止区间的访问。
        //Params: [IN] offset 正文偏移，[OUT] output 解析器的目标缓冲区
        //Result: 只有获准的区间可以读出。
        fn read_at(&self, offset: usize, output: &mut [u8]) -> std::io::Result<()> {
            self.largest
                .fetch_max(output.len(), std::sync::atomic::Ordering::Relaxed);
            let end = offset + output.len();
            if end > self.bytes.len()
                || output.len() == self.bytes.len()
                || (!self.forbidden.is_empty()
                    && offset < self.forbidden.end
                    && end > self.forbidden.start)
            {
                return Err(std::io::Error::other("禁止访问此范围"));
            }
            output.copy_from_slice(&self.bytes[offset..end]);
            Ok(())
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  让现有目录完整性测试也通过受控解析路径读取同一份模型。
    //Params: [IN] bytes 测试原件
    //Result: 目录和成员均通过校验时为真。
    pub(crate) fn accepts(bytes: &[u8]) -> bool {
        let probe = Probe {
            bytes,
            forbidden: 0..0,
            largest: Default::default(),
        };
        parse("sldprt", &probe, &[1; 32]).is_ok()
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  核对分段读取时组件顺序、变换、外部引用和面片属性不变。
    //Params: [IN] bytes 测试原件，[IN] local 明文入口的解析结果
    pub(crate) fn check_assembly(bytes: &[u8], local: &sldasm::Assembly) {
        let probe = Probe {
            bytes,
            forbidden: 0..0,
            largest: Default::default(),
        };
        let (part, attrs) = parse("sldasm", &probe, &[1; 32]).unwrap();
        let scene = sldasm::assemble(
            part,
            AppearanceInput::Parsed(attrs.alpha),
            attrs.display,
            attrs.streams,
        )
        .unwrap();
        assert_eq!(scene.instances.len(), local.instances.len());
        assert_eq!(scene.meshes.len(), local.meshes.len());
        for (actual, expected) in scene.instances.iter().zip(&local.instances) {
            assert_eq!(actual.file, expected.file);
            assert_eq!(actual.name, expected.name);
            assert_eq!(actual.matrix, expected.matrix);
            assert_eq!(actual.mesh, expected.mesh);
        }
        for (actual, expected) in scene.meshes.iter().zip(&local.meshes) {
            assert!(actual.indices == expected.indices && actual.positions == expected.positions);
            assert!(
                actual.color_ranges == expected.color_ranges
                    && actual.color_values == expected.color_values
            );
            assert!(
                actual.thread_ranges == expected.thread_ranges
                    && actual.thread_v == expected.thread_v
            );
        }
    }

    const PART: &[u8] = include_bytes!("../../../tests/fixtures/smd-button.sldprt");

    //////////////////////////////////////////////////////////////////////////
    //Desc:  显示网格已覆盖全部面时，两种预览入口均保留拓扑和网格，不再派生建模用的参数边界。
    #[test]
    fn cached_preview_keeps_topology_without_rebuilding_boundaries() {
        let bytes = include_bytes!("../../../tests/fixtures/new900/rob-12107.sldprt");
        let (input, _) = sldprt::prepare(bytes);
        let local = read_part(&SldprtCodec, &input).unwrap();
        let source = Probe { bytes, forbidden: 0..0, largest: Default::default() };
        let (ranged, _) = parse("sldprt", &source, &[1; 32]).unwrap();
        for part in [local, ranged] {
            let ir = part.ir();
            assert_eq!(ir.geometry.bodies.len(), 1);
            assert_eq!(ir.geometry.faces.len(), 16);
            assert_eq!(ir.model.tessellations.len(), 16);
            assert!(ir.geometry.pcurves.is_empty(), "额外生成了 {} 条参数边界", ir.geometry.pcurves.len());
        }
        let mesh = decode("sldprt", bytes).unwrap();
        assert!(mesh.solid && mesh.warning.is_empty());
        assert_eq!(mesh.indices.len(), 1788 * 3);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  缺少显示网格的零件仍需补齐参数边界，保证能从实体生成完整三角面。
    #[test]
    fn uncached_preview_tessellates_solid() {
        let source = Probe { bytes: PART, forbidden: 0..0, largest: Default::default() };
        let (part, attrs) = parse("sldprt", &source, &[1; 32]).unwrap();
        assert!(part.ir().model.tessellations.is_empty());
        assert!(!part.ir().geometry.pcurves.is_empty());
        let mesh = finish_sldprt(AppearanceInput::Parsed(attrs.alpha), attrs.display, part).unwrap();
        assert!(mesh.solid && mesh.warning.is_empty());
        assert_eq!(mesh.indices.len(), 1270 * 3);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  受控范围读取与明文读取都应按完整路径关联内嵌图片，图片可以位于名称表之前。
    #[test]
    fn range_preserves_user_texture() {
        let png = [
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
            0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
            137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 1, 99, 248, 207, 192, 80,
            15, 0, 4, 128, 1, 127, 139, 165, 144, 223, 0, 0, 0, 0, 73, 69,
            78, 68, 174, 66, 96, 130,
        ];
        let name = r"C:\cad\a.png";
        let mut names = vec![1, 0, 0, 0, 255, 254, 255, name.len() as u8];
        names.extend(name.encode_utf16().flat_map(u16::to_le_bytes));
        let mut layouts = 2_u32.to_le_bytes().to_vec();
        for marker in [0, 1] {
            layouts.extend(b"\xff\xfe\xff\0\xff\xfe\xff\0");
            layouts.extend([marker; 48]);
            layouts.extend([1, 0, 0]);
        }
        let bytes = sldprt::tests::native_zip_with_blocks(&[
            ("Contents/DisplayLists", &[]),
            ("OleItemInformation/OLE_Item_Image_1", &png),
            ("OleItemInformation/OLE_Item_Data", &layouts),
            ("UserTextures/Texture_0", &png),
            ("UserTextures/TextureNameMap", &names),
        ]);
        let input = Probe { bytes: &bytes, forbidden: 0..0, largest: Default::default() };
        let (_, local) = sldprt::prepare(&bytes);
        assert_eq!(local.images.get(name).unwrap(), &png);
        let (_, attrs) = parse("sldprt", &input, &[1; 32]).unwrap();
        assert_eq!(attrs.display.images, local.images);
        assert_eq!(local.pictures, vec![([1; 48], png.to_vec())]);
        assert_eq!(attrs.display.pictures, local.pictures);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  对比原生块、复合文件和含透明外观零件的两条读取路径。
    #[test]
    fn range_matches_local_model() {
        for bytes in [
            PART,
            include_bytes!("../../../tests/fixtures/new500/033.sldprt").as_slice(),
            include_bytes!("../../../tests/fixtures/glass-box.sldprt").as_slice(),
        ] {
            let input = Probe {
                bytes,
                forbidden: 0..0,
                largest: Default::default(),
            };
            let (part, attrs) = parse("sldprt", &input, &[1; 32]).unwrap();
            let mesh = finish_sldprt(
                AppearanceInput::Parsed(attrs.alpha),
                attrs.display,
                part,
            )
            .unwrap();
            let local = decode("sldprt", bytes).unwrap();
            assert!(input.largest.into_inner() <= 8192);
            assert!(!mesh.indices.is_empty());
            assert!(mesh.indices == local.indices);
            assert!(mesh.positions == local.positions);
            assert!(mesh.normals == local.normals);
            assert!(mesh.color_ranges == local.color_ranges);
            assert!(mesh.color_values == local.color_values);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  缩略图不能触发正文读取，必需几何区间读取失败或校验错误时必须拒绝打开。
    #[test]
    fn skips_thumbnail_and_fails_closed_on_geometry_errors() {
        let mut bytes = PART.to_vec();
        let mut header = PART[8..34].to_vec();
        header[22..26].copy_from_slice(&7u32.to_le_bytes());
        bytes.extend(header);
        bytes.extend((*b"Preview").map(|c| c.rotate_left(4)));
        let start = bytes.len();
        let compressed = u32::from_le_bytes(PART[22..26].try_into().unwrap()) as usize;
        bytes.extend_from_slice(&PART[68..68 + compressed]);
        let input = Probe {
            bytes: &bytes,
            forbidden: start..bytes.len(),
            largest: Default::default(),
        };
        parse("sldprt", &input, &[1; 32]).unwrap();
        let denied = Probe {
            bytes: PART,
            forbidden: 100..200,
            largest: Default::default(),
        };
        assert!(parse("sldprt", &denied, &[1; 32]).is_err());
        bytes[18] ^= 1;
        let corrupt = Probe {
            bytes: &bytes,
            forbidden: 0..0,
            largest: Default::default(),
        };
        assert!(parse("sldprt", &corrupt, &[1; 32]).is_err());
    }
}
