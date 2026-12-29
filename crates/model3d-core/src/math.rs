//! 3D math, color-space conversion, polygon triangulation, and bounding helpers.

pub const MAT4_IDENTITY: [f32; 16] = [
    1.0, 0.0, 0.0, 0.0,
    0.0, 1.0, 0.0, 0.0,
    0.0, 0.0, 1.0, 0.0,
    0.0, 0.0, 0.0, 1.0,
];

/// Rotates right-handed Z-up coordinates into canonical right-handed Y-up:
/// `(x, y, z)_Zup -> (x, z, -y)_Yup` (rotation of -90 deg around +X).
pub const MAT4_Z_UP_TO_Y_UP: [f32; 16] = [
    1.0, 0.0,  0.0, 0.0,
    0.0, 0.0, -1.0, 0.0,
    0.0, 1.0,  0.0, 0.0,
    0.0, 0.0,  0.0, 1.0,
];

/// Rotates right-handed X-up coordinates into canonical right-handed Y-up:
/// `(x, y, z)_Xup -> (-y, x, z)_Yup` (rotation of +90 deg around +Z).
pub const MAT4_X_UP_TO_Y_UP: [f32; 16] = [
     0.0, 1.0, 0.0, 0.0,
    -1.0, 0.0, 0.0, 0.0,
     0.0, 0.0, 1.0, 0.0,
     0.0, 0.0, 0.0, 1.0,
];

