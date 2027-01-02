//////////////////////////////////////////////////////////////////////////
//Desc:  提供导入器共用的文本、材质和多边形处理方法。
import { ShapeUtils, Vector2 } from 'three';
import { CrossVector3D, DotVector3D, SubCoord3D } from '../geometry/coord3d.js';
import { IsLower } from '../geometry/geometry.js';
import { PhongMaterial } from '../model/material.js';
import { RGBColor, IntegerToHexString } from '../model/color.js';
import { LoadExternalLibraryFromUrl } from '../io/externallibs.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  在三维空间选择四边形的对角线，保留投影后重合的折叠面。
//Params: [IN] points 按轮廓排列的四个顶点
//Result: 保持原绕序的局部索引，重复顶点产生的零面积面不输出
function TriangulateQuad (points)
{
    const [a, b, c, d] = points;
    const ac = SubCoord3D (c, a);
    const abc = CrossVector3D (SubCoord3D (b, a), ac);
    const acd = CrossVector3D (ac, SubCoord3D (d, a));
    // 首条对角线两侧法线反向时可能跨过凹口。垂直的两半仍是有效面。
    if (DotVector3D (abc, acd) >= 0 && abc.Length () > 0 && acd.Length () > 0) {
        return [[0, 1, 2], [0, 2, 3]];
    }
    const bd = SubCoord3D (d, b);
    const triangles = [];
    if (CrossVector3D (bd, SubCoord3D (a, b)).Length () > 0) {
        triangles.push ([0, 1, 3]);
    }
    if (CrossVector3D (SubCoord3D (c, b), bd).Length () > 0) {
        triangles.push ([1, 2, 3]);
    }
    return triangles;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  判断投影轮廓是否自交，区分穿越边与连接孔洞的往返桥边。
//Params: [IN] contour 按原绕序排列的平面顶点
//Result: 非相邻边内部相交或同向重复走过同一条边时返回 true
function HasCrossingEdges (contour)
{
    // 仅在常规耳切不完整时检查。桥边反向重合、端点相触都不应填平洞口。
    const count = contour.length;
    for (let i = 0; i < count; i++) {
        const a = contour[i], b = contour[(i + 1) % count];
        if (a.equals (b)) continue;
        for (let j = i + 2; j < count; j++) {
            const c = contour[j], d = contour[(j + 1) % count];
            if (a.equals (c) && b.equals (d)) return true;
            if (SignedArea (a, b, c) * SignedArea (a, b, d) < 0 &&
                SignedArea (c, d, a) * SignedArea (c, d, b) < 0) {
                return true;
            }
        }
    }
    return false;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  判断平面点相对有向边的位置。
//Params: [IN] p 边的起点
//        [IN] q 边的终点
//        [IN] r 待判断的点
//Result: 三角形有向面积的两倍，左侧为正，右侧为负，共线为零
function SignedArea (p, q, r)
{
    return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  对常规耳切未能完整覆盖的自交轮廓，按原面角顺序逐个剥离三角形。
//Params: [IN] contour 投影后的轮廓，不含重复的闭合点
//        [IN] clockwise 投影的整体绕序是否为顺时针
//Result: 保留原始面角索引的三角形列表
function TriangulateCrossedContour (contour, clockwise)
{
    const ring = contour.map ((_, i) => i);
    const triangles = [];
    const winding = clockwise ? -1 : 1;

    //////////////////////////////////////////////////////////////////////////
    //Desc:  以轮廓绕序为正方向判断三点的转向。
    //Params: [IN] a 起点索引
    //        [IN] b 中间点索引
    //        [IN] c 终点索引
    //Result: 有向面积的两倍，正值表示凸角，零表示共线
    function Turn (a, b, c)
    {
        return winding * SignedArea (contour[a], contour[b], contour[c]);
    }

    const convex = ring.map ((b, i) => Turn (ring.at (i - 1), b, ring[(i + 1) % ring.length]) > 0);
    const blockers = new Array (ring.length);
    let start = 0;
    let direction = 1;
    while (ring.length > 3) {
        const count = ring.length;
        let ear = -1;
        let collinear = -1;
        for (let step = 0; step < count; step++) {
            const i = (start + direction * step + count) % count;
            const a = ring.at (i - 1), b = ring[i], c = ring[(i + 1) % count];
            if (!convex[b]) {
                if (collinear < 0 && Turn (a, b, c) === 0) collinear = i;
                continue;
            }
            // 相邻边未变且阻挡点仍在时，无需为大轮廓反复检查同一个候选耳。
            if (convex[blockers[b]] === false) continue;
            blockers[b] = ring.find (p => !convex[p] && p !== a && p !== c &&
                Turn (a, b, p) >= 0 && Turn (b, c, p) >= 0 && Turn (c, a, p) >= 0);
            if (blockers[b] === undefined) {
                ear = i;
                break;
            }
        }
        // 自交轮廓可能不存在合法耳。先消去共线点，再沿原绕序选凸角；
        // 若剩余环的绕序已整体反转，仍从当前面角继续，确保每轮都能缩短轮廓。
        if (ear < 0) {
            ear = collinear;
            for (let step = 0; ear < 0 && step < count; step++) {
                const i = (start + step) % count;
                if (convex[ring[i]]) ear = i;
            }
            if (ear < 0) ear = start;
        }
        triangles.push ([ring.at (ear - 1), ring[ear], ring[(ear + 1) % count]]);
        convex[ring[ear]] = undefined;
        ring.splice (ear, 1);
        const size = ring.length;
        // 已剥离的凹口不再参与阻挡。下一轮跳过相邻角，遇到凹口则反向搜索，
        // 避免沿同一顶点连续切出跨越自交区域的长扇形。
        for (const i of [(ear + size - 1) % size, ear % size]) {
            blockers[ring[i]] = undefined;
            convex[ring[i]] ||= Turn (ring.at (i - 1), ring[i], ring[(i + 1) % size]) > 0;
        }
        start = (ear + (direction > 0 ? 1 : -2) + size) % size;
        if (!convex[ring[start]]) {
            start = (start + direction + size) % size;
            direction = -direction;
        }
    }
    triangles.push (ring);
    return triangles;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在三维空间拆分四边形，更多顶点的轮廓按最大投影面积三角化。
//Params: [IN] points 按轮廓排列的三维顶点
//Result: 每个三角形在原轮廓中的三个局部索引，供调用方同步读取面角属性
export function TriangulatePolygon (points)
{
    if (points.some (point => !point)) {
        throw new Error ('Invalid vertex index.');
    }
    if (points.length < 3) {
        return [];
    }
    if (points.length === 3) {
        return [[0, 1, 2]];
    }
    if (points.length === 4) {
        return TriangulateQuad (points);
    }

    // Newell 法线的最大分量对应投影后失真最小的平面，竖直面也可处理。
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < points.length; i++) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        nx += (a.y - b.y) * (a.z + b.z);
        ny += (a.z - b.z) * (a.x + b.x);
        nz += (a.x - b.x) * (a.y + b.y);
    }
    // 八字形轮廓两翼的有向面积可能完全抵消，此时用局部非共线边确定投影平面。
    if (nx === 0 && ny === 0 && nz === 0) {
        for (let i = 1; i + 1 < points.length; i++) {
            const normal = CrossVector3D (SubCoord3D (points[i], points[0]), SubCoord3D (points[i + 1], points[0]));
            if (normal.Length () > 0) {
                nx = normal.x;
                ny = normal.y;
                nz = normal.z;
                break;
            }
        }
    }
    const largest = Math.max (Math.abs (nx), Math.abs (ny), Math.abs (nz));
    const contour = points.map (p => {
        if (largest === Math.abs (nz)) return new Vector2 (p.x, p.y);
        if (largest === Math.abs (ny)) return new Vector2 (p.z, p.x);
        return new Vector2 (p.y, p.z);
    });
    const clockwise = ShapeUtils.isClockWise (contour);
    const triangles = ShapeUtils.triangulateShape (contour, []);
    if (triangles.length < contour.length - 2 && largest > 0 && HasCrossingEdges (contour)) {
        return TriangulateCrossedContour (contour, clockwise);
    }
    if (clockwise) {
        for (const indices of triangles) {
            indices.reverse ();
        }
    }
    return triangles;
}

export function NameFromLine (line, startIndex, commentChar)
{
	let name = line.substring (startIndex);
	let commentStart = name.indexOf (commentChar);
	if (commentStart !== -1) {
		name = name.substring (0, commentStart);
	}
	return name.trim ();
}

export function ParametersFromLine (line, commentChar)
{
	if (commentChar !== null) {
		let commentStart = line.indexOf (commentChar);
		if (commentStart !== -1) {
			line = line.substring (0, commentStart).trim ();
		}
	}
	return line.split (/\s+/u);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按 CR、LF 或 CRLF 逐行读取模型文本，忽略空行。
//Params: [IN] str 完整文本
//        [IN] onLine 接收去除首尾空白后的非空行
export function ReadLines (str, onLine)
{
	// 逐行匹配，避免为大型文本模型一次性分配全部行的数组。
	const lines = /[^\r\n]+/g;
	let match;
	while ((match = lines.exec (str)) !== null) {
		const line = match[0].trim ();
		if (line.length > 0) {
			onLine (line);
		}
	}
}

export function IsPowerOfTwo (x)
{
	return (x & (x - 1)) === 0;
}

export function NextPowerOfTwo (x)
{
	if (IsPowerOfTwo (x)) {
		return x;
	}
	let npot = Math.pow (2, Math.ceil (Math.log (x) / Math.log (2)));
	return parseInt (npot, 10);
}

export function UpdateMaterialTransparency (material)
{
	material.transparent = false;
	if (IsLower (material.opacity, 1.0)) {
		material.transparent = true;
	}
}

export class ColorToMaterialConverter
{
	constructor (model)
	{
		this.model = model;
		this.colorToMaterialIndex = new Map ();
	}

	GetMaterialIndex (r, g, b, a)
	{
		let colorKey =
			IntegerToHexString (r) +
			IntegerToHexString (g) +
			IntegerToHexString (b);
		let hasAlpha = (a !== undefined && a !== null);
		if (hasAlpha) {
			colorKey += IntegerToHexString (a);
		}

		if (this.colorToMaterialIndex.has (colorKey)) {
			return this.colorToMaterialIndex.get (colorKey);
		} else {
            let material = new PhongMaterial ();
            material.name = colorKey.toUpperCase ();
            material.color = new RGBColor (r, g, b);
            if (hasAlpha && a < 255) {
                material.opacity = a / 255.0;
                UpdateMaterialTransparency (material);
            }
            let materialIndex = this.model.AddMaterial (material);
            this.colorToMaterialIndex.set (colorKey, materialIndex);
            return materialIndex;
		}
	}
}

export async function CreateOcctWorker ()
{
    return new Worker ('../libs/occt/occt-import-js-worker.js?v=8.0.2-17');
}

export function LoadExternalLibrary (libraryName)
{
	if (libraryName === 'rhino3dm') {
		return LoadExternalLibraryFromUrl ('../libs/rhino3dm.min.js?v=9.3.0-beta.0-5');
	} else if (libraryName === 'webifc') {
		return LoadExternalLibraryFromUrl ('../libs/web-ifc-api-browser.js?v=0.0.81-6');
	} else if (libraryName === 'draco3d') {
		return LoadExternalLibraryFromUrl ('../libs/draco_decoder_nodejs.js');
	} else {
		return null;
	}
}
