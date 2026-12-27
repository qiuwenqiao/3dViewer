# -*- coding: utf-8 -*-
##########################################################################
# Desc: 使用 Blender 4.2 LTS 无头模式采集 glb/gltf/obj/fbx/dae/stl/stla/stlb/ply/bim 的正交四视角着色图与无光照本征色图。
import bpy
import json
import math
import os
import re
import struct
import sys
from mathutils import Matrix, Quaternion, Vector

BG_SRGB = (30 / 255.0, 41 / 255.0, 59 / 255.0)


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


BG_LINEAR = tuple(srgb_to_linear(c) for c in BG_SRGB)


def import_dotbim(filepath):
    with open(filepath, "r", encoding="utf-8") as f:
        data = json.load(f)
    mesh_map = {m["mesh_id"]: m for m in data.get("meshes", [])}
    col = bpy.context.scene.collection
    for idx, elem in enumerate(data.get("elements", [])):
        mdata = mesh_map.get(elem.get("mesh_id"))
        if not mdata:
            continue
        coords = mdata.get("coordinates", [])
        indices = mdata.get("indices", [])
        verts = [(coords[i], coords[i + 1], coords[i + 2]) for i in range(0, len(coords) - 2, 3)]
        faces = [(indices[i], indices[i + 1], indices[i + 2]) for i in range(0, len(indices) - 2, 3)]
        bmesh = bpy.data.meshes.new(f"bim_mesh_{idx}")
        bmesh.from_pydata(verts, [], faces)
        bmesh.update()
        obj = bpy.data.objects.new(f"bim_elem_{idx}", bmesh)
        vec = elem.get("vector") or {"x": 0.0, "y": 0.0, "z": 0.0}
        rot = elem.get("rotation") or {"qx": 0.0, "qy": 0.0, "qz": 0.0, "qw": 1.0}
        obj.location = (float(vec.get("x", 0.0)), float(vec.get("y", 0.0)), float(vec.get("z", 0.0)))
        obj.rotation_mode = "QUATERNION"
        obj.rotation_quaternion = Quaternion((
            float(rot.get("qw", 1.0)),
            float(rot.get("qx", 0.0)),
            float(rot.get("qy", 0.0)),
            float(rot.get("qz", 0.0)),
        ))
        rgba = elem.get("color")
        face_colors = elem.get("face_colors")
        if face_colors and len(face_colors) >= len(faces) * 4:
            vcol = bmesh.color_attributes.new(name="Col", type="BYTE_COLOR", domain="CORNER")
            for f_idx, poly in enumerate(bmesh.polygons):
                r = srgb_to_linear(face_colors[f_idx * 4] / 255.0)
                g = srgb_to_linear(face_colors[f_idx * 4 + 1] / 255.0)
                b = srgb_to_linear(face_colors[f_idx * 4 + 2] / 255.0)
                a = face_colors[f_idx * 4 + 3] / 255.0
                for loop_idx in poly.loop_indices:
                    vcol.data[loop_idx].color = (r, g, b, a)
            mat = bpy.data.materials.new(f"bim_vcol_{idx}")
            mat.use_nodes = True
            bsdf = mat.node_tree.nodes.get("Principled BSDF")
            attr = mat.node_tree.nodes.new("ShaderNodeVertexColor")
            attr.layer_name = "Col"
            mat.node_tree.links.new(attr.outputs["Color"], bsdf.inputs["Base Color"])
            bmesh.materials.append(mat)
        elif rgba:
            mat = bpy.data.materials.new(f"bim_mat_{idx}")
            mat.use_nodes = True
            bsdf = mat.node_tree.nodes.get("Principled BSDF")
            a = float(rgba.get("a", 255)) / 255.0
            bsdf.inputs["Base Color"].default_value = (
                srgb_to_linear(float(rgba.get("r", 200)) / 255.0),
                srgb_to_linear(float(rgba.get("g", 200)) / 255.0),
                srgb_to_linear(float(rgba.get("b", 200)) / 255.0),
                1.0,
            )
            bsdf.inputs["Alpha"].default_value = a
            if a < 0.999:
                mat.surface_render_method = "BLENDED"
            bmesh.materials.append(mat)
        col.objects.link(obj)


