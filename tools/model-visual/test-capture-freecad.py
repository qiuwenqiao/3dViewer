# -*- coding: utf-8 -*-
##########################################################################
# Desc: 用 FreeCADCmd 验证正交采集前的装配包围盒与无描边几何，不生成截图。
import os
import runpy
import unittest
from pathlib import Path
from unittest.mock import patch

import FreeCAD
import FreeCADGui
import Import
import Part

FreeCADGui.setupWithoutGUI()
capture = runpy.run_path(str(Path(__file__).with_name("capture-freecad.py")))


##########################################################################
# Desc: 构造 STEP 导入后包含两级位移和零件自身位移的装配。
# Params: [IN] filepath 导入接口传入的文件名
#         [IN] name 接收装配对象的 FreeCAD 文档名
def insert_assembly(filepath, name):
    doc = FreeCAD.getDocument(name)
    outer = doc.addObject("App::Part", "Outer")
    inner = outer.newObject("App::Part", "Inner")
    part = inner.newObject("Part::Feature", "Block")
    part.Shape = Part.makeBox(1, 2, 3)
    outer.Placement = FreeCAD.Placement(FreeCAD.Vector(10, 0, 0), FreeCAD.Rotation())
    inner.Placement = FreeCAD.Placement(FreeCAD.Vector(0, 20, 0), FreeCAD.Rotation())
    part.Placement = FreeCAD.Placement(FreeCAD.Vector(0, 0, 30), FreeCAD.Rotation())
    doc.recompute()


class CaptureTest(unittest.TestCase):
    ##########################################################################
    # Desc: 验证各级位移恰好应用一次。
    def test_assembly(self):
        with patch.object(Import, "insert", insert_assembly):
            _, low, high, _ = capture["build_cad_or_mesh_scene"]("assembly.step", "step")
        self.assertEqual(low, [10, 20, 30])
        self.assertEqual(high, [11, 22, 33])

    ##########################################################################
    # Desc: 验证 FreeCAD 实际导出的线框已去除，三角面仍保留。
    def test_faces(self):
        source = Part.makeBox(1, 2, 3).writeInventor(2, 0.01, 0.2)
        result = capture["strip_inventor_lines"](source)
        self.assertIn("IndexedFaceSet", result)
        self.assertNotRegex(result, r"\b(?:IndexedLineSet|LineSet|PointSet)\s*\{")


suite = unittest.defaultTestLoader.loadTestsFromTestCase(CaptureTest)
result = unittest.TextTestRunner().run(suite)
os._exit(0 if result.wasSuccessful() else 1)
