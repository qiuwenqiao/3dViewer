##########################################################################
# Desc: 从已锁定的上游源码重建 OCCT、Rhino 和 WebIFC，使用 Emscripten 7.0.5。
# Note: 在查看器根目录运行 python tools/kernels/build.py，可指定 occt、rhino 或 ifc。需 Rust wasm32-unknown-emscripten 目标。
from hashlib import sha256
from pathlib import Path
from shutil import copyfile, which
from subprocess import run
import os
import re
import sys

tools = Path(__file__).resolve().parent
root = tools.parents[1]
work = root / 'target' / 'kernels'
work.mkdir(parents=True, exist_ok=True)
io = root.parent / 'phoenix-io'
targets = set(sys.argv[1:] or ['occt', 'rhino', 'ifc'])
if not targets <= {'occt', 'rhino', 'ifc'}:
    raise ValueError('可选内核为 occt、rhino 和 ifc')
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


# 库与胶水文件共用一个版本，链接时必须同步更新，不能只替换浏览器脚本。
execute('cargo', 'rustc', '--manifest-path', io / 'Cargo.toml', '--locked', '--release',
        '--target', 'wasm32-unknown-emscripten', '--target-dir', io / 'target',
        '--lib', '--crate-type', 'staticlib', '--no-default-features', '--features', 'kernel,cad-zstd')
archive = io / 'target/wasm32-unknown-emscripten/release/libphoenix_io.a'
bindings = io / 'kernel.js'
library = io / 'kernel-library.js'
exports = '-sEXPORTED_FUNCTIONS=_malloc,_free,_phoenix_begin,_phoenix_cancel,_phoenix_open,_phoenix_pread,_phoenix_close'
flags = [archive.as_posix(), exports, '--pre-js=' + bindings.as_posix(), '--js-library=' + library.as_posix()]
pre = (tools / 'model-file.js').as_posix()
configure = ['cmake', '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release']


##########################################################################
# Desc: 为 CMake 的浏览器目标登记静态库及脚本依赖，防止增量构建复用旧的 WASM。
# Params: [IN] target 内核目标名，[IN] extra 额外依赖文件路径
# Result: 项目初始化参数，链接参数与直接调用 em++ 的 OCCT 共用。
def link_settings(target, *extra):
    deps = ';'.join([archive.as_posix(), bindings.as_posix(), library.as_posix(), *extra])
    include = work / (target + '-link.cmake')
    include.write_text(f'cmake_language(DEFER CALL set_property TARGET {target} APPEND PROPERTY LINK_DEPENDS "{deps}")\n',
                       encoding='utf8')
    return '-DCMAKE_PROJECT_INCLUDE=' + include.as_posix()


if 'occt' in targets:
    source('oc8', 'Open-Cascade-SAS/OCCT', 'V8_0_2',
           '4B3ECAA559CD4F772A8A763668CA692BF79A36B05C41E8871139EB8D4625DE9C')
    source('oi', 'kovacsv/occt-import-js', '0.0.23',
           '89D1B75DEF80BE77CEC271DA46CEFCED9614ADD5448D3408C705F2F440083DDE')
    execute('git', '-C', root, 'apply', '--directory=target/kernels', '--include=target/kernels/oc8/*', tools / 'emscripten.patch')
    execute('git', '-C', root, 'apply', '--directory=target/kernels', tools / 'occt-reader.patch')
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
    # wasm32 未声明上限时 Emscripten 默认只允许 2 GiB，高密度多孔 STEP 网格化会超过该值，按架构上限 4 GiB 链接。
    execute('em++', *sorted(Path('oi/occt-import-js/src').glob('*.cpp')), '@occt.rsp',
            '-Iocct-build/include/opencascade', '-std=gnu++17', '-DEMSCRIPTEN',
            '-DOCCT_NO_PLUGINS', '-Oz', '-fwasm-exceptions', '-lembind', '-sMODULARIZE=1',
            '-sEXPORT_NAME=occtimportjs', '-sSTACK_SIZE=10MB', '-sALLOW_MEMORY_GROWTH=1', '-sMAXIMUM_MEMORY=4GB',
            '-sFORCE_FILESYSTEM=1', '--pre-js', pre, *flags, '-o', 'occt-import-js.js')

    for suffix in ('js', 'wasm'):
        name = 'occt-import-js.' + suffix
        copyfile(work / name, root / 'libs/occt' / name)
    copyfile('oc8/OCCT_LGPL_EXCEPTION.txt', root / 'libs/occt/OCCT_LGPL_EXCEPTION.txt')

