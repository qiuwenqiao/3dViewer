//////////////////////////////////////////////////////////////////////////
//Desc:  检查独立零件工作线程只加载所需格式的绑定和内核，拒绝授权时终止解析。
import {test, expect} from '@playwright/test';

for (const [extension, decoder] of [['sldprt', 'solidworks'], ['sldasm', 'solidworks'], ['ipt', 'inventor']]) {
    test(extension + ' 只加载对应的零件内核并由该实例请求授权', async ({page, context}) => {
        const resources = [];
        let requests = 0;
        context.on('request', request => {
            const path = new URL(request.url()).pathname;
            if (path.startsWith('/3d/libs/part/')) resources.push(path.split('/').pop());
        });
        await context.route('**/api/preview-sessions/**', route => {
            requests++;
            return route.fulfill({status: 403});
        });
        await page.goto('/3d/website/index.html');
        const error = await page.evaluate(extension => new Promise((resolve, reject) => {
            const worker = new Worker('/3d/website/part-worker.js', {type: 'module'});
            worker.onerror = event => reject(new Error(event.message));
            worker.onmessage = event => {
                worker.terminate();
                resolve(event.data.error);
            };
            // 仅构造可发起授权的封装头，拒绝后不能把密文送入普通解析入口。
            const content = new ArrayBuffer(577);
            new Uint8Array(content).set(new TextEncoder().encode('SWZPHX01'));
            new DataView(content).setUint32(8, 1, true);
            worker.postMessage({extension, content});
        }), extension);
        expect(error).toContain('授权失败');
        expect(requests).toBe(1);
        expect(resources).toEqual(['swz_' + decoder + '.js', 'swz_' + decoder + '_bg.wasm.gz']);
    });
}
