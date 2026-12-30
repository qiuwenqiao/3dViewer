//////////////////////////////////////////////////////////////////////////
//Desc:  验证范围输入保留真实几何，且导入器不会请求未使用的二进制数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import {Importer, ImportErrorCode} from '../../source/engine/import/importer.js';
import {ImporterGltf} from '../../source/engine/import/importergltf.js';
import {RGBColor} from '../../source/engine/model/color.js';
import {openInput} from '../../website/phoenix.js';
import {logicalSize, requestGrant} from '../../libs/phoenix/preview-key.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  生成含前后填充的三角形缓冲，顶点只占中间 36 字节。
//Params: [IN] offset 顶点视图相对 BIN 块的偏移
//Result: 可按范围读取的 GLB 和实际读取记录。
function triangle(offset) {
    const gltf = {
        asset: {version: '2.0'}, scene: 0, scenes: [{nodes: [0]}], nodes: [{mesh: 0}],
        meshes: [{primitives: [{attributes: {POSITION: 0}}]}],
        buffers: [{byteLength: 4096}], bufferViews: [{buffer: 0, byteOffset: offset, byteLength: 36}],
        accessors: [{bufferView: 0, componentType: 5126, count: 3, type: 'VEC3'}],
    };
    const json = new TextEncoder().encode(JSON.stringify(gltf));
    const size = (json.length + 3) & ~3;
    const start = 28 + size;
    const file = new ArrayBuffer(start + 4096);
    new Uint32Array(file, 0, 5).set([0x46546c67, 2, file.byteLength, size, 0x4e4f534a]);
    new Uint8Array(file, 20, size).fill(32).set(json);
    new Uint32Array(file, start - 8, 2).set([4096, 0x004e4942]);
    new Float32Array(file, start + 128, 9).set([0,0,0, 2,0,0, 0,3,0]);
    const reads = [];
    const input = {byteLength: file.byteLength, readAt(at, length) {
        reads.push([at, length]);
        return file.slice(at, at + length);
    }};
    return {file, input, reads, start};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  通过正式 GLB 导入器解析，记录异常而不使用替代模型。
//Params: [IN] input 范围输入或明文
//Result: 第一个网格，解析失败时拒绝。
function parse(input) {
    const importer = new ImporterGltf();
    return new Promise((resolve, reject) => importer.Import('test.glb', 'glb', input, {
        getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
        getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
        onSuccess: () => resolve(importer.GetModel().GetMesh(0)),
        onError: () => reject(new Error(importer.GetErrorMessage())),
        onComplete: () => importer.Clear(),
    }));
}

test('GLB 只读头部、JSON 和引用的顶点，明文与范围输入的三角形一致', async () => {
    const {file, input, reads, start} = triangle(128);
    assert.equal(await openInput([{content: file}]), null);
    const mesh = await parse(input);
    const plain = await parse(file);
    assert.equal(mesh.TriangleCount(), 1);
    assert.equal(mesh.GetVertex(2).y, 3);
    assert.deepEqual(mesh.GetVertex(1), plain.GetVertex(1));
    assert.deepEqual(reads, [[0, 12], [12, 8], [20, start - 28], [start - 8, 8], [start + 128, 36]]);
});

test('GLB 越界视图在请求二进制数据前被拒绝', async () => {
    const {input, reads, start} = triangle(4092);
    await assert.rejects(parse(input));
    assert.ok(reads.every(([at, size]) => at + size <= start));
});

test('伴随文件与转换 GLB 分别申请授权，拒绝后释放临时密钥', async t => {
    let freed = 0;
    const paths = [];
    t.mock.method(globalThis, 'fetch', async path => {
        paths.push(path);
        return new Response(null, {status: 403});
    });
    class Key {
        public_key() { return new Uint8Array(32); }
        free() { freed++; }
    }
    const data = new Uint8Array(577);
    data.set(new TextEncoder().encode('SWZPHX01'));
    data[8] = 1;
    for (const id of [7, 0xffffffff]) {
        new DataView(data.buffer).setUint32(28, id, true);
        await assert.rejects(requestGrant(data, Key), /权限/);
    }
    const base = '/api/preview-sessions/' + '0'.repeat(32);
    assert.deepEqual(paths, [base + '/files/f7', base + '/glb']);
    assert.equal(freed, 2);
});
test('压缩模型和派生 GLB 按原件大小校验，授权时沿用整文件压缩协议', async t => {
    const data = new Uint8Array(64 + 512 + 100);
    data.set(new TextEncoder().encode('SWZPHX03'));
    const view = new DataView(data.buffer);
    view.setUint32(8, 300000, true);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        requests.push([url.split('/').at(-1), options.headers['X-SWZ-CAD-Compression']]);
        return new Response(new Uint8Array(72));
    });
    class Key {
        public_key() { return new Uint8Array(32); }
        free() {}
    }
    for (const id of [7, 0xffffffff]) {
        view.setUint32(28, id, true);
        await requestGrant(data, Key);
    }
    await assert.rejects(requestGrant(data.subarray(0, 64 + 512), Key), /长度/);
    assert.deepEqual(requests, [['f7', 'zstd-frame-v1'], ['glb', 'zstd-frame-v1']]);
});

