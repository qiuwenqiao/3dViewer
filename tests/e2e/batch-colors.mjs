//////////////////////////////////////////////////////////////////////////
//Desc:  按实例统计实际引用每种颜色和透明度的三角面，避免未使用的材质造成误判。
//Params: [IN] model 浏览器中的模型句柄
//Result: 按装配顺序排列的各实例名称及颜色面数
export async function faceColors(model) {
  return model.evaluate(model => {
    const parts = [];
    model.EnumerateMeshInstances(({mesh}) => {
      const counts = {};
      for (let i = 0; i < mesh.TriangleCount(); i++) {
        const {color, opacity} = model.GetMaterial(mesh.GetTriangle(i).mat);
        const key = [color.r, color.g, color.b, Math.round(opacity * 255)].join(',');
        counts[key] = (counts[key] || 0) + 1;
      }
      parts.push({name: mesh.GetName(), counts});
    });
    return parts;
  });
}
