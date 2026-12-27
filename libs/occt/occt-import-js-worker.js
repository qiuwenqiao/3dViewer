//////////////////////////////////////////////////////////////////////////
//Desc:  在独立线程加载 OCCT 并返回解析结果或明确的失败原因。
importScripts ('occt-import-js.js?v=8.0.2-1');

//////////////////////////////////////////////////////////////////////////
//Desc:  捕获异步初始化与同步解析异常，避免页面一直等待工作线程。
//Params: [IN] ev 包含格式、本地字节或密文、IGES 目录修正和网格参数的消息
onmessage = async function (ev)
{
    let input = null;
    try {
        const occt = await occtimportjs ({ locateFile: path => path + '?v=8.0.2-1' });
        const {format, ciphertext, buffer, params, strips} = ev.data;
        let source = null;
        if (ciphertext) {
            const {openInput} = await import ('../../website/phoenix.js?v=8');
            input = await openInput ([{content: ciphertext}]);
            if (!input) throw new Error ('模型密文头无效');
            source = input.read (ciphertext);
        }

        //////////////////////////////////////////////////////////////////////////
        //Desc:  每批网格独立定位到原文件，分批修正无需复制原图。
        //Params: [IN] data 本地字节或受控输入的修正表，[IN] options 网格参数
        //Result: 本批次 OCCT 网格化结果。
        function parse (data, options)
        {
            const patches = source && data ? [...data].sort ((a, b) => a[0] - b[0]) : [];
            return occt.withModelFile (source || data, format, path => occt.ReadFile (format, path, options), patches);
        }

        const result = parse (buffer, params);
        if (result.success && strips?.buffer) {
            const fine = parse (strips.buffer, {...params, ...strips.params});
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
    } finally {
        input?.close ();
    }
};
