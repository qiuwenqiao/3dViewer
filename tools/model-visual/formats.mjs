//////////////////////////////////////////////////////////////////////////
//Desc:  定义三维模型扩展名到权威参照软件、备选仲裁软件、标准轴向和默认视角集合的路由规则。
import {extname} from 'node:path';

export const BACKGROUND_RGB = [30, 41, 59];
// 与 Inventor 原生 PNG 的边界及前景校验使用同一背景容差。
export const INVENTOR_BACKGROUND_TOLERANCE = 8;
export const BACKGROUND_HEX = '#1e293b';
export const FRAME_SIZE = [512, 512];
export const DEFAULT_VIEWS = ['iso', 'front', 'right', 'top'];

export const ENGINES = {
  INVENTOR: 'Inventor 2027.2 Read-Only',
  EDRAWINGS: 'eDrawings 2027',
  BLENDER: 'Blender 4.2',
  FREECAD: 'FreeCAD 26.3',
  F3D: 'F3D 4.0',
};

export function isEdrawingsEngine(engine) {
  return /^eDrawings \d{4}$/.test(String(engine || ''));
}

export function enginesCompatible(actual, expected) {
  return actual === expected || (isEdrawingsEngine(actual) && isEdrawingsEngine(expected));
}

const STL_RULE = {
  primary: ENGINES.BLENDER,
  alternate: ENGINES.F3D,
  expectedUp: 'Z',
  viewerUnitScale: 1,
  space: 'file',
};

// 按模型格式指定主基准软件、双核复核软件及查看器规范默认上方向（排除本阶段暂不处理的 3dm）
const INVENTOR_RULE = {
  primary: ENGINES.INVENTOR,
  alternate: null,
  expectedUp: 'Y',
  viewerUnitScale: 1,
  space: 'file',
};
const FORMAT_RULES = {
  ipt: INVENTOR_RULE,
  iam: INVENTOR_RULE,
  ipn: INVENTOR_RULE,
  sldprt: {
    primary: ENGINES.EDRAWINGS,
    alternate: null,
    expectedUp: 'Y',
    // eDrawings 对 SolidWorks 原件按 Parasolid 内部米制返回相机坐标，查看器解码输出毫米
    viewerUnitScale: 1000,
    space: 'file',
  },
  sldasm: {
    primary: ENGINES.EDRAWINGS,
    alternate: null,
    expectedUp: 'Y',
    // eDrawings 对 SolidWorks 原件按 Parasolid 内部米制返回相机坐标，查看器解码输出毫米
    viewerUnitScale: 1000,
    space: 'file',
  },
  stp: {
    primary: ENGINES.EDRAWINGS,
    alternate: ENGINES.FREECAD,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  step: {
    primary: ENGINES.EDRAWINGS,
    alternate: ENGINES.FREECAD,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  igs: {
    primary: ENGINES.EDRAWINGS,
    alternate: ENGINES.FREECAD,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  iges: {
    primary: ENGINES.EDRAWINGS,
    alternate: ENGINES.FREECAD,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  fcstd: {
    primary: ENGINES.FREECAD,
    alternate: null,
    expectedUp: 'Z',
    viewerUnitScale: 1,
    space: 'file',
  },
  brep: {
    primary: ENGINES.FREECAD,
    alternate: ENGINES.F3D,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  brp: {
    primary: ENGINES.FREECAD,
    alternate: ENGINES.F3D,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  ifc: {
    primary: ENGINES.FREECAD,
    alternate: ENGINES.F3D,
    // IFC 原件坐标为 Z-up，查看器 ImporterIfc 直接读取 web-ifc 转换后的 Y-up 坐标，需在语义视角核对
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'ifc-z-to-y',
  },
  glb: {
    primary: ENGINES.BLENDER,
    alternate: ENGINES.F3D,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  gltf: {
    primary: ENGINES.BLENDER,
    alternate: ENGINES.F3D,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  obj: {
    primary: ENGINES.BLENDER,
    alternate: ENGINES.F3D,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  fbx: {
    primary: ENGINES.BLENDER,
    alternate: ENGINES.F3D,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  dae: {
    primary: ENGINES.BLENDER,
    alternate: ENGINES.F3D,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  stl: STL_RULE,
  stla: STL_RULE,
  stlb: STL_RULE,
  ply: {
    primary: ENGINES.BLENDER,
    alternate: ENGINES.F3D,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  bim: {
    primary: ENGINES.BLENDER,
    alternate: null,
    expectedUp: 'Z',
    viewerUnitScale: 1,
    space: 'file',
  },
  '3mf': {
    primary: ENGINES.F3D,
    alternate: ENGINES.FREECAD,
    expectedUp: 'Z',
    viewerUnitScale: 1,
    space: 'file',
  },
  amf: {
    primary: ENGINES.F3D,
    alternate: null,
    expectedUp: 'Z',
    viewerUnitScale: 1,
    space: 'file',
  },
  off: {
    primary: ENGINES.BLENDER,
    alternate: ENGINES.FREECAD,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
  '3ds': {
    primary: ENGINES.F3D,
    alternate: null,
    expectedUp: 'Z',
    viewerUnitScale: 1,
    space: 'file',
  },
  wrl: {
    primary: ENGINES.F3D,
    alternate: null,
    expectedUp: 'Y',
    viewerUnitScale: 1,
    space: 'file',
  },
};

export function normalizeExtension(filePath) {
  return extname(filePath).replace(/^\./, '').toLowerCase();
}

export function formatRule(filePath) {
  const ext = normalizeExtension(filePath);
  const rule = FORMAT_RULES[ext];
  if (!rule) {
    throw new Error(`当前三维视觉基准未启用或不支持该扩展名: .${ext} (${filePath})`);
  }
  return {extension: ext, ...rule};
}

export function supportedExtensions() {
  return Object.keys(FORMAT_RULES);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按格式默认上方向（Y-up 或 Z-up）返回四个标准正交视角的视线法向与上方向提示。
//       normal 指向相机（从目标中心指向相机位置），right = normalize(upHint × normal) 或正交化后的右向量。
export function canonicalViewAxes(upAxis = 'Y') {
  if (upAxis === 'Z') {
    // Z-up: Right = +X, Front(朝向相机) = -Y, Up = +Z
    return {
      iso: {normal: [1, -1, 1], upHint: [0, 0, 1]},
      front: {normal: [0, -1, 0], upHint: [0, 0, 1]},
      right: {normal: [1, 0, 0], upHint: [0, 0, 1]},
      top: {normal: [0, 0, 1], upHint: [0, 1, 0]},
    };
  }
  // Y-up: Right = +X, Front(朝向相机) = +Z, Up = +Y
  return {
    iso: {normal: [1, 1, 1], upHint: [0, 1, 0]},
    front: {normal: [0, 0, 1], upHint: [0, 1, 0]},
    right: {normal: [1, 0, 0], upHint: [0, 1, 0]},
    top: {normal: [0, 1, 0], upHint: [0, 0, -1]},
  };
}

export function orthonormalBasis(normalRaw, upHintRaw) {
  const norm = v => {
    const len = Math.hypot(v[0], v[1], v[2]);
    if (len < 1e-12) throw new Error('零向量无法正交归一化');
    return [v[0] / len, v[1] / len, v[2] / len];
  };
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const normal = norm(normalRaw);
  const right = norm(cross(upHintRaw, normal));
  const up = norm(cross(normal, right));
  return {right, up, normal};
}