test('受控导入失败保留授权原因，拒绝后不调用模型解析器', async () => {
    const loader = new Importer();
    const file = {name: 'test.glb', extension: 'glb', content: new ArrayBuffer(8)};
    loader.openInput = async () => { throw new Error('授权已失效'); };
    let failure;
    await loader.ImportLoadedMainFile({file, importer: {Import: () => assert.fail('未经授权不得导入')}}, {}, {
        onImportError: error => { failure = error; },
    });
    assert.equal(failure.code, ImportErrorCode.ImportFailed);
    assert.equal(failure.message, '授权已失效');
});

test('分块包只接受本次会话前缀，按文件和派生 GLB 分别向 grant 申请 80 字节信封', async t => {
    const bytes = new Uint8Array(64 + 64 + 25);
    const view = new DataView(bytes.buffer);
    bytes.set(new TextEncoder().encode('SWZ3DS01'));
    bytes[8] = 1;
    bytes.set(new TextEncoder().encode('SWZ3DP01'), 64);
    bytes.fill(0x35, 72, 88);
    view.setUint32(88, 1, true);
    view.setUint32(96, 65536, true);
    view.setUint32(100, 1, true);
    view.setUint32(132, 1, true);
    assert.equal(logicalSize(bytes), 1);
    assert.throws(() => logicalSize(bytes.subarray(64)), /会话/);
    assert.throws(() => logicalSize(bytes.subarray(0, -1)), /长度/);
    let freed = 0;
    class Key {
        public_key() { return new Uint8Array(32); }
        free() { freed++; }
    }
    const paths = [];
    const expires = Math.floor(Date.now() / 1000) + 60;
    t.mock.method(globalThis, 'fetch', async (path, options) => {
        paths.push(path);
        assert.equal(options.method, 'POST');
        assert.equal(options.headers['X-SWZ-Model-Pack'], '35'.repeat(16));
        assert.equal(options.headers['X-SWZ-Model-Format'], 'SWZ3DP01');
        assert.equal(options.headers['X-SWZ-CAD-Compression'], undefined);
        assert.equal(options.headers['X-CSRF-Token'], bytes[52] ? '00000000-0000-0000-0000-000000000000' : undefined);
        return new Response(new Uint8Array(paths.length === 3 ? 72 : 80), {headers: {'X-SWZ-Expires': String(expires)}});
    });
    for (const id of [7, 0xffffffff]) {
        view.setUint32(28, id, true);
        bytes[52] = Number(id === 7);
        const result = await requestGrant(bytes, Key);
        assert.equal(result.grant.length, 88);
        assert.equal(new DataView(result.grant.buffer).getBigUint64(0, true), BigInt(expires));
    }
    const base = '/api/preview-sessions/' + '0'.repeat(32);
    assert.deepEqual(paths, [base + '/files/f7/grant', base + '/glb/grant']);
    await assert.rejects(requestGrant(bytes, Key), /授权格式/);
    assert.equal(freed, 1);
});
