//! VRML97 (.wrl) scene parser (Transform, Group, Shape, Material, IndexedFaceSet, Box, Sphere, Cylinder, Cone; Y-up).

use crate::formats::check_cancelled;
use crate::math::{
    MAT4_IDENTITY, mat4_from_axis_angle, mat4_from_scale, mat4_from_translation, mat4_mul,
    mat4_transform_normal, mat4_transform_point, srgb_rgb_to_linear, triangle_normal,
    triangulate_polygon,
};
use crate::scene::{MaterialDesc, ModelDocument, SceneBuilder, Vertex};
use crate::{CancelToken, OpenOptions};
use std::collections::HashMap;
use std::f32::consts::PI;
use std::time::Instant;

#[derive(Clone, Debug)]
enum Token {
    Ident(String),
    Number(f32),
    Str(String),
    LBrace,
    RBrace,
    LBracket,
    RBracket,
}

fn tokenize(input: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() || b == b',' {
            i += 1;
            continue;
        }
        if b == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        match b {
            b'{' => { tokens.push(Token::LBrace); i += 1; }
            b'}' => { tokens.push(Token::RBrace); i += 1; }
            b'[' => { tokens.push(Token::LBracket); i += 1; }
            b']' => { tokens.push(Token::RBracket); i += 1; }
            b'"' => {
                i += 1;
                let mut s = String::new();
                while i < bytes.len() && bytes[i] != b'"' {
                    if bytes[i] == b'\\' && i + 1 < bytes.len() {
                        i += 1;
                    }
                    s.push(bytes[i] as char);
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
                tokens.push(Token::Str(s));
            }
            _ => {
                let start = i;
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b',' | b'{' | b'}' | b'[' | b']' | b'#' | b'"')
                {
                    i += 1;
                }
                let word = &input[start..i];
                if let Ok(num) = word.parse::<f32>() {
                    tokens.push(Token::Number(num));
                } else {
                    tokens.push(Token::Ident(word.to_string()));
                }
            }
        }
    }
    tokens
}

#[allow(dead_code)]
#[derive(Clone)]
enum WrlValue {
    Number(f32),
    Ident(String),
    Str(String),
    List(Vec<WrlValue>),
    Node(WrlNode),
}