#[inline]
pub fn srgb_to_linear(c: f32) -> f32 {
    let c = c.clamp(0.0, 1.0);
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

#[inline]
pub fn linear_to_srgb(c: f32) -> f32 {
    let c = c.clamp(0.0, 1.0);
    if c <= 0.0031308 {
        c * 12.92
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    }
}

#[inline]
pub fn srgb_rgb_to_linear(rgb: [f32; 3]) -> [f32; 3] {
    [
        srgb_to_linear(rgb[0]),
        srgb_to_linear(rgb[1]),
        srgb_to_linear(rgb[2]),
    ]
}

#[inline]
pub fn srgb_u8_to_linear(rgb: [u8; 3]) -> [f32; 3] {
    [
        srgb_to_linear(rgb[0] as f32 / 255.0),
        srgb_to_linear(rgb[1] as f32 / 255.0),
        srgb_to_linear(rgb[2] as f32 / 255.0),
    ]
}

#[inline]
pub fn vec3_add(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub fn vec3_sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub fn vec3_scale(a: [f32; 3], s: f32) -> [f32; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
pub fn vec3_dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub fn vec3_cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
pub fn vec3_len_sq(a: [f32; 3]) -> f32 {
    vec3_dot(a, a)
}

#[inline]
pub fn vec3_len(a: [f32; 3]) -> f32 {
    vec3_len_sq(a).sqrt()
}

#[inline]
pub fn vec3_normalize(a: [f32; 3]) -> [f32; 3] {
    let len = vec3_len(a);
    if len > 1e-12 && len.is_finite() {
        [a[0] / len, a[1] / len, a[2] / len]
    } else {
        [0.0, 1.0, 0.0]
    }
}

#[inline]
pub fn triangle_normal(a: [f32; 3], b: [f32; 3], c: [f32; 3]) -> [f32; 3] {
    let ab = vec3_sub(b, a);
    let ac = vec3_sub(c, a);
    vec3_normalize(vec3_cross(ab, ac))
}

/// Column-major 4x4 matrix multiplication: `a * b`.
pub fn mat4_mul(a: &[f32; 16], b: &[f32; 16]) -> [f32; 16] {
    let mut out = [0.0f32; 16];
    for col in 0..4 {
        for row in 0..4 {
            out[col * 4 + row] = a[row] * b[col * 4]
                + a[4 + row] * b[col * 4 + 1]
                + a[8 + row] * b[col * 4 + 2]
                + a[12 + row] * b[col * 4 + 3];
        }
    }
    out
}

pub fn mat4_from_translation(t: [f32; 3]) -> [f32; 16] {
    let mut m = MAT4_IDENTITY;
    m[12] = t[0];
    m[13] = t[1];
    m[14] = t[2];
    m
}

pub fn mat4_from_scale(s: [f32; 3]) -> [f32; 16] {
    [
        s[0], 0.0,  0.0,  0.0,
        0.0,  s[1], 0.0,  0.0,
        0.0,  0.0,  s[2], 0.0,
        0.0,  0.0,  0.0,  1.0,
    ]
}

/// Quaternion `[x, y, z, w]` to column-major 4x4 rotation matrix.
pub fn mat4_from_quat(q: [f32; 4]) -> [f32; 16] {
    let len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if len < 1e-12 || !len.is_finite() {
        return MAT4_IDENTITY;
    }
    let (x, y, z, w) = (q[0] / len, q[1] / len, q[2] / len, q[3] / len);
    let xx = x * x;
    let yy = y * y;
    let zz = z * z;
    let xy = x * y;
    let xz = x * z;
    let yz = y * z;
    let wx = w * x;
    let wy = w * y;
    let wz = w * z;
    [
        1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz),       2.0 * (xz - wy),       0.0,
        2.0 * (xy - wz),       1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx),       0.0,
        2.0 * (xz + wy),       2.0 * (yz - wx),       1.0 - 2.0 * (xx + yy), 0.0,
        0.0,                   0.0,                   0.0,                   1.0,
    ]
}

pub fn mat4_from_axis_angle(axis: [f32; 3], angle_rad: f32) -> [f32; 16] {
    let a = vec3_normalize(axis);
    let half = angle_rad * 0.5;
    let (s, c) = half.sin_cos();
    mat4_from_quat([a[0] * s, a[1] * s, a[2] * s, c])
}

#[inline]
pub fn quat_normalize(q: [f32; 4]) -> [f32; 4] {
    let len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if len > 1e-12 && len.is_finite() {
        [q[0] / len, q[1] / len, q[2] / len, q[3] / len]
    } else {
        [0.0, 0.0, 0.0, 1.0]
    }
}

/// Shortest-arc spherical linear interpolation between unit quaternions `[x, y, z, w]`.
pub fn quat_slerp(a: [f32; 4], b: [f32; 4], t: f32) -> [f32; 4] {
    let qa = quat_normalize(a);
    let mut qb = quat_normalize(b);
    let mut dot = qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3];
    if dot < 0.0 {
        dot = -dot;
        qb = [-qb[0], -qb[1], -qb[2], -qb[3]];
    }
    if dot > 0.9995 {
        return quat_normalize([
            qa[0] + (qb[0] - qa[0]) * t,
            qa[1] + (qb[1] - qa[1]) * t,
            qa[2] + (qb[2] - qa[2]) * t,
            qa[3] + (qb[3] - qa[3]) * t,
        ]);
    }
    let theta = dot.clamp(-1.0, 1.0).acos();
    let sin_theta = theta.sin();
    let w0 = ((1.0 - t) * theta).sin() / sin_theta;
    let w1 = (t * theta).sin() / sin_theta;
    quat_normalize([
        qa[0] * w0 + qb[0] * w1,
        qa[1] * w0 + qb[1] * w1,
        qa[2] * w0 + qb[2] * w1,
        qa[3] * w0 + qb[3] * w1,
    ])
}

