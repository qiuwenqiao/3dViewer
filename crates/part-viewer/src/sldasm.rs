//////////////////////////////////////////////////////////////////////////
//Desc:  按 SolidWorks 装配显示记录恢复组件、共享网格与世界坐标变换。

use super::*;

#[wasm_bindgen(getter_with_clone)]
pub struct Instance {
    pub name: String,
    pub file: String,
    pub matrix: Vec<f64>,
    pub mesh: Option<usize>,
}

#[wasm_bindgen]
pub struct Assembly {
    pub(super) meshes: Vec<PartMesh>,
    pub(super) instances: Vec<Instance>,
}

#[wasm_bindgen]
impl Assembly {
    //////////////////////////////////////////////////////////////////////////
    //Desc:  依次交出实例，避免在工作线程中多次复制同一份顶点。
    //Result: 下一个实例，读取结束时为空
    pub fn next_instance(&mut self) -> Option<Instance> {
        self.instances.pop()
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  取出指定组件的共享网格。
    //Params: [IN] index 实例引用的网格下标
    //Result: 首次读取时返回局部网格，已取出或下标无效时为空
    pub fn take_mesh(&mut self, index: usize) -> Option<PartMesh> {
        let mesh = self.meshes.get_mut(index)?;
        (!mesh.indices.is_empty()).then(|| std::mem::take(mesh))
    }
}

#[derive(PartialEq)]
enum ComponentState {
    Active,
    Suppressed,
    VirtualWithoutBounds,
    EmptyVirtual,
}

struct Record {
    state: ComponentState,
    offset: usize,
    path: String,
    config: String,
    file: String,
    matrix: Vec<f64>,
    cache: Option<u64>,
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取显示列表和面目录共用的 UTF-16 字符串。
//Params: [IN] data 从字符串标记开始的字节
//Result: 字符串及紧随其后的字节，长度或编码无效时为空
fn string(data: &[u8]) -> Option<(String, &[u8])> {
    let data = data.strip_prefix(&[255, 254, 255])?;
    let (&n, mut tail) = data.split_first()?;
    let count = if n == 255 {
        let size = u16::from_le_bytes(tail.get(..2)?.try_into().ok()?);
        tail = &tail[2..];
        usize::from(size)
    } else {
        usize::from(n)
    };
    let units: Vec<_> = tail
        .get(..2 * count)?
        .chunks_exact(2)
        .map(|v| u16::from_le_bytes([v[0], v[1]]))
        .collect();
    Some((String::from_utf16(&units).ok()?, &tail[2 * count..]))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在二进制记录中查找带长度前缀的字符串。
//Params: [IN] data 显示列表或面目录
//Result: 字符串起点、内容及剩余字节
fn strings(data: &[u8]) -> impl Iterator<Item = (usize, String, &[u8])> {
    data.windows(3)
        .enumerate()
        .filter(|(_, w)| *w == [255, 254, 255])
        .filter_map(|(i, _)| {
            let (s, tail) = string(&data[i..])?;
            Some((i, s, tail))
        })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  核对显示记录中的空范围、压缩标记和配置，识别未参与显示的实例。
//Params: [IN] bounds 位姿后保存的包围盒和包围球
//        [IN] fields 引用文件路径后的组件属性
//Result: 证据不足时仍按活动组件处理，保留外部零件查找和缺件告警
fn component_state(bounds: &[u8], fields: &[u8]) -> ComponentState {
    // 空范围的最大角为 (-1,-1,-1)，包围球半径为 -2。单凭空范围无法区分
    // 压缩组件、仅含基准面的虚拟件和确实未能解析的外部导入件。
    let Some(range) = bounds.get(1..81) else {
        return ComponentState::Active;
    };
    if !range
        .chunks_exact(8)
        .zip([0., 0., 0., -1., -1., -1., 1., 1., 1., -2.])
        .all(|(bytes, value)| f64::from_le_bytes(bytes.try_into().unwrap()) == value)
    {
        return ComponentState::Active;
    }
    let field = |at: usize| {
        fields
            .get(at..at + 4)
            .map(|v| u32::from_le_bytes(v.try_into().unwrap()))
    };
    // 另存后子装配的旧实例名可能已不在当前树里。压缩记录同时没有活动配置。
    if field(24) == Some(1) && field(32) == Some(u32::MAX) {
        ComponentState::Suppressed
    } else if field(56) == Some(1) {
        ComponentState::VirtualWithoutBounds
    } else {
        ComponentState::Active
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取实例的世界变换与引用，子装配的显示记录已经包含父级变换。
//Params: [IN] offset 原始记录位置
//        [IN] path 带所属装配名的实例路径
//        [IN] data 路径后面的字段
//Result: 有效的装配实例记录，其他字符串返回空
fn record(offset: usize, path: String, data: &[u8]) -> Option<Record> {
    if !path.split('/').all(|segment| {
        segment
            .rsplit_once('@')
            .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty())
    }) {
        return None;
    }
    let (&flag, data) = data.split_first()?;
    if flag > 1 {
        return None;
    }
    let size = 32 + 72 * usize::from(flag);
    let mut numbers = data
        .get(..size)?
        .chunks_exact(8)
        .map(|b| f64::from_le_bytes(b.try_into().unwrap()));
    let mut matrix = vec![0.; 16];
    for axis in 0..3 {
        matrix[axis * 5] = 1.;
        if flag == 1 {
            for j in 0..3 {
                matrix[axis * 4 + j] = numbers.next()?;
            }
        }
    }
    for v in &mut matrix[12..15] {
        *v = numbers.next()? * 1000.;
    }
    matrix[15] = numbers.next()?;
    if matrix[15] != 1. || !matrix.iter().all(|n| n.is_finite()) {
        return None;
    }

    // 配置名与文档名之间有三个整数。组件外观会使这一组字段的位置后移。
    let mut state = ComponentState::Active;
    let mut config = String::new();
    let mut file = String::new();
    for (_, name, rest) in strings(&data[size..]) {
        if name.contains('@') {
            break;
        }
        if let Some((_, tail)) = rest.get(12..).and_then(string)
            && let Some((source, fields)) = string(tail)
            && source.to_ascii_lowercase().ends_with(".sldprt")
        {
            state = component_state(&data[size..], fields);
            config = name;
            file = source;
            break;
        }
    }
    Some(Record {
        state,
        offset,
        path,
        config,
        file,
        matrix,
        cache: None,
    })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按实例路径逐层检查装配树，继承父组件的隐藏和压缩状态。
//Params: [IN] ir 已解码的装配树
//        [IN] path 显示列表中的完整路径
//Result: 隐藏状态和已确认的原型，另存后名称变化时保留显示记录
fn component<'a>(ir: &'a CadIr, path: &str) -> (bool, Option<&'a ProductDefinitionId>) {
    let model = &ir.model;
    let Some(mut def) = model.product_definitions.iter().find(|d| d.is_root()) else {
        return (false, None);
    };
    for segment in path.split('/') {
        let name = segment.rsplit_once('@').unwrap().0;
        let Some(o) = model
            .occurrences
            .iter()
            .find(|o| o.name.as_deref() == Some(name) && def.occurrences.contains(&o.id))
        else {
            return (false, None);
        };
        if o.suppressed == Some(true) || o.visible == Some(false) {
            return (true, None);
        }
        let Some(next) = model
            .product_definitions
            .iter()
            .find(|d| d.id == o.prototype)
        else {
            return (false, None);
        };
        def = next;
    }
    (false, Some(&def.id))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从独立缓存中按目录标识截取组件的面表，并复用零件解码器校验三角带。
//Params: [IN/OUT] records 为组件关联目录中的原始标识或共享标识
//        [IN] streams 校验通过的独立面缓存流
//        [IN] colors 显示列表给出的组件默认外观
//        [OUT] meshes 按记录顺序保存的局部网格
//Result: 遇到无法解码的面表时返回错误
fn separate(
    records: &mut [Record],
    streams: &HashMap<String, Vec<u8>>,
    colors: &[Option<Color>],
    meshes: &mut [PartMesh],
) -> Result<(), String> {
    let Some(dir) = streams.get("FaceTessellations/Directory") else {
        return Ok(());
    };
    let mut chunks = HashMap::<String, HashMap<u64, usize>>::new();
    let paths: HashMap<_, _> = records
        .iter()
        .enumerate()
        .map(|(i, r)| (r.path.clone(), i))
        .collect();
    for (_, path, fields) in strings(dir) {
        let Some(&i) = paths.get(&path) else { continue };
        let Some((file, tail)) = fields.get(28..).and_then(string) else {
            continue;
        };
        let alias = u64::from_le_bytes(fields[12..20].try_into().unwrap());
        let id = u64::from_le_bytes(fields[20..28].try_into().unwrap());
        if alias != 0 {
            records[i].cache = Some(alias);
        } else if id != 0 && !file.is_empty() {
            records[i].cache = Some(id);
            chunks
                .entry(format!("FaceTessellations/{file}"))
                .or_default()
                .insert(id, i);
        } else if id != 0
            && records[i].state == ComponentState::VirtualWithoutBounds
            && tail.starts_with(&u32::MAX.to_le_bytes())
        {
            // 目录明确给出空文件名和无效块号，且没有指向共享网格的别名。
            // 目录缺失或有文件名却读不到缓存时，不能把组件当成空件。
            records[i].state = ComponentState::EmptyVirtual;
        }
    }
    for (file, mut ids) in chunks {
        let Some(data) = streams.get(&file) else {
            continue;
        };
        let mut starts = Vec::new();
        for (at, bytes) in data.windows(8).enumerate() {
            if let Some(i) = ids.remove(&u64::from_le_bytes(bytes.try_into().unwrap())) {
                starts.push((at, i));
                if ids.is_empty() {
                    break;
                }
            }
        }
        let mut end = data.len();
        for (at, i) in starts.into_iter().rev() {
            let Some(payload) = data.get(at + 12..end) else {
                return Err("装配面表越界".into());
            };
            end = at.saturating_sub(4);
            let mut display = sldprt::Display::default();
            display.data.extend(sldprt::FACE);
            display.data.extend(payload);
            let (part, _, _) = read_part(&SldprtCodec, &sldprt::display_block(&display.data))
                .map_err(|e| format!("装配面网格解析失败，{e}"))?
                .into_parts();
            display_groups(&part, &display, &[], &colors[i..=i], &mut meshes[i..=i]);
        }
    }
    Ok(())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从装配显示列表构造实例与局部网格，保留未内嵌的外部零件引用。
//Params: [IN] bytes SLDASM 原件
//Result: 装配场景，无法读取文件或确认网格归属时返回错误
#[wasm_bindgen]
pub fn decode_assembly(bytes: &[u8]) -> Result<Assembly, String> {
    let mut streams = HashMap::new();
    let (input, mut display) = if bytes.starts_with(&[0xd0, 0xcf]) {
        (
            std::borrow::Cow::Borrowed(bytes),
            sldprt::Display::default(),
        )
    } else {
        sldprt::prepare_sections(bytes, Some(&mut streams))
    };
    let (mut ir, _, _) = read_part(&SldprtCodec, &input)
        .map_err(|e| format!("装配解析失败，{e}"))?
        .into_parts();
    if apply_sldprt_visual_transparency(&mut ir, bytes, &mut display)? {
        let (full, _, _) = read_part(&SldprtCodec, &sldprt::display_block(&display.data))
            .map_err(|e| format!("装配显示列表解析失败，{e}"))?
            .into_parts();
        ir.model.tessellations = full.model.tessellations;
    }
    let data = &display.data;
    let mut records: Vec<_> = strings(data)
        .filter_map(|(a, s, d)| record(a, s, d))
        .collect();
    let mut meshes: Vec<_> = records.iter().map(|_| PartMesh::default()).collect();
    let mut tails: Vec<_> = records.iter().map(|r| r.offset).collect();
    let mut indices = Vec::new();
    if !ir.model.tessellations.is_empty() {
        let marker = data
            .windows(sldprt::FACE.len())
            .position(|w| w == sldprt::FACE)
            .ok_or("没有装配面表")?;
        let spans = sldprt::face_spans(data, marker, &ir.model.tessellations);
        let mut groups = HashMap::new();
        for (start, end, mesh) in spans {
            let index = records
                .partition_point(|r| r.offset < start)
                .checked_sub(1)
                .ok_or("装配面缺少实例")?;
            tails[index] = end;
            groups.insert(&mesh.id, index);
        }
        indices = ir
            .model
            .tessellations
            .iter()
            .map(|m| groups.get(&m.id).copied().ok_or("装配面归属不明确"))
            .collect::<Result<Vec<_>, _>>()?;
    }
    let default_color = sldprt::document_color(data);
    let colors: Vec<_> = tails
        .into_iter()
        .enumerate()
        .map(|(i, start)| {
            let end = records.get(i + 1).map_or(data.len(), |r| r.offset);
            sldprt::component_color(data.get(start..end)?).or(default_color)
        })
        .collect();
    if !indices.is_empty() {
        display_groups(&ir, &display, &indices, &colors, &mut meshes);
    }
    separate(&mut records, &streams, &colors, &mut meshes)?;
    let components: Vec<_> = records.iter().map(|r| component(&ir, &r.path)).collect();
    let mut definitions = HashMap::new();
    let mut stored = HashMap::new();
    let mut sources = HashMap::new();
    for (i, r) in records.iter().enumerate() {
        if meshes[i].indices.is_empty() {
            continue;
        }
        if let Some(def) = components[i].1 {
            definitions.insert(def, i);
        }
        if let Some(id) = r.cache {
            stored.insert(id, i);
        }
        if !r.file.is_empty() {
            sources.insert((&r.file, &r.config), i);
        }
    }
    let mut instances = Vec::new();
    for (i, r) in records.iter().enumerate().rev() {
        let mesh = if !meshes[i].indices.is_empty() {
            Some(i)
        } else if let Some(id) = r.cache {
            stored.get(&id).copied()
        } else {
            // 另存前的绝对路径可能仍在子装配里，以当前装配树的配置原型为准。
            components[i]
                .1
                .and_then(|def| definitions.get(def).copied())
                .or_else(|| sources.get(&(&r.file, &r.config)).copied())
        };
        if components[i].0
            || r.state == ComponentState::Suppressed
            || (mesh.is_none() && (r.file.is_empty() || r.state == ComponentState::EmptyVirtual))
        {
            continue;
        }
        let name = r
            .path
            .split('/')
            .map(|s| s.rsplit_once('@').unwrap().0)
            .collect::<Vec<_>>()
            .join("/");
        instances.push(Instance {
            name,
            file: r.file.clone(),
            matrix: r.matrix.clone(),
            mesh,
        });
    }
    Ok(Assembly { meshes, instances })
}
