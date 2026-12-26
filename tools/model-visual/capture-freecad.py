# -*- coding: utf-8 -*-
##########################################################################
# Desc: 使用 FreeCAD 26.3 无头 Coin3D 渲染器采集 fcstd/brep/brp/ifc 及 stp/igs/3mf/off/3ds 的正交四视角无损基准。
import json
import math
import os
import re
import struct
import sys
import traceback
import xml.etree.ElementTree as ET
import zipfile
import zlib

import FreeCAD
import FreeCADGui
import Import
import Mesh
import Part
from pivy import coin

BG_RGB = (30, 41, 59)


def write_png_rgb(path, width, height, buf_bytes):
    stride = len(buf_bytes) // (width * height)
    rows = []
    for y in range(height - 1, -1, -1):
        off = y * width * stride
        row = bytearray([0])
        for x in range(width):
            p = off + x * stride
            row.extend(buf_bytes[p : p + 3])
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    with open(path, "wb") as f:
        f.write(
            b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b"")
        )


##########################################################################
# Desc: 移除 FreeCAD 输出的独立线框和点，避免侧视时将描边误判为实体。
# Params: [IN] iv_text writeInventor 导出的场景文本
# Result: 只保留面片及其显示属性的场景文本
def strip_inventor_lines(iv_text):
    """移除 writeInventor 生成的黑色 B-Rep 线框，只保留三角面片与法线，对齐查看器无边线模式。"""
    out = []
    idx = 0
    pattern = re.compile(r"\b(?:IndexedLineSet|LineSet|PointSet)\s*\{")
    while True:
        m = pattern.search(iv_text, idx)
        if not m:
            out.append(iv_text[idx:])
            break
        out.append(iv_text[idx : m.start()])
        depth = 1
        pos = m.end()
        while pos < len(iv_text) and depth > 0:
            ch = iv_text[pos]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
            pos += 1
        idx = pos
    return "".join(out)


def unpack_rgba_u32(val):
    return (
        ((val >> 24) & 0xFF) / 255.0,
        ((val >> 16) & 0xFF) / 255.0,
        ((val >> 8) & 0xFF) / 255.0,
        1.0,
    )


def parse_fcstd_gui_info(filepath):
    vis = {}
    colors = {}
    override_mat = {}
    try:
        with zipfile.ZipFile(filepath, "r") as zf:
            names = set(zf.namelist())
            if "GuiDocument.xml" not in names:
                return vis, colors, override_mat
            root = ET.fromstring(zf.read("GuiDocument.xml"))
            for vp in root.findall(".//ViewProvider"):
                name = vp.attrib.get("name")
                if not name:
                    continue
                shape_color = None
                diffuse_color = None
                appear_color = None
                for prop in vp.findall("./Properties/Property"):
                    pname = prop.attrib.get("name")
                    if pname == "Visibility":
                        b = prop.find("./Bool")
                        if b is not None:
                            vis[name] = b.attrib.get("value") == "true"
                    elif pname == "OverrideMaterial":
                        b = prop.find("./Bool")
                        if b is not None:
                            override_mat[name] = b.attrib.get("value") == "true"
                    elif pname == "ShapeColor":
                        c = prop.find("./PropertyColor")
                        if c is not None and "value" in c.attrib:
                            shape_color = unpack_rgba_u32(int(c.attrib["value"]))
                    elif pname == "DiffuseColor":
                        cl = prop.find("./ColorList")
                        fname = cl.attrib.get("file") if cl is not None else None
                        if fname and fname in names:
                            raw = zf.read(fname)
                            if len(raw) >= 8:
                                cnt, first_c = struct.unpack_from("<II", raw, 0)
                                if cnt >= 1:
                                    diffuse_color = unpack_rgba_u32(first_c)
                    elif pname == "ShapeAppearance":
                        ml = prop.find("./MaterialList")
                        fname = ml.attrib.get("file") if ml is not None else None
                        if fname and fname in names:
                            raw = zf.read(fname)
                            if len(raw) >= 28:
                                cnt = struct.unpack_from("<I", raw, 0)[0]
                                if cnt >= 1:
                                    diff_u32 = struct.unpack_from("<I", raw, 8)[0]
                                    appear_color = unpack_rgba_u32(diff_u32)
                resolved = appear_color or diffuse_color or shape_color
                if resolved is not None:
                    colors[name] = resolved
    except Exception:
        pass
    return vis, colors, override_mat