def import_off(filepath):
    with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
        lines = []
        for raw in f:
            clean = raw.split("#", 1)[0].strip()
            if clean:
                lines.append(clean)
    if not lines:
        raise RuntimeError(f"OFF 文件为空: {filepath}")
    first = lines[0]
    idx = 1
    for prefix in ("STOFF", "COFF", "NOFF", "4OFF", "OFF"):
        if first.upper().startswith(prefix):
            rest = first[len(prefix) :].strip()
            if rest:
                lines.insert(1, rest)
            break
    counts = lines[idx].split()
    idx += 1
    v_count, f_count = int(counts[0]), int(counts[1])
    verts = []
    vert_colors = []
    for _ in range(v_count):
        parts = lines[idx].split()
        idx += 1
        verts.append((float(parts[0]), float(parts[1]), float(parts[2])))
        if len(parts) >= 6:
            cvals = [float(parts[3]), float(parts[4]), float(parts[5])]
            is_int = any(v > 1.001 for v in cvals) or all("." not in p for p in parts[3:6])
            scale = 1.0 / 255.0 if is_int and max(cvals) > 1.0 else (1.0 / 255.0 if all("." not in p and int(p) > 1 for p in parts[3:6]) else 1.0)
            if is_int and max(cvals) <= 1.0 and all(p in ("0", "1") for p in parts[3:6]):
                # OFF 规范中无小数点的 0/1 若伴随 255 为整型，纯 0/1 两种皆等价
                scale = 1.0
            elif any("." not in p for p in parts[3:6]) and max(cvals) > 1.0:
                scale = 1.0 / 255.0
            vert_colors.append(tuple(srgb_to_linear(min(1.0, max(0.0, v * scale))) for v in cvals))

    tri_faces = []
    tri_face_colors = []
    has_any_face_color = False
    for _ in range(f_count):
        parts = lines[idx].split()
        idx += 1
        n = int(parts[0])
        poly = [int(parts[1 + k]) for k in range(n)]
        fc = None
        rem = parts[1 + n :]
        if len(rem) >= 3:
            cvals = [float(rem[0]), float(rem[1]), float(rem[2])]
            has_dot = any("." in s for s in rem[:3])
            scale = 1.0 if has_dot and max(cvals) <= 1.0 else (1.0 / 255.0 if not has_dot else 1.0)
            fc = tuple(srgb_to_linear(min(1.0, max(0.0, v * scale))) for v in cvals)
            has_any_face_color = True
        for k in range(1, n - 1):
            tri_faces.append((poly[0], poly[k], poly[k + 1]))
            tri_face_colors.append(fc)

    bmesh = bpy.data.meshes.new("off_mesh")
    bmesh.from_pydata(verts, [], tri_faces)
    bmesh.update()
    obj = bpy.data.objects.new("off_obj", bmesh)

    if has_any_face_color or len(vert_colors) == v_count:
        vcol = bmesh.color_attributes.new(name="Col", type="BYTE_COLOR", domain="CORNER")
        for p_idx, poly in enumerate(bmesh.polygons):
            fc = tri_face_colors[p_idx] if has_any_face_color else None
            for loop_idx in poly.loop_indices:
                v_i = bmesh.loops[loop_idx].vertex_index
                rgb = fc if fc is not None else (vert_colors[v_i] if len(vert_colors) == v_count else (0.6, 0.6, 0.6))
                vcol.data[loop_idx].color = (rgb[0], rgb[1], rgb[2], 1.0)
        mat = bpy.data.materials.new("off_vcol_mat")
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        attr = mat.node_tree.nodes.new("ShaderNodeVertexColor")
        attr.layer_name = "Col"
        mat.node_tree.links.new(attr.outputs["Color"], bsdf.inputs["Base Color"])
        bmesh.materials.append(mat)
    bpy.context.scene.collection.objects.link(obj)


