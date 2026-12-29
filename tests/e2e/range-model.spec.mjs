//////////////////////////////////////////////////////////////////////////
//Desc:  通过正式导入调度和内核对比明文与范围输入的几何，禁止导入器获取整份原图。
import {readFileSync} from 'node:fs';
import {test, expect} from '@playwright/test';
import {strToU8, zipSync} from 'fflate';

//////////////////////////////////////////////////////////////////////////
//Desc:  以同样的数据分别运行本地和受控入口，检测越界、整图请求、遗漏释放与无关成员访问。
//Params: [IN] page 浏览器，[IN] name 文件名，[IN] bytes 文件正文
//        [IN] forbidden 禁止读取的正文区间，右端不包含
async function compare(page, name, bytes, forbidden = null) {
    await page.goto('/3d/website/index.html');
    await page.waitForFunction(() => Boolean(window.OV?.Engine));
    const result = await page.evaluate(async ({name, encoded, forbidden}) => {
        const e = window.OV.Engine;
        const content = Uint8Array.from(atob(encoded), c => c.charCodeAt(0)).buffer;
        const extension = name.split('.').pop();
        let reads = 0, closes = 0;
        const source = {
            sourceBuffer: content,
            byteLength: content.byteLength,
            readAt(offset, length) {
                if (offset < 0 || length < 0 || offset + length > content.byteLength ||
                    length === content.byteLength || (forbidden && offset < forbidden[1] && offset + length > forbidden[0])) {
                    throw new Error('导入器读取了禁止区间 ' + offset + ' + ' + length);
                }
                reads++;
                return content.slice(offset, offset + length);
            }
        };
        //////////////////////////////////////////////////////////////////////////
        //Desc:  用同一导入器路径对照面数、坐标、拓扑、材质和面积。
        //Params: [IN] ranged 是否使用受控输入
        //Result: 可直接比较的模型摘要。
        async function run(ranged) {
            const loader = new e.Importer();
            const importer = loader.importers.find(item => item.CanImportExtension(extension));
            if (ranged) loader.openInput = async () => ({
                read(buffer, byRange) {
                    if (buffer === null) return null;
                    if (!byRange) throw new Error('调度层要求整份明文');
                    return source;
                },
                close() { closes++; }
            });
            const model = await new Promise((resolve, reject) => {
                loader.ImportLoadedMainFile({file: {content, name, extension, path: name}, importer}, new e.ImportSettings(), {
                    onImportSuccess: result => resolve(result.model),
                    onImportError: error => reject(new Error(String(error.message)))
                }).catch(reject);
            });
            const mesh = model.GetMesh(0);
            const t = mesh.GetTriangle(0);
            return {
                count: model.MeshCount(), triangles: model.TriangleCount(), area: e.CalculateSurfaceArea(model),
                vertex: mesh.GetVertex(t.v0), face: [t.v0, t.v1, t.v2], color: model.GetMaterial(t.mat)?.color
            };
        }
        const local = await run(false);
        const ranged = await run(true);
        return {local, ranged, reads, closes};
    }, {name, encoded: Buffer.from(bytes).toString('base64'), forbidden});
    expect(result.ranged).toEqual(result.local);
    expect(result.ranged.triangles).toBeGreaterThan(0);
    // STEP、IGES 全部读取在工作线程进行，页面只转交源文件。
    if (/\.(step|igs)$/.test(name)) expect(result.reads).toBe(0);
    else expect(result.reads).toBeGreaterThan(1);
    expect(result.closes).toBe(1);
}

for (const name of ['iges-thin.igs', 'cone-seam.step', 'thread.step']) {
    test(name + ' 通过 OCCT 范围读取保留几何修正、面数与材质', async ({page}) => {
        // 线程里无法克隆函数，测试文件用相同的偏移校验替代服务端授权。
        await page.route('**/website/phoenix.js*', route => route.fulfill({
            contentType: 'text/javascript',
            body: `export function openKernelSource(buffer) {
                let next = 0;
                return {byteLength: buffer.byteLength, readAt(at, length) {
                    if (length >= buffer.byteLength || length > 16384 || at + length > buffer.byteLength) {
                        throw Error('OCCT 读取超出请求范围');
                    }
                    if (at !== next) throw Error('OCCT 重复扫描或跳读 ' + at + ' / ' + next);
                    next = at + length;
                    return buffer.slice(at, at + length);
                }, close() { if (next !== buffer.byteLength) throw Error('未读取完整的交换文件'); }};
            }`
        }));
        await compare(page, name, readFileSync('tests/fixtures/' + name));
    });
}

test('导出的 Rhino 三角形通过 openNURBS 按需读取，坐标、颜色和面数与明文一致', async ({page}) => {
    await page.goto('/3d/website/index.html');
    await page.waitForFunction(() => Boolean(window.OV?.Engine));
    const data = await page.evaluate(async () => {
        const e = window.OV.Engine;
        const obj = new e.ImporterObj();
        const content = new TextEncoder().encode('v 0 0 0\nv 2 0 0\nv 0 3 0\nf 1 2 3\n');
        await new Promise((resolve, reject) => obj.Import('triangle.obj', 'obj', content.buffer, {
            getDefaultMaterialColor: () => new e.RGBColor(150, 80, 30),
            getDefaultLineMaterialColor: () => new e.RGBColor(0, 0, 0),
            onSuccess: resolve, onError: () => reject(new Error(obj.GetErrorMessage())), onComplete() {}
        }));
        const files = await new Promise(resolve =>
            new e.Exporter3dm().Export(new e.ExporterModel(obj.GetModel()), e.FileFormat.Binary, resolve));
        return Array.from(new Uint8Array(files[0].GetBufferContent()));
    });
    await compare(page, 'triangle.3dm', data);
});

for (const path of ['ifc-slab.ifc', 'new900/022.fbx', 'new900/006.fbx']) {
    test('按需读取的几何及材质与本地一致 ' + path, async ({page}) => {
        await compare(page, path.split('/').pop(), readFileSync('tests/fixtures/' + path));
    });
}

test('3MF 只解压引用的模型和关系，跳过未使用的预览图正文', async ({page}) => {
    const data = zipSync({
        'unused.png': [new Uint8Array(64000).fill(90), {level: 0}],
        '_rels/.rels': strToU8('<Relationships><Relationship Target="/3D/main.model" Id="r" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
        '3D/main.model': strToU8('<model unit="millimeter"><resources><object id="1"><mesh><vertices>' +
            '<vertex x="0" y="0" z="0"/><vertex x="2" y="0" z="0"/><vertex x="0" y="3" z="0"/></vertices>' +
            '<triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>')
    });
    const start = 30 + 'unused.png'.length;
    await compare(page, 'assembly.3mf', data, [start, start + 64000]);
});

test('二进制 STL 不读取废弃的法线字段', async ({page}) => {
    const data = new Uint8Array(134);
    new DataView(data.buffer).setUint32(80, 1, true);
    new Float32Array(data.buffer, 96, 9).set([0,0,0, 2,0,0, 0,3,0]);
    await compare(page, 'mesh.stl', data, [84, 96]);
});