def build_ifc_scene(filepath):
    import ifcopenshell
    import ifcopenshell.geom

    ifc_file = ifcopenshell.open(filepath)
    settings = ifcopenshell.geom.settings()
    settings.set(settings.USE_WORLD_COORDS, True)

    scene_sep = coin.SoSeparator()
    min_v = [float("inf")] * 3
    max_v = [float("-inf")] * 3
    tri_total = 0

    iterator = ifcopenshell.geom.iterator(
        settings,
        ifc_file,
        os.cpu_count() or 4,
        exclude=("IfcOpeningElement", "IfcSpace"),
    )
    if iterator.initialize():
        while True:
            shape = iterator.get()
            geom = shape.geometry
            verts = geom.verts
            faces = geom.faces
            mats = geom.materials
            mids = geom.material_ids
            if verts and faces:
                pts = [
                    (verts[i], verts[i + 1], verts[i + 2])
                    for i in range(0, len(verts) - 2, 3)
                ]
                for x, y, z in pts:
                    min_v[0] = min(min_v[0], x)
                    min_v[1] = min(min_v[1], y)
                    min_v[2] = min(min_v[2], z)
                    max_v[0] = max(max_v[0], x)
                    max_v[1] = max(max_v[1], y)
                    max_v[2] = max(max_v[2], z)

                # 按材质分组构建 Coin3D IndexedFaceSet
                by_mat = {}
                for t_idx in range(0, len(faces) - 2, 3):
                    f_ord = t_idx // 3
                    mid = mids[f_ord] if f_ord < len(mids) else -1
                    by_mat.setdefault(mid, []).append(
                        (faces[t_idx], faces[t_idx + 1], faces[t_idx + 2])
                    )
                    tri_total += 1

                coord = coin.SoCoordinate3()
                coord.point.setValues(0, len(pts), pts)
                sh_hints = coin.SoShapeHints()
                sh_hints.vertexOrdering = coin.SoShapeHints.COUNTERCLOCKWISE
                sh_hints.shapeType = coin.SoShapeHints.UNKNOWN_SHAPE_TYPE
                sh_hints.creaseAngle = 0.5

                obj_sep = coin.SoSeparator()
                obj_sep.addChild(sh_hints)
                obj_sep.addChild(coord)

                for mid, tris in by_mat.items():
                    sub = coin.SoSeparator()
                    mat_node = coin.SoMaterial()
                    if 0 <= mid < len(mats):
                        m = mats[mid]
                        d = m.diffuse
                        r, g, b = float(d.r()), float(d.g()), float(d.b())
                        tr = float(m.transparency) if hasattr(m, "transparency") and m.transparency == m.transparency else 0.0
                        mat_node.diffuseColor.setValue(max(0.0, min(1.0, r)), max(0.0, min(1.0, g)), max(0.0, min(1.0, b)))
                        if 0.0 < tr < 1.0:
                            mat_node.transparency.setValue(tr)
                    else:
                        mat_node.diffuseColor.setValue(0.78, 0.80, 0.82)
                    sub.addChild(mat_node)
                    ifs = coin.SoIndexedFaceSet()
                    flat_idx = []
                    for a, b_i, c in tris:
                        flat_idx.extend([a, b_i, c, -1])
                    ifs.coordIndex.setValues(0, len(flat_idx), flat_idx)
                    sub.addChild(ifs)
                    obj_sep.addChild(sub)
                scene_sep.addChild(obj_sep)
            if not iterator.next():
                break

    if tri_total == 0:
        raise RuntimeError("IFC 模型未提取到可渲染几何体")
    return scene_sep, min_v, max_v, "Z"


