//////////////////////////////////////////////////////////////////////////
//Desc:  为导入器管理文件生命周期，内核文件推迟至对应 WASM 初始化后才申请授权。
import {openModelFiles} from '../libs/phoenix/preview-key.js?v=11';
export {openKernelSource} from '../libs/phoenix/preview-key.js?v=11';

//////////////////////////////////////////////////////////////////////////
//Desc:  普通文件沿用原入口，受控主文件交给指定内核，其他格式和伴随文件共享范围读取器。
//Params: [IN] files 主文件和伴随文件，[IN] kernelBuffer 由内核直接读取的主文件，其他格式为空
//Result: 本次导入的文件访问接口，纯明文时返回 null。
export async function openInput(files, kernelBuffer = null) {
    return openModelFiles(files, () => import('../libs/phoenix/phoenix_io.js'), kernelBuffer);
}