if 'rhino' in targets:
    # Rhino 9.3.0-beta.0 与对应的 openNURBS、Draco 子模块必须一起构建。
    source('r93', 'mcneel/rhino3dm', 'cbe122a8e17e8014cb2633533f9355df0c261c24',
           'A549E6F491EBAE204951CC660DE5BE027360364B9551C42644DE989023BE7B7E')
    source('n93', 'mcneel/opennurbs', '9332570ce52fe2cf23da969347d79c73ba0a9233',
           '930C62C2C56285E743931CE19EBAE4482E72DF9DFB7983819B38007F6F770A1C', 'r93/src/lib/opennurbs')
    source('draco', 'mcneel/draco', '9036ecd96bfe9746046117607bc17366894ec8e1',
           '603293F8D10D08A5EAB974C5964AF292EF777B105AA1B0CAD26F8F5EF2A17987', 'r93/src/lib/draco')

    execute('git', '-C', root, 'apply', '--directory=target/kernels', '--include=target/kernels/r93/*', tools / 'emscripten.patch')
    execute('emcmake', *configure, '-S', 'r93/src', '-B', 'rb93',
            link_settings('rhino3dm', pre),
            '-DCMAKE_EXE_LINKER_FLAGS=-sFORCE_FILESYSTEM=1 -sSTACK_SIZE=5MB --pre-js=' + pre + ' ' + ' '.join(flags))
    execute('cmake', '--build', 'rb93', '--target', 'rhino3dm', '--parallel', '6')
    copyfile('rb93/rhino3dm.js', root / 'libs/rhino3dm.min.js')
    copyfile('rb93/rhino3dm.wasm', root / 'libs/rhino3dm.wasm')
    copyfile('r93/src/lib/opennurbs/LICENSE', root / 'libs/opennurbs.license.txt')

if 'ifc' in targets:
    # WebIFC 0.0.81 发布标签为 0.81，源码和头文件依赖均锁定到对应提交。
    source('ifc81', 'ThatOpen/engine_web-ifc', '43189a7d65cd6e471d3fb674939dd1844ee46ac6',
           '225EEE1B6C0F8E1A3502F1F7DB06BA8A94E7AEB42DA0704DA5F028DFEB7750D6')
    execute('git', '-C', root, 'apply', '--directory=target/kernels', tools / 'ifc-reader.patch')
    checksums = {
        'fastfloat': '973E2E62805AE713E42B1DF9BBCBB2EAD610FB0525325DC6C00E0BE0D30A5E0A',
        'tinynurbs': '1B65BB6598F7AF0CC4283F89798688065FD916549E49E5F6679C944A36B26E43',
        'tinycpptest': '256C4889A313EEA0727FCF01EEBDF61234FBDF1A47241DF6A53F73186287BA1D',
        'glm': '36EEFBAE41503E6822E8D9E1B4CC85C6A6621F17676F6258AAF0A64C2DE0A09C',
        'earcut': '799DC5D93478F74CA5331EABA935946EFA25772F00DC7274005E07E296D469A8',
        'cdt': 'C8B8C3FFC1B0877921F994B276A7B419A312B9478E61A72D5C11C2BED385940F',
        'spdlog': 'C6DEE844E35A54CC80E3AB76AAE2310763E0B49C7397549DFA4D4657D9737138',
        'stduuid': 'E11F9BF30C7F9C03D8E9A3A3FD7FE016EB5D8D9B89A2FE2C11B5F049E1D97916',
        'unordered_dense': '88D2D30D63B69259A3E4B0B6EC48A41F19AB9A6B30422986F6F3D4BBC57B6950',
    }
    # 从已校验的上游 CMake 配置中提取确切提交，避免 FetchContent 克隆浮动分支。
    cmake = Path('ifc81/src/cpp/CMakeLists.txt').read_text(encoding='utf8')
    dependencies = re.findall(r'FetchContent_Declare\((\w+) GIT_REPOSITORY "https://github.com/([^"]+)" GIT_TAG "([a-f0-9]{40})"', cmake)
    if {name for name, _, _ in dependencies} != checksums.keys():
        raise ValueError('WebIFC 依赖清单与锁定版本不一致')
    paths = []
    for name, repo, version in dependencies:
        directory = 'ifc-' + name
        source(directory, repo, version, checksums[name])
        paths.append('-DFETCHCONTENT_SOURCE_DIR_' + name.upper() + '=' + (work / directory).as_posix())
    execute('emcmake', *configure, '-S', 'ifc81/src/cpp', '-B', 'ifc-build', *paths,
            link_settings('web-ifc'), '-DCMAKE_EXE_LINKER_FLAGS=' + ' '.join(flags))
    execute('cmake', '--build', 'ifc-build', '--target', 'web-ifc', '--parallel', '2')
    # Emscripten 输出 CommonJS 工厂，明确文件类型，避免被查看器的 type=module 误识别。
    copyfile('ifc-build/web-ifc.js', 'ifc-build/web-ifc.cjs')
    execute('node', root / 'node_modules/esbuild/bin/esbuild', 'ifc81/src/ts/web-ifc-api.ts',
            '--bundle', '--format=iife', '--global-name=WebIFC',
            '--define:__WASM_PATH__="../../../ifc-build/web-ifc.cjs"', '--outfile=ifc-build/web-ifc-api-browser.js')
    for name in ('web-ifc-api-browser.js', 'web-ifc.wasm'):
        copyfile(work / 'ifc-build' / name, root / 'libs' / name)