/// Decomposes a column-major affine 4x4 matrix into `(translation, quaternion, scale)`.
pub fn mat4_decompose_trs(m: &[f32; 16]) -> ([f32; 3], [f32; 4], [f32; 3]) {
    let t = [m[12], m[13], m[14]];
    let mut sx = vec3_len([m[0], m[1], m[2]]);
    let sy = vec3_len([m[4], m[5], m[6]]);
    let sz = vec3_len([m[8], m[9], m[10]]);
    if mat4_determinant_3x3(m) < 0.0 {
        sx = -sx;
    }
    let inv_sx = if sx.abs() > 1e-12 { 1.0 / sx } else { 0.0 };
    let inv_sy = if sy.abs() > 1e-12 { 1.0 / sy } else { 0.0 };
    let inv_sz = if sz.abs() > 1e-12 { 1.0 / sz } else { 0.0 };
    let r00 = m[0] * inv_sx;
    let r10 = m[1] * inv_sx;
    let r20 = m[2] * inv_sx;
    let r01 = m[4] * inv_sy;
    let r11 = m[5] * inv_sy;
    let r21 = m[6] * inv_sy;
    let r02 = m[8] * inv_sz;
    let r12 = m[9] * inv_sz;
    let r22 = m[10] * inv_sz;
    let trace = r00 + r11 + r22;
    let q = if trace > 0.0 {
        let s = (trace + 1.0).sqrt() * 2.0;
        [(r21 - r12) / s, (r02 - r20) / s, (r10 - r01) / s, 0.25 * s]
    } else if r00 > r11 && r00 > r22 {
        let s = (1.0 + r00 - r11 - r22).max(1e-12).sqrt() * 2.0;
        [0.25 * s, (r01 + r10) / s, (r02 + r20) / s, (r21 - r12) / s]
    } else if r11 > r22 {
        let s = (1.0 + r11 - r00 - r22).max(1e-12).sqrt() * 2.0;
        [(r01 + r10) / s, 0.25 * s, (r12 + r21) / s, (r02 - r20) / s]
    } else {
        let s = (1.0 + r22 - r00 - r11).max(1e-12).sqrt() * 2.0;
        [(r02 + r20) / s, (r12 + r21) / s, 0.25 * s, (r10 - r01) / s]
    };
    (t, quat_normalize(q), [sx, sy, sz])
}

pub fn mat4_from_trs(t: [f32; 3], q: [f32; 4], s: [f32; 3]) -> [f32; 16] {
    let mut m = mat4_from_quat(q);
    m[0] *= s[0];
    m[1] *= s[0];
    m[2] *= s[0];
    m[4] *= s[1];
    m[5] *= s[1];
    m[6] *= s[1];
    m[8] *= s[2];
    m[9] *= s[2];
    m[10] *= s[2];
    m[12] = t[0];
    m[13] = t[1];
    m[14] = t[2];
    m
}

pub fn mat4_transform_point(m: &[f32; 16], p: [f32; 3]) -> [f32; 3] {
    let x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
    let y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
    let z = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14];
    let w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    if w.abs() > 1e-12 && (w - 1.0).abs() > 1e-6 {
        [x / w, y / w, z / w]
    } else {
        [x, y, z]
    }
}

/// Transforms a normal vector using the inverse transpose of the upper-left 3x3.
pub fn mat4_transform_normal(m: &[f32; 16], n: [f32; 3]) -> [f32; 3] {
    let c0 = [m[0], m[1], m[2]];
    let c1 = [m[4], m[5], m[6]];
    let c2 = [m[8], m[9], m[10]];
    let r0 = vec3_cross(c1, c2);
    let r1 = vec3_cross(c2, c0);
    let r2 = vec3_cross(c0, c1);
    let det = vec3_dot(c0, r0);
    if det.abs() < 1e-18 || !det.is_finite() {
        return vec3_normalize([
            m[0] * n[0] + m[4] * n[1] + m[8] * n[2],
            m[1] * n[0] + m[5] * n[1] + m[9] * n[2],
            m[2] * n[0] + m[6] * n[1] + m[10] * n[2],
        ]);
    }
    let inv_det = 1.0 / det;
    vec3_normalize([
        (r0[0] * n[0] + r1[0] * n[1] + r2[0] * n[2]) * inv_det,
        (r0[1] * n[0] + r1[1] * n[1] + r2[1] * n[2]) * inv_det,
        (r0[2] * n[0] + r1[2] * n[1] + r2[2] * n[2]) * inv_det,
    ])
}

