//////////////////////////////////////////////////////////////////////////
//Desc:  验证 FBX 贴图解码后仍保留透明通道、UV 变换与自发光贴图。
import {expect, test} from '@playwright/test';

const source = `; FBX 7.4.0 project file
FBXHeaderExtension: {
	FBXVersion: 7400
}
Objects: {
	Geometry: 1, "Geometry::face", "Mesh" {
		Vertices: *9 {
			a: 0,0,0,1,0,0,0,1,0
		}
		PolygonVertexIndex: *3 {
			a: 0,1,-3
		}
		LayerElementUV: 0 {
			MappingInformationType: "ByControlPoint"
			ReferenceInformationType: "Direct"
			UV: *6 {
				a: 0,0,1,0,0,1
			}
		}
	}
	Model: 2, "Model::part", "Mesh" {
		Version: 232
	}
	Material: 3, "Material::lamp", "" {
		ShadingModel: "Lambert"
	}
	Texture: 4, "Texture::mask", "TextureVideoClip" {
		FileName: "mask.png"
		Texture_Alpha_Source: "Alpha_Black"
		Properties70: {
			P: "Scaling", "Vector3D", "", "",3,3,1
			P: "Translation", "Vector3D", "", "",0.15,0,0
		}
	}
	Video: 5, "Video::image", "Clip" {
		RelativeFilename: "mask.png"
	}
}
Connections: {
	C: "OO",1,2
	C: "OO",2,0
	C: "OO",3,2
	C: "OP",4,3,"3dsMax|Parameters|base_color_map"
	C: "OP",4,3,"EmissiveColor"
	C: "OO",5,4
}`;

test('FBX 贴图保留缩放、偏移、透明通道和无底色的发光图', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.OV?.Engine));
  const result = await page.evaluate(async text => {
    const engine = window.OV.Engine;
    const importer = new engine.ImporterThreeFbx();
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 1;
    canvas.getContext('2d').fillRect(0, 0, 1, 1);
    const mask = await new Promise(resolve => canvas.toBlob(resolve)).then(blob => blob.arrayBuffer());
    await new Promise((resolve, reject) => importer.Import('lamp.fbx', 'fbx', new TextEncoder().encode(text).buffer, {
      getDefaultMaterialColor: () => new engine.RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new engine.RGBColor(0, 0, 0),
      getFileBuffer: () => mask,
      onSuccess: resolve,
      onError: () => reject(new Error(importer.GetErrorMessage())),
      onComplete: () => {}
    }));
    const mat = importer.GetModel().GetMaterial(0);
    return [mat.diffuseMap?.scale.x, mat.diffuseMap?.offset.x, mat.transparent, mat.emissive.g, Boolean(mat.emissiveMap)];
  }, source);
  expect(result).toEqual([3, 0.15, true, 255, true]);
});

test('独立编码的内嵌 PNG 分片完整解码，共用的漫反射图不再作为绿色通道遮罩', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.OV?.Engine));
  const result = await page.evaluate(async text => {
    const engine = window.OV.Engine;
    const importer = new engine.ImporterThreeFbx();
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(1, 0, 1, 1);
    const png = atob(canvas.toDataURL().split(',')[1]);
    // 两段分别编码，第一段末尾有填充符，不能直接拼接编码文本。
    const content = 'Content: ,\n "' + btoa(png.slice(0, 8)) + '",\n "' + btoa(png.slice(8)) + '"';
    text = text.replace('ShadingModel: "Lambert"', `ShadingModel: "phong"
		Properties70: {
			P: "TransparencyFactor", "Number", "", "",1
			P: "Opacity", "Number", "", "",1
		}`).replace('Alpha_Black', 'None').replace('EmissiveColor', 'TransparentColor')
      .replace('3dsMax|Parameters|base_color_map', 'DiffuseColor')
      .replace('RelativeFilename: "mask.png"', 'RelativeFilename: "mask.png"\n		' + content);
    await new Promise((resolve, reject) => importer.Import('paper.fbx', 'fbx', new TextEncoder().encode(text).buffer, {
      getDefaultMaterialColor: () => new engine.RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new engine.RGBColor(0, 0, 0),
      getFileBuffer: () => null,
      onSuccess: resolve,
      onError: () => reject(new Error(importer.GetErrorMessage())),
      onComplete: () => {}
    }));
    const mat = importer.GetModel().GetMaterial(0);
    const image = await createImageBitmap(new Blob([mat.diffuseMap.buffer]));
    ctx.clearRect(0, 0, 2, 1);
    ctx.drawImage(image, 0, 0);
    return [image.width, ctx.getImageData(0, 0, 1, 1).data[3], ...ctx.getImageData(1, 0, 1, 1).data, mat.transparent, mat.opacity, mat.alphaMap !== null];
  }, source);
  expect(result).toEqual([2, 0, 255, 0, 0, 255, true, 1, false]);
});

test('FBX 无光照回放保留独立透明贴图的镂空区域', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewerTest));
  const rows = await page.evaluate(async text => {
    const mask = document.createElement('canvas');
    mask.width = mask.height = 16;
    const ctx = mask.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(8, 0, 8, 16);
    const content = mask.toDataURL().split(',')[1];
    const data = text.replace('3dsMax|Parameters|base_color_map', 'TransparentColor')
      .replace('C: "OP",4,3,"EmissiveColor"', '')
      .replace('3,3,1', '1,1,1').replace('0.15,0,0', '0,0,0')
      .replace('RelativeFilename: "mask.png"', 'RelativeFilename: "mask.png"\n\t\tContent: ,\n "' + content + '"');
    const file = new File([data], 'mask.fbx');
    await window.modelViewer.openFile(file, file.name);
    return [false, true, false].map(unlit => {
      window.modelViewerTest.setOrthographicView({
        center: [.5, .5, 0], up: [0, 1, 0], right: [1, 0, 0],
        size: [128, 128], unit: 1 / 128, background: [0, 0, 0, 0], unlit,
      });
      const gl = document.getElementById('viewer').getContext('webgl2');
      const pixel = new Uint8Array(4);
      return [32, 88].map(x => {
        gl.readPixels(x, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return pixel[3];
      });
    });
  }, source);
  expect(rows).toEqual([[0, 255], [0, 255], [0, 255]]);
});
