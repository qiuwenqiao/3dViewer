//! Unified 3D scene intermediate representation, GPU buffer preparation, camera, and transparent sorting.

use crate::math::{
    BoundingBox, MAT4_IDENTITY, mat4_from_trs, mat4_look_at, mat4_mul, mat4_ortho,
    mat4_perspective, mat4_transform_point, quat_normalize, quat_slerp, srgb_rgb_to_linear,
    vec3_add, vec3_dot, vec3_normalize, vec3_scale, vec3_sub,
};
use serde::Serialize;

/// 48-byte interleaved GPU vertex in canonical Y-up right-handed coordinates.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct Vertex {
    pub position: [f32; 3],
    pub normal: [f32; 3],
    pub uv: [f32; 2],
    pub linear_color: [f32; 4],
}

const _: () = assert!(std::mem::size_of::<Vertex>() == 48);

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShadingModel {
    Phong = 0,
    Physical = 1,
    Unlit = 2,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct MaterialDesc {
    pub base_color_linear: [f32; 4],
    pub emissive_linear: [f32; 3],
    pub specular_linear: [f32; 3],
    pub metallic: f32,
    pub roughness: f32,
    pub shininess: f32,
    pub alpha_cutoff: f32,
    pub base_color_tex_index: i32,
    pub normal_tex_index: i32,
    pub shading_model: u32,
    pub is_transparent: bool,
    pub double_sided: bool,
    pub reserved: [u8; 2],
}

const _: () = assert!(std::mem::size_of::<MaterialDesc>() == 72);

impl Default for MaterialDesc {
    fn default() -> Self {
        Self::default_cad()
    }
}

impl MaterialDesc {
    /// Default neutral CAD material matching Online3DViewer's light gray Phong appearance.
    pub fn default_cad() -> Self {
        let lin = srgb_rgb_to_linear([0.80, 0.80, 0.80]);
        Self {
            base_color_linear: [lin[0], lin[1], lin[2], 1.0],
            emissive_linear: [0.0, 0.0, 0.0],
            specular_linear: [0.22, 0.22, 0.22],
            metallic: 0.0,
            roughness: 0.55,
            shininess: 32.0,
            alpha_cutoff: 0.0,
            base_color_tex_index: -1,
            normal_tex_index: -1,
            shading_model: ShadingModel::Phong as u32,
            is_transparent: false,
            double_sided: true,
            reserved: [0, 0],
        }
    }

    pub fn phong_srgb(rgb: [f32; 3], alpha: f32) -> Self {
        let lin = srgb_rgb_to_linear(rgb);
        let a = alpha.clamp(0.0, 1.0);
        Self {
            base_color_linear: [lin[0], lin[1], lin[2], a],
            is_transparent: a < 0.995,
            ..Self::default_cad()
        }
    }

    pub fn physical_linear(rgba: [f32; 4], metallic: f32, roughness: f32) -> Self {
        let a = rgba[3].clamp(0.0, 1.0);
        Self {
            base_color_linear: [
                rgba[0].max(0.0),
                rgba[1].max(0.0),
                rgba[2].max(0.0),
                a,
            ],
            emissive_linear: [0.0, 0.0, 0.0],
            specular_linear: [0.04, 0.04, 0.04],
            metallic: metallic.clamp(0.0, 1.0),
            roughness: roughness.clamp(0.04, 1.0),
            shininess: 32.0,
            alpha_cutoff: 0.0,
            base_color_tex_index: -1,
            normal_tex_index: -1,
            shading_model: ShadingModel::Physical as u32,
            is_transparent: a < 0.995,
            double_sided: true,
            reserved: [0, 0],
        }
    }
}

#[derive(Clone, Debug)]
pub struct TextureData {
    pub width: u32,
    pub height: u32,
    pub wrap_s: u16,
    pub wrap_t: u16,
    pub is_srgb: bool,
    pub rgba8_pixels: Vec<u8>,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct DrawBatch {
    pub node_id: u32,
    pub material_index: u32,
    pub first_index: u32,
    pub index_count: u32,
    pub world_transform: [f32; 16],
    pub sphere_center: [f32; 3],
    pub sphere_radius: f32,
    pub is_transparent: bool,
    pub visible: bool,
    pub reserved: [u8; 2],
}

const _: () = assert!(std::mem::size_of::<DrawBatch>() == 100);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub id: u32,
    pub parent_id: Option<u32>,
    pub name: String,
    pub visible: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneMetrics {
    pub format: String,
    pub unit: String,
    pub vertex_count: usize,
    pub triangle_count: usize,
    pub material_count: usize,
    pub texture_count: usize,
    pub opaque_batch_count: usize,
    pub transparent_batch_count: usize,
    pub node_count: usize,
    pub bbox_min: [f32; 3],
    pub bbox_max: [f32; 3],
    pub parse_time_ms: f64,
    pub warnings: Vec<String>,
}

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StandardView {
    Iso = 0,
    Front = 1,
    Right = 2,
    Top = 3,
    Back = 4,
    Left = 5,
    Bottom = 6,
}

impl StandardView {
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Front,
            2 => Self::Right,
            3 => Self::Top,
            4 => Self::Back,
            5 => Self::Left,
            6 => Self::Bottom,
            _ => Self::Iso,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct Camera {
    pub eye: [f32; 3],
    pub target: [f32; 3],
    pub up: [f32; 3],
    pub ortho_unit: f32,
    pub fov_y_radians: f32,
    pub near_plane: f32,
    pub far_plane: f32,
    pub orthographic: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnimInterpolation {
    Linear,
    Step,
    CubicSpline,
}

#[derive(Clone, Debug)]
pub enum AnimValues {
    Translation(Vec<[f32; 3]>),
    Rotation(Vec<[f32; 4]>),
    Scale(Vec<[f32; 3]>),
}

#[derive(Clone, Debug)]
pub struct AnimChannel {
    pub target_node_idx: usize,
    pub interpolation: AnimInterpolation,
    pub times: Vec<f32>,
    pub values: AnimValues,
}

#[derive(Clone, Debug)]
pub struct AnimationClip {
    pub name: String,
    pub duration: f32,
    pub channels: Vec<AnimChannel>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimationClipInfo {
    pub index: usize,
    pub name: String,
    pub duration: f32,
    pub channel_count: usize,
}

#[derive(Clone, Debug)]
pub struct AnimNode {
    pub node_id: u32,
    pub parent_idx: Option<usize>,
    pub rest_translation: [f32; 3],
    pub rest_rotation: [f32; 4],
    pub rest_scale: [f32; 3],
    pub rest_matrix: Option<[f32; 16]>,
}

#[derive(Clone, Debug)]
pub struct SceneAnimation {
    pub root_transform: [f32; 16],
    /// Topological order: `parent_idx < index` for every node.
    pub nodes: Vec<AnimNode>,
    pub clips: Vec<AnimationClip>,
    pub opaque_batch_node_idx: Vec<Option<usize>>,
    pub transparent_batch_node_idx: Vec<Option<usize>>,
    pub transparent_batch_local_center: Vec<[f32; 3]>,
}

fn sample_keyframe_span(times: &[f32], t: f32) -> (usize, usize, f32, f32) {
    let n = times.len();
    if n <= 1 || t <= times[0] {
        return (0, 0, 0.0, 0.0);
    }
    if t >= times[n - 1] {
        return (n - 1, n - 1, 0.0, 0.0);
    }
    let next = times.partition_point(|&kt| kt <= t).clamp(1, n - 1);
    let prev = next - 1;
    let dt = times[next] - times[prev];
    let s = if dt > 1e-9 { ((t - times[prev]) / dt).clamp(0.0, 1.0) } else { 0.0 };
    (prev, next, s, dt)
}

fn eval_vec3_channel(times: &[f32], vals: &[[f32; 3]], interp: AnimInterpolation, t: f32) -> Option<[f32; 3]> {
    if times.is_empty() {
        return None;
    }
    let (i0, i1, s, dt) = sample_keyframe_span(times, t);
    match interp {
        AnimInterpolation::CubicSpline => {
            if vals.len() < (i1 + 1) * 3 {
                return vals.get(i0 * 3 + 1).copied();
            }
            if i0 == i1 {
                return Some(vals[i0 * 3 + 1]);
            }
            let v0 = vals[i0 * 3 + 1];
            let b0 = vals[i0 * 3 + 2];
            let a1 = vals[i1 * 3];
            let v1 = vals[i1 * 3 + 1];
            let s2 = s * s;
            let s3 = s2 * s;
            let h00 = 2.0 * s3 - 3.0 * s2 + 1.0;
            let h10 = (s3 - 2.0 * s2 + s) * dt;
            let h01 = -2.0 * s3 + 3.0 * s2;
            let h11 = (s3 - s2) * dt;
            Some([
                h00 * v0[0] + h10 * b0[0] + h01 * v1[0] + h11 * a1[0],
                h00 * v0[1] + h10 * b0[1] + h01 * v1[1] + h11 * a1[1],
                h00 * v0[2] + h10 * b0[2] + h01 * v1[2] + h11 * a1[2],
            ])
        }
        AnimInterpolation::Step => vals.get(i0).copied(),
        AnimInterpolation::Linear => {
            let v0 = *vals.get(i0)?;
            if i0 == i1 {
                return Some(v0);
            }
            let v1 = *vals.get(i1)?;
            Some([
                v0[0] + (v1[0] - v0[0]) * s,
                v0[1] + (v1[1] - v0[1]) * s,
                v0[2] + (v1[2] - v0[2]) * s,
            ])
        }
    }
}

fn eval_quat_channel(times: &[f32], vals: &[[f32; 4]], interp: AnimInterpolation, t: f32) -> Option<[f32; 4]> {
    if times.is_empty() {
        return None;
    }
    let (i0, i1, s, dt) = sample_keyframe_span(times, t);
    match interp {
        AnimInterpolation::CubicSpline => {
            if vals.len() < (i1 + 1) * 3 {
                return vals.get(i0 * 3 + 1).copied().map(quat_normalize);
            }
            if i0 == i1 {
                return Some(quat_normalize(vals[i0 * 3 + 1]));
            }
            let v0 = vals[i0 * 3 + 1];
            let b0 = vals[i0 * 3 + 2];
            let a1 = vals[i1 * 3];
            let v1 = vals[i1 * 3 + 1];
            let s2 = s * s;
            let s3 = s2 * s;
            let h00 = 2.0 * s3 - 3.0 * s2 + 1.0;
            let h10 = (s3 - 2.0 * s2 + s) * dt;
            let h01 = -2.0 * s3 + 3.0 * s2;
            let h11 = (s3 - s2) * dt;
            Some(quat_normalize([
                h00 * v0[0] + h10 * b0[0] + h01 * v1[0] + h11 * a1[0],
                h00 * v0[1] + h10 * b0[1] + h01 * v1[1] + h11 * a1[1],
                h00 * v0[2] + h10 * b0[2] + h01 * v1[2] + h11 * a1[2],
                h00 * v0[3] + h10 * b0[3] + h01 * v1[3] + h11 * a1[3],
            ]))
        }
        AnimInterpolation::Step => vals.get(i0).copied().map(quat_normalize),
        AnimInterpolation::Linear => {
            let q0 = *vals.get(i0)?;
            if i0 == i1 {
                return Some(quat_normalize(q0));
            }
            let q1 = *vals.get(i1)?;
            Some(quat_slerp(q0, q1, s))
        }
    }
}

/// Complete prepared 3D document ready for zero-copy GPU upload.
pub struct ModelDocument {
    pub vertices: Vec<Vertex>,
    pub indices: Vec<u32>,
    pub materials: Vec<MaterialDesc>,
    pub textures: Vec<TextureData>,
    pub opaque_batches: Vec<DrawBatch>,
    pub transparent_batches: Vec<DrawBatch>,
    pub nodes: Vec<NodeInfo>,
    pub bbox_min: [f32; 3],
    pub bbox_max: [f32; 3],
    pub metrics: SceneMetrics,
    /// Optional keyframe node animation hierarchy (retained after CPU geometry buffers are released).
    pub animation: Option<SceneAnimation>,
    /// Per-batch world AABB kept even after CPU vertex/index buffers are released so
    /// visibility toggling and camera fitting remain exact.
    opaque_aabbs: Vec<BoundingBox>,
    transparent_aabbs: Vec<BoundingBox>,
}

impl ModelDocument {
    pub fn release_cpu_buffers(&mut self) {
        self.vertices = Vec::new();
        self.indices = Vec::new();
        self.textures = Vec::new();
    }

    pub fn animation_clips_info(&self) -> Vec<AnimationClipInfo> {
        let Some(anim) = &self.animation else {
            return Vec::new();
        };
        anim.clips
            .iter()
            .enumerate()
            .map(|(index, clip)| AnimationClipInfo {
                index,
                name: clip.name.clone(),
                duration: clip.duration,
                channel_count: clip.channels.len(),
            })
            .collect()
    }

    /// Evaluates keyframe animation clip `clip_index` at `time_seconds` (looped modulo clip duration)
    /// and updates all GPU batch `world_transform` matrices in-place.
    pub fn set_animation_time(&mut self, clip_index: usize, time_seconds: f32) -> bool {
        let Some(anim) = &self.animation else {
            return false;
        };
        let Some(clip) = anim.clips.get(clip_index) else {
            return false;
        };
        let node_count = anim.nodes.len();
        if node_count == 0 {
            return false;
        }
        let t = if clip.duration > 1e-6 && time_seconds.is_finite() {
            time_seconds.rem_euclid(clip.duration)
        } else {
            0.0
        };

        let mut trans: Vec<[f32; 3]> = anim.nodes.iter().map(|n| n.rest_translation).collect();
        let mut rot: Vec<[f32; 4]> = anim.nodes.iter().map(|n| n.rest_rotation).collect();
        let mut scale: Vec<[f32; 3]> = anim.nodes.iter().map(|n| n.rest_scale).collect();
        let mut overridden = vec![false; node_count];

        for ch in &clip.channels {
            let idx = ch.target_node_idx;
            if idx >= node_count {
                continue;
            }
            match &ch.values {
                AnimValues::Translation(vals) => {
                    if let Some(v) = eval_vec3_channel(&ch.times, vals, ch.interpolation, t) {
                        trans[idx] = v;
                        overridden[idx] = true;
                    }
                }
                AnimValues::Rotation(vals) => {
                    if let Some(q) = eval_quat_channel(&ch.times, vals, ch.interpolation, t) {
                        rot[idx] = q;
                        overridden[idx] = true;
                    }
                }
                AnimValues::Scale(vals) => {
                    if let Some(v) = eval_vec3_channel(&ch.times, vals, ch.interpolation, t) {
                        scale[idx] = v;
                        overridden[idx] = true;
                    }
                }
            }
        }

        let mut world_mats = vec![MAT4_IDENTITY; node_count];
        for i in 0..node_count {
            let node = &anim.nodes[i];
            let local = if !overridden[i] {
                node.rest_matrix
                    .unwrap_or_else(|| mat4_from_trs(trans[i], rot[i], scale[i]))
            } else {
                mat4_from_trs(trans[i], rot[i], scale[i])
            };
            world_mats[i] = match node.parent_idx {
                Some(p) if p < i => mat4_mul(&world_mats[p], &local),
                _ => mat4_mul(&anim.root_transform, &local),
            };
        }

        for (batch, maybe_idx) in self
            .opaque_batches
            .iter_mut()
            .zip(anim.opaque_batch_node_idx.iter())
        {
            if let Some(ni) = *maybe_idx {
                if let Some(&wm) = world_mats.get(ni) {
                    batch.world_transform = wm;
                }
            }
        }
        for ((batch, maybe_idx), local_center) in self
            .transparent_batches
            .iter_mut()
            .zip(anim.transparent_batch_node_idx.iter())
            .zip(anim.transparent_batch_local_center.iter())
        {
            if let Some(ni) = *maybe_idx {
                if let Some(&wm) = world_mats.get(ni) {
                    batch.world_transform = wm;
                    batch.sphere_center = mat4_transform_point(&wm, *local_center);
                }
            }
        }
        true
    }

    pub fn set_node_visible(&mut self, node_id: u32, visible: bool) -> bool {
        if !self.nodes.iter().any(|n| n.id == node_id) {
            return false;
        }
        // Collect target node and all descendants.
        let mut affected = vec![node_id];
        let mut changed = true;
        while changed {
            changed = false;
            for node in &self.nodes {
                if let Some(parent) = node.parent_id {
                    if affected.contains(&parent) && !affected.contains(&node.id) {
                        affected.push(node.id);
                        changed = true;
                    }
                }
            }
        }
        for node in &mut self.nodes {
            if affected.contains(&node.id) {
                node.visible = visible;
            }
        }
        for batch in &mut self.opaque_batches {
            if affected.contains(&batch.node_id) {
                batch.visible = visible;
            }
        }
        for batch in &mut self.transparent_batches {
            if affected.contains(&batch.node_id) {
                batch.visible = visible;
            }
        }
        true
    }

    pub fn visible_bbox(&self) -> BoundingBox {
        let mut bb = BoundingBox::empty();
        for (batch, aabb) in self.opaque_batches.iter().zip(&self.opaque_aabbs) {
            if batch.visible {
                bb.include_box(aabb);
            }
        }
        for (batch, aabb) in self.transparent_batches.iter().zip(&self.transparent_aabbs) {
            if batch.visible {
                bb.include_box(aabb);
            }
        }
        if !bb.is_valid() {
            bb.min = self.bbox_min;
            bb.max = self.bbox_max;
        }
        bb
    }

    pub fn fit_camera(
        &self,
        preset: StandardView,
        viewport_width: u32,
        viewport_height: u32,
        orthographic: bool,
    ) -> Camera {
        let bb = self.visible_bbox();
        let center = if bb.is_valid() {
            bb.center()
        } else {
            [0.0, 0.0, 0.0]
        };
        let radius = if bb.is_valid() {
            bb.radius().max(1e-3)
        } else {
            1.0
        };

        // Canonical Y-up standard view directions (unit vector from target toward eye).
        let (dir, up) = match preset {
            StandardView::Iso => (vec3_normalize([1.0, 0.85, 1.0]), [0.0, 1.0, 0.0]),
            StandardView::Front => ([0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
            StandardView::Back => ([0.0, 0.0, -1.0], [0.0, 1.0, 0.0]),
            StandardView::Right => ([1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
            StandardView::Left => ([-1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
            StandardView::Top => ([0.0, 1.0, 0.0], [0.0, 0.0, -1.0]),
            StandardView::Bottom => ([0.0, -1.0, 0.0], [0.0, 0.0, 1.0]),
        };

        let fov_y = 45.0_f32.to_radians();
        let w = (viewport_width.max(1)) as f32;
        let h = (viewport_height.max(1)) as f32;
        let aspect = w / h;

        // Compute tight projected half-extents of the AABB in view space for crisp framing.
        let view_dir = vec3_scale(dir, -1.0);
        let right_axis = vec3_normalize(crate::math::vec3_cross(view_dir, up));
        let true_up = vec3_normalize(crate::math::vec3_cross(right_axis, view_dir));
        let ext = if bb.is_valid() {
            let e = bb.extents();
            [e[0] * 0.5, e[1] * 0.5, e[2] * 0.5]
        } else {
            [1.0, 1.0, 1.0]
        };
        let half_w = ext[0] * right_axis[0].abs()
            + ext[1] * right_axis[1].abs()
            + ext[2] * right_axis[2].abs();
        let half_h =
            ext[0] * true_up[0].abs() + ext[1] * true_up[1].abs() + ext[2] * true_up[2].abs();
        let half_w = half_w.max(radius * 0.25);
        let half_h = half_h.max(radius * 0.25);

        let margin = 1.18;
        let ortho_unit = ((2.0 * half_w * margin) / w)
            .max((2.0 * half_h * margin) / h)
            .max(1e-6);

        let tan_half_y = (fov_y * 0.5).tan();
        let tan_half_x = tan_half_y * aspect;
        let dist_y = (half_h * margin) / tan_half_y;
        let dist_x = (half_w * margin) / tan_half_x;
        let distance = dist_y.max(dist_x).max(radius * 1.5) + radius * 0.5;

        let eye = vec3_add(center, vec3_scale(dir, distance));
        let near_plane = if orthographic {
            (distance - radius * 4.0).max(radius * 0.001)
        } else {
            (distance - radius * 2.5).max(distance * 0.005).max(1e-4)
        };
        let far_plane = (distance + radius * 6.0).max(near_plane + 1.0);

        Camera {
            eye,
            target: center,
            up: true_up,
            ortho_unit,
            fov_y_radians: fov_y,
            near_plane,
            far_plane,
            orthographic,
        }
    }

    pub fn camera_matrices(
        &self,
        camera: &Camera,
        viewport_width: u32,
        viewport_height: u32,
    ) -> ([f32; 16], [f32; 16]) {
        let w = (viewport_width.max(1)) as f32;
        let h = (viewport_height.max(1)) as f32;
        let view = mat4_look_at(camera.eye, camera.target, camera.up);

        // Compute dynamic safe near/far from the document bounding sphere so orbit/zoom never clips.
        let bb = self.visible_bbox();
        let center = if bb.is_valid() {
            bb.center()
        } else {
            camera.target
        };
        let radius = if bb.is_valid() {
            bb.radius().max(1e-3)
        } else {
            1.0
        };
        let dist = crate::math::vec3_len(vec3_sub(camera.eye, center)).max(1e-4);

        let proj = if camera.orthographic {
            let unit = camera.ortho_unit.max(1e-7);
            let half_w = 0.5 * w * unit;
            let half_h = 0.5 * h * unit;
            let near = (dist - radius * 4.0).min(camera.near_plane).max(-radius * 8.0);
            let far = (dist + radius * 4.0).max(camera.far_plane).max(near + radius * 2.0 + 1.0);
            mat4_ortho(-half_w, half_w, -half_h, half_h, near, far)
        } else {
            let near = (dist - radius * 2.2).max(dist * 0.002).max(1e-4);
            let far = (dist + radius * 4.5).max(near + 1.0);
            mat4_perspective(camera.fov_y_radians, w / h, near, far)
        };
        (view, proj)
    }

    /// Sorts visible transparent batch indices back-to-front along the camera view direction.
    pub fn sort_transparent(&self, camera: &Camera, out: &mut [u32]) -> usize {
        let forward = vec3_normalize(vec3_sub(camera.target, camera.eye));
        let mut entries: Vec<(u32, f32)> = self
            .transparent_batches
            .iter()
            .enumerate()
            .filter(|(_, b)| b.visible)
            .map(|(idx, b)| {
                let rel = vec3_sub(b.sphere_center, camera.eye);
                let depth = vec3_dot(rel, forward);
                (idx as u32, depth)
            })
            .collect();
        // Descending depth: farthest first (Back-to-Front).
        entries.sort_by(|a, b| b.1.total_cmp(&a.1));
        let count = entries.len().min(out.len());
        for i in 0..count {
            out[i] = entries[i].0;
        }
        count
    }
}

/// Helper for format parsers to assemble a clean, deduplicated, triangle-budgeted `ModelDocument`.
pub struct SceneBuilder {
    pub format: String,
    pub unit: String,
    pub max_triangles: u32,
    pub vertices: Vec<Vertex>,
    pub indices: Vec<u32>,
    pub materials: Vec<MaterialDesc>,
    pub textures: Vec<TextureData>,
    pub nodes: Vec<NodeInfo>,
    pub warnings: Vec<String>,
    opaque_batches: Vec<(DrawBatch, BoundingBox)>,
    transparent_batches: Vec<(DrawBatch, BoundingBox)>,
    next_node_id: u32,
    triangle_count: usize,
}

impl SceneBuilder {
    pub fn new(format: impl Into<String>, unit: impl Into<String>, max_triangles: u32) -> Self {
        let mut builder = Self {
            format: format.into(),
            unit: unit.into(),
            max_triangles: max_triangles.max(1),
            vertices: Vec::new(),
            indices: Vec::new(),
            materials: Vec::new(),
            textures: Vec::new(),
            nodes: Vec::new(),
            warnings: Vec::new(),
            opaque_batches: Vec::new(),
            transparent_batches: Vec::new(),
            next_node_id: 1,
            triangle_count: 0,
        };
        builder.materials.push(MaterialDesc::default_cad());
        builder
    }

    pub fn add_node(&mut self, parent_id: Option<u32>, name: impl Into<String>) -> u32 {
        let id = self.next_node_id;
        self.next_node_id += 1;
        let name = name.into();
        let display_name = if name.trim().is_empty() {
            format!("Part {id}")
        } else {
            name
        };
        self.nodes.push(NodeInfo {
            id,
            parent_id,
            name: display_name,
            visible: true,
        });
        id
    }

    pub fn add_material(&mut self, material: MaterialDesc) -> u32 {
        let idx = self.materials.len() as u32;
        self.materials.push(material);
        idx
    }

    pub fn add_texture(&mut self, texture: TextureData) -> i32 {
        let idx = self.textures.len() as i32;
        self.textures.push(texture);
        idx
    }

    pub fn warn(&mut self, msg: impl Into<String>) {
        if self.warnings.len() < 64 {
            self.warnings.push(msg.into());
        }
    }

    /// Appends a mesh batch belonging to `(node_id, material_index)` with an optional world transform.
    /// Positions/normals in `mesh_vertices` are kept in local space when `world_transform != IDENTITY`
    /// OR baked into world space — either way, `sphere_center` and `aabb` are computed in world space.
    pub fn push_mesh_batch(
        &mut self,
        node_id: u32,
        material_index: u32,
        world_transform: [f32; 16],
        mesh_vertices: &[Vertex],
        mesh_indices: &[u32],
    ) -> Result<(), String> {
        if mesh_vertices.is_empty() || mesh_indices.len() < 3 {
            return Ok(());
        }
        let tri_count = mesh_indices.len() / 3;
        if self.triangle_count + tri_count > self.max_triangles as usize {
            return Err(format!(
                "Model exceeds triangle budget ({} > {})",
                self.triangle_count + tri_count,
                self.max_triangles
            ));
        }

        let mat_idx = if (material_index as usize) < self.materials.len() {
            material_index
        } else {
            0
        };
        let material = self.materials[mat_idx as usize];
        let base_vertex = self.vertices.len() as u32;
        let first_index = self.indices.len() as u32;

        // Track world AABB & vertex-alpha transparency.
        let mut aabb = BoundingBox::empty();
        let mut has_vertex_alpha = false;
        let v_len = mesh_vertices.len() as u32;
        self.vertices.extend_from_slice(mesh_vertices);

        let mut pushed_indices = 0u32;
        for tri in mesh_indices.chunks_exact(3) {
            if tri[0] >= v_len || tri[1] >= v_len || tri[2] >= v_len {
                continue;
            }
            for &local_idx in tri {
                let v = &mesh_vertices[local_idx as usize];
                if v.linear_color[3] < 0.995 {
                    has_vertex_alpha = true;
                }
                let wp = mat4_transform_point(&world_transform, v.position);
                aabb.include_point(wp);
                self.indices.push(base_vertex + local_idx);
                pushed_indices += 1;
            }
        }
        if pushed_indices == 0 || !aabb.is_valid() {
            self.vertices.truncate(base_vertex as usize);
            self.indices.truncate(first_index as usize);
            return Ok(());
        }

        self.triangle_count += (pushed_indices / 3) as usize;
        let is_transparent =
            material.is_transparent || material.base_color_linear[3] < 0.995 || has_vertex_alpha;
        let batch = DrawBatch {
            node_id,
            material_index: mat_idx,
            first_index,
            index_count: pushed_indices,
            world_transform,
            sphere_center: aabb.center(),
            sphere_radius: aabb.radius(),
            is_transparent,
            visible: true,
            reserved: [0, 0],
        };
        if is_transparent {
            self.transparent_batches.push((batch, aabb));
        } else {
            self.opaque_batches.push((batch, aabb));
        }
        Ok(())
    }

    pub fn push_triangles_world(
        &mut self,
        node_id: u32,
        material_index: u32,
        mesh_vertices: &[Vertex],
        mesh_indices: &[u32],
    ) -> Result<(), String> {
        self.push_mesh_batch(node_id, material_index, MAT4_IDENTITY, mesh_vertices, mesh_indices)
    }

    pub fn finish(mut self, parse_time_ms: f64) -> Result<ModelDocument, String> {
        if self.opaque_batches.is_empty() && self.transparent_batches.is_empty() {
            return Err(format!("No renderable 3D geometry found in {} model", self.format));
        }
        if self.nodes.is_empty() {
            self.add_node(None, "Model");
        }
        let mut total_bb = BoundingBox::empty();
        let mut opaque_batches = Vec::with_capacity(self.opaque_batches.len());
        let mut opaque_aabbs = Vec::with_capacity(self.opaque_batches.len());
        for (b, bb) in self.opaque_batches {
            total_bb.include_box(&bb);
            opaque_batches.push(b);
            opaque_aabbs.push(bb);
        }
        let mut transparent_batches = Vec::with_capacity(self.transparent_batches.len());
        let mut transparent_aabbs = Vec::with_capacity(self.transparent_batches.len());
        for (b, bb) in self.transparent_batches {
            total_bb.include_box(&bb);
            transparent_batches.push(b);
            transparent_aabbs.push(bb);
        }

        let metrics = SceneMetrics {
            format: self.format,
            unit: self.unit,
            vertex_count: self.vertices.len(),
            triangle_count: self.triangle_count,
            material_count: self.materials.len(),
            texture_count: self.textures.len(),
            opaque_batch_count: opaque_batches.len(),
            transparent_batch_count: transparent_batches.len(),
            node_count: self.nodes.len(),
            bbox_min: total_bb.min,
            bbox_max: total_bb.max,
            parse_time_ms,
            warnings: self.warnings,
        };

        Ok(ModelDocument {
            vertices: self.vertices,
            indices: self.indices,
            materials: self.materials,
            textures: self.textures,
            opaque_batches,
            transparent_batches,
            nodes: self.nodes,
            bbox_min: total_bb.min,
            bbox_max: total_bb.max,
            metrics,
            animation: None,
            opaque_aabbs,
            transparent_aabbs,
        })
    }
}
