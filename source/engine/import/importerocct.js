//////////////////////////////////////////////////////////////////////////
//Desc:  将 OCCT 解析的 STEP、IGES 和 BREP 装配、网格与面材质导入查看器。
import { Direction } from '../geometry/geometry.js';
import { isOutOfMemoryError, OUT_OF_MEMORY_ERROR } from '../../../libs/phoenix/view-key.js';
import { Node } from '../model/node.js';
import { Mesh } from '../model/mesh.js';
import { Triangle } from '../model/triangle.js';
import { Coord3D } from '../geometry/coord3d.js';
import { LinearToSRGB, RGBColorFromFloatComponents } from '../model/color.js';
import { ConvertThreeGeometryToMesh } from '../threejs/threeutils.js';
import { ImporterBase } from './importerbase.js';
import { ImportIgesCurves } from './igescurves.js';
import { ColorToMaterialConverter, CreateOcctWorker } from './importerutils.js';
import { Unit } from '../model/unit.js';
import { Loc } from '../core/localization.js';

// 解析线程已经生成逐顶点法线和索引。保留原始数组，按需为测量和导出读取几何，
// 避免同时持有数千万个坐标、三角形对象以及按面角展开的绘制副本。
class IndexedPartMesh extends Mesh
{
    constructor (positions, normals, indices, ranges)
    {
        super ();
        this.indexedFaces = {positions, normals, indices, ranges};
    }

    VertexCount () { return this.indexedFaces.positions.length / 3; }
    NormalCount () { return this.VertexCount (); }
    TriangleCount () { return this.indexedFaces.indices.length / 3; }

    GetVertex (i)
    {
        const p = this.indexedFaces.positions;
        return new Coord3D (p[3*i], p[3*i+1], p[3*i+2]);
    }

    GetNormal (i)
    {
        const n = this.indexedFaces.normals;
        return new Coord3D (n[3*i], n[3*i+1], n[3*i+2]);
    }

    SetVertex (i, p) { this.indexedFaces.positions.set ([p.x, p.y, p.z], 3*i); }
    SetNormal (i, n) { this.indexedFaces.normals.set ([n.x, n.y, n.z], 3*i); }

    GetTriangle (i)
    {
        const {indices, ranges} = this.indexedFaces;
        let lo = 0, hi = ranges.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (ranges[mid].last < i) lo = mid + 1;
            else hi = mid;
        }
        const t = new Triangle (indices[3*i], indices[3*i+1], indices[3*i+2]);
        t.SetNormals (t.v0, t.v1, t.v2);
        t.SetMaterial (ranges[lo].mat);
        t.curve = 0;
        return t;
    }

    EnumerateVertices (visit)
    {
        for (let i = 0; i < this.VertexCount (); i++) visit (this.GetVertex (i));
    }

    EnumerateTriangleVertexIndices (visit)
    {
        const {indices} = this.indexedFaces;
        for (let i = 0; i < indices.length; i += 3) visit (indices[i], indices[i+1], indices[i+2]);
    }

    EnumerateTriangleVertices (visit)
    {
        this.EnumerateTriangleVertexIndices ((a, b, c) => visit (this.GetVertex (a), this.GetVertex (b), this.GetVertex (c)));
    }
}

// 只接收法线与位置共用索引、材质完整且不需要按相机重排的纯色面。
function CanKeepIndices (source)
{
    const {position, normal, color, uv} = source.attributes;
    if (!(position.array instanceof Float32Array) || !(normal?.array instanceof Float32Array) ||
        !(source.index?.array instanceof Uint32Array) || position.array.length !== normal.array.length ||
        (position.itemSize ?? 3) !== 3 || (normal.itemSize ?? 3) !== 3 || color || uv ||
        source.displayOpacity !== undefined || source.threadRanges?.length || source.images?.length ||
        source.lineEnds?.length || !source.brep_faces?.length) return false;
    let next = 0;
    for (const face of source.brep_faces) {
        if (!face.color || face.first !== next || face.last < next || (face.alpha ?? 255) < 255 ||
            (face.color[3] ?? 1) < 1) return false;
        next = face.last + 1;
    }
    return next * 3 === source.index.array.length;
}