#[derive(Clone)]
struct WrlNode {
    kind: String,
    def_name: Option<String>,
    fields: HashMap<String, WrlValue>,
}

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
    defs: HashMap<String, WrlNode>,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&'a Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<&'a Token> {
        let t = self.tokens.get(self.pos)?;
        self.pos += 1;
        Some(t)
    }

    fn parse_nodes(&mut self) -> Vec<WrlNode> {
        let mut nodes = Vec::new();
        while self.pos < self.tokens.len() {
            if let Some(node) = self.parse_node() {
                nodes.push(node);
            } else {
                self.pos += 1;
            }
        }
        nodes
    }

    fn parse_node(&mut self) -> Option<WrlNode> {
        let mut def_name = None;
        if let Some(Token::Ident(kw)) = self.peek() {
            if kw == "DEF" {
                self.next();
                if let Some(Token::Ident(name)) = self.next() {
                    def_name = Some(name.clone());
                }
            } else if kw == "USE" {
                self.next();
                if let Some(Token::Ident(name)) = self.next() {
                    return self.defs.get(name).cloned();
                }
                return None;
            } else if kw == "PROTO" || kw == "EXTERNPROTO" || kw == "ROUTE" {
                self.skip_directive();
                return None;
            }
        }
        let kind = match self.peek()? {
            Token::Ident(s) => s.clone(),
            _ => return None,
        };
        if !matches!(self.tokens.get(self.pos + 1), Some(Token::LBrace)) {
            return None;
        }
        self.next(); // kind
        self.next(); // {
        let mut fields = HashMap::new();
        while let Some(tok) = self.peek() {
            if matches!(tok, Token::RBrace) {
                self.next();
                break;
            }
            if let Token::Ident(field_name) = tok {
                let fname = field_name.clone();
                self.next();
                if fname == "IS" || fname == "eventIn" || fname == "eventOut" || fname == "field" || fname == "exposedField" {
                    let _ = self.next();
                    continue;
                }
                if let Some(val) = self.parse_field_value(&fname) {
                    fields.insert(fname, val);
                }
            } else {
                self.next();
            }
        }
        let node = WrlNode {
            kind,
            def_name: def_name.clone(),
            fields,
        };
        if let Some(name) = def_name {
            self.defs.insert(name, node.clone());
        }
        Some(node)
    }

    fn skip_directive(&mut self) {
        self.next();
        let mut depth = 0i32;
        while let Some(tok) = self.next() {
            match tok {
                Token::LBrace | Token::LBracket => depth += 1,
                Token::RBrace | Token::RBracket => {
                    depth -= 1;
                    if depth <= 0 {
                        break;
                    }
                }
                _ => {
                    if depth == 0 && matches!(self.peek(), Some(Token::Ident(s)) if s == "Shape" || s == "Transform" || s == "Group" || s == "DEF") {
                        break;
                    }
                }
            }
        }
    }

    fn parse_field_value(&mut self, field_name: &str) -> Option<WrlValue> {
        match self.peek()? {
            Token::LBracket => {
                self.next();
                let mut items = Vec::new();
                while let Some(tok) = self.peek() {
                    if matches!(tok, Token::RBracket) {
                        self.next();
                        break;
                    }
                    if let Some(node) = self.parse_node() {
                        items.push(WrlValue::Node(node));
                    } else if let Some(tok) = self.next() {
                        match tok {
                            Token::Number(n) => items.push(WrlValue::Number(*n)),
                            Token::Str(s) => items.push(WrlValue::Str(s.clone())),
                            Token::Ident(s) => items.push(WrlValue::Ident(s.clone())),
                            _ => {}
                        }
                    }
                }
                Some(WrlValue::List(items))
            }
            Token::Ident(kw) if kw == "DEF" || kw == "USE" || matches!(self.tokens.get(self.pos + 1), Some(Token::LBrace)) => {
                self.parse_node().map(WrlValue::Node)
            }
            Token::Number(_) => {
                // Multi-component fields like translation/scale/diffuseColor/rotation/size consume 2-4 numbers.
                let expected = match field_name {
                    "rotation" | "scaleOrientation" => 4,
                    "translation" | "scale" | "center" | "size" | "diffuseColor" | "specularColor" | "emissiveColor" => 3,
                    _ => 1,
                };
                if expected > 1 {
                    let mut nums = Vec::with_capacity(expected);
                    for _ in 0..expected {
                        if let Some(Token::Number(n)) = self.peek() {
                            nums.push(WrlValue::Number(*n));
                            self.next();
                        } else {
                            break;
                        }
                    }
                    Some(WrlValue::List(nums))
                } else if let Some(Token::Number(n)) = self.next() {
                    Some(WrlValue::Number(*n))
                } else {
                    None
                }
            }
            Token::Str(s) => {
                let s = s.clone();
                self.next();
                Some(WrlValue::Str(s))
            }
            Token::Ident(s) => {
                let s = s.clone();
                self.next();
                Some(WrlValue::Ident(s))
            }
            _ => None,
        }
    }
}

