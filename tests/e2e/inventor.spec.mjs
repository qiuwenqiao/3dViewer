//////////////////////////////////////////////////////////////////////////
//Desc:  用原生 IPT 检查草图线、空零件提示和曲面三角化，避免仅靠加载成功判断模型完整。
import {test, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {PNG} from 'pngjs';

//////////////////////////////////////////////////////////////////////////
//Desc:  通过查看器的文件入口加载原件，读取最终场景。
//Params: [IN] page 浏览器页
//        [IN] name 测试零件名
//Result: 场景统计，导入失败时抛出用户看到的错误。
async function openPart(page, name) {
    await page.goto('/3d/website/index.html');
    const data = readFileSync(new URL('../fixtures/' + name, import.meta.url)).toString('base64');
    return page.evaluate(async ({data, name}) => {
        const file = new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], name);
        await window.modelViewer.openFile(file, name);
        return window.modelViewerTest.getModelSummary();
    }, {data, name});
}

test('IPT 平面草图保留七条线段、七段圆弧、圆和椭圆', async ({page}) => {
    const model = await openPart(page, 'planar-sketch.ipt');
    expect(model.lineCount).toBe(16);
    expect(model.triangleCount).toBe(0);
    expect(model.sceneBox.size[2]).toBe(0);
    expect(model.sceneBox.size[0]).toBeGreaterThan(20);
});

test('IPT 带尺寸约束的草图保留四段圆弧及四条直线', async ({page}) => {
    const model = await openPart(page, 'dimensioned-sketch.ipt');
    expect(model.lineCount).toBe(8);
    expect(model.triangleCount).toBe(0);
});

test('IPT 空间草图按毫米显示框架，不引入三个原点坐标轴', async ({page}) => {
    const model = await openPart(page, 'spatial-sketch.ipt');
    expect(model.lineCount).toBe(28);
    expect(model.sceneBox.size).toEqual([4000, 2000, 2000]);
    expect(model.triangleCount).toBe(0);
});

test('IPT 无实体和草图时明确报告没有可显示内容', async ({page}) => {
    await expect(openPart(page, 'empty-part.ipt')).rejects.toThrow('没有可显示的三维零件或草图');
});

for (const [name, minimum] of [['springs.ipt', 20000], ['swept-wire.ipt', 10000]]) {
    test(name + ' 按三维边界还原螺旋面或跨接缝扫掠面', async ({page}) => {
        const model = await openPart(page, name);
        expect(model.warning).not.toContain('无法显示');
        expect(model.triangleCount).toBeGreaterThan(minimum);
    });
}

test('IPT 不透明黄铜的本征色沿用文件中的 sRGB，不重复提亮', async ({page}) => {
    const model = await openPart(page, 'brass-wheel.ipt');
    expect(model.materials.map(m => m.color)).toContainEqual([203, 154, 59]);
});

test('IPT 玻璃表面处理保留透光率，正对镜筒能看到后镜片', async ({page}) => {
    await page.setViewportSize({width: 512, height: 512});
    const model = await openPart(page, 'finish-lens.ipt');
    const glass = model.materials.find(m => m.color?.join(',') === '141,182,235');
    expect(glass?.opacity).toBeCloseTo(0.66, 2);
    await page.evaluate(() => window.modelViewerTest.setOrthographicView({
        center: [0,0,-3], right: [0,0,-1], up: [0,1,0], unit: 0.02,
        size: [512,512], background: [30,41,59,255], unlit: true,
    }));
    // 半径 0.5 mm 内叠加两层镜片，1 mm 处前镜片后方为灰色内壁。
    const {data} = PNG.sync.read(await page.screenshot());
    const blue = x => data[4 * (256 * 512 + x) + 2];
    expect(blue(256)).toBeGreaterThan(blue(306) + 5);
});

test('IPT 深色塑料的镜面色和光泽传到浏览器材质', async ({page}) => {
    const model = await openPart(page, 'spout.ipt');
    const black = model.materials.find(m => m.color?.every(c => c === 5));
    expect(black?.specular).toEqual([255, 255, 255]);
    expect(black.shininess).toBeCloseTo(0.515);
});
