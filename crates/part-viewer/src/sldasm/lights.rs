use super::{string, wasm_bindgen};

#[wasm_bindgen(getter_with_clone)]
#[derive(Clone)]
pub struct AssemblyLight {
    pub kind: String,
    pub color: u32,
    pub ambient: f64,
    pub diffuse: f64,
    pub fixed: bool,
    pub position: Vec<f64>,
    pub target: Vec<f64>,
    pub angle: f64,
}

const CLASSES: [&[u8]; 4] = [
    b"moAmbientLight_c",
    b"moDirectionLight_c",
    b"moPointLight_c",
    b"moSpotLight_c",
];
const TABLE_HEADER: &[u8] = &[1, 0, 0, 0, 1, 0, 0, 0];
const VISUAL: &[u8] = b"\xff\xff\x01\x00\x14\x00moVisualProperties_c";

fn number(bytes: &[u8], offset: usize) -> Option<f64> {
    let value = f64::from_le_bytes(bytes.get(offset..offset + 8)?.try_into().ok()?);
    value.is_finite().then_some(value)
}

fn vector(bytes: &[u8], offset: usize, scale: f64) -> Option<Vec<f64>> {
    [offset, offset + 8, offset + 16]
        .iter()
        .map(|&i| {
            let coordinate = number(bytes, i)? * scale;
            coordinate.is_finite().then_some(coordinate)
        })
        .collect()
}

// 灯光位于顶层显示列表的绘制命令和文档外观之间。只采用完整、可定位的表。
pub(super) fn read(data: &[u8]) -> Option<Vec<AssemblyLight>> {
    let at = data.windows(4).enumerate().find_map(|(i, tag)| {
        if tag != [255, 255, 1, 0] || i < 10 || &data[i - 10..i - 2] != TABLE_HEADER {
            return None;
        }
        let size = usize::from(u16::from_le_bytes(data.get(i + 4..i + 6)?.try_into().ok()?));
        CLASSES
            .contains(&data.get(i + 6..i + 6 + size)?)
            .then_some(i)
    })?;
    let count = u16::from_le_bytes(data[at - 2..at].try_into().ok()?);
    // MFC 类与对象共用序号。首个类引用给出当前表的基址，用后续类号、记录长度
    // 和紧随其后的文档外观验证它。类号随装配变化，不能固定为某个样本的数值。
    (0..CLASSES.len()).find_map(|first_ref| table(&data[at..], count, first_ref))
}

fn table(mut data: &[u8], count: u16, first_ref: usize) -> Option<Vec<AssemblyLight>> {
    let mut lights = Vec::new();
    let mut class_offsets = [None; CLASSES.len()];
    let mut base = None;
    let mut next = 0u16;
    for _ in 0..count {
        let tag = u16::from_le_bytes(data.get(..2)?.try_into().ok()?);
        let kind = if tag == 0xffff {
            data = data.strip_prefix(&[255, 255, 1, 0])?;
            let len = usize::from(u16::from_le_bytes(data.get(..2)?.try_into().ok()?));
            let name = data.get(2..2 + len)?;
            let kind = CLASSES.iter().position(|&class| class == name)?;
            if class_offsets[kind].replace(next).is_some() {
                return None;
            }
            next = next.checked_add(1)?;
            data = &data[2 + len..];
            kind
        } else {
            if tag <= 0x8000 {
                return None;
            }
            let id = tag & 0x7fff;
            if base.is_none() {
                base = Some(id.checked_sub(class_offsets[first_ref]?)?);
            }
            let offset = id.checked_sub(base?)?;
            data = &data[2..];
            class_offsets.iter().position(|&n| n == Some(offset))?
        };
        next = next.checked_add(1)?;
        let ambient = number(data, 0)?;
        let diffuse = number(data, 8)?;
        number(data, 16)?; // 独立的镜面反射分量。
        let color = u32::from_le_bytes(data.get(24..28)?.try_into().ok()?);
        let disabled = u32::from_le_bytes(data.get(28..32)?.try_into().ok()?);
        let fixed = u32::from_le_bytes(data.get(32..36)?.try_into().ok()?);
        if !(0.0..=1.0).contains(&ambient)
            || !(0.0..=1.0).contains(&diffuse)
            || color > 0xffffff
            || disabled > 1
            || fixed > 1
        {
            return None;
        }
        let (_, tail) = string(data.get(44..)?)?;
        let (_, tail) = string(tail)?;
        data = tail.get(40..)?;
        let mut light = AssemblyLight {
            kind: ["ambient", "directional", "point", "spot"][kind].into(),
            ambient,
            diffuse,
            color,
            fixed: fixed == 1,
            position: Vec::new(),
            target: Vec::new(),
            angle: 0.0,
        };
        let size = match kind {
            0 => 0,
            1 => {
                light.position = vector(data, 0, 1.0)?;
                if disabled == 0 && light.position.iter().all(|&v| v == 0.0) {
                    return None;
                }
                32
            }
            2 => {
                light.position = vector(data, 0, 1000.0)?;
                52
            }
            _ => {
                light.position = vector(data, 0, 1000.0)?;
                light.target = vector(data, 24, 1000.0)?;
                light.angle = number(data, 48)?;
                if !(0.0..=180.0).contains(&light.angle) {
                    return None;
                }
                132
            }
        };
        data = data.get(size..)?;
        if disabled == 0 {
            lights.push(light);
        }
    }
    data.starts_with(VISUAL).then_some(lights)
}
