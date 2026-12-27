// SPDX-License-Identifier: Apache-2.0
//////////////////////////////////////////////////////////////////////////
//Desc:  守望者只读几何预览，逐条读取压缩成员或复合文件流，不保存原图。
use super::*;
use crate::layout::{zip_central_header as central, zip_eocd_header as eocd};
use cadmpeg_container::compound::RangeInput;
use flate2::{Decompress, FlushDecompress, Status};

type Inspect<'a> = dyn FnMut(&str, &[u8]) -> Result<(), CodecError> + 'a;

//////////////////////////////////////////////////////////////////////////
//Desc:  排除明确属于文件缩略图而非几何或材质的流。
//Params: [IN] path 成员路径
//Result: 不需要读取正文时返回真。
pub(super) fn unused(path: &str) -> bool {
    matches!(
        path.trim_start_matches('/'),
        "Preview"
            | "PreviewPNG"
            | "PreviewBitmap"
            | "docProps/thumbnail.jpeg"
            | "docProps/thumbnail.png"
    )
}

//////////////////////////////////////////////////////////////////////////
//Desc:  根据文件头选择容器，只保留预览需要的模型记录。
//Params: [IN] ctx 解析预算，[IN] file 只读源，[IN] identity 授权绑定的密文标识
//        [IN] inspect 在解码过程中提取外观和装配数据的回调
//Result: 几何解码所需的扫描结果，结构或范围无效时返回错误。
pub(crate) fn scan<'a>(
    ctx: &DecodeContext<'_>,
    file: &dyn RangeInput,
    identity: &'a [u8],
    inspect: &mut Inspect<'_>,
) -> Result<ContainerScan<'a>, CodecError> {
    let mut header = [0; 8];
    file.read_at(0, &mut header).map_err(CodecError::Io)?;
    if header == COMPOUND_FILE_MAGIC {
        let snapshot = CompoundSnapshot::from_input(ctx, file)?;
        let compound = scan_snapshot(ctx, snapshot, 1, Some(inspect))?;
        return completed_scan(ctx, identity, None, NativeMarkers::default(), compound);
    }
    let version = u32::from_be_bytes([header[4], header[5], header[6], header[7]]);
    let native = members(ctx, file, inspect)?;
    completed_scan(
        ctx,
        identity,
        Some(version),
        native,
        CompoundStreams::default(),
    )
}

