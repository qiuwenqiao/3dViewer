##########################################################################
# Desc: 用 VS 2022 的 Roslyn 和本机 .NET 8 运行库编译只读采集插件，无需改动查看器依赖。
# Params: [IN] Interop Inventor 2027 自带的接口程序集
#         [IN] OutputDir 输出插件 DLL 和注册清单的目录
param(
    [string]$Interop = "$env:ProgramFiles\Autodesk\Inventor 2027\Bin\Autodesk.Inventor.Interop.dll",
    [string]$OutputDir = "$PSScriptRoot\..\..\..\target\model-tools\SwzCapture"
)
$ErrorActionPreference = 'Stop'
$compiler = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products '*' -find 'MSBuild\Current\Bin\Roslyn\csc.exe' |
    Select-Object -First 1
if (!$compiler) { throw '未找到 Visual Studio 的 Roslyn 编译器' }
$runtime = "$env:ProgramFiles\dotnet\shared"
$core = Get-ChildItem "$runtime\Microsoft.NETCore.App" -Directory -Filter '8.0.*' |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
$desktop = Get-ChildItem "$runtime\Microsoft.WindowsDesktop.App" -Directory -Filter '8.0.*' |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$core -or !$desktop) { throw '未找到 .NET 8 桌面运行库' }
if ((Get-Item -LiteralPath $Interop).VersionInfo.FileMajorPart -ne 31) { throw '请使用 Inventor 2027 接口程序集' }
$dest = (New-Item -ItemType Directory -Force -Path $OutputDir).FullName
$refs = 'System.Private.CoreLib','System.Runtime','System.Runtime.InteropServices','System.Collections',
    'System.ComponentModel.Primitives','System.ComponentModel','System.Text.Json','System.Memory',
    'mscorlib','netstandard' | ForEach-Object { "/r:$($core.FullName)\$_.dll" }
& $compiler /nologo /noconfig /nostdlib /platform:x64 /optimize+ /target:library @refs `
    "/r:$($desktop.FullName)\System.Windows.Forms.dll" "/r:$Interop" "/out:$dest\SwzCapture.dll" `
    "$PSScriptRoot\SwzCapture.cs"
if ($LASTEXITCODE -ne 0) { throw "采集插件编译失败，退出码 $LASTEXITCODE" }
Copy-Item -LiteralPath "$PSScriptRoot\SwzCapture.addin" -Destination $dest
Write-Output $dest