##########################################################################
# Desc: 读取可见几何并在装配世界坐标系下构建正交采集场景。
# Params: [IN] filepath 原始模型路径
#         [IN] ext 不含点号的小写扩展名
# Result: 场景根节点、包围盒最小点和最大点、向上轴。无可见几何时抛出异常。
def build_cad_or_mesh_scene(filepath, ext):
    scene_sep = coin.SoSeparator()
    min_v = [float("inf")] * 3
    max_v = [float("-inf")] * 3

    def update_bbox(bb):
        min_v[0] = min(min_v[0], bb.XMin)
        min_v[1] = min(min_v[1], bb.YMin)
        min_v[2] = min(min_v[2], bb.ZMin)
        max_v[0] = max(max_v[0], bb.XMax)
        max_v[1] = max(max_v[1], bb.YMax)
        max_v[2] = max(max_v[2], bb.ZMax)

    if ext in ("3mf", "off", "3ds", "stl", "ply", "obj"):
        m = Mesh.Mesh(filepath)
        if m.CountFacets == 0:
            raise RuntimeError(f"FreeCAD Mesh 读取为空: {filepath}")
        update_bbox(m.BoundBox)
        pts = [(p.x, p.y, p.z) for p in m.Points]
        flat_idx = []
        for f in m.Topology[1]:
            flat_idx.extend([f[0], f[1], f[2], -1])
        sh = coin.SoShapeHints()
        sh.vertexOrdering = coin.SoShapeHints.COUNTERCLOCKWISE
        sh.creaseAngle = 0.4
        mat = coin.SoMaterial()
        mat.diffuseColor.setValue(0.78, 0.80, 0.82)
        coord = coin.SoCoordinate3()
        coord.point.setValues(0, len(pts), pts)
        ifs = coin.SoIndexedFaceSet()
        ifs.coordIndex.setValues(0, len(flat_idx), flat_idx)
        scene_sep.addChild(sh)
        scene_sep.addChild(mat)
        scene_sep.addChild(coord)
        scene_sep.addChild(ifs)
        up_axis = "Y" if ext in ("off", "ply", "obj") else "Z"
        return scene_sep, min_v, max_v, up_axis

    doc = FreeCAD.newDocument("SwzCapture")
    try:
        gui_vis = {}
        gui_colors = {}
        gui_override = {}
        if ext == "fcstd":
            FreeCAD.closeDocument(doc.Name)
            doc = FreeCAD.openDocument(filepath)
            gui_vis, gui_colors, gui_override = parse_fcstd_gui_info(filepath)
        elif ext in ("brep", "brp"):
            shape = Part.Shape()
            shape.read(filepath)
            feat = doc.addObject("Part::Feature", "Shape")
            feat.Shape = shape
        else:
            Import.insert(filepath, doc.Name)
            if len(doc.Objects) == 0:
                shape = Part.read(filepath)
                feat = doc.addObject("Part::Feature", "Shape")
                feat.Shape = shape

        count = 0
        for obj in doc.Objects:
            tid = getattr(obj, "TypeId", "")
            is_link = tid == "App::Link"
            if not (is_link or tid.startswith("Part::") or tid.startswith("PartDesign::")):
                continue
            if any(k in tid for k in ("Part2D", "Offset2D", "Plane", "Line", "Point", "CoordinateSystem")):
                continue
            # 跳过属于 PartDesign::Body 内部的中间特征，仅渲染顶层可见实体
            if tid != "PartDesign::Body" and any(
                p.TypeId in ("PartDesign::Body", "App::Origin") for p in getattr(obj, "InList", [])
            ):
                continue
            is_vis = gui_vis.get(obj.Name, getattr(obj, "Visibility", True))
            if not is_vis:
                continue
            shape = getattr(obj, "Shape", None)
            if shape is None or shape.isNull() or len(shape.Faces) == 0:
                continue
            # 跳过工作平面代理或剖面辅助平面
            if len(shape.Solids) == 0 and obj.Name.startswith(("WPProxy", "Section")):
                continue
            # 若父容器 App::Part / Assembly::AssemblyObject 不可见则跳过
            if any(
                not gui_vis.get(p.Name, getattr(p, "Visibility", True))
                for p in getattr(obj, "InList", [])
                if p.TypeId in ("App::Part", "Assembly::AssemblyObject")
            ):
                continue

            # Shape 已带零件自身的局部变换，只补齐所有上级容器的位姿。
            # InList 是直接引用列表，无法表达多级装配的完整变换。
            final_shape = shape.copy()
            parent = obj.getParentGeoFeatureGroup()
            if parent is not None:
                final_shape.Placement = parent.getGlobalPlacement().multiply(final_shape.Placement)

            bb = final_shape.BoundBox
            if not bb.isValid() or bb.DiagonalLength > 1e9:
                continue
            update_bbox(bb)
            diag = max(bb.DiagonalLength, 1.0)
            defl = max(diag * 0.001, 1e-4)
            iv_str = strip_inventor_lines(final_shape.writeInventor(2, defl, 0.35))
            inp = coin.SoInput()
            inp.setBuffer(iv_str)
            node = coin.SoDB.readAll(inp)
            if not node:
                continue
            sub = coin.SoSeparator()
            sh = coin.SoShapeHints()
            sh.vertexOrdering = coin.SoShapeHints.COUNTERCLOCKWISE
            sub.addChild(sh)
            mat = coin.SoMaterial()
            rgba = gui_colors.get(obj.Name)
            if is_link and not gui_override.get(obj.Name, False):
                linked = getattr(obj, "LinkedObject", None)
                if linked is not None and linked.Name in gui_colors:
                    rgba = gui_colors[linked.Name]
            if rgba is None:
                rgba = (0.78, 0.80, 0.82, 1.0)
            mat.diffuseColor.setValue(rgba[0], rgba[1], rgba[2])
            sub.addChild(mat)
            sub.addChild(node)
            scene_sep.addChild(sub)
            count += 1

        if count == 0:
            raise RuntimeError(f"FreeCAD 未提取到可见三维实体: {filepath}")
        return scene_sep, min_v, max_v, "Z"
    finally:
        try:
            FreeCAD.closeDocument(doc.Name)
        except Exception:
            pass


