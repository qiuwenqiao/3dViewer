import { Box3, BufferAttribute, BufferGeometry, Color, DoubleSide, Frustum, Group, Matrix4, Mesh, MeshLambertMaterial, Raycaster, Vector3 } from 'three';
import { DisposeThreeObjects } from '../engine/threejs/threeutils.js';

// 一次只解析一块，为网格驻留和其他程序保留余量。
export const RegionWorkRatio = 0.55;

// 只缓存本次打开的普通文件网格。受控输入不进入 IndexedDB。
class RegionCache
{
    constructor ()
    {
        this.name = 'step-regions-' + crypto.randomUUID ();
        this.close = () => {
            window.removeEventListener ('pagehide', this.close);
            this.closed = true;
            this.db?.close ();
            indexedDB.deleteDatabase (this.name);
        };
        window.addEventListener ('pagehide', this.close);
        this.ready = new Promise ((resolve, reject) => {
            const request = indexedDB.open (this.name, 1);
            request.onupgradeneeded = () => request.result.createObjectStore ('meshes');
            request.onerror = () => reject (request.error);
            request.onsuccess = () => {
                this.db = request.result;
                if (this.closed) this.db.close ();
                resolve ();
            };
        }).catch (error => this.Disable (error));
    }

    Disable (error)
    {
        console.warn ('局部网格缓存不可用', error);
        this.close ();
    }

    async Access (index, meshes)
    {
        await this.ready;
        if (this.closed) return;
        try {
            return await new Promise ((resolve, reject) => {
                const tx = this.db.transaction ('meshes', meshes ? 'readwrite' : 'readonly');
                const store = tx.objectStore ('meshes');
                const request = meshes ? store.put (meshes, index) : store.get (index);
                tx.oncomplete = () => resolve (request.result);
                tx.onabort = () => reject (tx.error);
            });
        } catch (error) {
            this.Disable (error);
        }
    }
}

// 局部细化始终附着在预览上。整模的量测、导出和完成通知仍由正常导入流程负责。
export class StepRegionView
{
    constructor (viewer, base, status, {worker, cache, minimum})
    {
        this.viewer = viewer;
        this.base = base;
        this.status = status;
        this.worker = worker;
        this.minimum = minimum;
        this.loaded = new Map ();
        this.failed = new Map ();
        this.note = document.createElement ('span');
        status.insertBefore (this.note, status.querySelector ('button'));
        this.cacheable = cache && window.isSecureContext && typeof crypto.randomUUID === 'function' && window.indexedDB;
        this.receive = ({data}) => {
            if (!data.region || data.overview) return;
            if (data.plan) {
                this.plan = data.plan.map ((part, index) => ({
                    ...part, index, box: new Box3 (new Vector3 (...part.min), new Vector3 (...part.max))
                }));
            } else if (data.index === undefined) {
                this.note.textContent = ' 局部细化失败，保留当前预览。';
                console.warn ('STEP 区域索引失败', data.error);
            } else if (this.pending?.index === data.index) {
                this.pending.result = data;
            }
        };
        worker.addEventListener ('message', this.receive);
        worker.postMessage ({plan: true});
    }

    // 使用当前实际投影，兼容透视、正交、旋转和平移。屏幕占比小的块保留预览。
    Visible ()
    {
        const camera = this.viewer.camera;
        camera.updateMatrixWorld ();
        const matrix = new Matrix4 ().multiplyMatrices (camera.projectionMatrix, camera.matrixWorldInverse);
        if (this.projection?.equals (matrix)) return this.visible;
        this.projection = matrix;
        const frustum = new Frustum ().setFromProjectionMatrix (matrix);
        // 对准的是哪一面由实际三角形决定。仅比较包围盒会优先细化被外壳挡住的小孔。
        const ray = new Raycaster ();
        ray.setFromCamera ({x: 0, y: 0}, camera);
        const hit = ray.intersectObject (this.base, true)[0];
        const focus = hit?.object === this.base
            ? this.plan.find (part => part.ranges.some (([first, end]) => first <= hit.face.a && hit.face.a < end))
            : this.plan[hit?.object.parent.userData.regionIndex];
        const visible = [];
        for (const part of this.plan) {
            if (part === focus) {
                part.priority = -Infinity;
                visible.push (part);
                continue;
            }
            if (!frustum.intersectsBox (part.box)) continue;
            const screen = part.box.clone ().applyMatrix4 (matrix);
            const span = Math.max (screen.max.x - screen.min.x, screen.max.y - screen.min.y);
            const center = screen.getCenter (new Vector3 ());
            if (span < 0.25 && Math.hypot (center.x, center.y) > span) continue;
            // 环形面可能包围整个视口，避免它们压过焦点附近的零件。
            part.priority = Math.hypot (center.x, center.y) / Math.min (1, span || 1) + span * 0.1 + center.z * 0.1;
            visible.push (part);
        }
        this.visible = visible.sort ((a, b) => a.priority - b.priority);
        return this.visible;
    }

