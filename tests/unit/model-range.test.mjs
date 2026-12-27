//////////////////////////////////////////////////////////////////////////
//Desc:  核对三维输入范围、跨段字符、依赖文件定位和错误传播。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {strToU8, zipSync} from 'fflate';
import {Importer, ImportSettings} from '../../source/engine/import/importer.js';
import {ImporterFile} from '../../source/engine/import/importerfiles.js';
import {ModelArchive} from '../../source/engine/io/modelarchive.js';
import {ReadJson} from '../../source/engine/io/modeljson.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  通过实际调度器载入主模型和依赖，拒绝整份原件请求。
//Params: [IN] inputs 文件名到内容的映射，首项为主文件，[IN] deny 可选拒绝读取的文件名
//Result: 返回模型和每次实际请求的范围，读取失败时拒绝。
async function importFiles(inputs, deny) {
    const loader = new Importer();
    const sources = new Map(), reads = [];
    let root = null, closed = 0;
    for (const [name, value] of Object.entries(inputs)) {
        const file = new ImporterFile(name, null, null);
        root ||= file;
        const content = typeof value === 'string' ? strToU8(value).buffer : value;
        file.SetContent(content);
        loader.fileList.AddFile(file);
        sources.set(content, {
            byteLength: content.byteLength,
            readAt(start, length) {
                if (deny === name) throw new Error('拒绝读取 ' + name);
                assert.ok(start >= 0 && length < content.byteLength && start + length <= content.byteLength);
                reads.push([name, start, length]);
                return content.slice(start, start + length);
            }
        });
    }
    loader.openInput = () => ({
        read(buffer, ranged) {
            assert.equal(ranged, true);
            return sources.get(buffer) ?? null;
        },
        close() { closed++; }
    });
    const importer = loader.importers.find(parser => parser.CanImportExtension(root.extension));
    try {
        const model = await new Promise((resolve, reject) => {
            loader.ImportLoadedMainFile({file: root, importer}, new ImportSettings(), {
                onImportSuccess: result => resolve(result.model),
                onImportError: error => reject(new Error(error.message))
            }).catch(reject);
        });
        return {model, reads};
    } finally {
        assert.equal(closed, 1);
    }
}

test('分段 STL 跨读取边界解析同一行的多个顶点和面结束标记', async () => {
    const text = 'solid IC\nfacet normal 0 0 1\nouter loop vertex 0 0 0 '.padEnd(16384, ' ') +
        'vertex 2 0 0 vertex 0 3 0 endloop endfacet\nendsolid IC';
    const {model} = await importFiles({'chip.stla': text});
    assert.equal(model.TriangleCount(), 1);
    const mesh = model.GetMesh(0);
    assert.equal(mesh.GetVertex(mesh.GetTriangle(0).v2).y, 3);
});

test('分段 STL 只用有效记录判定无头分色，不重复读取属性字', async () => {
    const buffer = new ArrayBuffer(84 + 3 * 50);
    const view = new DataView(buffer);
    view.setUint32(80, 3, true);
    for (const [i, word] of [58, 0x8000, 20083].entries()) {
        if (i !== 1) {
            [0,0,i, 1,0,i, 0,1,i].forEach((v, j) => view.setFloat32(96 + i * 50 + j * 4, v, true));
        }
        view.setUint16(132 + i * 50, word, true);
    }
    const {model, reads} = await importFiles({'panel.stlb': buffer});
    const mesh = model.GetMesh(0);
    assert.equal(mesh.TriangleCount(), 2);
    const colors = [0,1].map(i => model.GetMaterial(mesh.GetTriangle(i).mat).color);
    assert.deepEqual(colors.map(c => [c.r, c.g, c.b]), [[214,8,0], [156,156,156]]);
    for (const offset of [132,182,232]) {
        assert.equal(reads.filter(([, start, length]) => start <= offset && start + length > offset).length, 1);
    }
});

test('OBJ 与 MTL 按行读取，跨区间 UTF-8 和 CRLF 保留材质及顶点', async () => {
    const inputs = {
        'face.obj': 'mtllib face.mtl\r\nv 0 0 0\rv 2 0 0\nv 0 3 0\nusemtl 红色\nf 1 2 3',
        'face.mtl': '#' + 'x'.repeat(16377) + '\r\nnewmtl 红色\r\nKd 1 0 0\n'
    };
    const {model, reads} = await importFiles(inputs);
    assert.equal(model.TriangleCount(), 1);
    const mesh = model.GetMesh(0);
    const color = model.GetMaterial(mesh.GetTriangle(0).mat).color;
    assert.deepEqual([color.r, color.g, color.b], [255, 0, 0]);
    assert.equal(mesh.GetVertex(2).y, 3);
    assert.equal(reads.filter(r => r[0] === 'face.mtl').length, 3);
    await assert.rejects(importFiles(inputs, 'face.mtl'), /拒绝读取/);
});

test('glTF 文件逐标记解析，外部 BIN 仅取顶点视图', async () => {
    const json = {
        asset: {version: '2.0'}, scene: 0, scenes: [{nodes: [0]}], nodes: [{mesh: 0}],
        meshes: [{primitives: [{attributes: {POSITION: 0}}]}],
        buffers: [{uri: 'data.bin', byteLength: 4096}],
        bufferViews: [{buffer: 0, byteOffset: 256, byteLength: 36}],
        accessors: [{bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'}]
    };
    const data = new ArrayBuffer(4096);
    new Float32Array(data, 256, 9).set([0,0,0, 3,0,0, 0,4,0]);
    const {model, reads} = await importFiles({'face.gltf': JSON.stringify(json), 'data.bin': data});
    assert.equal(model.TriangleCount(), 1);
    assert.equal(model.GetMesh(0).GetVertex(1).x, 3);
    assert.deepEqual(reads.filter(r => r[0] === 'data.bin'), [['data.bin', 256, 36]]);
});

test('JSON 保留跨段转义、数值和特殊键，拒绝截断或尾随值', () => {
    const parse = text => {
        const raw = strToU8(text);
        return ReadJson({byteLength: raw.length, readAt: (i, n) => raw.slice(i, i+n).buffer});
    };
    for (let i = 16369; i <= 16390; i++) {
        const value = '{"__proto__":["' + 'x'.repeat(i) + '中\\"\\\\",null,1.23456e+01,false]}';
        assert.deepEqual(parse(value), JSON.parse(value));
    }
    for (const text of ['[1,]', '{"x":', 'null 1', '[1e]', '"abc']) assert.throws(() => parse(text));
});

test('压缩成员按需读取，重复访问重新取数，损坏时拒绝', () => {
    const bytes = zipSync({'a.model': [strToU8('model'), {level: 0}]}, {comment: 'comment'});
    let count = 0;
    const parts = ModelArchive({byteLength: bytes.length, readAt(i, n) {
        assert.ok(n < bytes.length);
        if (i === 37) count++;
        return bytes.slice(i, i+n).buffer;
    }});
    assert.equal(count, 0);
    assert.deepEqual(parts['a.model'], strToU8('model'));
    assert.deepEqual(parts['a.model'], strToU8('model'));
    assert.equal(count, 2);
    bytes[37] ^= 1;
    assert.throws(() => parts['a.model'], /校验失败/);
});
