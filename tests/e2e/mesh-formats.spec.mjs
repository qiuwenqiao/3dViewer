// 每种格式都走实际文件分派、解码和场景转换，使用不等边三角形校验缩放。
import {test, expect} from '@playwright/test';

function chunk(id, ...blocks) {
  const body = Buffer.concat(blocks);
  const header = Buffer.alloc(6);
  header.writeUInt16LE(id);
  header.writeUInt32LE(body.length + 6, 2);
  return Buffer.concat([header, body]);
}

const xyz = [0,0,0, 4,0,0, 0,3,0];
const vertices = chunk(0x4110, Buffer.from([3,0]), Buffer.from(new Float32Array(xyz).buffer));
const faces = chunk(0x4120, Buffer.from([1,0, 0,0, 1,0, 2,0, 0,0]));
const samples = {
  '3ds': chunk(0x4d4d, chunk(0x3d3d, chunk(0x4000, Buffer.from('tri\0'), chunk(0x4100, vertices, faces)))),
  bim: JSON.stringify({meshes:[{mesh_id:1, coordinates:xyz, indices:[0,1,2]}],
    elements:[{mesh_id:1, type:'Tri', color:{r:255,g:0,b:0,a:255}}]}),
  wrl: `#VRML V2.0 utf8
Shape { geometry IndexedFaceSet { coord Coordinate { point [0 0 0, 4 0 0, 0 3 0] } coordIndex [0,1,2,-1] } }`,
  amf: `<?xml version="1.0"?><amf unit="millimeter"><object id="0"><mesh><vertices>
    <vertex><coordinates><x>0</x><y>0</y><z>0</z></coordinates></vertex>
    <vertex><coordinates><x>4</x><y>0</y><z>0</z></coordinates></vertex>
    <vertex><coordinates><x>0</x><y>3</y><z>0</z></coordinates></vertex>
    </vertices><volume><triangle><v1>0</v1><v2>1</v2><v3>2</v3></triangle></volume></mesh></object></amf>`,
  dae: `<COLLADA version="1.4.1"><asset><up_axis>Y_UP</up_axis></asset>
    <library_geometries><geometry id="g"><mesh><source id="p">
    <float_array id="a" count="9">0 0 0 4 0 0 0 3 0</float_array>
    <technique_common><accessor source="#a" count="3" stride="3"/></technique_common></source>
    <vertices id="v"><input semantic="POSITION" source="#p"/></vertices>
    <triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>
    </mesh></geometry></library_geometries><library_visual_scenes><visual_scene id="s">
    <node id="n"><instance_geometry url="#g"/></node></visual_scene></library_visual_scenes>
    <scene><instance_visual_scene url="#s"/></scene></COLLADA>`,
};

for (const [extension, sample] of Object.entries(samples)) {
  test(extension + ' 本地导入保留单个三角形和两条直角边的尺寸', async ({page}) => {
    await page.goto('/3d/website/index.html');
    await page.waitForFunction(() => Boolean(window.modelViewer));
    const summary = await page.evaluate(async ([name, bytes]) => {
      await window.modelViewer.openFile(new File([Uint8Array.from(bytes)], name));
      return window.modelViewerTest.getModelSummary();
    }, ['tri.' + extension, [...Buffer.from(sample)]]);
    expect(summary.triangleCount).toBe(1);
    const sizes = summary.sceneBox.size.sort((a,b) => a-b);
    expect(sizes).toEqual([0,3,4].map(n => expect.closeTo(n, 5)));
  });
}