pub fn mat4_determinant_3x3(m: &[f32; 16]) -> f32 {
    let c0 = [m[0], m[1], m[2]];
    let c1 = [m[4], m[5], m[6]];
    let c2 = [m[8], m[9], m[10]];
    vec3_dot(c0, vec3_cross(c1, c2))
}

pub fn mat4_look_at(eye: [f32; 3], target: [f32; 3], up: [f32; 3]) -> [f32; 16] {
    let f = vec3_normalize(vec3_sub(target, eye));
    let mut s = vec3_cross(f, up);
    if vec3_len_sq(s) < 1e-10 {
        let fallback_up = if f[1].abs() < 0.9 {
            [0.0, 1.0, 0.0]
        } else {
            [0.0, 0.0, 1.0]
        };
        s = vec3_cross(f, fallback_up);
    }
    s = vec3_normalize(s);
    let u = vec3_cross(s, f);
    [
        s[0], u[0], -f[0], 0.0,
        s[1], u[1], -f[1], 0.0,
        s[2], u[2], -f[2], 0.0,
        -vec3_dot(s, eye), -vec3_dot(u, eye), vec3_dot(f, eye), 1.0,
    ]
}

/// Standard OpenGL right-handed perspective projection (NDC Z in [-1, 1]).
pub fn mat4_perspective(fov_y_rad: f32, aspect: f32, near: f32, far: f32) -> [f32; 16] {
    let aspect = aspect.max(1e-4);
    let near = near.max(1e-5);
    let far = far.max(near + 1e-3);
    let f = 1.0 / (fov_y_rad.clamp(0.05, 3.0) * 0.5).tan();
    let nf = 1.0 / (near - far);
    [
        f / aspect, 0.0, 0.0, 0.0,
        0.0,        f,   0.0, 0.0,
        0.0,        0.0, (far + near) * nf, -1.0,
        0.0,        0.0, 2.0 * far * near * nf, 0.0,
    ]
}

/// Standard OpenGL right-handed orthographic projection (NDC Z in [-1, 1]).
pub fn mat4_ortho(left: f32, right: f32, bottom: f32, top: f32, near: f32, far: f32) -> [f32; 16] {
    let rl = (right - left).abs().max(1e-6) * if right >= left { 1.0 } else { -1.0 };
    let tb = (top - bottom).abs().max(1e-6) * if top >= bottom { 1.0 } else { -1.0 };
    let fn_ = (far - near).abs().max(1e-6) * if far >= near { 1.0 } else { -1.0 };
    [
        2.0 / rl, 0.0, 0.0, 0.0,
        0.0, 2.0 / tb, 0.0, 0.0,
        0.0, 0.0, -2.0 / fn_, 0.0,
        -(right + left) / rl, -(top + bottom) / tb, -(far + near) / fn_, 1.0,
    ]
}

