//////////////////////////////////////////////////////////////////////////
//Desc:  按 SolidWorks 装配显示记录恢复组件、共享网格与世界坐标变换。

use super::*;
pub(super) mod lights;
use lights::AssemblyLight;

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
    lights: Option<Vec<AssemblyLight>>,
}

#[wasm_bindgen]
impl Assembly {
    #[wasm_bindgen(getter)]
    pub fn lights(&self) -> Option<Vec<AssemblyLight>> {
        self.lights.clone()
    }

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
        (!mesh.indices.is_empty() || !mesh.line_ends.is_empty()).then(|| std::mem::take(mesh))
    }
}

#[derive(PartialEq)]
enum ComponentState {
    Active,
    VisibleWithBounds { empty_import: bool },
    Hidden,
    Suppressed,
    VirtualWithoutBounds,
    ImportedWithoutBodies,
    EmptyPart,
}

struct Record {
    state: ComponentState,
    offset: usize,
    path: String,
    config: String,
    file: String,
    matrix: Vec<f64>,
    override_color: Option<sldprt::Finish>,
    cache: Option<u64>,
    inline_source: Option<usize>,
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
pub(super) fn strings(data: &[u8]) -> impl Iterator<Item = (usize, String, &[u8])> {
    data.windows(3)
        .enumerate()
        .filter(|(_, w)| *w == [255, 254, 255])
        .filter_map(|(i, _)| {
            let (s, tail) = string(&data[i..])?;
            Some((i, s, tail))
        })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  核对显示记录中的范围、可见性、压缩标记和配置，识别未参与显示的实例。
//Params: [IN] bounds 位姿后保存的包围盒和包围球
//        [IN] fields 引用文件路径后的组件属性
//Result: 证据不足时仍按活动组件处理，保留外部零件查找和缺件告警
fn component_state(bounds: &[u8], fields: &[u8], inline_class: Option<u16>) -> ComponentState {
    // 空范围的最大角为 (-1,-1,-1)，包围球半径为 -2。单凭空范围无法区分
    // 压缩组件、仅含基准面的虚拟件和确实未能解析的外部导入件。
    let Some(range) = bounds.get(1..81) else {
        return ComponentState::Active;
    };
    let field = |at: usize| {
        fields
            .get(at..at + 4)
            .map(|v| u32::from_le_bytes(v.try_into().unwrap()))
    };
    // 链条等装配的引导草图可能有真实包围球，零件表中的实体数比范围更可靠。
    // 仅凭空范围或外部文件名不能排除真正缺少网格的组件。
    if field(24) == Some(0) && field(36) == Some(33) && matches!(field(56), Some(0 | 1))
        && let Some(tail) = fields.get(60..)
        && let Some((_, tail)) = string(tail)
        && let Some((_, tail)) = string(tail)
        && let Some((name, tail)) = string(tail)
        && let Some((_, tail)) = string(tail)
    {
        // 导入的虚拟件可能引用多个原型。名称、来源列表和类号均须与当前记录吻合。
        if field(56) == Some(1) && let Some(class) = inline_class
            && imported_table(&name, tail).is_some_and(|fields| {
                fields.get(8..).is_some_and(|table| empty_part_reference(table, class))
            })
        {
            return ComponentState::EmptyPart;
        }
        if let Some(table) = tail.get(46..) {
            // 带命名显示状态的记录在公共字段后另有一个整数、名称和三个整数。
            let named = table.get(4..).and_then(string)
                .and_then(|(_, fields)| string(fields.get(12..)?));
            let table = named.as_ref().map_or(table, |(_, t)| *t);
            const EMPTY: &[u8] = b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c\0\0\x01\0\0\0\xff\xff\xff\xff";
            if (field(56) == Some(0) && table.starts_with(EMPTY))
                || inline_class.is_some_and(|class| empty_part_reference(table, class))
            {
                return ComponentState::EmptyPart;
            }
            // 独立缓存没有内联面类号。还要由目录核实该实例确实没有文件、块和别名。
            if inline_class.is_none() && field(56) == Some(0)
                && named.is_some_and(|(state, _)| !state.is_empty())
                && let Some(class) = table.first_chunk().copied().map(u16::from_le_bytes)
                && (0x8001..=0xfffe).contains(&class) && empty_part_reference(table, class)
            {
                return ComponentState::ImportedWithoutBodies;
            }
        }
    }
    // 另存的展开视图可能仍带有压缩配置的装配树。显示记录自身须同时有
    // 有效包围球、可见标志、未压缩标志和活动配置，才能确认当前实例参与显示。
    let radius = f64::from_le_bytes(range[72..80].try_into().unwrap());
    if radius.is_finite() && radius > 0. && field(24) == Some(0)
        && field(32).is_some_and(|id| id != u32::MAX)
    {
        // 未指定最近配置时装配树不能提供显隐状态。只在完整的组件属性中识别隐藏位，
        // 避免把短记录后紧跟的零填充误读成隐藏指令。
        match field(20) {
            Some(1) => {
                // 虚拟导入件可从草图继承非空范围。只有原型、零实体表和独立面目录
                // 一致时才能判空；保留可见状态供装配树核对共享网格。
                let empty_import = field(56) == Some(1) && field(36) == Some(33)
                    && fields.get(60..).and_then(empty_imported_part) == Some(true);
                return ComponentState::VisibleWithBounds { empty_import };
            }
            Some(0) if matches!(field(36), Some(1 | 33)) => return ComponentState::Hidden,
            _ => {}
        }
    }
    if !range
        .chunks_exact(8)
        .zip([0., 0., 0., -1., -1., -1., 1., 1., 1., -2.])
        .all(|(bytes, value)| f64::from_le_bytes(bytes.try_into().unwrap()) == value)
    {
        return ComponentState::Active;
    }
    // 另存后子装配的旧实例名可能已不在当前树里。压缩记录同时没有活动配置。
    if field(24) == Some(1) && field(32) == Some(u32::MAX) {
        ComponentState::Suppressed
    } else if field(24) == Some(0) && field(36) == Some(33)
        && fields.get(60..).and_then(empty_imported_part) == Some(true)
    {
        // 导入源带有单独的原型和路径，不使用虚拟件标志。仍需独立面目录确认没有共享面片。
        ComponentState::ImportedWithoutBodies
    } else if field(56) == Some(1) {
        ComponentState::VirtualWithoutBounds
    } else {
        ComponentState::Active
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  核对导入组件的原型、源文档和显示状态后的零实体表。
//Params: [IN] data 组件固定属性后的名称及导入信息
//Result: 明确声明零实体时返回 Some(true)，布局不符或截断时返回 None。
fn empty_imported_part(data: &[u8]) -> Option<bool> {
    let (_, tail) = string(data)?;
    let (_, tail) = string(tail)?;
    let (name, tail) = string(tail)?;
    let (_, tail) = string(tail)?;
    let tail = imported_table(&name, tail)?;
    let (state, table) = string(tail.get(12..)?)?;
    let class = u16::from_le_bytes(table.get(..2)?.try_into().ok()?);
    Some(!state.is_empty() && tail.get(8..12)? == [0; 4]
        && (0x8001..=0xfffe).contains(&class)
        && table[2..].starts_with(&[0, 0, 1, 0, 0, 0, 255, 255, 255, 255]))
}

// 返回显示状态的属性起点，按声明的数量读取每个非空来源名。
fn imported_table<'a>(name: &str, tail: &'a [u8]) -> Option<&'a [u8]> {
    let (prototype, tail) = string(tail.strip_prefix(&[0, 0, 0, 0, 1, 0, 0, 0])?)?;
    if prototype.strip_suffix(".Part")? != name || name.is_empty() {
        return None;
    }
    let count = u32::from_le_bytes(tail.get(..4)?.try_into().ok()?);
    let mut tail = &tail[4..];
    if count == 0 || count as usize > tail.len() / 6 {
        return None;
    }
    for _ in 0..count {
        let (source, rest) = string(tail)?;
        if source.is_empty() {
            return None;
        }
        tail = rest;
    }
    let (_, fields) = string(tail.get(42..)?)?;
    Some(fields)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从零件表或首个实体的面表推导内联零件类标记。
//Params: [IN] data 内联装配显示列表
//        [IN] faces 前两张已校验的三角面通道起点，面数不足时为空
//Result: 返回当前存档的零件类标记，无法核对声明次序时返回 None。
fn inline_part_class(data: &[u8], faces: Option<(usize, usize)>) -> Option<u16> {
    const PART: &[u8] = b"uoTempPartTessData_c";
    const BODY: &[u8] = b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c";
    let body = data.windows(BODY.len()).position(|w| w == BODY)?;
    let prefix = data.get(..body.checked_sub(2)?)?;
    if !prefix.windows(PART.len()).any(|w| w == PART) {
        return None;
    }
    if prefix.ends_with(PART) {
        // 首件直接声明实体时没有零件类引用。零件、实体、面连续声明，
        // 每次声明都占用类和实例两个序号，因此第二张面的类号比零件类大 4。
        let count = body + BODY.len();
        let face = count + 2;
        let declaration = b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c";
        let (first, second) = faces?;
        let header = first.checked_sub(face + declaration.len())?;
        if u16::from_le_bytes(data.get(count..face)?.try_into().ok()?) < 2
            || !data[face..].starts_with(declaration) || !matches!(header, 8 | 40)
        {
            return None;
        }
        let at = second.checked_sub(header + 2)?;
        let class = u16::from_le_bytes(data.get(at..at + 2)?.try_into().ok()?);
        return (0x8005..=0xfffe).contains(&class).then(|| class - 4);
    }
    let header = data.get(body.checked_sub(4)?..body)?;
    let class = u16::from_le_bytes([header[0], header[1]]);
    ((0x8001..=0xfffe).contains(&class) && header[2..] != [0, 0]).then_some(class)
}

// 零件类引用之后必须紧跟零实体计数和完整的单显示状态表头。
fn empty_part_reference(table: &[u8], class: u16) -> bool {
    table.starts_with(&class.to_le_bytes())
        && table[2..].starts_with(&[0, 0, 1, 0, 0, 0, 255, 255, 255, 255])
}

//////////////////////////////////////////////////////////////////////////
//Desc:  核对空范围虚拟件的内联实体表，区分零实体与声明了实体但缺少面缓存的组件。
//Params: [IN] tail 虚拟件名称之后的配置和表头字段
//        [IN] class 已核实的零件类标记
//Result: 仅在明确声明零实体且紧随单显示状态表时返回 true。
fn empty_virtual_part(tail: &[u8], class: u16) -> bool {
    let empty = |table: &[u8]| empty_part_reference(table, class);
    // 无配置名时有短表头和多三个整数字段的扩展表头。带配置名时还有一个字符串。
    tail.get(12..).is_some_and(empty)
        || (tail.get(12..24) == Some(&[1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
            && empty(&tail[24..]))
        || string(tail).and_then(|(_, fields)| string(fields.get(50..)?))
            .and_then(|(_, fields)| fields.get(8..)).is_some_and(empty)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取实例的世界变换与引用，子装配的显示记录已经包含父级变换。
//Params: [IN] offset 原始记录位置
//        [IN] path 带所属装配名的实例路径
//        [IN] data 路径后面的字段
//        [IN] inline_class 内联零件类标记，独立面缓存或类号不明确时为空
//        [IN/OUT] hidden_groups 收集显示列表中隐藏或压缩的子装配完整路径
//Result: 零件实例记录，子装配和其他字符串返回空
fn record(
    offset: usize,
    path: String,
    data: &[u8],
    inline_class: Option<u16>,
    hidden_groups: &mut HashSet<String>,
) -> Option<Record> {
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

    // 包围盒（81 字节）后可携带组件级的装配外观覆盖，优先级高于零件默认外观。
    let override_color = data
        .get(size + 81..)
        .filter(|tail| {
            tail.get(..2)
                .map(|b| u16::from_le_bytes([b[0], b[1]]))
                .is_some_and(|t| (0x8001..=0xfffe).contains(&t))
        })
        .and_then(|tail| sldprt::visual(&tail[2..]))
        .map(|v| v.finish);

    // 配置名与文档名之间有三个整数。组件外观会使这一组字段的位置后移。
    let mut state = ComponentState::Active;
    let mut inline_source = None;
    let mut config = String::new();
    let mut file = String::new();
    for (_, name, rest) in strings(&data[size..]) {
        if name.contains('@') {
            break;
        }
        if let Some((_, tail)) = rest.get(12..).and_then(string)
            && let Some((source, fields)) = string(tail)
        {
            // 子装配不占零件面表序号，但它的显示状态约束整条分支。
            let Some((_, ext)) = source.rsplit_once('.') else { continue };
            if ext.eq_ignore_ascii_case("sldasm") {
                let group = component_state(&data[size..], fields, inline_class);
                if matches!(group, ComponentState::Hidden | ComponentState::Suppressed) {
                    hidden_groups.insert(path);
                }
                return None;
            }
            if !ext.eq_ignore_ascii_case("sldprt") {
                continue;
            }
            state = component_state(&data[size..], fields, inline_class);
            // 内联虚拟件没有面缓存目录。空范围、虚拟标志和本实例的零实体表必须同时成立。
            // 声明了实体却没有面片的组件仍走缺件告警。
            let detail = fields.get(60..).and_then(|tail| {
                let (_, tail) = string(tail)?;
                let (_, tail) = string(tail)?;
                Some(string(tail)?.1)
            });
            if state == ComponentState::VirtualWithoutBounds
                && let Some(class) = inline_class
                && let Some(tail) = detail
                && empty_virtual_part(tail, class)
            {
                state = ComponentState::EmptyPart;
            }
            // 阵列路径只标识种子。装配切除会使同一阵列共享多份不同的网格，
            // 路径后两个保留字段之后的存档对象号才指向本实例使用的零件面表。
            if let Some((_, tail)) = detail.and_then(string)
                && let Some((seed, fields)) = tail.get(50..).and_then(string)
                && seed.contains('@')
                && let Some((id, _)) = fields.get(8..).and_then(sldprt::object_reference)
                && id != 0
            {
                inline_source = Some(id);
            }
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
        override_color,
        cache: None,
        inline_source,
    })
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按实例路径逐层检查装配树，继承父组件的隐藏和压缩状态。
//Params: [IN] ir 已解码的装配树
//        [IN] record 当前显示列表中的实例路径和状态
//Result: 隐藏状态和已确认的原型，另存后名称变化时保留显示记录
fn component<'a>(ir: &'a CadIr, record: &Record) -> (bool, Option<&'a ProductDefinitionId>) {
    let model = &ir.model;
    let Some(mut def) = model.product_definitions.iter().find(|d| d.is_root()) else {
        return (false, None);
    };
    let mut segments = record.path.split('/').peekable();
    while let Some(segment) = segments.next() {
        let name = segment.rsplit_once('@').unwrap().0;
        let Some(o) = model
            .occurrences
            .iter()
            .find(|o| o.name.as_deref() == Some(name) && def.occurrences.contains(&o.id))
        else {
            return (false, None);
        };
        // 只能用当前零件的显示记录核实叶节点，不能借此改变父装配的隐藏状态。
        let displayed = segments.peek().is_none() && matches!(record.state, ComponentState::VisibleWithBounds { .. });
        if !displayed && (o.suppressed == Some(true) || o.visible == Some(false)) {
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
//        [IN] stubs 主显示列表中与独立面缓存配对的占位面
//        [IN] document 保存共享图片的主文档
//        [OUT] meshes 按记录顺序保存的局部网格
//Result: 遇到无法解码的面表时返回错误
fn separate(
    records: &mut [Record],
    streams: &HashMap<String, Vec<u8>>,
    colors: &[Option<sldprt::Finish>],
    stubs: &HashMap<usize, Vec<sldprt::StubFace>>,
    document: &sldprt::Display,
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
            && matches!(records[i].state, ComponentState::VirtualWithoutBounds
                | ComponentState::ImportedWithoutBodies
                | ComponentState::VisibleWithBounds { empty_import: true })
            && tail.starts_with(&u32::MAX.to_le_bytes())
        {
            // 目录明确给出空文件名和无效块号，且没有指向共享网格的别名。
            // 目录缺失或有文件名却读不到缓存时，不能把组件当成空件。
            records[i].state = ComponentState::EmptyPart;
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
            display.images = document.images.clone();
            display.data.extend(sldprt::FACE);
            display.data.extend(payload);
            let (part, _, _) = read_part(&SldprtCodec, &sldprt::display_block(&display.data))
                .map_err(|e| format!("装配面网格解析失败，{e}"))?
                .into_parts();
            let comp_stubs = stubs.get(&records[i].offset).map(Vec::as_slice);
            let hidden = display_groups(
                &part,
                &display,
                &[],
                &colors[i..=i],
                comp_stubs,
                &mut meshes[i..=i],
                &mut HashMap::new(),
            );
            if hidden.contains(&0) {
                records[i].state = ComponentState::Hidden;
            }
        }
    }
    Ok(())
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按容器请求的目录和成员范围读取装配。
//Params: [IN] source 由当前解析实例接管的装配读取器
//Result: 返回装配场景，超限、读取或解析失败时拒绝打开。
#[wasm_bindgen]
pub fn decode_assembly_source(
    source: file_io::FileSource,
) -> Result<Assembly, JsValue> {
    let file = source.bounded(256 << 20)?;
    view::assembly(file).map_err(Into::into)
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
    let part = crate::read_part_with_display(&SldprtCodec, &input, Some(&mut display.data))
        .map_err(|e| format!("装配解析失败，{e}"))?;
    assemble(part, AppearanceInput::Local(bytes), display, streams)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  装配未保存组件显示记录时，从活动装配树恢复可由伴随零件提供网格的实例。
//Params: [IN] ir 已解码的装配树，节点变换为毫米制局部位姿
//Result: 外部零件的放置列表，变换无效或共享子装配展开超限时返回错误
fn tree_instances(ir: &CadIr) -> Result<Vec<Instance>, String> {
    use cadmpeg_ir::{products::Storage, transform::Transform};

    let model = &ir.model;
    let mut instances = Vec::new();
    let Some(root) = model.product_definitions.iter().find(|d| d.is_root()) else {
        return Ok(instances);
    };
    let definitions: HashMap<_, _> = model.product_definitions.iter().map(|d| (&d.id, d)).collect();
    let occurrences: HashMap<_, _> = model.occurrences.iter().map(|o| (&o.id, o)).collect();
    let mut stack = vec![(root, Transform::identity(), String::new())];
    // 同一原型可能被多次放置，展开后的实例与名称也计入显示数据预算。
    let mut remaining = sldprt::MAX_PAYLOAD;
    while let Some((parent, world, prefix)) = stack.pop() {
        for id in &parent.occurrences {
            let Some(&occ) = occurrences.get(id) else { continue };
            if occ.visible == Some(false) || occ.suppressed == Some(true) {
                continue;
            }
            let Some(&child) = definitions.get(&occ.prototype) else { continue };
            let local = occ.transform.ok_or("装配组件缺少位姿")?;
            let placement = world.compose(local).map_err(|_| "装配组件位姿无效")?;
            let name = occ.name.as_deref().unwrap_or_default();
            let path = if prefix.is_empty() { name.to_owned() } else { format!("{prefix}/{name}") };
            let file = match &child.storage {
                Storage::External(doc) => doc.path.as_ref().map(|p| p.as_str()),
                _ => None,
            };
            remaining = remaining
                .checked_sub(16 * 8 + path.len() + file.map_or(0, str::len))
                .ok_or("装配树展开超出显示数据限制")?;
            if !child.occurrences.is_empty() {
                stack.push((child, placement, path));
            } else if let Some(file) = file
                && file.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("sldprt"))
            {
                // IR 按行存储列向量矩阵，查看器按列读取。平移已由解码器换算为毫米。
                let rows = placement.rows();
                let matrix = (0..16).map(|i| rows[i % 4][i / 4]).collect();
                instances.push(Instance { name: path, file: file.into(), matrix, mesh: None });
            }
        }
    }
    instances.reverse();
    Ok(instances)
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按装配树的活动配置定位主装配显示记录，避免把替换件和重复的实例同时显示。
//Params: [IN] data 完整显示列表，可能包含多套配置共用的面表
//        [IN] ir 含活动配置名的装配模型
//Result: 唯一匹配的根装配记录区间；根记录不全或配置不明确时保留原显示列表。
fn active_display_range(data: &[u8], ir: &CadIr) -> Option<std::ops::Range<usize>> {
    let attrs = &ir.source.as_ref()?.attributes;
    let active = attrs.get("sw_assembly_configuration_name")?;
    if attrs.keys().filter(|key| key.as_str().ends_with("_most_recent")).take(2).count() < 2 {
        return None;
    }
    const ROOT: &[u8] = b"uoTempSubAssemblySHDData_c";
    let start = data.windows(ROOT.len()).position(|w| w == ROOT)? + ROOT.len();
    let (root, _) = string(&data[start..])?;
    if root.is_empty() || root.contains('@') {
        return None;
    }
    // 根记录不带实例路径。限定同一装配文件和根名称，不能按配置名截断子装配。
    let mut roots = Vec::new();
    for (offset, name, tail) in strings(&data[start..]) {
        if name != root {
            continue;
        }
        let Some(&flag @ 0..=1) = tail.first() else { continue };
        let header = 1 + 32 + 72 * usize::from(flag) + 81 + 2;
        let Some((config, fields)) = tail.get(header..).and_then(string) else { continue };
        let Some((_, path)) = fields.get(12..).and_then(string) else { continue };
        let Some((file, _)) = string(path) else { continue };
        if file.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("sldasm")) {
            roots.push((start + offset, config, file));
        }
    }
    let first = roots.first()?;
    if first.0 != start || roots.len() < 2 || roots.iter().any(|r| r.2 != first.2) {
        return None;
    }
    let mut selected = roots.iter().enumerate().filter(|(_, r)| r.1 == *active);
    let (i, root) = selected.next()?;
    selected.next().is_none().then(|| root.0..roots.get(i + 1).map_or(data.len(), |r| r.0))
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将已解码的装配模型、显示列表及独立面片组合成场景。
//Params: [IN] part 装配几何和报告，[IN] source 外观输入
//        [IN] display 显示配置和面表，[IN] streams 按名称关联的面片
//Result: 装配场景，显示列表损坏或实例关联失败时返回错误。
pub(super) fn assemble(
    part: DecodeResult,
    source: AppearanceInput,
    mut display: sldprt::Display,
    streams: HashMap<String, Vec<u8>>,
) -> Result<Assembly, String> {
    let (mut ir, _, _) = part.into_parts();
    if apply_sldprt_visual_transparency(&mut ir, source, &mut display)? {
        let (full, _, _) = read_part(&SldprtCodec, &sldprt::display_block(&display.data))
            .map_err(|e| format!("装配显示列表解析失败，{e}"))?
            .into_parts();
        ir.model.tessellations = full.model.tessellations;
    }
    let data = &display.data;
    let spans = if ir.model.tessellations.is_empty() {
        Vec::new()
    } else {
        let marker = data
            .windows(sldprt::FACE.len())
            .position(|w| w == sldprt::FACE)
            .ok_or("没有装配面表")?;
        sldprt::face_spans(data, marker, &ir.model.tessellations)
    };
    let inline_class = if streams.contains_key("FaceTessellations/Directory") {
        None
    } else {
        inline_part_class(data, spans.first().zip(spans.get(1)).map(|(a, b)| (a.0, b.0)))
    };
    // 其他配置仍可能提供共享原型，但其隐藏分支和位姿不能影响当前配置。
    let active = active_display_range(data, &ir).unwrap_or(0..data.len());
    let mut hidden_groups = HashSet::new();
    let mut records: Vec<_> = strings(data)
        .filter_map(|(a, s, d)| {
            if active.contains(&a) {
                record(a, s, d, inline_class, &mut hidden_groups)
            } else {
                record(a, s, d, inline_class, &mut HashSet::new())
            }
        })
        .collect();
    let mut meshes: Vec<_> = records.iter().map(|_| PartMesh::default()).collect();
    let mut tails: Vec<_> = records.iter().map(|r| r.offset).collect();
    let mut indices = Vec::new();
    if !ir.model.tessellations.is_empty() {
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
    let default_color = sldprt::document_finish(data);
    let colors: Vec<_> = tails
        .into_iter()
        .enumerate()
        .map(|(i, start)| {
            let end = records.get(i + 1).map_or(data.len(), |r| r.offset);
            let state = display.component_state(&data[records[i].offset..end]);
            sldprt::component_finish(data.get(start..end)?, state).or(default_color)
        })
        .collect();
    let mut inline_parts = HashMap::new();
    if !indices.is_empty() {
        for i in display_groups(&ir, &display, &indices, &colors, None, &mut meshes, &mut inline_parts) {
            records[i].state = ComponentState::Hidden;
        }
    }
    let stubs = if streams.contains_key("FaceTessellations/Directory") {
        sldprt::stub_face_visuals(&display)
    } else {
        HashMap::new()
    };
    separate(&mut records, &streams, &colors, &stubs, &display, &mut meshes)?;
    let components: Vec<_> = records.iter().map(|r| component(&ir, r)).collect();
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
    // 有显示记录时继续以保存的显示状态和绝对位姿为准，避免重复实例或重新显示隐藏件。
    let mut instances = if records.is_empty() { tree_instances(&ir)? } else { Vec::new() };
    let mut variants = HashMap::new();
    for (i, r) in records.iter().enumerate().rev() {
        if !active.contains(&r.offset) {
            continue;
        }
        let mesh = if !meshes[i].indices.is_empty() {
            Some(i)
        } else if let Some(id) = r.cache {
            stored.get(&id).copied()
        } else if let Some(id) = r.inline_source
            && let Some(&offset) = inline_parts.get(&id)
            && let Some(source) = records.partition_point(|r| r.offset < offset).checked_sub(1)
            && !meshes[source].indices.is_empty()
            && records[source].file == r.file && records[source].config == r.config
        {
            Some(source)
        } else {
            // 另存前的绝对路径可能仍在子装配里，以当前装配树的配置原型为准。
            components[i]
                .1
                .and_then(|def| definitions.get(def).copied())
                .or_else(|| sources.get(&(&r.file, &r.config)).copied())
        };
        // 隐藏实例仍可能保存同配置的唯一面缓存，只在输出实例时排除。
        // 按分隔符匹配完整祖先路径，避免影响其他分支的同名零件。
        if components[i].0
            || matches!(r.state, ComponentState::Hidden | ComponentState::Suppressed)
            || r.path.match_indices('/').any(|(end, _)| hidden_groups.contains(&r.path[..end]))
            || (mesh.is_none() && (r.file.is_empty() || r.state == ComponentState::EmptyPart))
        {
            continue;
        }
        // 首件的装配外观只属于该实例。内联面、独立缓存和配置原型均先取未覆盖的零件，
        // 同色实例继续共享，只有不同外观才占用别名记录的空网格。
        let mesh = mesh.map(|source| {
            if records[source].override_color == r.override_color {
                return source;
            }
            let finish_key = r.override_color.map(|finish| {
                let c = finish.color;
                ([c.r, c.g, c.b, c.a].map(|v| v.get().to_bits()), finish.lighting.map(f32::to_bits))
            });
            *variants.entry((source, finish_key)).or_insert_with(|| {
                meshes[i] = meshes[source].clone();
                i
            })
        });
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
    // 所有复用关系确定后再覆盖整件面色，避免后面的别名复制到已经着色的原型。
    for (record, mesh) in records.iter().zip(&mut meshes) {
        if let Some(color) = record.override_color && !mesh.indices.is_empty() {
            let last = (mesh.indices.len() / 3 - 1) as u32;
            mesh.color_ranges.clear();
            mesh.color_values.clear();
            mesh.specular.clear();
            push_surface_range(mesh, 0, last, Some(color.color), color.lighting);
        }
    }
    // 顶层显示列表中的可见曲线已经位于装配坐标系，不能随共享零件重复变换。
    let mut sketch = PartMesh::default();
    sldprt::sketch::append(data, &mut sketch, true, Vec::new());
    if !sketch.line_ends.is_empty() {
        instances.insert(0, Instance {
            name: "草图与参考几何".into(),
            file: String::new(),
            matrix: vec![1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.],
            mesh: Some(meshes.len()),
        });
        meshes.push(sketch);
    }
    Ok(Assembly { meshes, instances, lights: lights::read(data) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_utf16(buf: &mut Vec<u8>, text: &str) {
        buf.extend_from_slice(&[0xff, 0xfe, 0xff]);
        let units: Vec<u16> = text.encode_utf16().collect();
        buf.push(units.len() as u8);
        for u in units {
            buf.extend_from_slice(&u.to_le_bytes());
        }
    }

    fn make_visual(rgb: [u8; 3], tex: &str, transp: f64, thread_scale: Option<f64>) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&[rgb[0], rgb[1], rgb[2], 0]);
        v.extend_from_slice(&[0; 8]);
        push_utf16(&mut v, tex);
        push_utf16(&mut v, "Steel");
        for s in [1.0f64, 1.0, 0.5, 0.3, transp, 0.0] {
            v.extend_from_slice(&s.to_le_bytes());
        }
        if let Some(scale) = thread_scale {
            v.extend_from_slice(&1u32.to_le_bytes());
            v.extend_from_slice(&scale.to_le_bytes());
            v.extend_from_slice(&scale.to_le_bytes());
            v.extend_from_slice(&[0u8; 16]);
        } else {
            v.extend_from_slice(&0u32.to_le_bytes());
        }
        v
    }

    // 双状态的第二个外观前可以是 -1 或零，不能从后向前直接取第二个颜色。
    #[test]
    fn component_appearance_pair_uses_local_state() {
        for flag in [0u32, u32::MAX] {
            let mut attrs = vec![2, 0, 0, 0, 1, 0, 0, 0, 50, 128];
            attrs.extend(make_visual([255, 128, 255], "", 0., None));
            attrs.extend(flag.to_le_bytes());
            attrs.extend([2, 0, 0, 0, 50, 128]);
            attrs.extend(make_visual([192; 3], "", 0., None));
            for (id, rgb) in [(1u32, [255, 128, 255]), (2, [192; 3])] {
                let mut header = make_record_header("key-1@top", "key.SLDPRT", None);
                header.extend([0, 0, 6, 0, 0, 1, 0, 1, 0, 1, 0, 0, 24, id, 0]
                    .into_iter().flat_map(u32::to_le_bytes));
                push_utf16(&mut header, "");
                let state = sldprt::Display::default().component_state(&header);
                let color = sldprt::component_finish(&attrs, state).unwrap().color;
                assert_eq!(color, Color::from_rgba8(rgb[0], rgb[1], rgb[2], 255));
            }
        }
    }

    fn make_face_table() -> Vec<u8> {
        let mut t = Vec::new();
        for w in [1u32, 1, 4, 8, 2, 1, 3, 12, 100, 2, 3] {
            t.extend_from_slice(&w.to_le_bytes());
        }
        for v in [[0.0f32, 0.0, 0.0], [0.01, 0.0, 0.0], [0.0, 0.01, 0.0]] {
            for c in v {
                t.extend_from_slice(&c.to_le_bytes());
            }
        }
        for w in [12u32, 100, 2, 0, 4, 8, 2, 0, 4, 8, 2, 1, 4, 1, 8, 2, 0] {
            t.extend_from_slice(&w.to_le_bytes());
        }
        t
    }

    fn make_record_header(path: &str, file: &str, override_vis: Option<&[u8]>) -> Vec<u8> {
        let mut out = Vec::new();
        push_utf16(&mut out, path);
        out.push(0); // flag = 0 (translation only)
        for v in [0.0f64, 0.0, 0.0, 1.0] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        // 81 bytes: 1-byte flag + 10 f64 bounds
        out.push(0);
        for v in [0.0f64, 0.0, 0.0, 1.0, 1.0, 1.0, 0.5, 0.5, 0.5, 1.0] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        if let Some(vis) = override_vis {
            out.extend_from_slice(&[0x01, 0x80]); // inline moVisualProperties_c
            out.extend_from_slice(vis);
        } else {
            out.extend_from_slice(&[0x00, 0x00]);
        }
        push_utf16(&mut out, "Default");
        out.extend_from_slice(&[0u8; 12]);
        push_utf16(&mut out, "part");
        push_utf16(&mut out, file);
        out
    }

    fn make_native_block(name: &str, data: &[u8]) -> Vec<u8> {
        let comp = miniz_oxide::deflate::compress_to_vec(data, 1);
        let mut crc = u32::MAX;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = (crc >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(crc & 1));
            }
        }
        let crc = !crc;
        let swapped: Vec<u8> = name.as_bytes().iter().map(|b| b.rotate_left(4)).collect();
        let mut b = Vec::new();
        b.extend_from_slice(&[0x14, 0x00, 0x06, 0x00, 0x08, 0x00]);
        for w in [0x41u32, crc, comp.len() as u32, data.len() as u32, swapped.len() as u32] {
            b.extend_from_slice(&w.to_le_bytes());
        }
        b.extend_from_slice(&swapped);
        b.extend_from_slice(&comp);
        b
    }

    fn wrap_native(blocks: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = vec![1, 0, 0, 0, 0, 0, 0, 4];
        for &(name, data) in blocks {
            out.extend_from_slice(&make_native_block(name, data));
        }
        out
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  生成含有效包围球、显示状态和活动配置的组件记录。
    //Params: [IN] path 带装配层级的实例路径
    //        [IN] file 组件引用的零件或子装配文件
    //        [IN] visible 显示列表中该实例是否可见
    //Result: 可追加到显示列表的组件头及属性
    fn display_record(path: &str, file: &str, visible: bool) -> Vec<u8> {
        let mut data = make_record_header(path, file, None);
        let part = u32::from(file.ends_with(".SLDPRT"));
        for field in [0, 0, 6, 0, 0, u32::from(visible), 0, part, 0, 1, 0, 0, 20, u32::MAX, 0] {
            data.extend(field.to_le_bytes());
        }
        data
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  同配置的阵列成员可被单独切除。阵列种子相同，但两个副本分别指向不同的零件对象。
    #[test]
    fn inline_instance_reuses_referenced_mesh_after_assembly_cut() {
        let mut dl = b"\xff\xff\x01\x00\x17\x00uoTempAssemblySHDData_c".to_vec();
        dl.extend(display_record("beam-1@wall", "beam.SLDPRT", true));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c\x01\x00");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c\x02\x00");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        // 组件 1/2、零件 3/4、实体 5/6、面 7/8 和 9，实体属性 10/11，下一组件 12、零件 13。
        for (i, length) in [0.01f32, 0.01, 0.004].into_iter().enumerate() {
            if i == 2 {
                dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c");
                dl.extend([0; 24]);
                dl.extend([1, 128]);
                dl.extend(display_record("beam-2@wall", "beam.SLDPRT", true));
                dl.extend([3, 128, 1, 0, 5, 128, 1, 0]);
            }
            if i > 0 {
                dl.extend([7, 128]);
            }
            let mut face = make_face_table();
            face[56..60].copy_from_slice(&length.to_le_bytes());
            dl.extend(face);
            dl.extend([0; 196]);
            dl.extend([1, 0, 0, 0, 255, 255, 255, 255, 0, 0]);
        }
        for (name, id) in [("beam-3@wall", 4u16), ("beam-4@wall", 13)] {
            dl.extend([1, 128]);
            dl.extend(display_record(name, "beam.SLDPRT", true));
            for field in ["", "", "beam", "Default"] {
                push_utf16(&mut dl, field);
            }
            dl.extend([0; 50]);
            push_utf16(&mut dl, "beam-1@wall");
            dl.extend([0; 8]);
            dl.extend(id.to_le_bytes());
            dl.extend([255; 4]);
        }
        let raw = wrap_native(&[("Contents/DisplayLists", &dl)]);
        let asm = decode_assembly(&raw).unwrap();
        let length = |name: &str| {
            let instance = asm.instances.iter().find(|i| i.name == name).unwrap();
            asm.meshes[instance.mesh.unwrap()].positions.chunks_exact(3)
                .map(|v| v[0]).fold(0f32, f32::max)
        };
        assert_eq!(length("beam-1"), 10.);
        assert_eq!(length("beam-2"), 4.);
        assert_eq!(length("beam-3"), 10.);
        assert_eq!(length("beam-4"), 4.);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  两套显示列表各含同名底座和不同电机，切换活动配置只显示对应的实例。
    #[test]
    fn assembly_selects_saved_configuration() {
        let mut dl = b"\xff\xff\x01\x00\x1a\x00uoTempSubAssemblySHDData_c".to_vec();
        for (config, motor) in [("Drive A", "first"), ("Drive B", "second")] {
            if config == "Drive B" {
                dl.extend([3, 0, 54, 128]);
            }
            let mut root = display_record("pump", "pump.SLDASM", true);
            let pos = root.windows(14).position(|w| w == b"D\0e\0f\0a\0u\0l\0t\0").unwrap();
            for (dst, ch) in root[pos..pos + 14].chunks_exact_mut(2).zip(config.encode_utf16()) {
                dst.copy_from_slice(&ch.to_le_bytes());
            }
            dl.extend(root);
            dl.extend(display_record("base-1@pump", "base.SLDPRT", true));
            dl.extend(display_record(&format!("{motor}-1@pump"), &format!("{motor}.SLDPRT"), true));
        }
        for (first, second, expected) in [("YES", "NO", "first-1"), ("NO", "YES", "second-1")] {
            let tree = format!(r#"<swSolidWorks swVersion="17000">
                <swModelList>
                  <swModel id="2" swName="pump" swConfigurationName="Drive A"/>
                  <swModel id="4" swName="pump" swConfigurationName="Drive B"/>
                </swModelList>
                <swConfigurationList>
                  <swConfiguration id="1" swID="0" swName="Drive A" swMostRecentConfiguration="{first}" swModelRef="2"/>
                  <swConfiguration id="3" swID="1" swName="Drive B" swMostRecentConfiguration="{second}" swModelRef="4"/>
                </swConfigurationList>
            </swSolidWorks>"#);
            let raw = wrap_native(&[("Contents/DisplayLists", &dl), ("swXmlContents/COMPINSTANCETREE", tree.as_bytes())]);
            let mut scene = decode_assembly(&raw).unwrap();
            let mut names = Vec::new();
            while let Some(instance) = scene.next_instance() {
                names.push(instance.name);
            }
            assert_eq!(names, ["base-1", expected]);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  装配树缺少活动配置时不绘制隐藏实例，但其面缓存仍可供可见实例复用。
    #[test]
    fn hidden_part_retains_shared_mesh() {
        let mut dl = display_record("ring-1@top", "ring.SLDPRT", false);
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c\x01\x00");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        dl.extend(make_face_table());
        dl.extend([0; 196]);
        dl.extend([1, 0, 0, 0, 255, 255, 255, 255, 0, 0]);
        dl.extend(display_record("ring-2@top", "ring.SLDPRT", true));
        let raw = wrap_native(&[("Contents/DisplayLists", &dl)]);
        let mut scene = decode_assembly(&raw).unwrap();
        let instance = scene.next_instance().unwrap();
        assert_eq!(instance.name, "ring-2");
        assert_eq!(scene.take_mesh(instance.mesh.unwrap()).unwrap().indices.len(), 3);
        assert!(scene.next_instance().is_none());
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  同级实例名互为后缀时，分别保留显示列表中的文档位姿，不得再次叠加另一实例的平移。
    #[test]
    fn suffix_names_keep_distinct_placements() {
        let mut dl = Vec::new();
        for (path, file, x) in [
            ("xmotor-1@actuator", "xmotor.SLDPRT", -0.125_f64),
            ("motor-1@actuator", "motor.SLDPRT", 0.25_f64),
        ] {
            let mut record = display_record(path, file, true);
            // UTF-16 实例路径之后的零标志表示矩阵省略旋转，紧跟以米为单位的平移。
            let at = 4 + path.encode_utf16().count() * 2 + 1;
            record[at..at + 8].copy_from_slice(&x.to_le_bytes());
            dl.extend(record);
        }
        let raw = wrap_native(&[("Contents/DisplayLists", &dl)]);
        let mut scene = decode_assembly(&raw).unwrap();
        let mut placements = std::collections::HashMap::new();
        while let Some(instance) = scene.next_instance() {
            placements.insert(instance.name, (instance.file, instance.matrix[12]));
        }
        assert_eq!(placements.len(), 2);
        assert_eq!(placements["motor-1"], ("motor.SLDPRT".to_owned(), 250.));
        assert_eq!(placements["xmotor-1"], ("xmotor.SLDPRT".to_owned(), -125.));
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  祖先装配隐藏时不再向浏览器索取其后代零件，同名可见分支仍保留引用。
    #[test]
    fn hidden_subassembly_excludes_descendants() {
        let mut dl = display_record("arm-1@root", "arm.SLDASM", false);
        dl.extend(display_record("arm-1@root/base-1@arm", "base.SLDASM", true));
        dl.extend(display_record("arm-1@root/base-1@arm/pin-1@base", "pin.SLDPRT", true));
        dl.extend(display_record("arm-2@root", "arm.SLDASM", true));
        dl.extend(display_record("arm-2@root/base-1@arm/pin-1@base", "pin.SLDPRT", true));
        let raw = wrap_native(&[("Contents/DisplayLists", &dl)]);
        let mut scene = decode_assembly(&raw).unwrap();
        let instance = scene.next_instance().unwrap();
        assert_eq!(instance.name, "arm-2/base-1/pin-1");
        assert_eq!(instance.file, "pin.SLDPRT");
        assert!(scene.next_instance().is_none());
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  旧装配没有实体属性类，后续组件的直接面色和复用面色仍须与文件一致。
    #[test]
    fn legacy_assembly_keeps_inline_and_shared_face_colors() {
        let mut dl = b"\xff\xff\x01\x00\x14\x00moVisualProperties_c".to_vec();
        dl.extend(make_visual([192; 3], "", 0., None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x17\x00uoTempAssemblySHDData_c");
        dl.extend(display_record("pin-1@top", "pin.SLDPRT", true));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c\x01\x00");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c\x01\x00");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        // 前四对类和对象依次为外观、组件、零件、实体，首张面占编号 10。
        for i in 0..3 {
            if i == 1 {
                dl.extend([0; 18]);
                dl.extend([1, 128]);
                dl.extend(make_visual([192; 3], "", 0., None));
                dl.extend([3, 128]);
                dl.extend(display_record("gear-1@top", "gear.SLDPRT", true));
                dl.extend([5, 128, 1, 0, 7, 128, 2, 0]);
            }
            if i > 0 {
                dl.extend([9, 128]);
            }
            dl.extend(make_face_table());
            dl.extend([0; 136]);
            dl.extend([1u32, 8, 100, 2, 0, 1, 12, 100, 2, 0, 12, 100, 2, 0, 0]
                .into_iter().flat_map(u32::to_le_bytes));
            // 组件末尾外观、下个实例、零件、实体、面依次占 11～15，齿轮面色为 16。
            match i {
                0 => dl.extend([0, 0]),
                1 => {
                    dl.extend([1, 128]);
                    dl.extend(make_visual([255, 255, 192], "", 0., None));
                }
                _ => dl.extend(16u16.to_le_bytes()),
            }
            dl.extend([0; 4]);
        }
        let raw = wrap_native(&[("Contents/DisplayLists", &dl)]);
        let mut scene = decode_assembly(&raw).unwrap();
        let pin = scene.next_instance().unwrap();
        let gear = scene.next_instance().unwrap();
        assert_eq!(pin.name, "pin-1");
        assert_eq!(gear.name, "gear-1");
        let mesh = scene.take_mesh(gear.mesh.unwrap()).unwrap();
        assert_eq!(mesh.indices.len(), 6);
        assert_eq!(mesh.color_ranges, [0, 1]);
        assert_eq!(mesh.color_values, [1., 1., 192. / 255., 1.]);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证内联面装配跨子装配、空零件记录与组件边界复用 MFC 外观对象。
    //////////////////////////////////////////////////////////////////////////
    //Desc:  多实体组件的隐藏实体仍占用面表和外观编号，但不能扩展可见几何的范围。
    #[test]
    fn component_hidden_body_preserves_neighbors() {
        for (separate, inline, empty) in [
            (false, false, false), (true, false, false), (false, true, false), (true, true, false),
            (false, false, true),
        ] {
            let mut dl = b"\xff\xff\x01\x00\x14\x00moVisualProperties_c".to_vec();
            dl.extend(make_visual([192, 192, 192], "", 0., None));
            dl.extend_from_slice(b"\xff\xff\x01\x00\x17\x00uoTempAssemblySHDData_c");
            dl.extend(make_record_header("key-1@top", "C:\\cad\\key.SLDPRT", None));
            dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c\x03\0");
            let id = 0x1111_2222_3333_4444u64.to_le_bytes();
            let mut cache = vec![0; 4];
            cache.extend(id);
            cache.extend([0; 4]);
            let mut flags = Vec::new();
            let single = [1, 0, 0, 0, 255, 255, 255, 255];
            for (body, x) in [0.01f32, 0.25, 0.03].into_iter().enumerate() {
                if body == 0 {
                    dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c");
                } else {
                    dl.extend([7, 128]);
                }
                let empty_face = empty && body == 1;
                dl.extend((2 + u16::from(empty_face)).to_le_bytes());
                if empty_face {
                    // 六通道均为空的显示面不产生三角形，但仍计入实体面数和存档编号。
                    dl.extend([9, 128]);
                    dl.extend([0; 8]);
                    for (width, kind) in [(4u32, 8u32), (12, 100), (12, 100), (4, 8), (4, 8), (1, 8)] {
                        dl.extend([width, kind, 2, 0].into_iter().flat_map(u32::to_le_bytes));
                    }
                    dl.extend([0; 196]);
                    dl.extend(single);
                    dl.extend([0, 0]);
                }
                for face in 0..2 {
                    if body == 0 && face == 0 {
                        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
                    } else {
                        dl.extend([9, 128]);
                        if separate {
                            cache.extend([9, 128]);
                        }
                    }
                    let mut table = make_face_table();
                    table[56..60].copy_from_slice(&x.to_le_bytes());
                    table.extend([0; 196]);
                    // 几何参数中也可能恰好出现属性类号，只应读取状态头后的真实属性。
                    if !separate && body == 1 && face == 1 {
                        table.extend([12, 128, 74, 255, 239, 191]);
                    }
                    if separate {
                        cache.extend(table);
                    } else {
                        dl.extend(table);
                    }
                    dl.extend(single);
                    dl.extend([0, 0]);
                }
                dl.extend(single);
                if body == 0 {
                    dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c");
                } else {
                    dl.extend([12, 128]);
                }
                if inline && body < 2 {
                    dl.extend([1, 128]);
                    dl.extend(make_visual([127, 127, 127], "", 0., None));
                } else {
                    dl.extend(2u16.to_le_bytes());
                }
                flags.push(dl.len());
                dl.extend([u32::from(body != 1), 6, 1, 0, 0].into_iter().flat_map(u32::to_le_bytes));
                push_utf16(&mut dl, "Boss-Extrude");
                dl.extend([0; 4]);
            }
            let mut dir = Vec::new();
            push_utf16(&mut dir, "key-1@top");
            dir.extend([0; 20]);
            dir.extend(id);
            push_utf16(&mut dir, "000-000-001");
            dir.extend([0; 8]);
            let mut blocks = vec![("Contents/DisplayLists", dl.as_slice())];
            if separate {
                blocks.push(("FaceTessellations/Directory", &dir));
                blocks.push(("FaceTessellations/000-000-001", &cache));
            }
            let raw = wrap_native(&blocks);
            let asm = decode_assembly(&raw).unwrap();
            let mesh = &asm.meshes[asm.instances[0].mesh.unwrap()];
            assert_eq!(mesh.indices.len(), 12, "独立缓存 {separate}，内联外观 {inline}，空面 {empty}");
            let xs: Vec<_> = mesh.positions.chunks_exact(3).map(|p| p[0]).filter(|&x| x > 0.).collect();
            assert_eq!(xs, [10., 10., 30., 30.]);
            // 全部实体被隐藏时，不应再次向外部文件索取同一零件的几何和草图。
            for at in flags {
                dl[at] = 0;
            }
            let mut hidden = vec![("Contents/DisplayLists", dl.as_slice())];
            if separate {
                hidden.push(("FaceTessellations/Directory", &dir));
                hidden.push(("FaceTessellations/000-000-001", &cache));
            }
            let all_hidden = decode_assembly(&wrap_native(&hidden)).unwrap();
            assert!(all_hidden.instances.is_empty());
            crate::view::tests::check_assembly(&raw, &asm);
        }
    }

    #[test]
    fn inline_assembly_tracks_cross_component_appearance_refs_and_empty_parts() {
        // 类编号顺序：
        // 1: moVisualProperties_c (0x8001)
        // 2: doc visual
        // 3: uoTempSubAssemblySHDData_c (0x8003)
        // 4: subasm-0
        // 5: uoTempAssemblySHDData_c (0x8005)
        // 6: comp-0
        // 7: uoTempPartTessData_c (0x8007)
        // 8: part-0
        // 9: uoTempBodyTessData_c (0x8009)
        // 10: body-0
        // 11: uoTempFaceTessData_c (0x800b) -> face_class = 11
        let mut dl = Vec::new();
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00moVisualProperties_c");
        dl.extend_from_slice(&make_visual([192, 192, 192], "", 0.0, None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x1a\x00uoTempSubAssemblySHDData_c");
        push_utf16(&mut dl, "sub-1@top");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x17\x00uoTempAssemblySHDData_c");
        dl.extend_from_slice(&make_record_header("sub-1@top/a-1@sub", "C:\\cad\\a.SLDPRT", None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c");
        let body_count = dl.len();
        dl.extend_from_slice(&1u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c");
        dl.extend_from_slice(&2u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        // Face 0 (id=12), Face 1 (id=13)
        dl.extend_from_slice(&make_face_table());
        dl.extend_from_slice(&[0u8; 196]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 0, 0]);
        dl.extend_from_slice(&[11, 0x80]);
        dl.extend_from_slice(&make_face_table());
        dl.extend_from_slice(&[0u8; 196]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 0, 0]);
        // uoBodyPropInfo_c: class=14 (0x800e), obj=15
        let first_property = dl.len();
        dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c");
        dl.extend_from_slice(&[0, 0]);
        let default_start = dl.len();
        // comp-0 末尾默认外观 (id=16): 浅灰 CAD1EE
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0xca, 0xd1, 0xee], "", 0.0, None));

        let default_end = dl.len();
        // 中间插入一个空 MirrorComponent 记录（含空 uoTempPartTessData_c body_count=0）和一个子装配记录
        // obj=17 (asm), obj=18 (empty part), obj=19 (subasm)
        dl.extend_from_slice(&[5, 0x80]);
        dl.extend_from_slice(&make_record_header("sub-1@top/Mirror-1@sub", "C:\\cad\\m.SLDPRT", None));
        let empty_header = dl.len();
        dl.extend_from_slice(&[0, 0, 0, 0, 0xff, 0xfe, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 0x80, 0, 0]);
        dl.extend_from_slice(&[3, 0x80]);
        push_utf16(&mut dl, "sub-2@top");

        // comp-1 (obj=20 asm, 21 part, 22 body, 23 face0, 24 red visual!)
        dl.extend_from_slice(&[5, 0x80]);
        dl.extend_from_slice(&make_record_header("sub-2@top/wing1-1@sub", "C:\\cad\\w1.SLDPRT", None));
        let wing_part = dl.len();
        dl.extend_from_slice(&[7, 0x80, 1, 0, 9, 0x80, 1, 0, 11, 0x80]);
        dl.extend_from_slice(&make_face_table());
        dl.extend_from_slice(&[0u8; 196]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0xb1, 0x19, 0x19], "", 0.0, None)); // id = 24 (0x0018)!
        // uoBodyPropInfo_c (obj=25) + comp-1 末尾默认外观 (id=26)
        dl.extend_from_slice(&[14, 0x80, 0, 0]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0xca, 0xd1, 0xee], "", 0.0, None));

        // comp-2 (obj=27 asm, 28 part, 29 body, 30 face0 -> 引用 id=24 的红色外观!)
        dl.extend_from_slice(&[5, 0x80]);
        dl.extend_from_slice(&make_record_header("sub-2@top/wing2-1@sub", "C:\\cad\\w2.SLDPRT", None));
        dl.extend_from_slice(&[7, 0x80, 1, 0, 9, 0x80, 1, 0, 11, 0x80]);
        dl.extend_from_slice(&make_face_table());
        dl.extend_from_slice(&[0u8; 196]);
        let reference = dl.len() + 8;
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 24, 0]); // ref 0x0018!
        dl.extend_from_slice(&[14, 0x80, 0, 0]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0x7f, 0x7f, 0x7f], "", 0.0, None));

        let raw = wrap_native(&[("Contents/DisplayLists", &dl)]);
        let asm = decode_assembly(&raw).expect("内联装配应正常解码");
        crate::view::tests::check_assembly(&raw, &asm);
        let by_name = |needle: &str| {
            let inst = asm.instances.iter().find(|i| i.name.contains(needle)).unwrap();
            &asm.meshes[inst.mesh.unwrap()]
        };
        for part in ["wing1-1", "wing2-1"] {
            let m = by_name(part);
            assert!(
                m.color_values.chunks_exact(4).any(|c| c[0] > 0.65 && c[1] < 0.15 && c[2] < 0.15),
                "{part} 应保留红色 B11919，实际: {:?}",
                m.color_values
            );
        }

        // 首个磁性连接管理器及其地面引用声明四组类和对象，随后每个连接点
        // 含一个磁性连接对象及两对路径和几何引用。路径虽与组件相同，但不产生实例。
        let mut connections = b"\xff\xff\x01\x00\x1d\x00moGraphicsConnectRefMgrData_c".to_vec();
        connections.extend([60, 0, 0, 0, 1, 0, 0, 0]);
        connections.extend(b"\xff\xff\x01\x00\x22\x00moGraphicsMagneticConnectRefData_c");
        connections.extend(1u32.to_le_bytes());
        connections.extend(b"\xff\xff\x01\x00\x17\x00moGraphicsRefWrapData_c");
        push_utf16(&mut connections, "sub-2@top/wing1-1@sub");
        connections.extend(b"\xff\xff\x01\x00\x0f\x00moFacetedData_c");
        connections.extend([0; 32]);
        push_utf16(&mut connections, "Ground Plane");
        connections.extend([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 23, 128, 0, 0, 0, 0]);
        for kind in [0, 1] {
            connections.extend([25, 128]);
            push_utf16(&mut connections, "sub-2@top/wing1-1@sub");
            connections.extend([27, 128, kind, 0]);
            connections.extend([0; 32]);
        }
        let mut connected = dl.clone();
        connected[reference] = 37;
        connected.splice(wing_part..wing_part, connections);
        let raw = wrap_native(&[("Contents/DisplayLists", &connected)]);
        let restored = decode_assembly(&raw).unwrap();
        let wing = restored.instances.iter().find(|i| i.name.contains("wing2-1")).unwrap();
        assert_eq!(restored.meshes[wing.mesh.unwrap()].color_values, by_name("wing1-1").color_values);
        crate::view::tests::check_assembly(&raw, &restored);

        // 另一种空零件头在类标记前有两个零字段和一个值为 1 的字段。
        // 这个空零件仍占用对象 18，后面的复用面必须绑定对象 24，不能退回灰色。
        for header in [
            [0xff, 0xfe, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
            // 组件文件夹和文件夹结束记录将空名称放在零件类标记之前。
            [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xfe, 0xff, 0],
        ] {
            let mut alternate = dl.clone();
            alternate[empty_header..empty_header + 16].copy_from_slice(&header);
            let alternate = wrap_native(&[("Contents/DisplayLists", &alternate)]);
            let restored = decode_assembly(&alternate).unwrap();
            let wing = restored.instances.iter().find(|i| i.name.contains("wing2-1")).unwrap();
            assert_eq!(restored.meshes[wing.mesh.unwrap()].color_values, by_name("wing1-1").color_values);
            crate::view::tests::check_assembly(&alternate, &restored);
        }

        // 同一组件内连续两个实体各有两份属性，中间没有组件默认外观来分隔。
        // 首个实体的第二份属性、新实体、面及两份属性将后续红色外观从 24 推至 29。
        let mut multiple = dl.clone();
        multiple[body_count] = 2;
        multiple[reference] = 29;
        let mut body = vec![2, 0, 0, 0, 14, 0x80, 0, 0, 9, 0x80, 1, 0, 11, 0x80];
        body.extend(make_face_table());
        body.extend([0; 196]);
        body.extend([1, 0, 0, 0, 255, 255, 255, 255, 0, 0]);
        body.extend([14, 0x80, 0, 0, 2, 0, 0, 0, 14, 0x80, 0, 0]);
        multiple.splice(default_start..default_start, body);
        let raw = wrap_native(&[("Contents/DisplayLists", &multiple)]);
        let restored = decode_assembly(&raw).unwrap();
        let wing = restored.instances.iter().find(|i| i.name.contains("wing2-1")).unwrap();
        assert_eq!(restored.meshes[wing.mesh.unwrap()].color_values, by_name("wing1-1").color_values);
        crate::view::tests::check_assembly(&raw, &restored);

        // 显示状态从 3 开始时，第二份实体属性的编号为 4，仍应计入复用序号。
        let mut numbered = dl.clone();
        numbered[reference] = 25;
        numbered.splice(default_start..default_start, [4, 0, 0, 0, 14, 128, 0, 0]);
        numbered.splice(first_property..first_property, [2, 0, 0, 0, 3, 0, 0, 0]);
        let raw = wrap_native(&[("Contents/DisplayLists", &numbered)]);
        let restored = decode_assembly(&raw).unwrap();
        let wing = restored.instances.iter().find(|i| i.name.contains("wing2-1")).unwrap();
        assert_eq!(restored.meshes[wing.mesh.unwrap()].color_values, by_name("wing1-1").color_values);

        // 双状态各有一个实体属性和组件外观，多出的两个对象使后续红色外观由 24 变为 26。
        let mut pair = vec![2, 0, 0, 0, 14, 0x80, 0, 0];
        pair.extend_from_slice(&[2, 0, 0, 0, 1, 0, 0, 0, 1, 0x80]);
        pair.extend_from_slice(&make_visual([128, 128, 128], "", 0.0, None));
        pair.extend_from_slice(&[0, 0, 0, 0, 2, 0, 0, 0, 1, 0x80]);
        pair.extend_from_slice(&make_visual([255, 255, 255], "", 0.0, None));
        dl[reference] = 26;
        dl.splice(default_start..default_end, pair);
        let raw = wrap_native(&[("Contents/DisplayLists", &dl)]);
        let asm = decode_assembly(&raw).unwrap();
        crate::view::tests::check_assembly(&raw, &asm);
        let wing = asm.instances.iter().find(|i| i.name.contains("wing2-1")).unwrap();
        let colors = &asm.meshes[wing.mesh.unwrap()].color_values;
        assert!(colors.chunks_exact(4).any(|c| c[0] > 0.65 && c[1] < 0.15 && c[2] < 0.15),
            "跨双状态组件的复用面应保持红色，实际 {colors:?}");
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  顶层零件之后才首次声明子装配类时，内联面与独立缓存面均应复用后续红色外观。
    #[test]
    fn late_subassembly_preserves_shared_face_color() {
        let mut reused = Vec::new();
        for stub in [false, true] {
            let mut dl = Vec::new();
            dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00moVisualProperties_c");
            dl.extend_from_slice(&make_visual([192, 192, 192], "", 0.0, None));
            dl.extend_from_slice(b"\xff\xff\x01\x00\x17\x00uoTempAssemblySHDData_c");
            dl.extend_from_slice(&make_record_header("base-1@top", "C:\\cad\\base.SLDPRT", None));
            dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c\x01\x00");
            dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c\x02\x00");
            dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
            // 顶层的面类为 9，两张面为 10、11，实体属性类与对象为 12、13。
            for i in 0..4 {
                if i == 2 {
                    dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c\x00\x00");
                    dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
                    dl.extend_from_slice(&make_visual([127, 127, 127], "", 0.0, None));
                    // 默认外观为 14，子装配类和实例分别占用 15、16。
                    dl.extend_from_slice(b"\xff\xff\x01\x00\x1a\x00uoTempSubAssemblySHDData_c");
                    push_utf16(&mut dl, "sub-1@top");
                    dl.extend_from_slice(&[3, 0x80]);
                    dl.extend_from_slice(&make_record_header("sub-1@top/wing-1@sub", "C:\\cad\\wing.SLDPRT", None));
                    dl.extend_from_slice(&[5, 0x80, 1, 0, 7, 0x80, 2, 0]);
                }
                if i > 0 {
                    dl.extend_from_slice(&[9, 0x80]);
                }
                if !stub {
                    dl.extend_from_slice(&make_face_table());
                    dl.extend_from_slice(&[0u8; 196]);
                }
                dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255]);
                match i {
                    2 => {
                        dl.extend_from_slice(&[1, 0x80]);
                        dl.extend_from_slice(&make_visual([255, 0, 0], "", 0.0, None));
                    }
                    3 => dl.extend_from_slice(&[21, 0]),
                    _ => dl.extend_from_slice(&[0, 0]),
                }
            }
            dl.extend_from_slice(&[12, 0x80, 0, 0]);
            if stub {
                let mut display = sldprt::Display::default();
                display.data = dl;
                let faces = sldprt::stub_face_visuals(&display);
                let wing = faces.iter().max_by_key(|(offset, _)| *offset).unwrap().1;
                reused.push(wing[1].visual.as_ref().map(|v| v.finish.color) == Some(Color::from_rgba8(255, 0, 0, 255)));
            } else {
                let asm = decode_assembly(&wrap_native(&[("Contents/DisplayLists", &dl)])).unwrap();
                let wing = asm.instances.iter().find(|i| i.name.contains("wing-1")).unwrap();
                let mesh = &asm.meshes[wing.mesh.unwrap()];
                reused.push(mesh.color_values == [1., 0., 0., 1.] && mesh.color_ranges == [0, 1]);
            }
        }
        assert_eq!(reused, [true, true], "内联面与缓存面都应引用红色外观 21");
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  首件只有草图时，后续两个独立缓存零件均应保留面色和复用的外观。
    #[test]
    fn separate_cache_after_empty_part() {
        let mut display = sldprt::Display::default();
        let dl = &mut display.data;
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00moVisualProperties_c");
        dl.extend(make_visual([192, 192, 192], "", 0., None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x17\x00uoTempAssemblySHDData_c");
        dl.extend(make_record_header("path-1@top", "path.SLDPRT", None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c\0\0");
        // 零件类为 5，空件和新组件各占一个对象号，首个实体类为 9，面类为 11。
        dl.extend([3, 128]);
        let first = dl.len();
        dl.extend(make_record_header("arm-1@top", "arm.SLDPRT", None));
        dl.extend([5, 128, 1, 0]);
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c\x02\0");
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        let single = [1, 0, 0, 0, 255, 255, 255, 255];
        dl.extend(single);
        dl.extend([1, 128]);
        dl.extend(make_visual([26, 26, 26], "", 0., None));
        dl.extend([11, 128]);
        dl.extend(single);
        dl.extend([13, 0]);
        dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c\0\0");
        dl.extend([3, 128]);
        let second = dl.len();
        dl.extend(make_record_header("bar-1@top", "bar.SLDPRT", None));
        dl.extend([5, 128, 1, 0, 9, 128, 1, 0, 11, 128]);
        dl.extend(single);
        dl.extend([13, 0]);
        let faces = sldprt::stub_face_visuals(&display);
        for (offset, count) in [(first, 2), (second, 1)] {
            let group = faces.get(&offset).expect("不能丢失空件之后的占位面");
            assert_eq!(group.len(), count);
            for face in group {
                assert_eq!(face.visual.as_ref().unwrap().finish.color, Color::from_rgba8(26, 26, 26, 255));
            }
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证独立面缓存装配从 DisplayLists 占位面恢复逐面颜色、透明度与装饰螺纹。
    #[test]
    fn separate_cache_assembly_applies_stub_face_colors_transparency_and_threads() {
        let mut dl = Vec::new();
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00moVisualProperties_c");
        dl.extend_from_slice(&make_visual([192, 192, 192], "", 0.0, None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x17\x00uoTempAssemblySHDData_c");
        // comp-0: 2 个面，面 0 红色 FF0000，面 1 继承默认灰 CAD1EE
        dl.extend_from_slice(&make_record_header("clamp-1@top", "C:\\cad\\clamp.SLDPRT", None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c");
        dl.extend_from_slice(&1u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c");
        dl.extend_from_slice(&2u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        // face_class = 9 (vis=1,2; asm=3,4; part=5,6; body=7,8; face=9)
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([255, 0, 0], "", 0.0, None)); // id=11
        // 曲面编号 0x028c 与相邻字段跨界形成 0x8c00 和伪双状态头，不能抢占下一张面的类号。
        dl.extend_from_slice(&[0, 0x8c, 2, 0, 0, 0, 0, 0, 0]);
        push_utf16(&mut dl, "moSimpleSurfIdRep_c,38,104, ");
        dl.extend_from_slice(&[9, 0x80, 1, 0, 0, 0, 255, 255, 255, 255, 0, 0]);
        dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c");
        dl.extend_from_slice(&[0, 0]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0xca, 0xd1, 0xee], "", 0.0, None));

        // comp-1: 1 个透明面 (transp=0.75 => a=0.25)，组件末尾为不透明
        dl.extend_from_slice(&[3, 0x80]);
        dl.extend_from_slice(&make_record_header("cover-1@top", "C:\\cad\\cover.SLDPRT", None));
        dl.extend_from_slice(&[5, 0x80, 1, 0, 7, 0x80, 1, 0, 9, 0x80]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        let cover_slot = dl.len() - 10;
        dl.extend_from_slice(&make_visual([0x80, 0x80, 0xff], "", 0.75, None));
        dl.extend_from_slice(&[13, 0x80, 0, 0]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0x80, 0x80, 0xff], "", 0.0, None));

        // comp-2: 1 个缩放系数为 4 的装饰螺纹面
        dl.extend_from_slice(&[3, 0x80]);
        dl.extend_from_slice(&make_record_header("bolt-1@top", "C:\\cad\\bolt.SLDPRT", None));
        dl.extend_from_slice(&[5, 0x80, 1, 0, 7, 0x80, 1, 0, 9, 0x80]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([165, 158, 150], "Thread", 0.0, Some(4.0)));
        dl.extend_from_slice(&[13, 0x80, 0, 0]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([200, 200, 200], "", 0.0, None));

        // FaceTessellations/Directory + 000-000-001
        let ids: [u64; 3] = [0x1111_2222_3333_4444, 0x2222_3333_4444_5555, 0x3333_4444_5555_6666];
        let mut dir = Vec::new();
        for (path, id) in [("clamp-1@top", ids[0]), ("cover-1@top", ids[1]), ("bolt-1@top", ids[2])] {
            push_utf16(&mut dir, path);
            dir.extend_from_slice(&[0u8; 20]);
            dir.extend_from_slice(&id.to_le_bytes());
            push_utf16(&mut dir, "000-000-001");
            dir.extend_from_slice(&[0u8; 8]);
        }
        let mut cache = Vec::new();
        // chunk 0: 2 faces
        cache.extend_from_slice(&0u32.to_le_bytes());
        cache.extend_from_slice(&ids[0].to_le_bytes());
        cache.extend_from_slice(&0u32.to_le_bytes());
        cache.extend_from_slice(&make_face_table());
        cache.extend_from_slice(&[0u8; 196]);
        cache.extend_from_slice(&[9, 0x80]);
        cache.extend_from_slice(&make_face_table());
        cache.extend_from_slice(&[0u8; 196]);
        // chunk 1: 1 face
        cache.extend_from_slice(&0u32.to_le_bytes());
        cache.extend_from_slice(&ids[1].to_le_bytes());
        cache.extend_from_slice(&0u32.to_le_bytes());
        cache.extend_from_slice(&make_face_table());
        cache.extend_from_slice(&[0u8; 196]);
        // chunk 2: 1 face with UV channel (v = 0.008m => 8 turns at 1mm pitch)
        cache.extend_from_slice(&0u32.to_le_bytes());
        cache.extend_from_slice(&ids[2].to_le_bytes());
        cache.extend_from_slice(&0u32.to_le_bytes());
        cache.extend_from_slice(&make_face_table());
        cache.extend_from_slice(&[0u8; 132]);
        for w in [8u32, 100, 2, 3] {
            cache.extend_from_slice(&w.to_le_bytes());
        }
        for uv in [[0.0f32, 0.0], [0.0, 0.008], [0.0, 0.0]] {
            cache.extend_from_slice(&uv[0].to_le_bytes());
            cache.extend_from_slice(&uv[1].to_le_bytes());
        }
        cache.extend_from_slice(&[0u8; 48]);

        let raw = wrap_native(&[
            ("Contents/DisplayLists", &dl),
            ("FaceTessellations/Directory", &dir),
            ("FaceTessellations/000-000-001", &cache),
        ]);
        let asm = decode_assembly(&raw).expect("独立面缓存装配应正常解码");
        crate::view::tests::check_assembly(&raw, &asm);
        let by_name = |needle: &str| {
            let inst = asm.instances.iter().find(|i| i.name.contains(needle)).unwrap();
            &asm.meshes[inst.mesh.unwrap()]
        };
        let clamp = by_name("clamp-1");
        assert!(
            clamp.color_values.chunks_exact(4).any(|c| c[0] > 0.95 && c[1] < 0.05 && c[2] < 0.05),
            "clamp-1 面 0 应恢复红色，实际: {:?}",
            clamp.color_values
        );
        let cover = by_name("cover-1");
        assert!(
            cover.color_values.chunks_exact(4).any(|c| (c[3] - 0.25).abs() < 0.03),
            "cover-1 应保留透明 alpha=0.25，实际: {:?}",
            cover.color_values
        );
        let bolt = by_name("bolt-1");
        assert_eq!(bolt.thread_ranges.len(), 4, "bolt-1 应恢复装饰螺纹");
        assert!((bolt.thread_v[1] - 7.5627).abs() < 1e-3, "bolt-1 应覆盖约 7.56 个纹理周期");

        // 根装配的状态为 1，cover 实例选中它自身的状态 2，不能把根状态号套到子零件。
        let mut states = b"visStateKeyData_c".to_vec();
        for value in [5u32, 1, 1, 0, 1, 1] {
            states.extend_from_slice(&value.to_le_bytes());
        }
        states.extend_from_slice(&[255, 255, 255, 255, 0, 35, 0, 0, 0, 11, 128]);
        push_utf16(&mut states, "cover-1");
        states.extend_from_slice(&[0, 0, 255, 255, 255, 255]);
        states.extend_from_slice(b"visStateDisplayStateAttribute_c");
        states.extend_from_slice(&1u32.to_le_bytes());
        push_utf16(&mut states, "Tinted");
        states.extend_from_slice(&2u32.to_le_bytes());
        let mut pair = Vec::new();
        push_utf16(&mut pair, "Tinted");
        pair.extend_from_slice(&dl[cover_slot - 10..cover_slot]);
        pair.extend_from_slice(&[2, 0, 0, 0, 1, 0, 0, 0, 1, 128]);
        pair.extend_from_slice(&make_visual([255, 255, 255], "", 0.0, None));
        pair.extend_from_slice(&[2, 0, 0, 0, 1, 128]);
        dl.splice(cover_slot - 10..cover_slot + 10, pair);
        let raw = wrap_native(&[
            ("Contents/DisplayLists", &dl),
            ("ThirdPtyStore/VisualStates", &states),
            ("FaceTessellations/Directory", &dir),
            ("FaceTessellations/000-000-001", &cache),
        ]);
        let asm = decode_assembly(&raw).unwrap();
        crate::view::tests::check_assembly(&raw, &asm);
        let cover = asm.instances.iter().find(|i| i.name.contains("cover-1")).unwrap();
        let values = &asm.meshes[cover.mesh.unwrap()].color_values;
        assert!(values.chunks_exact(4).any(|c| (c[3] - 0.25).abs() < 0.03),
            "组件应使用自身状态 2 的半透明外观，实际 {values:?}");
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证组件包围盒之后的装配级外观覆盖（含透明度）优先于零件默认不透明色。
    #[test]
    fn component_post_bounds_override_preserves_transparency() {
        let mut dl = Vec::new();
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00moVisualProperties_c");
        dl.extend_from_slice(&make_visual([192, 192, 192], "", 0.0, None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x17\x00uoTempAssemblySHDData_c");
        let ov = make_visual([255, 255, 255], "", 0.65, None);
        dl.extend_from_slice(&make_record_header("shell-1@top", "C:\\cad\\shell.SLDPRT", Some(&ov)));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c");
        dl.extend_from_slice(&1u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c");
        dl.extend_from_slice(&1u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        dl.extend_from_slice(&make_face_table());
        dl.extend_from_slice(&[0u8; 196]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 0, 0]);
        dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c");
        dl.extend_from_slice(&[0, 0]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0xca, 0xd1, 0xee], "", 0.0, None));

        let raw = wrap_native(&[("Contents/DisplayLists", &dl)]);
        let asm = decode_assembly(&raw).expect("带组件透明覆盖的装配应正常解码");
        crate::view::tests::check_assembly(&raw, &asm);
        let m = &asm.meshes[asm.instances[0].mesh.unwrap()];
        assert!(
            m.color_values.chunks_exact(4).any(|c| c[0] > 0.95 && (c[3] - 0.35).abs() < 0.03),
            "shell-1 应保留装配级半透明白色覆盖 (a=0.35)，实际: {:?}",
            m.color_values
        );
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  验证装配覆盖只优先于当前实例的面色，使用同一面缓存的其他实例仍可保留零件颜色。
    #[test]
    fn component_post_bounds_override_beats_part_face_color() {
        let mut dl = Vec::new();
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00moVisualProperties_c");
        dl.extend_from_slice(&make_visual([192, 192, 192], "", 0.0, None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x17\x00uoTempAssemblySHDData_c");
        let ov = make_visual([0xbc, 0xc1, 0xc9], "", 0.0, None);
        dl.extend_from_slice(&make_record_header("ring-1@top", "C:\\cad\\ring.SLDPRT", Some(&ov)));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempPartTessData_c");
        dl.extend_from_slice(&1u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempBodyTessData_c");
        dl.extend_from_slice(&2u16.to_le_bytes());
        dl.extend_from_slice(b"\xff\xff\x01\x00\x14\x00uoTempFaceTessData_c");
        // 零件面自身显式指定了亮绿色 #00FF00，但装配级组件覆盖指定了 #BCC1C9。
        // 类编号：vis=1,2; asm=3,4; ov_vis=5; part=6,7; body=8,9; face=10 -> face_tag = 0x800a
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0, 255, 0], "", 0.0, None));
        dl.extend_from_slice(&[10, 0x80, 1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0, 255, 0], "", 0.0, None));
        dl.extend_from_slice(b"\xff\xff\x01\x00\x10\x00uoBodyPropInfo_c");
        dl.extend_from_slice(&[0, 0]);
        dl.extend_from_slice(&[1, 0, 0, 0, 255, 255, 255, 255, 1, 0x80]);
        dl.extend_from_slice(&make_visual([0, 255, 0], "", 0.0, None));

        let id: u64 = 0x4444_5555_6666_7777;
        let mut dir = Vec::new();
        push_utf16(&mut dir, "ring-1@top");
        dir.extend_from_slice(&[0u8; 20]);
        dir.extend_from_slice(&id.to_le_bytes());
        push_utf16(&mut dir, "000-000-001");
        dir.extend_from_slice(&[0u8; 8]);

        // 四个实例共享面缓存。首件和第三件为银灰，第二件沿用绿色，第四件为半透明红色。
        let red = make_visual([255, 0, 0], "", 0.5, None);
        for (path, appearance) in [
            ("ring-2@top", None),
            ("ring-3@top", Some(ov.as_slice())),
            ("ring-4@top", Some(red.as_slice())),
        ] {
            dl.extend_from_slice(&[3, 0x80]);
            dl.extend_from_slice(&make_record_header(path, "C:\\cad\\ring.SLDPRT", appearance));
            push_utf16(&mut dir, path);
            dir.extend_from_slice(&[0u8; 12]);
            dir.extend_from_slice(&id.to_le_bytes());
            dir.extend_from_slice(&[0u8; 8]);
            push_utf16(&mut dir, "");
            dir.extend_from_slice(&[0u8; 8]);
        }

        let mut cache = Vec::new();
        cache.extend_from_slice(&0u32.to_le_bytes());
        cache.extend_from_slice(&id.to_le_bytes());
        cache.extend_from_slice(&0u32.to_le_bytes());
        cache.extend_from_slice(&make_face_table());
        cache.extend_from_slice(&[0u8; 196]);
        cache.extend_from_slice(&[10, 0x80]);
        cache.extend_from_slice(&make_face_table());
        cache.extend_from_slice(&[0u8; 196]);

        let raw = wrap_native(&[
            ("Contents/DisplayLists", &dl),
            ("FaceTessellations/Directory", &dir),
            ("FaceTessellations/000-000-001", &cache),
        ]);
        let asm = decode_assembly(&raw).expect("带装配级颜色覆盖的独立缓存装配应正常解码");
        crate::view::tests::check_assembly(&raw, &asm);
        let index = |name: &str| asm.instances.iter().find(|i| i.name == name).unwrap().mesh.unwrap();
        assert_eq!(index("ring-1"), index("ring-3"));
        let m = &asm.meshes[index("ring-1")];
        let is_silver = m.color_values.chunks_exact(4).all(|c| {
            (c[0] - 188.0 / 255.0).abs() < 0.02
                && (c[1] - 193.0 / 255.0).abs() < 0.02
                && (c[2] - 201.0 / 255.0).abs() < 0.02
        });
        assert!(is_silver && !m.color_values.is_empty(), "装配级覆盖 #BCC1C9 应覆盖零件面绿色，实际: {:?}", m.color_values);
        let green = &asm.meshes[index("ring-2")];
        assert_eq!(green.color_values, [0., 1., 0., 1.], "共享缓存不能继承首件的银灰色");
        let red = &asm.meshes[index("ring-4")];
        assert_eq!(red.color_values, [1., 0., 0., 128. / 255.]);
        assert_eq!(m.indices, green.indices);
        assert_eq!(m.positions, red.positions);
    }
}
