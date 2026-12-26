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