/// Ear-clipping triangulation of a 3D planar polygon. Returns index triples into `verts`.
pub fn triangulate_polygon(verts: &[[f32; 3]]) -> Vec<[usize; 3]> {
    let n = verts.len();
    if n < 3 {
        return Vec::new();
    }
    if n == 3 {
        return vec![[0, 1, 2]];
    }
    if n == 4 {
        return vec![[0, 1, 2], [0, 2, 3]];
    }
    // Newell normal to pick the best 2D projection plane.
    let mut normal = [0.0f32; 3];
    for i in 0..n {
        let a = verts[i];
        let b = verts[(i + 1) % n];
        normal[0] += (a[1] - b[1]) * (a[2] + b[2]);
        normal[1] += (a[2] - b[2]) * (a[0] + b[0]);
        normal[2] += (a[0] - b[0]) * (a[1] + b[1]);
    }
    let ax = normal[0].abs();
    let ay = normal[1].abs();
    let az = normal[2].abs();
    let (u_axis, v_axis, flip) = if az >= ax && az >= ay {
        (0, 1, normal[2] < 0.0)
    } else if ay >= ax {
        (2, 0, normal[1] < 0.0)
    } else {
        (1, 2, normal[0] < 0.0)
    };
    let proj = |idx: usize| -> [f32; 2] {
        let p = verts[idx];
        if flip {
            [p[v_axis], p[u_axis]]
        } else {
            [p[u_axis], p[v_axis]]
        }
    };
    let cross2 = |a: [f32; 2], b: [f32; 2], c: [f32; 2]| -> f32 {
        (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    };
    let point_in_tri = |p: [f32; 2], a: [f32; 2], b: [f32; 2], c: [f32; 2]| -> bool {
        let c1 = cross2(a, b, p);
        let c2 = cross2(b, c, p);
        let c3 = cross2(c, a, p);
        c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6
    };

    let mut indices: Vec<usize> = (0..n).collect();
    let mut out = Vec::with_capacity(n - 2);
    let mut guard = n * n;
    while indices.len() > 3 && guard > 0 {
        guard -= 1;
        let len = indices.len();
        let mut clipped = false;
        for i in 0..len {
            let prev = indices[(i + len - 1) % len];
            let curr = indices[i];
            let next = indices[(i + 1) % len];
            let a = proj(prev);
            let b = proj(curr);
            let c = proj(next);
            if cross2(a, b, c) <= 1e-7 {
                continue;
            }
            let mut has_inside = false;
            for &other in &indices {
                if other == prev || other == curr || other == next {
                    continue;
                }
                if point_in_tri(proj(other), a, b, c) {
                    has_inside = true;
                    break;
                }
            }
            if !has_inside {
                out.push([prev, curr, next]);
                indices.remove(i);
                clipped = true;
                break;
            }
        }
        if !clipped {
            // Fallback fan for self-intersecting / nearly-collinear polygons.
            for i in 1..(indices.len() - 1) {
                out.push([indices[0], indices[i], indices[i + 1]]);
            }
            return out;
        }
    }
    if indices.len() == 3 {
        out.push([indices[0], indices[1], indices[2]]);
    }
    out
}

#[derive(Clone, Copy, Debug)]
pub struct BoundingBox {
    pub min: [f32; 3],
    pub max: [f32; 3],
}

impl Default for BoundingBox {
    fn default() -> Self {
        Self::empty()
    }
}

impl BoundingBox {
    pub fn empty() -> Self {
        Self {
            min: [f32::INFINITY; 3],
            max: [f32::NEG_INFINITY; 3],
        }
    }

    pub fn is_valid(&self) -> bool {
        self.min[0].is_finite()
            && self.min[1].is_finite()
            && self.min[2].is_finite()
            && self.max[0].is_finite()
            && self.max[1].is_finite()
            && self.max[2].is_finite()
            && self.min[0] <= self.max[0]
            && self.min[1] <= self.max[1]
            && self.min[2] <= self.max[2]
    }

    pub fn include_point(&mut self, p: [f32; 3]) {
        if !p[0].is_finite() || !p[1].is_finite() || !p[2].is_finite() {
            return;
        }
        for k in 0..3 {
            if p[k] < self.min[k] {
                self.min[k] = p[k];
            }
            if p[k] > self.max[k] {
                self.max[k] = p[k];
            }
        }
    }

    pub fn include_box(&mut self, other: &BoundingBox) {
        if other.is_valid() {
            self.include_point(other.min);
            self.include_point(other.max);
        }
    }

    pub fn center(&self) -> [f32; 3] {
        [
            0.5 * (self.min[0] + self.max[0]),
            0.5 * (self.min[1] + self.max[1]),
            0.5 * (self.min[2] + self.max[2]),
        ]
    }

    pub fn extents(&self) -> [f32; 3] {
        [
            (self.max[0] - self.min[0]).max(0.0),
            (self.max[1] - self.min[1]).max(0.0),
            (self.max[2] - self.min[2]).max(0.0),
        ]
    }

    pub fn radius(&self) -> f32 {
        let e = self.extents();
        0.5 * (e[0] * e[0] + e[1] * e[1] + e[2] * e[2]).sqrt()
    }
}
