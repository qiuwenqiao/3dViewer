import { Box3, BufferAttribute, BufferGeometry, LineBasicMaterial, LineSegments, Mesh, MeshLambertMaterial, MeshMatcapMaterial, DoubleSide, Sphere } from 'three';
import { RegionWorkRatio, StepRegionView } from './stepregionview.js';
import { CameraIsEqual3D } from '../engine/viewer/camera.js';
import { AddCoord3D, CoordDistance3D, SubCoord3D } from '../engine/geometry/coord3d.js';
import { Direction } from '../engine/geometry/geometry.js';

async function LocalAvailableMemory ()
{
    const response = await fetch ('/api/local-available-memory', {cache: 'no-store'});
    if (!response.ok) throw Error ('无法读取本机可用内存');
    return response.json ();
}

// 远端站点不能借用服务器的内存数值。宿主可提供本机采样回调，纯网页只能检查自身堆余量。
export class ModelOverview
{
    constructor (viewer, getAvailableMemory)
    {
        this.viewer = viewer;
        this.sample = getAvailableMemory;
        if (!this.sample && document.querySelector ('meta[name="local-memory-monitor"]') &&
            location.hostname === '127.0.0.1') this.sample = LocalAvailableMemory;
        this.status = document.createElement ('div');
        this.status.setAttribute ('role', 'status');
        this.cancelled = false;
    }

    async Show ({lines, triangles, colors, level = 'outline'})
    {
        const geometry = new BufferGeometry ();
        geometry.setAttribute ('position', new BufferAttribute (lines || triangles, 3));
        if (colors) geometry.setAttribute ('color', new BufferAttribute (colors, 3, true));
        const object = lines
            ? new LineSegments (geometry, new LineBasicMaterial ({color: 0x508aad}))
            : new Mesh (geometry, colors
                ? new MeshLambertMaterial ({vertexColors: true, flatShading: true, side: DoubleSide})
                : new MeshMatcapMaterial ({color: 0x93bad5, flatShading: true, side: DoubleSide}));
        // 各级预览共用原件坐标，只有首帧适窗。替换网格时保留当前相机和最终换算所需的初始视距。
        if (this.initial) this.viewer.ClearExtra ();
        this.object = object;
        this.viewer.AddExtraObject (object);
        if (!this.initial) {
            const sphere = new Box3 ().setFromObject (object).getBoundingSphere (new Sphere ());
            this.viewer.SetUpVector (Direction.Y, false);
            this.viewer.AdjustClippingPlanesToSphere (sphere);
            this.viewer.FitSphereToWindow (sphere, false);
            this.initial = this.viewer.GetCamera ().Clone ();
            document.body.append (this.status);
        }
        this.label = {outline: '整体轮廓', coarse: '粗略实体', medium: '中等精度模型'}[level];
        this.status.dataset.level = level;
        this.status.dataset.overview = 'drawing';
        this.status.textContent = this.label;
        // 留出一次实际绘制机会，不能让同一帧内的同步解析挡住轮廓。
        if (!document.hidden) await new Promise (resolve => {
            const done = () => {
                document.removeEventListener ('visibilitychange', done);
                resolve ();
            };
            document.addEventListener ('visibilitychange', done);
            requestAnimationFrame (() => requestAnimationFrame (done));
        });
    }

    // 系统余量需覆盖整个任务，主线程 JS 堆只核算在此展开的几何，不能把 Worker 的 WASM 堆计入两次。
    async WaitForDetail (estimate, heapEstimate = estimate, region = null)
    {
        for (;;) {
            if (this.cancelled) throw Error ('已取消加载模型细节');
            const heap = performance.memory;
            const free = this.sample ? await this.sample () : null;
            if (this.sample && (!Number.isFinite (free) || free < 0)) throw Error ('可用内存读数无效');
            // 预留其他进程增长空间。暂停后要求更多余量再继续，避免临界点反复切换。
            const ratio = this.status.dataset.overview === 'waiting' ? 0.6 : 0.75;
            if ((free === null || estimate <= free * ratio) &&
                (!heap?.jsHeapSizeLimit || heapEstimate <= (heap.jsHeapSizeLimit - heap.usedJSHeapSize) * ratio)) break;
            if (this.status.dataset.overview !== 'waiting') {
                this.status.dataset.overview = 'waiting';
                this.status.textContent = '当前显示' + this.label + '，可用内存恢复后将自动加载细节。';
                const button = document.createElement ('button');
                button.textContent = '取消加载';
                button.onclick = () => { this.cancelled = true; };
                this.status.append (button);
            }
            if (region) {
                const remaining = heap?.jsHeapSizeLimit ? heap.jsHeapSizeLimit - heap.usedJSHeapSize : Infinity;
                const available = Math.min (free ?? Infinity, remaining);
                if (!this.regions && available * RegionWorkRatio > region.minimum + region.indexBytes) {
                    this.regions = new StepRegionView (this.viewer, this.object, this.status, region);
                }
                this.regions?.Update (available);
            }
            await new Promise (resolve => setTimeout (resolve, this.regions ? 150 : 750));
        }
        this.regions?.Close ();
        this.regions = null;
        if (this.status.dataset.overview !== 'refining') {
            this.status.dataset.overview = 'refining';
            this.status.textContent = this.label + '，正在加载模型细节…';
        }
    }

    // 轮廓可能使用原件单位和近似边界，精细场景已经完成单位换算和重新取景。
    // 用两次适窗时的视距换算相机和焦点，保留用户相对于全图的平移、旋转和缩放。
    RestoreCamera (camera)
    {
        const fitted = this.viewer.GetCamera ();
        const distance = CoordDistance3D (this.initial.eye, this.initial.center);
        if (!(distance > 0)) return;
        const scale = CoordDistance3D (fitted.eye, fitted.center) / distance;
        const remap = p => AddCoord3D (fitted.center, SubCoord3D (p, this.initial.center).MultiplyScalar (scale));
        camera.eye = remap (camera.eye);
        camera.center = remap (camera.center);
        this.viewer.SetCamera (camera);
    }

    Close ()
    {
        this.regions?.Close ();
        this.regions = null;
        this.cancelled = true;
        this.status.remove ();
        this.viewer.ClearExtra ();
        const camera = this.viewer.GetCamera ();
        return this.initial && !CameraIsEqual3D (this.initial, camera) ? camera.Clone () : null;
    }
}