def detect_fbx_unit_scale(filepath):
    try:
        with open(filepath, "rb") as f:
            raw = f.read(262144)
        idx = raw.find(b"UnitScaleFactor")
        if idx != -1:
            # 二进制 FBX 属性记录: 'UnitScaleFactor' ... 'D' (double, 8 bytes LE)
            window = raw[idx : idx + 96]
            d_pos = window.rfind(b"D")
            if d_pos != -1 and d_pos + 9 <= len(window):
                val = struct.unpack_from("<d", window, d_pos + 1)[0]
                if math.isfinite(val) and 1e-4 < val < 1e6:
                    return val
            m = re.search(rb"UnitScaleFactor[^\r\n]*?([0-9]+(?:\.[0-9]+)?)", window)
            if m:
                val = float(m.group(1))
                if 1e-4 < val < 1e6:
                    return val
    except Exception:
        pass
    return 1.0


def fix_obj_srgb_kd_materials():
    """Wavefront .mtl 的 Kd 定义为 sRGB，Blender C++ obj_import 未做 sRGB->Linear 转换，需在着色前对齐线性空间。"""
    visited = set()
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH":
            continue
        for slot in obj.material_slots:
            mat = slot.material
            if not mat or not mat.use_nodes or mat.name in visited:
                continue
            visited.add(mat.name)
            bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if bsdf and not bsdf.inputs["Base Color"].is_linked:
                c = bsdf.inputs["Base Color"].default_value
                bsdf.inputs["Base Color"].default_value = (
                    srgb_to_linear(c[0]),
                    srgb_to_linear(c[1]),
                    srgb_to_linear(c[2]),
                    c[3],
                )


