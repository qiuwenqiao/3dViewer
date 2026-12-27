##########################################################################
# Desc: 从已锁定的上游源码重建 OCCT 与 Rhino 浏览器内核。先激活 Emscripten 7.0.5。
# Note: 在查看器根目录运行 python tools/kernels/build.py，依赖 CMake、Ninja、Git、curl 和 tar。
from hashlib import sha256
from pathlib import Path
from shutil import copyfile, which
from subprocess import run
import os

tools = Path(__file__).resolve().parent
root = tools.parents[1]
work = root / 'target' / 'kernels'
work.mkdir(parents=True, exist_ok=True)
os.chdir(work)


##########################################################################
# Desc: 执行本地构建命令，避免 Windows 查找不到 Emscripten 的批处理入口。
# Params: [IN] name 工具名，[IN] args 命令参数
def execute(name, *args):
    run([which(name) or name, *args], check=True)


##########################################################################
# Desc: 按指定提交或版本下载、校验并展开源码。
# Params: [IN] name 归档名，[IN] repo 上游仓库，[IN] version 版本或提交
#         [IN] digest 已验证归档的 SHA-256，[IN] dest 子模块目录，省略时用归档名
def source(name, repo, version, digest, dest=None):
    archive = Path(name + '.tar.gz')
    if not archive.exists():
        execute('curl', '-fSL', '--retry', '3', '-o', archive,
                'https://codeload.github.com/' + repo + '/tar.gz/' + version)
    if sha256(archive.read_bytes()).hexdigest() != digest.lower():
        raise ValueError('源码包校验失败 ' + str(archive))
    directory = Path(dest or name)
    directory.mkdir(parents=True, exist_ok=True)
    execute('tar', '-xzf', archive, '--strip-components=1', '-C', directory)


source('oc8', 'Open-Cascade-SAS/OCCT', 'V8_0_2',
       '4B3ECAA559CD4F772A8A763668CA692BF79A36B05C41E8871139EB8D4625DE9C')
source('oi', 'kovacsv/occt-import-js', '0.0.23',
       '89D1B75DEF80BE77CEC271DA46CEFCED9614ADD5448D3408C705F2F440083DDE')
source('r9', 'mcneel/rhino3dm', '9.2.0',
       '2DA9B444E8E7D347B26DAF45ACA0E66A0A6BCE0AC1BB4F19ED9F62B0E5D8E805')
source('n9', 'mcneel/opennurbs', '3f83e25d9f65bae2bf2a476ad73d7161796f2e6c',
       '439A3D6793DBAEDB63BAAE984F5A26EA49982B3E07DE9710F012FBA0F337986C', 'r9/src/lib/opennurbs')
source('draco', 'mcneel/draco', '9036ecd96bfe9746046117607bc17366894ec8e1',
       '603293F8D10D08A5EAB974C5964AF292EF777B105AA1B0CAD26F8F5EF2A17987', 'r9/src/lib/draco')

# 7.0.5 不再公开 Module.calledRun，按 File3dm 是否已绑定决定何时安装迭代器。
# OCCT 的封装由整份 vector 改为直接从内核文件接口读取。
for patch in ('emscripten.patch', 'occt-reader.patch'):
    execute('git', '-C', root, 'apply', '--directory=target/kernels', tools / patch)

pre = (tools / 'model-file.js').as_posix()
configure = ['cmake', '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release']
# 浏览器没有宿主的 POSIX 信号。使用 WASM 异常，避免将信号转换为 setjmp 跳转。
modules = ['Draw', 'Visualization', 'DataExchange', 'ApplicationFramework',
           'ModelingAlgorithms', 'ModelingData', 'FoundationClasses']
execute('emcmake', *configure, '-S', 'oc8', '-B', 'occt-build',
        *['-DBUILD_MODULE_' + module + '=OFF' for module in modules],
        '-DBUILD_ADDITIONAL_TOOLKITS=TKDEIGES TKDESTEP TKMesh',
        '-DBUILD_LIBRARY_TYPE=Static', '-DBUILD_RELEASE_DISABLE_EXCEPTIONS=OFF', '-DUSE_FREETYPE=OFF', '-DUSE_OPENGL=OFF',
        '-DUSE_GLES2=OFF', '-DUSE_XLIB=OFF',
        '-DCMAKE_CXX_FLAGS=-fwasm-exceptions -UOCC_CONVERT_SIGNALS',
        '-DCMAKE_C_FLAGS=-fwasm-exceptions -UOCC_CONVERT_SIGNALS',
        '-DCMAKE_CXX_FLAGS_RELEASE=-Oz -DNDEBUG')
execute('cmake', '--build', 'occt-build', '--parallel', '8')
objects = sorted(Path('occt-build/src').rglob('*.o'))
if not objects:
    raise RuntimeError('未生成 OCCT 目标文件')
Path('occt.rsp').write_text('\n'.join(p.as_posix() for p in objects), encoding='utf8')
execute('em++', *sorted(Path('oi/occt-import-js/src').glob('*.cpp')), '@occt.rsp',
        '-Iocct-build/include/opencascade', '-std=gnu++17', '-DEMSCRIPTEN',
        '-DOCCT_NO_PLUGINS', '-Oz', '-fwasm-exceptions', '-lembind', '-sMODULARIZE=1',
        '-sEXPORT_NAME=occtimportjs', '-sSTACK_SIZE=10MB', '-sALLOW_MEMORY_GROWTH=1',
        '-sFORCE_FILESYSTEM=1', '--pre-js', pre, '-o', 'occt-import-js.js')

execute('emcmake', *configure, '-S', 'r9/src', '-B', 'rb9',
        '-DCMAKE_EXE_LINKER_FLAGS=-sFORCE_FILESYSTEM=1 -sSTACK_SIZE=5MB --pre-js=' + pre)
execute('cmake', '--build', 'rb9', '--target', 'rhino3dm', '--parallel', '6')
for src, dest in [('occt-import-js.js', 'occt/occt-import-js.js'),
                  ('occt-import-js.wasm', 'occt/occt-import-js.wasm'),
                  ('rb9/rhino3dm.js', 'rhino3dm.min.js'), ('rb9/rhino3dm.wasm', 'rhino3dm.wasm'),
                  ('oc8/OCCT_LGPL_EXCEPTION.txt', 'occt/OCCT_LGPL_EXCEPTION.txt'),
                  ('r9/src/lib/opennurbs/LICENSE', 'opennurbs.license.txt')]:
    copyfile(src, root / 'libs' / dest)
