//////////////////////////////////////////////////////////////////////////
//Desc:  提供导入器共用的文本、材质和多边形处理方法。
import { ShapeUtils, Vector2 } from 'three';
import { IsLower } from '../geometry/geometry.js';
import { PhongMaterial } from '../model/material.js';
import { RGBColor, IntegerToHexString } from '../model/color.js';
import { LoadExternalLibraryFromUrl } from '../io/externallibs.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  将简单多边形投影到面积最大的坐标平面，按原绕序三角化。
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

    // Newell 法线的最大分量对应投影后失真最小的平面，竖直面也可处理。
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < points.length; i++) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        nx += (a.y - b.y) * (a.z + b.z);
        ny += (a.z - b.z) * (a.x + b.x);
        nz += (a.x - b.x) * (a.y + b.y);
    }
    const largest = Math.max (Math.abs (nx), Math.abs (ny), Math.abs (nz));
    const contour = points.map (p => {
        if (largest === Math.abs (nz)) return new Vector2 (p.x, p.y);
        if (largest === Math.abs (ny)) return new Vector2 (p.z, p.x);
        return new Vector2 (p.y, p.z);
    });
    const clockwise = ShapeUtils.isClockWise (contour);
    const triangles = ShapeUtils.triangulateShape (contour, []);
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
    return new Worker ('../libs/occt/occt-import-js-worker.js');
}

export function LoadExternalLibrary (libraryName)
{
	if (libraryName === 'rhino3dm') {
		return LoadExternalLibraryFromUrl ('../libs/rhino3dm.min.js');
	} else if (libraryName === 'webifc') {
		return LoadExternalLibraryFromUrl ('../libs/web-ifc-api-browser.js');
	} else if (libraryName === 'draco3d') {
		return LoadExternalLibraryFromUrl ('../libs/draco_decoder_nodejs.js');
	} else {
		return null;
	}
}