def fix_dae_rgb_zero_opaque_alpha():
    """修复 Blender OpenCOLLADA 将 <transparent opaque='RGB_ZERO'>0 0 0 1 + transparency=1 误设为全透明 Alpha=0 的问题。"""
    mats = [
        slot.material
        for o in bpy.context.scene.objects
        if o.type == "MESH"
        for slot in o.material_slots
        if slot.material and slot.material.use_nodes
    ]
    if not mats:
        return
    bsdfs = [
        next((n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
        for m in mats
    ]
    bsdfs = [b for b in bsdfs if b is not None]
    if bsdfs and all(not b.inputs["Alpha"].is_linked and b.inputs["Alpha"].default_value < 1e-3 for b in bsdfs):
        for b in bsdfs:
            b.inputs["Alpha"].default_value = 1.0


def detect_dae_up(filepath):
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
            head = f.read(16384)
        m = re.search(r"<up_axis>\s*([XYZ]_UP)\s*</up_axis>", head, re.IGNORECASE)
        return m.group(1).upper() if m else "Y_UP"
    except Exception:
        return "Y_UP"


def prepare_static_glb_without_animations(filepath, out_dir):
    """若 GLB 含 animations 轨道，在暂存目录写出仅剥离顶层 animations 的副本，使 Blender 按 glTF 2.0 静态初始姿态与静态骨骼蒙皮导入，不受第 1 帧动画覆盖。"""
    with open(filepath, "rb") as f:
        raw = f.read()
    if len(raw) < 20 or raw[:4] != b"glTF":
        return filepath
    json_len, json_type = struct.unpack_from("<II", raw, 12)
    if json_type != 0x4E4F534A or 20 + json_len > len(raw):
        return filepath
    gltf = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    if not gltf.get("animations"):
        return filepath
    del gltf["animations"]
    new_json = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    pad = (4 - (len(new_json) % 4)) % 4
    if pad:
        new_json += b" " * pad
    rest = raw[20 + json_len :]
    total_len = 12 + 8 + len(new_json) + len(rest)
    static_path = os.path.join(out_dir, "_static_no_anim.glb")
    with open(static_path, "wb") as out_f:
        out_f.write(struct.pack("<III", 0x46546C67, 2, total_len))
        out_f.write(struct.pack("<II", len(new_json), 0x4E4F534A))
        out_f.write(new_json)
        out_f.write(rest)
    return static_path


def load_model(filepath, ext, out_dir):
    """返回 bl_to_file 矩阵（将 Blender 世界坐标映射回原文件坐标系）与文件语义上方向 ('Y' 或 'Z')。"""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    # 旋转矩阵: Blender 对 Y-up 格式自动做了 (x_f, y_f, z_f) -> (x_b, -z_b, y_b)
    # 逆矩阵 bl_to_file 为: x_f = x_b, y_f = z_b, z_f = -y_b
    y_up_to_file = Matrix(((1, 0, 0, 0), (0, 0, 1, 0), (0, -1, 0, 0), (0, 0, 0, 1)))
    ident = Matrix.Identity(4)

    if ext in ("glb", "gltf"):
        import_path = prepare_static_glb_without_animations(filepath, out_dir) if ext == "glb" else filepath
        bpy.ops.import_scene.gltf(filepath=import_path, disable_bone_shape=True)
        return y_up_to_file, "Y"
    if ext == "obj":
        bpy.ops.wm.obj_import(filepath=filepath, forward_axis="Y", up_axis="Z")
        fix_obj_srgb_kd_materials()
        return ident, "Y"
    if ext in ("stl", "stla", "stlb"):
        bpy.ops.wm.stl_import(filepath=filepath)
        return ident, "Z"
    if ext == "ply":
        bpy.ops.wm.ply_import(filepath=filepath)
        return ident, "Y"
    if ext == "off":
        import_off(filepath)
        return ident, "Y"
    if ext == "fbx":
        unit_scale = detect_fbx_unit_scale(filepath)
        bpy.ops.import_scene.fbx(filepath=filepath, global_scale=100.0 / unit_scale)
        fix_obj_srgb_kd_materials()
        return y_up_to_file, "Y"
    if ext == "dae":
        up_tag = detect_dae_up(filepath)
        bpy.ops.wm.collada_import(filepath=filepath)
        fix_dae_rgb_zero_opaque_alpha()
        fix_obj_srgb_kd_materials()
        return (ident, "Z") if up_tag == "Z_UP" else (y_up_to_file, "Y")
    if ext == "bim":
        import_dotbim(filepath)
        return ident, "Z"
    raise RuntimeError(f"Blender 采集器不支持扩展名: {ext}")


def ensure_default_material(meshes):
    """对无材质网格赋予与查看器一致的浅灰漫反射材质，确保着色与无光照通道均可区分前景。"""
    default_mat = None
    for obj in meshes:
        # 若有顶点颜色属性但无材质，自动绑定顶点色到 Principled BSDF
        has_mats = any(slot.material is not None for slot in obj.material_slots)
        if not has_mats:
            vcol_layer = obj.data.color_attributes.active_color
            if vcol_layer:
                mat = bpy.data.materials.new("SwzAutoVertexColor")
                mat.use_nodes = True
                bsdf = mat.node_tree.nodes.get("Principled BSDF")
                attr = mat.node_tree.nodes.new("ShaderNodeVertexColor")
                attr.layer_name = vcol_layer.name
                mat.node_tree.links.new(attr.outputs["Color"], bsdf.inputs["Base Color"])
                obj.data.materials.append(mat)
            else:
                if default_mat is None:
                    default_mat = bpy.data.materials.new("SwzDefaultGray")
                    default_mat.use_nodes = True
                    bsdf = default_mat.node_tree.nodes.get("Principled BSDF")
                    bsdf.inputs["Base Color"].default_value = (
                        srgb_to_linear(200 / 255.0),
                        srgb_to_linear(200 / 255.0),
                        srgb_to_linear(200 / 255.0),
                        1.0,
                    )
                    bsdf.inputs["Roughness"].default_value = 0.55
                obj.data.materials.append(default_mat)


def file_view_vectors(up_axis):
    if up_axis == "Z":
        return [
            ("iso", Vector((1.0, -1.0, 1.0)), Vector((0.0, 0.0, 1.0))),
            ("front", Vector((0.0, -1.0, 0.0)), Vector((0.0, 0.0, 1.0))),
            ("right", Vector((1.0, 0.0, 0.0)), Vector((0.0, 0.0, 1.0))),
            ("top", Vector((0.0, 0.0, 1.0)), Vector((0.0, 1.0, 0.0))),
        ]
    return [
        ("iso", Vector((1.0, 1.0, 1.0)), Vector((0.0, 1.0, 0.0))),
        ("front", Vector((0.0, 0.0, 1.0)), Vector((0.0, 1.0, 0.0))),
        ("right", Vector((1.0, 0.0, 0.0)), Vector((0.0, 1.0, 0.0))),
        ("top", Vector((0.0, 1.0, 0.0)), Vector((0.0, 0.0, -1.0))),
    ]


def switch_materials_unlit(meshes):
    """把每个材质节点树的 Base Color / 贴图直连到扁平 Emission 输出，剥离所有光照与高光。"""
    visited = set()
    for obj in meshes:
        for slot in obj.material_slots:
            mat = slot.material
            if not mat or not mat.use_nodes or mat.name in visited:
                continue
            visited.add(mat.name)
            nt = mat.node_tree
            out_node = next((n for n in nt.nodes if n.type == "OUTPUT_MATERIAL" and n.is_active_output), None)
            if not out_node:
                out_node = next((n for n in nt.nodes if n.type == "OUTPUT_MATERIAL"), None)
            bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if not out_node or not bsdf:
                continue
            emit = nt.nodes.new("ShaderNodeEmission")
            base_in = bsdf.inputs["Base Color"]
            if base_in.is_linked:
                nt.links.new(base_in.links[0].from_socket, emit.inputs["Color"])
            else:
                emit.inputs["Color"].default_value = base_in.default_value
            alpha_in = bsdf.inputs["Alpha"]
            has_alpha_link = alpha_in.is_linked
            alpha_val = alpha_in.default_value
            if has_alpha_link or alpha_val < 0.999:
                transp = nt.nodes.new("ShaderNodeBsdfTransparent")
                mix = nt.nodes.new("ShaderNodeMixShader")
                if has_alpha_link:
                    nt.links.new(alpha_in.links[0].from_socket, mix.inputs["Fac"])
                else:
                    mix.inputs["Fac"].default_value = alpha_val
                nt.links.new(transp.outputs["BSDF"], mix.inputs[1])
                nt.links.new(emit.outputs["Emission"], mix.inputs[2])
                nt.links.new(mix.outputs["Shader"], out_node.inputs["Surface"])
            else:
                nt.links.new(emit.outputs["Emission"], out_node.inputs["Surface"])


def setup_compositor_flat_bg(scene):
    """使用 AlphaOver 将透明背景的模型精准合成到固定纯色 #1E293B 上，不受环境光强度污染。"""
    scene.render.film_transparent = True
    scene.use_nodes = True
    tree = scene.node_tree
    tree.nodes.clear()
    rl = tree.nodes.new("CompositorNodeRLayers")
    alpha_over = tree.nodes.new("CompositorNodeAlphaOver")
    alpha_over.inputs[1].default_value = (BG_LINEAR[0], BG_LINEAR[1], BG_LINEAR[2], 1.0)
    alpha_over.use_premultiply = False
    comp = tree.nodes.new("CompositorNodeComposite")
    tree.links.new(rl.outputs["Image"], alpha_over.inputs[2])
    tree.links.new(alpha_over.outputs["Image"], comp.inputs["Image"])


def process_job(job):
    filepath = job["file"]
    ext = job["ext"]
    out_dir = job["outDir"]
    width, height = job["size"]
    os.makedirs(out_dir, exist_ok=True)

    bl_to_file, up_axis = load_model(filepath, ext, out_dir)
    file_to_bl = bl_to_file.inverted()
    bpy.context.view_layer.update()

    meshes = [
        o for o in bpy.context.scene.objects
        if o.type == "MESH" and not o.hide_render and len(o.data.vertices) > 0
    ]
    if not meshes:
        raise RuntimeError("Blender 导入后未发现非空三角网格")

    ensure_default_material(meshes)

    depsgraph = bpy.context.evaluated_depsgraph_get()
    min_b = Vector((float("inf"), float("inf"), float("inf")))
    max_b = Vector((float("-inf"), float("-inf"), float("-inf")))
    min_f = Vector((float("inf"), float("inf"), float("inf")))
    max_f = Vector((float("-inf"), float("-inf"), float("-inf")))
    vert_count = 0
    poly_count = 0
    eval_tris_world = []

    for obj in meshes:
        eval_obj = obj.evaluated_get(depsgraph)
        eval_mesh = eval_obj.to_mesh()
        try:
            vert_count += len(eval_mesh.vertices)
            poly_count += len(eval_mesh.polygons)
            mw = eval_obj.matrix_world
            verts_world = [mw @ v.co for v in eval_mesh.vertices]
            for wb in verts_world:
                wf = bl_to_file @ wb
                for k in range(3):
                    if wb[k] < min_b[k]:
                        min_b[k] = wb[k]
                    if wb[k] > max_b[k]:
                        max_b[k] = wb[k]
                    if wf[k] < min_f[k]:
                        min_f[k] = wf[k]
                    if wf[k] > max_f[k]:
                        max_f[k] = wf[k]
            eval_mesh.calc_loop_triangles()
            for tri in eval_mesh.loop_triangles:
                p0 = verts_world[tri.vertices[0]]
                p1 = verts_world[tri.vertices[1]]
                p2 = verts_world[tri.vertices[2]]
                eval_tris_world.append((p1 - p0).cross(p2 - p0))
        finally:
            eval_obj.to_mesh_clear()

    center_b = (min_b + max_b) * 0.5
    center_f = bl_to_file @ center_b
    size_b = max_b - min_b
    corners_b = [
        Vector((x, y, z))
        for x in (min_b.x, max_b.x)
        for y in (min_b.y, max_b.y)
        for z in (min_b.z, max_b.z)
    ]

    has_transmission = False
    for obj in meshes:
        for slot in obj.material_slots:
            mat = slot.material
            if not mat or not mat.use_nodes:
                continue
            bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if not bsdf:
                continue
            trans_in = bsdf.inputs.get("Transmission Weight") or bsdf.inputs.get("Transmission")
            if trans_in is not None and (trans_in.is_linked or float(trans_in.default_value) > 1e-4):
                has_transmission = True
                break
        if has_transmission:
            break

    scene = bpy.context.scene
    if has_transmission:
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = 24
        scene.cycles.use_adaptive_sampling = True
        scene.cycles.use_denoising = True
        scene.cycles.max_bounces = 8
        scene.cycles.diffuse_bounces = 2
        scene.cycles.glossy_bounces = 4
        scene.cycles.transmission_bounces = 8
        scene.cycles.transparent_max_bounces = 8
        scene.cycles.caustics_reflective = False
        scene.cycles.caustics_refractive = False
        scene.cycles.film_transparent_glass = True
    else:
        scene.render.engine = "BLENDER_EEVEE_NEXT"
        scene.eevee.taa_render_samples = 16
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"

    world = bpy.data.worlds.new("SwzWorld")
    world.use_nodes = True
    wbg = world.node_tree.nodes.get("Background")
    wbg.inputs[0].default_value = (0.42, 0.44, 0.48, 1.0)
    wbg.inputs[1].default_value = 0.85
    scene.world = world

    cam_data = bpy.data.cameras.new("OrthoCam")
    cam_data.type = "ORTHO"
    cam_obj = bpy.data.objects.new("OrthoCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    key_light = bpy.data.lights.new("KeyLight", type="SUN")
    key_light.energy = 2.6
    key_light.use_shadow = False
    if hasattr(key_light, "cycles"):
        key_light.cycles.cast_shadow = False
    light_obj = bpy.data.objects.new("KeyLight", key_light)
    scene.collection.objects.link(light_obj)

    rot_bl_to_file = bl_to_file.to_3x3()
    rot_file_to_bl = file_to_bl.to_3x3()
    dist = max(size_b.length * 4.0, 10.0)
    cam_data.clip_start = max(1e-5, dist * 0.01)
    cam_data.clip_end = dist * 6.0

    view_specs = []
    for view_name, normal_f_raw, up_f_raw in file_view_vectors(up_axis):
        normal_f = normal_f_raw.normalized()
        right_f = up_f_raw.cross(normal_f).normalized()
        up_f = normal_f.cross(right_f).normalized()

        normal_b = (rot_file_to_bl @ normal_f).normalized()
        right_b = (rot_file_to_bl @ right_f).normalized()
        up_b = (rot_file_to_bl @ up_f).normalized()

        span_x = max((c - center_b).dot(right_b) for c in corners_b) - min(
            (c - center_b).dot(right_b) for c in corners_b
        )
        span_y = max((c - center_b).dot(up_b) for c in corners_b) - min(
            (c - center_b).dot(up_b) for c in corners_b
        )
        diag_b = max(size_b.length, 1e-6)
        unit = max(span_x / width, span_y / height, (diag_b * 0.25) / height) * 1.12
        # 计算全部求值后网格三角形沿当前视线方向的投影像素总面积，准确识别多张平行零厚度测试面板的纯侧视退化视角
        proj_area_world = 0.0
        for area_vec in eval_tris_world:
            proj_area_world += 0.5 * abs(area_vec.dot(normal_b))
        proj_area_px2 = proj_area_world / max(unit * unit, 1e-18)
        planar_edge_on = bool(
            span_x < max(diag_b * 1e-3, unit * 0.75)
            or span_y < max(diag_b * 1e-3, unit * 0.75)
            or proj_area_px2 < 12.0
        )
        # Blender ORTHO 相机在 width >= height 时 ortho_scale 为视口世界宽度，否则为高度
        cam_data.ortho_scale = unit * max(width, height)

        rot_mat = Matrix((right_b, up_b, normal_b)).transposed().to_4x4()
        pose = Matrix.Translation(center_b + normal_b * dist) @ rot_mat
        cam_obj.matrix_world = pose
        light_dir_rot = Matrix((right_b, up_b, (normal_b + right_b * 0.25 + up_b * 0.35).normalized())).transposed().to_4x4()
        light_obj.matrix_world = light_dir_rot

        png_path = os.path.join(out_dir, f"{view_name}.png")
        scene.render.filepath = png_path
        bpy.ops.render.render(write_still=True)

        view_specs.append({
            "view": view_name,
            "size": [width, height],
            "center": [center_f.x, center_f.y, center_f.z],
            "up": [up_f.x, up_f.y, up_f.z],
            "right": [right_f.x, right_f.y, right_f.z],
            "normal": [normal_f.x, normal_f.y, normal_f.z],
            "unit": unit,
            "planarEdgeOn": planar_edge_on,
            "pose": pose,
            "orthoScale": cam_data.ortho_scale,
        })

    # 检查材质是否存在 Specular Tint 贴图（如 KHR_materials_pbrSpecularGlossiness），该类材质金属反照率编码在 Specular Tint 中，仅直连 Base Color 无法代表无光照本征色
    has_specular_tint_map = False
    for obj in meshes:
        for slot in obj.material_slots:
            mat = slot.material
            if not mat or not mat.use_nodes:
                continue
            bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if bsdf and "Specular Tint" in bsdf.inputs and bsdf.inputs["Specular Tint"].is_linked:
                has_specular_tint_map = True
                break
        if has_specular_tint_map:
            break

    # 第二遍导出纯无光照本征色通道 (<view>.unlit.png)
    if not has_specular_tint_map:
        scene.render.engine = "BLENDER_EEVEE_NEXT"
        scene.eevee.taa_render_samples = 16
        wbg.inputs[1].default_value = 0.0
        key_light.energy = 0.0
        switch_materials_unlit(meshes)
        for spec in view_specs:
            cam_data.ortho_scale = spec["orthoScale"]
            cam_obj.matrix_world = spec["pose"]
            scene.render.filepath = os.path.join(out_dir, f"{spec['view']}.unlit.png")
            bpy.ops.render.render(write_still=True)

    frames = []
    for spec in view_specs:
        frames.append({
            "view": spec["view"],
            "size": spec["size"],
            "center": spec["center"],
            "up": spec["up"],
            "right": spec["right"],
            "normal": spec["normal"],
            "unit": spec["unit"],
            "planarEdgeOn": spec["planarEdgeOn"],
            "hasUnlit": not has_specular_tint_map,
        })

    meta = {
        "engine": "Blender 4.2",
        "build": bpy.app.version_string,
        "bbox": {"min": list(min_f), "max": list(max_f)},
        "vertexCount": vert_count,
        "polygonCount": poly_count,
        "frames": frames,
    }
    with open(os.path.join(out_dir, "frames.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)


def main():
    argv = sys.argv
    idx = argv.index("--")
    jobs_path = argv[idx + 1]
    with open(jobs_path, "r", encoding="utf-8") as f:
        jobs = json.load(f)
    failures = 0
    for job in jobs:
        try:
            process_job(job)
            print("BLENDER_JOB_OK", job["sha256"], flush=True)
        except Exception as exc:
            failures += 1
            os.makedirs(job["outDir"], exist_ok=True)
            with open(os.path.join(job["outDir"], "error.txt"), "w", encoding="utf-8") as ef:
                ef.write(str(exc))
            print("BLENDER_JOB_ERR", job["sha256"], str(exc), file=sys.stderr, flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
