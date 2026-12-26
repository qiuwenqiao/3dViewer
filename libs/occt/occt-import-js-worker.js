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
		postMessage (occt.ReadFile (ev.data.format, ev.data.buffer, ev.data.params));
	} catch (error) {
		postMessage ({ success: false, error: error?.message || String (error) });
	}
};