//////////////////////////////////////////////////////////////////////////
//Desc:  扫描两个记录间的间隙，命中后由调用方按长度跨过正文。
//Params: [IN] file 文件读取接口，[IN] at 搜索起点
//Result: 返回下一个标记的逻辑偏移，文件末尾返回空。
fn marker(file: &dyn RangeInput, mut at: usize) -> Result<Option<usize>, CodecError> {
    let mut buf = [0u8; 4096];
    // 常见记录紧邻或仅相隔四字节，先读短前缀，不预读压缩正文。
    let mut width = 12;
    while at + MARKER.len() <= file.byte_len() {
        let n = width.min(file.byte_len() - at);
        file.read_at(at, &mut buf[..n]).map_err(CodecError::Io)?;
        if let Some(pos) = memchr::memmem::find(&buf[..n], &MARKER) {
            return Ok(Some(at + pos));
        }
        at += n - (MARKER.len() - 1);
        width = buf.len();
    }
    Ok(None)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  以固定大小的暂存区逐段解压单个成员，不读取下一个成员。
//Params: [IN] ctx 解码预算，[IN] file 范围源，[IN] start 压缩区起点，[IN] frame 已验证的块头
//Result: 返回解压后的解析记录，压缩格式、补零、长度和 CRC 必须全部有效。
fn inflate(
    ctx: &DecodeContext<'_>,
    file: &dyn RangeInput,
    start: usize,
    frame: BlockFrame,
) -> Result<Vec<u8>, CodecError> {
    let mut writer = ctx.begin_expand(ExpandSpec::Exact(u64::from(frame.uncomp_sz)))?;
    let mut decoder = Decompress::new(false);
    let mut data = [0u8; 8192];
    let mut result = [0u8; 8192];
    let mut left = index_from_u32(frame.comp_sz);
    let mut at = start;
    let mut finished = false;
    while left != 0 {
        let n = left.min(data.len());
        file.read_at(at, &mut data[..n]).map_err(CodecError::Io)?;
        let mut chunk = &data[..n];
        while !finished && !chunk.is_empty() {
            let before = (decoder.total_in(), decoder.total_out());
            let status = decoder
                .decompress(chunk, &mut result, FlushDecompress::None)
                .map_err(|_| CodecError::malformed("invalid SolidWorks DEFLATE data"))?;
            let used = (decoder.total_in() - before.0) as usize;
            let wrote = (decoder.total_out() - before.1) as usize;
            writer.write(&result[..wrote])?;
            chunk = &chunk[used..];
            finished = status == Status::StreamEnd;
            if !finished && used + wrote == 0 {
                return malformed_member();
            }
        }
        if chunk.iter().any(|&b| b != 0) {
            return malformed_member();
        }
        at += n;
        left -= n;
    }
    while !finished {
        let before = decoder.total_out();
        let status = decoder
            .decompress(&[], &mut result, FlushDecompress::Finish)
            .map_err(|_| CodecError::malformed("truncated SolidWorks DEFLATE data"))?;
        let wrote = (decoder.total_out() - before) as usize;
        writer.write(&result[..wrote])?;
        finished = status == Status::StreamEnd;
        if !finished && wrote == 0 {
            return malformed_member();
        }
    }
    let decoded = writer.finalize_owned()?;
    if crc32fast::hash(&decoded) != frame.crc {
        return malformed_member();
    }
    Ok(decoded)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  统一报告成员或目录不一致。
//Result: 返回无法安全确定成员边界的格式错误。
fn malformed_member<T>() -> Result<T, CodecError> {
    Err(CodecError::malformed(
        "invalid SolidWorks member or directory",
    ))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  固定窗口扫描目录尾部，保留填充位置和计数，避免按不可信的剩余文件长度分配。
//Params: [IN] file 逻辑原图，[IN] start 目录起点，[IN] at 成员目录结束处，[IN] count 成员数
//Result: 仅接受唯一且与成员数量和位置一致的目录结束记录。
fn validate_tail(
    file: &dyn RangeInput,
    start: usize,
    at: usize,
    count: u16,
) -> Result<(), CodecError> {
    use crate::layout::{footer_padding_body as footer, named_padding_header as named};
    let len = file.byte_len();
    let mut cells = Vec::new();
    let mut footers = BTreeMap::new();
    let mut roots = Vec::new();
    let mut window = [0; 8192];
    let mut cursor = at;
    while cursor < len {
        let size = (len - cursor).min(window.len());
        file.read_at(cursor, &mut window[..size])
            .map_err(CodecError::Io)?;
        // 最长的固定记录头为 40 字节，跨窗口的候选只在下一窗口中处理。
        let step = if cursor + size == len {
            size
        } else {
            size - named::LEN + 1
        };
        for i in 0..step {
            let pos = cursor + i;
            let record = &window[i..size];
            if record.len() < footer::LEN {
                break;
            }
            if record[..4] == [0; 4]
                && View::u16_le_at(record, footer::ENTRIES_DISK) == Some(count)
                && View::u16_le_at(record, footer::ENTRIES_TOTAL) == Some(count)
                && View::u16_le_at(record, footer::COMMENT_LEN) == Some(0)
                && View::u32_le_at(record, footer::FIVE_L) != Some(0)
            {
                let mut fields = [0; footer::LEN];
                fields.copy_from_slice(&record[..footer::LEN]);
                footers.insert(pos, fields);
            }
            if record.len() >= eocd::LEN
                && record[4..8] == [0; 4]
                && record[20..22] == [0; 2]
                && View::u16_le_at(record, eocd::ENTRIES_DISK) == Some(count)
                && View::u16_le_at(record, eocd::ENTRIES_TOTAL) == Some(count)
                && View::u32_le_at(record, eocd::CENTRAL_SIZE).map(index_from_u32)
                    == Some(pos - start)
                && View::u32_le_at(record, eocd::CENTRAL_OFFSET).map(index_from_u32)
                    == Some(start - outer_hdr::LEN)
            {
                roots.push(pos);
            }
            if pos < at + 2
                || record.len() < named::LEN
                || !record.starts_with(&MARKER)
                || View::u16_le_at(record, named::EXTRA_LEN) != Some(0)
            {
                continue;
            }
            let length = View::u32_le_at(record, named::L).unwrap();
            let n = usize::from(View::u16_le_at(record, named::NAME_LEN).unwrap());
            if length == 0
                || n == 0
                || n > len - pos - named::LEN
                || length.checked_mul(2) != View::u32_le_at(record, named::TWO_L)
                || Some(length / 2) != View::u32_le_at(record, named::HALF_L)
            {
                continue;
            }
            let mut name = vec![0; n];
            file.read_at(pos + named::LEN, &mut name)
                .map_err(CodecError::Io)?;
            if nibble_swap_name(&name).is_some() {
                cells.push((pos, index_from_u32(length), pos + named::LEN + n));
            }
        }
        cursor += step;
    }
    let valid = roots
        .into_iter()
        .filter(|&root| {
            if at == root {
                return root + eocd::LEN == len;
            }
            native_layout::validate_grid(len, at + 2, root, count, &cells, |pos| {
                footers.get(&pos).copied()
            })
        })
        .take(2)
        .count();
    if valid != 1 {
        return malformed_member();
    }
    Ok(())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  逐个核对中央目录和本地块，目录中的偏移不得越过当前文件或重复引用。
//Params: [IN] file 逻辑原图，[IN] start 中央目录起点，[IN] offsets 已扫描的成员边界
//Result: 返回已验证的成员偏移与目录项，目录不完整时失败。
fn directory(
    file: &dyn RangeInput,
    start: usize,
    offsets: &BTreeMap<usize, usize>,
) -> Result<(BTreeSet<usize>, Vec<DirectoryEntry>), CodecError> {
    let mut at = start;
    let mut ids = BTreeSet::new();
    let mut entries = Vec::new();
    while file.byte_len() - at >= central::LEN {
        let mut header = [0; central::LEN];
        file.read_at(at, &mut header).map_err(CodecError::Io)?;
        if header[6..12] != MARKER {
            break;
        }
        if header[central::EXTRA_LEN..central::DISK_START + 2]
            .iter()
            .any(|&b| b != 0)
        {
            return malformed_member();
        }
        let local = index_from_u32(View::u32_le_at(&header, central::LOCAL_OFFSET).unwrap())
            .checked_add(12)
            .ok_or_else(|| CodecError::malformed("invalid local offset"))?;
        if offsets.get(&local).is_none_or(|&end| end > start) || !ids.insert(local) {
            return malformed_member();
        }
        let len = usize::from(View::u16_le_at(&header, central::NAME_LEN).unwrap());
        if file.byte_len() - at < central::LEN + len + 6 {
            return malformed_member();
        }
        let mut record = vec![0; central::LEN + len + 6];
        record[..central::LEN].copy_from_slice(&header);
        file.read_at(at + central::LEN, &mut record[central::LEN..])
            .map_err(CodecError::Io)?;
        let mut check = vec![0; block_hdr::LEN + len];
        file.read_at(local, &mut check).map_err(CodecError::Io)?;
        if check[..26] != header[6..32] || check[26..] != record[46..46 + len] {
            return malformed_member();
        }
        let mut entry = native_layout::full_directory_entry(&record, 6, central::LEN + len)
            .ok_or_else(|| CodecError::malformed("invalid SolidWorks directory entry"))?;
        entry.offset += at;
        entries.push(entry);
        at += central::LEN + len;
    }
    let count =
        u16::try_from(entries.len()).map_err(|_| CodecError::malformed("too many members"))?;
    validate_tail(file, start, at, count)?;
    Ok((ids, entries))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取本地块、缓存单元和目录，依照实际长度跳过缩略图、填充和已消费的记录。
//Params: [IN] ctx 解码预算，[IN] file 范围源，[IN] inspect 已通过校验的记录回调
//Result: 经过目录归属和校验和检查的记录集。
fn members(
    ctx: &DecodeContext<'_>,
    file: &dyn RangeInput,
    inspect: &mut Inspect<'_>,
) -> Result<NativeMarkers, CodecError> {
    let mut native = NativeMarkers::default();
    let mut extents = BTreeMap::new();
    let mut cursor = outer_hdr::LEN;
    let mut limit = file.byte_len();
    while let Some(at) = marker(file, cursor)? {
        cursor = at + MARKER.len();
        if at + block_hdr::LEN > limit {
            break;
        }
        let mut header = [0; block_hdr::LEN];
        file.read_at(at, &mut header).map_err(CodecError::Io)?;
        // 中央目录的版本字段也含有块标记，其本地偏移指向已读成员。
        if at >= 14 && at + 40 <= limit && !extents.is_empty() {
            let mut made = [0; 2];
            file.read_at(at - 2, &mut made).map_err(CodecError::Io)?;
            if made == [0, 0] {
                let mut relative = [0; 4];
                file.read_at(at + 36, &mut relative)
                    .map_err(CodecError::Io)?;
                if index_from_u32(u32::from_le_bytes(relative))
                    .checked_add(12)
                    .is_some_and(|local| extents.contains_key(&local))
                {
                    limit = at - central::VERSION_NEEDED;
                    let (accepted, entries) = directory(file, limit, &extents)?;
                    native
                        .blocks
                        .retain(|block| accepted.contains(&block.offset));
                    extents.retain(|offset, _| accepted.contains(offset));
                    native.directory = entries;
                    break;
                }
            }
        }
        let frame = BlockFrame {
            type_id: View::u32_le_at(&header, block_hdr::TYPE_ID).unwrap(),
            crc: View::u32_le_at(&header, block_hdr::CRC32).unwrap(),
            comp_sz: View::u32_le_at(&header, block_hdr::COMP_SZ).unwrap(),
            uncomp_sz: View::u32_le_at(&header, block_hdr::UNCOMP_SZ).unwrap(),
            pre_sz: View::u32_le_at(&header, block_hdr::PRE_SZ).unwrap(),
        };
        let name_len = index_from_u32(frame.pre_sz);
        if name_len > 65535 || name_len > limit - at - block_hdr::LEN {
            continue;
        }
        let start = at + block_hdr::LEN + name_len;
        let mut local = vec![0; block_hdr::LEN + name_len];
        local[..block_hdr::LEN].copy_from_slice(&header);
        file.read_at(at + block_hdr::LEN, &mut local[block_hdr::LEN..])
            .map_err(CodecError::Io)?;
        if let Some(mut cell) = try_cache_cell(&local, 0) {
            cell.offset = at;
            native.cache_cells.push(cell);
            cursor = start;
            continue;
        }
        let Some(end) = start
            .checked_add(index_from_u32(frame.comp_sz))
            .filter(|&n| n <= limit)
        else {
            continue;
        };
        if frame.comp_sz == 0 || index_from_u32(frame.uncomp_sz) > MAX_UNCOMP {
            continue;
        }
        let name = nibble_swap_name(&local[block_hdr::LEN..]);
        if name.as_deref().is_some_and(unused) {
            extents.insert(at, end);
            cursor = end;
            continue;
        }
        let data = inflate(ctx, file, start, frame)?;
        let mut block = block_from_inflated(ctx, &local, 0, &frame, data, &mut native.given_up)?
            .ok_or_else(|| CodecError::malformed("invalid SolidWorks member CRC or length"))?;
        block.offset = at;
        native.blocks.push(block.into_block());
        extents.insert(at, end);
        cursor = end;
    }
    let ranges: Vec<_> = extents.into_iter().collect();
    native_layout::place_cells(&mut native.cache_cells, limit, &ranges)?;
    ctx.charge_entities(u64_from_index(native.blocks.len()), "admit SLDPRT block")?;
    ctx.charge_entities(
        u64_from_index(native.cache_cells.len()),
        "admit SLDPRT cache cell",
    )?;
    ctx.charge_entities(
        u64_from_index(native.directory.len()),
        "admit SLDPRT directory entry",
    )?;
    for block in &native.blocks {
        inspect(block.section.name().unwrap_or(""), &block.payload)?;
    }
    Ok(native)
}