fn nums_from_val(val: Option<&WrlValue>) -> Vec<f32> {
    match val {
        Some(WrlValue::Number(n)) => vec![*n],
        Some(WrlValue::List(items)) => items
            .iter()
            .filter_map(|v| match v {
                WrlValue::Number(n) => Some(*n),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn make_box(size: [f32; 3]) -> (Vec<[f32; 3]>, Vec<[usize; 3]>) {
    let (hx, hy, hz) = (size[0] * 0.5, size[1] * 0.5, size[2] * 0.5);
    let p = vec![
        [-hx, -hy,  hz], [ hx, -hy,  hz], [ hx,  hy,  hz], [-hx,  hy,  hz],
        [-hx, -hy, -hz], [ hx, -hy, -hz], [ hx,  hy, -hz], [-hx,  hy, -hz],
    ];
    let tris = vec![
        [0, 1, 2], [0, 2, 3], [5, 4, 7], [5, 7, 6],
        [4, 0, 3], [4, 3, 7], [1, 5, 6], [1, 6, 2],
        [3, 2, 6], [3, 6, 7], [4, 5, 1], [4, 1, 0],
    ];
    (p, tris)
}

fn make_sphere(radius: f32) -> (Vec<[f32; 3]>, Vec<[usize; 3]>) {
    let (stacks, slices) = (12usize, 20usize);
    let mut pts = Vec::new();
    for i in 0..=stacks {
        let phi = PI * (i as f32) / (stacks as f32);
        let y = radius * phi.cos();
        let r = radius * phi.sin();
        for j in 0..=slices {
            let theta = 2.0 * PI * (j as f32) / (slices as f32);
            pts.push([r * theta.cos(), y, r * theta.sin()]);
        }
    }
    let mut tris = Vec::new();
    let stride = slices + 1;
    for i in 0..stacks {
        for j in 0..slices {
            let a = i * stride + j;
            let b = a + stride;
            tris.push([a, b, a + 1]);
            tris.push([a + 1, b, b + 1]);
        }
    }
    (pts, tris)
}

fn make_cylinder(radius: f32, height: f32) -> (Vec<[f32; 3]>, Vec<[usize; 3]>) {
    let segs = 24usize;
    let hy = height * 0.5;
    let mut pts = Vec::with_capacity(segs * 2 + 2);
    for i in 0..segs {
        let a = 2.0 * PI * (i as f32) / (segs as f32);
        let (x, z) = (radius * a.cos(), radius * a.sin());
        pts.push([x, -hy, z]);
        pts.push([x, hy, z]);
    }
    let bot_c = pts.len();
    pts.push([0.0, -hy, 0.0]);
    let top_c = pts.len();
    pts.push([0.0, hy, 0.0]);
    let mut tris = Vec::new();
    for i in 0..segs {
        let j = (i + 1) % segs;
        let (b0, t0, b1, t1) = (i * 2, i * 2 + 1, j * 2, j * 2 + 1);
        tris.push([b0, b1, t1]);
        tris.push([b0, t1, t0]);
        tris.push([top_c, t0, t1]);
        tris.push([bot_c, b1, b0]);
    }
    (pts, tris)
}

fn make_cone(radius: f32, height: f32) -> (Vec<[f32; 3]>, Vec<[usize; 3]>) {
    let segs = 24usize;
    let hy = height * 0.5;
    let mut pts = Vec::with_capacity(segs + 2);
    for i in 0..segs {
        let a = 2.0 * PI * (i as f32) / (segs as f32);
        pts.push([radius * a.cos(), -hy, radius * a.sin()]);
    }
    let apex = pts.len();
    pts.push([0.0, hy, 0.0]);
    let bot_c = pts.len();
    pts.push([0.0, -hy, 0.0]);
    let mut tris = Vec::new();
    for i in 0..segs {
        let j = (i + 1) % segs;
        tris.push([i, j, apex]);
        tris.push([bot_c, j, i]);
    }
    (pts, tris)
}

pub fn parse(
    bytes: &[u8],
    options: &OpenOptions,
    cancel: Option<&CancelToken>,
) -> Result<ModelDocument, String> {
    let start = Instant::now();
    let text = String::from_utf8_lossy(bytes);
    if !text.trim_start().starts_with("#VRML") {
        return Err("Not a VRML97 file (missing #VRML header)".to_string());
    }
    let tokens = tokenize(&text);
    let mut parser = Parser {
        tokens: &tokens,
        pos: 0,
        defs: HashMap::new(),
    };
    let roots = parser.parse_nodes();

    let mut builder = SceneBuilder::new("wrl", "m", options.max_triangles);

    fn visit(
        node: &WrlNode,
        parent_id: Option<u32>,
        parent_xf: [f32; 16],
        builder: &mut SceneBuilder,
        cancel: Option<&CancelToken>,
        depth: usize,
    ) -> Result<(), String> {
        if depth > 64 {
            return Ok(());
        }
        check_cancelled(cancel)?;
        let mut world = parent_xf;
        if node.kind == "Transform" {
            let t = nums_from_val(node.fields.get("translation"));
            let r = nums_from_val(node.fields.get("rotation"));
            let s = nums_from_val(node.fields.get("scale"));
            let mut local = MAT4_IDENTITY;
            if t.len() >= 3 {
                local = mat4_mul(&local, &mat4_from_translation([t[0], t[1], t[2]]));
            }
            if r.len() >= 4 {
                local = mat4_mul(&local, &mat4_from_axis_angle([r[0], r[1], r[2]], r[3]));
            }
            if s.len() >= 3 {
                local = mat4_mul(&local, &mat4_from_scale([s[0], s[1], s[2]]));
            }
            world = mat4_mul(&parent_xf, &local);
        }

        let label = node
            .def_name
            .clone()
            .unwrap_or_else(|| node.kind.clone());
        let node_id = builder.add_node(parent_id, label);

        if node.kind == "Shape" {
            let mut mat = MaterialDesc::default_cad();
            if let Some(WrlValue::Node(app)) = node.fields.get("appearance") {
                if let Some(WrlValue::Node(m)) = app.fields.get("material") {
                    let diff = nums_from_val(m.fields.get("diffuseColor"));
                    if diff.len() >= 3 {
                        let lin = srgb_rgb_to_linear([diff[0], diff[1], diff[2]]);
                        mat.base_color_linear[0] = lin[0];
                        mat.base_color_linear[1] = lin[1];
                        mat.base_color_linear[2] = lin[2];
                    }
                    let spec = nums_from_val(m.fields.get("specularColor"));
                    if spec.len() >= 3 {
                        mat.specular_linear = srgb_rgb_to_linear([spec[0], spec[1], spec[2]]);
                    }
                    let em = nums_from_val(m.fields.get("emissiveColor"));
                    if em.len() >= 3 {
                        mat.emissive_linear = srgb_rgb_to_linear([em[0], em[1], em[2]]);
                    }
                    if let Some(WrlValue::Number(tr)) = m.fields.get("transparency") {
                        let a = (1.0 - *tr).clamp(0.0, 1.0);
                        mat.base_color_linear[3] = a;
                        mat.is_transparent = a < 0.995;
                    }
                }
            }
            let mat_idx = builder.add_material(mat);

            if let Some(WrlValue::Node(geom)) = node.fields.get("geometry") {
                let mut emit_indexed = |pts: &[[f32; 3]], tris: &[[usize; 3]], colors: Option<&[[f32; 3]]>| -> Result<(), String> {
                    let mut verts = Vec::with_capacity(tris.len() * 3);
                    let mut inds = Vec::with_capacity(tris.len() * 3);
                    for &[a, b, c] in tris {
                        if a >= pts.len() || b >= pts.len() || c >= pts.len() {
                            continue;
                        }
                        let p0 = mat4_transform_point(&world, pts[a]);
                        let p1 = mat4_transform_point(&world, pts[b]);
                        let p2 = mat4_transform_point(&world, pts[c]);
                        let n = triangle_normal(p0, p1, p2);
                        let base = verts.len() as u32;
                        for &(vi, wp) in &[(a, p0), (b, p1), (c, p2)] {
                            let col = colors
                                .and_then(|cs| cs.get(vi).copied())
                                .map(|rgb| {
                                    let lin = srgb_rgb_to_linear(rgb);
                                    [lin[0], lin[1], lin[2], 1.0]
                                })
                                .unwrap_or([1.0, 1.0, 1.0, 1.0]);
                            verts.push(Vertex {
                                position: wp,
                                normal: mat4_transform_normal(&MAT4_IDENTITY, n),
                                uv: [0.0, 0.0],
                                linear_color: col,
                            });
                        }
                        inds.extend_from_slice(&[base, base + 1, base + 2]);
                    }
                    builder.push_triangles_world(node_id, mat_idx, &verts, &inds)
                };

                match geom.kind.as_str() {
                    "IndexedFaceSet" => {
                        let coord_nums = match geom.fields.get("coord") {
                            Some(WrlValue::Node(c)) => nums_from_val(c.fields.get("point")),
                            _ => Vec::new(),
                        };
                        let pts: Vec<[f32; 3]> = coord_nums
                            .chunks_exact(3)
                            .map(|c| [c[0], c[1], c[2]])
                            .collect();
                        let col_nums = match geom.fields.get("color") {
                            Some(WrlValue::Node(c)) => nums_from_val(c.fields.get("color")),
                            _ => Vec::new(),
                        };
                        let vcols: Vec<[f32; 3]> = col_nums
                            .chunks_exact(3)
                            .map(|c| [c[0], c[1], c[2]])
                            .collect();
                        let cidx = nums_from_val(geom.fields.get("coordIndex"));
                        let mut tris = Vec::new();
                        let mut face = Vec::new();
                        for val in cidx {
                            let iv = val as i64;
                            if iv < 0 {
                                if face.len() >= 3 {
                                    let poly: Vec<[f32; 3]> = face
                                        .iter()
                                        .filter_map(|&idx| pts.get(idx).copied())
                                        .collect();
                                    if poly.len() == face.len() {
                                        for [a, b, c] in triangulate_polygon(&poly) {
                                            tris.push([face[a], face[b], face[c]]);
                                        }
                                    }
                                }
                                face.clear();
                            } else {
                                face.push(iv as usize);
                            }
                        }
                        if face.len() >= 3 {
                            let poly: Vec<[f32; 3]> = face
                                .iter()
                                .filter_map(|&idx| pts.get(idx).copied())
                                .collect();
                            if poly.len() == face.len() {
                                for [a, b, c] in triangulate_polygon(&poly) {
                                    tris.push([face[a], face[b], face[c]]);
                                }
                            }
                        }
                        emit_indexed(&pts, &tris, (!vcols.is_empty()).then_some(vcols.as_slice()))?;
                    }
                    "Box" => {
                        let s = nums_from_val(geom.fields.get("size"));
                        let size = if s.len() >= 3 { [s[0], s[1], s[2]] } else { [2.0, 2.0, 2.0] };
                        let (pts, tris) = make_box(size);
                        emit_indexed(&pts, &tris, None)?;
                    }
                    "Sphere" => {
                        let r = nums_from_val(geom.fields.get("radius")).first().copied().unwrap_or(1.0);
                        let (pts, tris) = make_sphere(r);
                        emit_indexed(&pts, &tris, None)?;
                    }
                    "Cylinder" => {
                        let r = nums_from_val(geom.fields.get("radius")).first().copied().unwrap_or(1.0);
                        let h = nums_from_val(geom.fields.get("height")).first().copied().unwrap_or(2.0);
                        let (pts, tris) = make_cylinder(r, h);
                        emit_indexed(&pts, &tris, None)?;
                    }
                    "Cone" => {
                        let r = nums_from_val(geom.fields.get("bottomRadius")).first().copied().unwrap_or(1.0);
                        let h = nums_from_val(geom.fields.get("height")).first().copied().unwrap_or(2.0);
                        let (pts, tris) = make_cone(r, h);
                        emit_indexed(&pts, &tris, None)?;
                    }
                    _ => {}
                }
            }
        }

        if let Some(WrlValue::List(children)) = node.fields.get("children") {
            for ch in children {
                if let WrlValue::Node(child_node) = ch {
                    visit(child_node, Some(node_id), world, builder, cancel, depth + 1)?;
                }
            }
        }
        Ok(())
    }

    for root in &roots {
        visit(root, None, MAT4_IDENTITY, &mut builder, cancel, 0)?;
    }

    builder.finish(start.elapsed().as_secs_f64() * 1000.0)
}