    Add (part, meshes)
    {
        const group = new Group ();
        group.userData.regionIndex = part.index;
        group.matrix.fromArray (part.matrix);
        group.matrixAutoUpdate = false;
        const material = new MeshLambertMaterial ({color: new Color (...part.color), side: DoubleSide});
        for (const {position, normal, index} of meshes) {
            const geometry = new BufferGeometry ();
            geometry.setAttribute ('position', new BufferAttribute (position, 3));
            geometry.setIndex (new BufferAttribute (index, 1));
            if (normal) geometry.setAttribute ('normal', new BufferAttribute (normal, 3));
            else geometry.computeVertexNormals ();
            group.add (new Mesh (geometry, material));
        }
        this.loaded.set (part.index, group);
        this.base.add (group);
    }

    Remove (index)
    {
        const group = this.loaded.get (index);
        this.base.remove (group);
        DisposeThreeObjects (group);
        this.loaded.delete (index);
    }

    // 仅剔除已成功替换的预览三角形。回收后恢复原范围，无需重新生成粗网格。
    Draw ()
    {
        const geometry = this.base.geometry, count = geometry.attributes.position.count;
        if (!geometry.index) geometry.setIndex (new BufferAttribute (new Uint32Array (count), 1));
        const ranges = [];
        for (const index of this.loaded.keys ()) ranges.push (...this.plan[index].ranges);
        ranges.sort ((a, b) => a[0] - b[0]);
        const array = geometry.index.array;
        let offset = 0, pos = 0;
        for (const [first, end] of ranges) {
            while (pos < first) array[offset++] = pos++;
            pos = end;
        }
        while (pos < count) array[offset++] = pos++;
        geometry.index.needsUpdate = true;
        geometry.setDrawRange (0, offset);
        this.viewer.Render ();
    }

    async Request (part, limit)
    {
        const index = part.index;
        const pending = this.pending = {index, limit};
        if (part.cached) {
            const meshes = await this.cache.Access (index);
            if (pending !== this.pending) return;
            if (meshes) {
                pending.result = {meshes};
                return;
            }
            part.cached = false;
        }
        this.worker.postMessage ({index, limit});
    }

    Update (available)
    {
        if (!this.plan) return;
        // 驻留网格（含显存副本）另占最多 15%。
        const limit = Math.floor (available * RegionWorkRatio);
        let remaining = available * 0.15 - this.base.geometry.attributes.position.count * 4;
        const selected = new Set ();
        let next = null;
        for (const part of this.Visible ()) {
            const {index, estimate, bytes} = part;
            if (this.failed.get (index) >= limit) continue;
            // 在途任务已消耗部分余量，不能再按启动前的完整开销重复扣减。
            if (index !== this.pending?.index && !part.cached && !this.loaded.has (index) &&
                estimate + this.minimum > limit) continue;
            if (remaining <= 0 || (bytes && bytes > remaining)) continue;
            selected.add (index);
            if (bytes) remaining -= bytes;
            if (!next && !this.loaded.has (index)) next = part;
        }
        let changed = false;
        for (const index of this.loaded.keys ()) {
            if (selected.has (index)) continue;
            this.Remove (index);
            changed = true;
        }
        if (this.pending) {
            const {index, result, limit: previous} = this.pending;
            if (!selected.has (index) || available < previous * 0.8 || (next?.priority === -Infinity && next.index !== index && !result)) {
                this.worker.postMessage ({cancelRegion: true});
                this.pending = null;
            } else if (result) {
                const part = this.plan[index];
                this.pending = null;
                if (result.error) {
                    this.failed.set (index, /内存/.test (result.error) ? previous * 1.25 : Infinity);
                    console.warn ('STEP 局部网格保留预览', index, result.error);
                } else {
                    const {meshes} = result;
                    const bytes = meshes.reduce ((n, m) => n + m.position.byteLength * 2 + m.index.byteLength, 0) * 2;
                    if (bytes <= remaining + (part.bytes || 0)) {
                        this.Add (part, meshes);
                        changed = true;
                        if (this.cacheable && !part.cached) {
                            this.cache ??= new RegionCache ();
                            this.cache.Access (index, meshes);
                            part.cached = true;
                        }
                    }
                    part.bytes = bytes;
                }
            }
        } else if (next) {
            this.Request (next, limit);
        }
        if (changed) this.Draw ();
        const message = this.loaded.size ? ' 已精细显示 ' + this.loaded.size + ' 个局部区域。'
            : this.pending ? ' 正在加载视野内的细节…' : limit < this.minimum ? ' 内存不足，已释放局部网格。'
                : ' 放大局部可按可用内存加载细节。';
        if (this.note.textContent !== message) this.note.textContent = message;
    }

    Close ()
    {
        this.worker.removeEventListener ('message', this.receive);
        this.pending = null;
        this.cache?.close ();
        this.note.remove ();
        for (const index of this.loaded.keys ()) this.Remove (index);
        if (this.base.geometry.index) this.Draw ();
    }
}
