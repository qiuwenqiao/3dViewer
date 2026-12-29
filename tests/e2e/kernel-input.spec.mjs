//////////////////////////////////////////////////////////////////////////
//Desc:  用真实查看器打开已缓存的封装，检查授权由选中的内核发起，且重开不会复用旧请求。
import {test, expect} from '@playwright/test';

for (const [extension, binary] of [['igs', 'occt-import-js'], ['step', 'occt-import-js'], ['3dm', 'rhino3dm'], ['ifc', 'web-ifc']]) {
    test(extension + ' 每次打开在对应内核重新申请授权，拒绝后停止解析', async ({page, context}) => {
        const keys = [];
        const modules = new Set();
        context.on('request', request => {
            const path = new URL(request.url()).pathname;
            if (path.endsWith('.wasm')) modules.add(path.split('/').pop());
        });
        await context.route('**/api/preview-sessions/**', route => {
            keys.push(route.request().headers()['x-swz-cad-key']);
            return route.fulfill({status: 403});
        });
        await page.goto('/3d/website/index.html');
        await page.waitForFunction(() => Boolean(window.modelViewer));
        const errors = await page.evaluate(async extension => {
            const data = new Uint8Array(577);
            data.set(new TextEncoder().encode('SWZPHX01'));
            new DataView(data.buffer).setUint32(8, 1, true);
            const file = new File([data], 'protected.' + extension);
            const messages = [];
            for (let i = 0; i < 2; i++) {
                try {
                    await window.modelViewer.openFile(file);
                } catch (error) {
                    messages.push(error.message);
                }
            }
            return messages;
        }, extension);
        expect([...modules]).toEqual([binary + '.wasm']);
        expect(errors).toHaveLength(2);
        for (const message of errors) expect(message).toMatch(/授权|权限/);
        expect(keys).toHaveLength(2);
        for (const key of keys) expect(key).toMatch(/^[a-f0-9]{64}$/);
        expect(keys[0]).not.toBe(keys[1]);
    });
}
