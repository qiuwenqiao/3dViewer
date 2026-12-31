# 默认使用 PowerShell 7 的 Roslyn，Windows PowerShell 可使用 VS 2022。
param(
    [string]$Interop = "$env:ProgramFiles\Autodesk\Inventor 2027\Bin\Autodesk.Inventor.Interop.dll",
    [string]$OutputDir = "$PSScriptRoot\..\..\..\target\model-tools\SwzCapture",
    [ValidateSet("Auto","PowerShell","VisualStudio")][string]$Compiler = "Auto"
)
$ErrorActionPreference = 'Stop'
$runtime = "$env:ProgramFiles\dotnet\shared"
foreach ($version in '10.0.*','8.0.*') {
    $core = Get-ChildItem "$runtime\Microsoft.NETCore.App" -Directory -Filter $version |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
    $desktop = Get-ChildItem "$runtime\Microsoft.WindowsDesktop.App" -Directory -Filter $version |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
    if ($core -and $desktop) { break }
}
if (!$core -or !$desktop) { throw '未找到 .NET 10 或 8 桌面运行库' }
if ((Get-Item -LiteralPath $Interop).VersionInfo.FileMajorPart -ne 31) { throw '请使用 Inventor 2027 接口程序集' }
$dest = (New-Item -ItemType Directory -Force -Path $OutputDir).FullName
$sources = "$PSScriptRoot\SwzCapture.cs", "$PSScriptRoot\CaptureInbox.cs", "$PSScriptRoot\BitmapCapture.cs"
$refs = 'System.Private.CoreLib','System.Runtime','System.Runtime.InteropServices','System.Collections',
    'System.ComponentModel.Primitives','System.ComponentModel','System.Text.Json','System.Memory',
    'mscorlib','netstandard','System.Threading','System.Windows.Forms.Primitives','System.Windows.Forms' |
    ForEach-Object {
        $path = Join-Path $core.FullName "$_.dll"
        if (Test-Path -LiteralPath $path) { $path } else { Join-Path $desktop.FullName "$_.dll" }
    }
if ($Compiler -eq 'Auto') {
    $Compiler = if ($PSVersionTable.PSVersion -ge [version]'7.2') { 'PowerShell' } else { 'VisualStudio' }
}
if ($Compiler -eq 'VisualStudio') {
    $vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\Installer\vswhere.exe'
    $csc = & $vswhere -latest -products '*' -find 'MSBuild\Current\Bin\Roslyn\csc.exe' | Select-Object -First 1
    if (!$csc) { throw '未找到 Visual Studio 的 Roslyn 编译器' }
    $argsRef = ($refs + $Interop) | ForEach-Object { "/r:$_" }
    & $csc /nologo /noconfig /nostdlib /platform:x64 /optimize+ /target:library @argsRef "/out:$dest\SwzCapture.dll" @sources
    if ($LASTEXITCODE -ne 0) { throw "采集插件编译失败，退出码 $LASTEXITCODE" }
} else {
    $references = [Microsoft.CodeAnalysis.MetadataReference[]]@(
        foreach ($path in ($refs + $Interop)) {
            [Microsoft.CodeAnalysis.MetadataReference]::CreateFromFile($path)
        }
    )
    $trees = foreach ($source in $sources) {
        $code = Get-Content -Raw -Encoding UTF8 -LiteralPath $source
        [Microsoft.CodeAnalysis.CSharp.CSharpSyntaxTree]::ParseText($code)
    }
    $options = [Microsoft.CodeAnalysis.CSharp.CSharpCompilationOptions]::new(
        [Microsoft.CodeAnalysis.OutputKind]::DynamicallyLinkedLibrary).WithPlatform(
        [Microsoft.CodeAnalysis.Platform]::X64).WithOptimizationLevel([Microsoft.CodeAnalysis.OptimizationLevel]::Release)
    $compilation = [Microsoft.CodeAnalysis.CSharp.CSharpCompilation]::Create(
        'SwzCapture', [Microsoft.CodeAnalysis.SyntaxTree[]]$trees, $references, $options)
    $stream = [IO.MemoryStream]::new()
    try {
        $result = $compilation.Emit($stream)
        if (!$result.Success) { throw ($result.Diagnostics -join [Environment]::NewLine) }
        [IO.File]::WriteAllBytes("$dest\SwzCapture.dll", $stream.ToArray())
    } finally {
        $stream.Dispose()
    }
}
Copy-Item -LiteralPath "$PSScriptRoot\SwzCapture.addin" -Destination $dest
Write-Output $dest