def view_vectors(up_axis):
    if up_axis == "Z":
        return [
            ("iso", (1.0, -1.0, 1.0), (0.0, 0.0, 1.0)),
            ("front", (0.0, -1.0, 0.0), (0.0, 0.0, 1.0)),
            ("right", (1.0, 0.0, 0.0), (0.0, 0.0, 1.0)),
            ("top", (0.0, 0.0, 1.0), (0.0, 1.0, 0.0)),
        ]
    return [
        ("iso", (1.0, 1.0, 1.0), (0.0, 1.0, 0.0)),
        ("front", (0.0, 0.0, 1.0), (0.0, 1.0, 0.0)),
        ("right", (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)),
        ("top", (0.0, 1.0, 0.0), (0.0, 0.0, -1.0)),
    ]


def v_norm(v):
    l = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
    return (v[0] / l, v[1] / l, v[2] / l)


def v_cross(a, b):
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def v_dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def process_job(job):
    filepath = job["file"]
    ext = job["ext"]
    out_dir = job["outDir"]
    width, height = job["size"]
    os.makedirs(out_dir, exist_ok=True)

    if ext == "ifc":
        geom_node, min_v, max_v, up_axis = build_ifc_scene(filepath)
    else:
        geom_node, min_v, max_v, up_axis = build_cad_or_mesh_scene(filepath, ext)

    center = [0.5 * (min_v[i] + max_v[i]) for i in range(3)]
    size = [max_v[i] - min_v[i] for i in range(3)]
    diag = max(math.sqrt(sum(s * s for s in size)), 1e-3)
    corners = [
        (x, y, z)
        for x in (min_v[0], max_v[0])
        for y in (min_v[1], max_v[1])
        for z in (min_v[2], max_v[2])
    ]

    root = coin.SoSeparator()
    cam = coin.SoOrthographicCamera()
    env = coin.SoEnvironment()
    env.ambientIntensity.setValue(0.45)
    env.ambientColor.setValue(coin.SbColor(1.0, 1.0, 1.0))
    key_light = coin.SoDirectionalLight()
    key_light.intensity.setValue(0.85)
    fill_light = coin.SoDirectionalLight()
    fill_light.intensity.setValue(0.30)
    root.addChild(env)
    root.addChild(cam)
    root.addChild(key_light)
    root.addChild(fill_light)
    root.addChild(geom_node)

    vp = coin.SbViewportRegion(width, height)
    ren = coin.SoOffscreenRenderer(vp)
    ren.setComponents(coin.SoOffscreenRenderer.RGB)
    ren.setBackgroundColor(coin.SbColor(BG_RGB[0] / 255.0, BG_RGB[1] / 255.0, BG_RGB[2] / 255.0))

    dist = diag * 4.0
    frames = []
    for view_name, n_raw, u_raw in view_vectors(up_axis):
        normal = v_norm(n_raw)
        right = v_norm(v_cross(u_raw, normal))
        up = v_norm(v_cross(normal, right))

        rel_corners = [(c[0] - center[0], c[1] - center[1], c[2] - center[2]) for c in corners]
        span_x = max(v_dot(rc, right) for rc in rel_corners) - min(v_dot(rc, right) for rc in rel_corners)
        span_y = max(v_dot(rc, up) for rc in rel_corners) - min(v_dot(rc, up) for rc in rel_corners)
        planar_edge_on = bool(span_x < diag * 1e-5 or span_y < diag * 1e-5)
        unit = max(span_x / width, span_y / height, (diag * 0.25) / height) * 1.12

        cam.aspectRatio.setValue(float(width) / float(height))
        cam.viewportMapping.setValue(coin.SoCamera.ADJUST_CAMERA)
        cam.height.setValue(unit * height)
        cam.position.setValue(
            center[0] + normal[0] * dist,
            center[1] + normal[1] * dist,
            center[2] + normal[2] * dist,
        )
        # Coin3D 相机局部坐标: +X = right, +Y = up, +Z = normal (视线朝 -Z)
        rot_mat = coin.SbMatrix(
            right[0], right[1], right[2], 0.0,
            up[0], up[1], up[2], 0.0,
            normal[0], normal[1], normal[2], 0.0,
            0.0, 0.0, 0.0, 1.0,
        )
        cam.orientation.setValue(coin.SbRotation(rot_mat))
        cam.nearDistance.setValue(max(1e-4, dist - diag * 6.0))
        cam.farDistance.setValue(dist + diag * 6.0)

        l_dir = v_norm((-normal[0] - 0.25 * right[0] - 0.35 * up[0],
                        -normal[1] - 0.25 * right[1] - 0.35 * up[1],
                        -normal[2] - 0.25 * right[2] - 0.35 * up[2]))
        key_light.direction.setValue(l_dir[0], l_dir[1], l_dir[2])
        fill_light.direction.setValue(-normal[0], -normal[1], -normal[2])

        if not ren.render(root):
            raise RuntimeError(f"FreeCAD Coin3D 离屏渲染失败: {view_name}")
        buf = bytes(ren.getBuffer())
        write_png_rgb(os.path.join(out_dir, f"{view_name}.png"), width, height, buf)

        frames.append({
            "view": view_name,
            "size": [width, height],
            "center": center,
            "up": list(up),
            "right": list(right),
            "normal": list(normal),
            "unit": unit,
            "planarEdgeOn": planar_edge_on,
        })

    ver = ".".join(FreeCAD.Version()[:3])
    meta = {
        "engine": "FreeCAD 26.3",
        "build": ver,
        "bbox": {"min": min_v, "max": max_v},
        "frames": frames,
    }
    with open(os.path.join(out_dir, "frames.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)


def main():
    FreeCADGui.setupWithoutGUI()
    jobs_path = sys.argv[-1]
    with open(jobs_path, "r", encoding="utf-8") as f:
        jobs = json.load(f)
    failures = 0
    for job in jobs:
        try:
            process_job(job)
            print("FREECAD_JOB_OK", job["sha256"], flush=True)
        except Exception as exc:
            failures += 1
            tb = traceback.format_exc()
            os.makedirs(job["outDir"], exist_ok=True)
            with open(os.path.join(job["outDir"], "error.txt"), "w", encoding="utf-8") as ef:
                ef.write(tb)
            print("FREECAD_JOB_ERR", job["sha256"], tb, file=sys.stderr, flush=True)
    if failures:
        os._exit(1)
    os._exit(0)


# FreeCADCmd 按脚本文件名载入模块，独立测试则只加载采集函数。
if __name__ in ("__main__", "capture-freecad"):
    main()