export class ImporterOcct extends ImporterBase
{
    constructor ()
    {
        super ();
		this.worker = null;
    }

    CanImportExtension (extension)
    {
        return extension === 'stp' || extension === 'step' || extension === 'igs' || extension === 'iges' || extension === 'brp' || extension === 'brep';
    }

    GetUpDirection ()
    {
        return Direction.Y;
    }

	ClearContent ()
	{
        if (this.worker !== null) {
            this.worker.terminate ();
            this.worker = null;
        }
	}

    SetWorkerError (event, fallback)
    {
        this.SetError (isOutOfMemoryError (event?.error || event?.message) ? OUT_OF_MEMORY_ERROR : fallback);
    }

    ResetContent ()
    {
        this.worker = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  调用 OCCT 工作线程生成网格，补齐 STEP 样式及 IGES 独立线点。
    //Params: [IN] fileContent 本地模型字节或受控范围句柄
    //        [IN] onFinish 解析结束回调
    ImportContent (fileContent, onFinish)
    {
        CreateOcctWorker ().then ((worker) => {
            this.worker = worker;
            let checkMemory = null;
            this.worker.addEventListener ('message', async (ev) => {
                if (ev.data.overview) {
                    try {
                        const {lines, bytes, boundaryPairs} = ev.data;
                        // OCCT 工作集与导出的网格会同时存在。密集孔面按实测峰值为每对边界
                        // 额外预估 2 KiB，这是网格化前的经验值，返回后再按实际三角面数复查。
                        const kernelBytes = bytes * 80 + boundaryPairs * 2048;
                        const meshBytes = lines.byteLength * 128;
                        checkMemory = await this.callbacks.onOverview ({lines}, kernelBytes + meshBytes, bytes + meshBytes);
                        worker.postMessage ({resume: true});
                    } catch (error) {
                        this.ClearContent ();
                        this.SetError (error.message);
                        onFinish ();
                    }
                    return;
                }
                this.ClearContent ();
                if (format === 'step' && ev.data.success) {
                    // OCCT 同步调用返回时，其他程序可能已占用内存。按实际面数复查 JS 展开和绘制开销。
                    if (checkMemory) {
                        try {
                            let estimate = 0;
                            for (const mesh of ev.data.meshes) {
                                const triangles = mesh.index.array.length / 3;
                                estimate += triangles * (CanKeepIndices (mesh) ? 64 : 768);
                            }
                            await checkMemory (estimate);
                        } catch (error) {
                            this.SetError (error.message);
                            onFinish ();
                            return;
                        }
                    }
                    // 装配件端面可能与安装面等深。按实例次序覆盖，避免材质创建顺序决定遮挡。
                    // 透明面仍需由渲染器按相机距离排序。
                    for (const [index, mesh] of ev.data.meshes.entries ()) {
                        if (mesh.alpha == null && !mesh.brep_faces.some (face => face.alpha != null)) mesh.renderOrder = index;
                    }
                }
                this.ImportResultJson (ev.data, onFinish);
            });
            this.worker.addEventListener ('error', (ev) => {
                this.SetWorkerError (ev, Loc ('Failed to load occt-import-js.'));
                onFinish ();
            });

            let format = null;
            if (this.extension === 'stp' || this.extension === 'step') {
                format = 'step';
            } else if (this.extension === 'igs' || this.extension === 'iges') {
                format = 'iges';
            } else if (this.extension === 'brp' || this.extension === 'brep') {
                format = 'brep';
            } else {
                onFinish ();
                return;
            }

            if (format === 'step' || format === 'iges') {
                this.model.SetUnit (Unit.Millimeter);
            }

            let params = {
                linearUnit: 'millimeter',
                linearDeflectionType: 'bounding_box_ratio',
                linearDeflection: 0.001,
                // 螺旋 B 样条可能满足弦高限制却在中段塌缩，需同时限制法向转角。
                angularDeflection: format === 'step' ? 0.2 : 0.5
            };
            // 文件句柄不能跨线程。主线程只交付输入，所有格式处理都在持有句柄的工作线程完成。
            this.worker.postMessage ({format, buffer: fileContent.sourceBuffer ?? fileContent, params, overview: Boolean (this.callbacks.onOverview), stepFiles: this.callbacks.stepFiles});
        }).catch ((error) => {
            this.SetError (isOutOfMemoryError (error) ? OUT_OF_MEMORY_ERROR : (error.message || Loc ('Failed to load occt-import-js.')));
            onFinish ();
        });
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  合并工作线程的面网格和独立线点，将解析异常传回加载队列。
    //Params: [IN] resultContent OCCT 工作线程结果
    //        [IN] onFinish 完成回调
    ImportResultJson (resultContent, onFinish)
    {
        try {
            if (resultContent.error) {
                this.SetError (resultContent.error);
            } else {
                const materials = new ColorToMaterialConverter (this.model);
                if (resultContent.success) {
                    this.ImportNode (resultContent, resultContent.root, this.model.GetRootNode (), materials);
                }
                if (resultContent.curves) ImportIgesCurves (this.model, materials, resultContent.curves);
            }
        } catch (error) {
            this.SetError (isOutOfMemoryError (error) ? OUT_OF_MEMORY_ERROR : error.message);
        }
        onFinish ();
    }

    ImportNode (resultContent, occtNode, parentNode, colorToMaterial)
    {
        for (let nodeMeshIndex of occtNode.meshes) {
            let occtMesh = resultContent.meshes[nodeMeshIndex];
            let mesh = this.ImportMesh (occtMesh, colorToMaterial);
            let meshIndex = this.model.AddMesh (mesh);
            parentNode.AddMeshIndex (meshIndex);
        }
        for (let childOcctNode of occtNode.children) {
            let childNode = new Node ();
            childNode.SetName (childOcctNode.name);
            parentNode.AddChildNode (childNode);
            this.ImportNode (resultContent, childOcctNode, childNode, colorToMaterial);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将 OCCT 线性颜色还原为查看器材质使用的 sRGB 字节。
    //Params: [IN] source 带线性 RGB 和可选不透明度字节的实体或面
    //        [IN/OUT] colorToMaterial 当前模型的材质缓存
    //Result: 模型中的材质索引
    GetMaterialIndex (source, colorToMaterial)
    {
        // 必须先转色再量化，否则暗色分量可能被提前舍入为零。
        const color = RGBColorFromFloatComponents (...source.color.map (LinearToSRGB));
        return colorToMaterial.GetMaterialIndex (color.r, color.g, color.b, source.alpha);
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  导入实体网格并按 OCCT 的三角形区间覆盖单独指定的面材质。
    //Params: [IN] occtMesh 带面分组的三角网格
    //        [IN/OUT] colorToMaterial 当前模型的材质缓存
    //Result: 已分配材质的网格
    ImportMesh (occtMesh, colorToMaterial)
    {
        if (CanKeepIndices (occtMesh)) {
            const ranges = occtMesh.brep_faces.map (face => ({
                first: face.first, last: face.last, mat: this.GetMaterialIndex (face, colorToMaterial)
            }));
            const mesh = new IndexedPartMesh (occtMesh.attributes.position.array, occtMesh.attributes.normal.array,
                occtMesh.index.array, ranges);
            if (occtMesh.renderOrder !== undefined) mesh.renderOrder = occtMesh.renderOrder;
            if (occtMesh.name) mesh.SetName (occtMesh.name);
            return mesh;
        }
        let materialIndex = null;
        if (occtMesh.color) {
            materialIndex = this.GetMaterialIndex (occtMesh, colorToMaterial);
        }
        let mesh = ConvertThreeGeometryToMesh (occtMesh, materialIndex, null);
        if (occtMesh.renderOrder !== undefined) mesh.renderOrder = occtMesh.renderOrder;
        if (occtMesh.name) {
            mesh.SetName (occtMesh.name);
        }
        for (let brepFace of occtMesh.brep_faces) {
            if (brepFace.color === null) {
                continue;
            }
            let faceMaterialIndex = this.GetMaterialIndex (brepFace, colorToMaterial);
            for (let i = brepFace.first; i <= brepFace.last; i++) {
                let triangle = mesh.GetTriangle (i);
                triangle.SetMaterial (faceMaterialIndex);
            }
        }
        return mesh;
    }
}
