//////////////////////////////////////////////////////////////////////////
//Desc:  在独立线程加载 OCCT 并返回解析结果或明确的失败原因。
importScripts ('occt-import-js.js');

//////////////////////////////////////////////////////////////////////////
//Desc:  捕获异步初始化与同步解析异常，避免页面一直等待工作线程。
//Params: [IN] ev 包含格式、原始字节和网格参数的消息
onmessage = async function (ev)
{
	try {
		const occt = await occtimportjs ({ locateFile: path => path });
		const {format, buffer, params, strips} = ev.data;
		const result = occt.ReadFile (format, buffer, params);
		if (result.success && strips?.buffer) {
			const fine = occt.ReadFile (format, strips.buffer, {...params, ...strips.params});
			if (!fine.success || fine.meshes.length !== strips.indices.length) {
				throw new Error ('IGES 窄带修剪面网格化失败');
			}
			// OCCT 会为另一批遗留的边界生成无网格的 WIRE 节点，节点序号不能当作面序号。
			const nodes = result.root.children.filter (node => node.meshes.length);
			const fineNodes = fine.root.children.filter (node => node.meshes.length);
			for (const [i, index] of strips.indices.entries ()) {
				result.meshes.splice (index, 0, fine.meshes[i]);
				nodes.splice (index, 0, fineNodes[i]);
			}
			result.root.children = nodes;
			nodes.forEach ((node, i) => { node.meshes[0] = i; });
		}
		postMessage (result);
	} catch (error) {
		postMessage ({ success: false, error: error?.message || String (error) });
	}
};
