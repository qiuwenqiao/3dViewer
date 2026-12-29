@echo off
rem ////////////////////////////////////////////////////////////////////////
rem Desc:  使用本机 Emscripten 7.0.5 及配套 Python 重建模型内核，环境仅在本次构建有效。
rem Params: [IN] 可指定 occt、rhino、ifc 中的一个或多个，省略时全部构建。
setlocal
if not defined EMSDK set "EMSDK=%~dp0..\..\target\kernels\sdk7"
for %%D in ("%EMSDK%") do set "EMSDK=%%~fD"
set "EM_CONFIG=%EMSDK%\.emscripten"
set "PATH=%USERPROFILE%\.cargo\bin;%EMSDK%\upstream\emscripten;%EMSDK%\upstream\bin;%EMSDK%\python\3.13.3_64bit;%PATH%"
where ninja.exe >nul 2>nul || (
    for /f "usebackq delims=" %%F in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -find Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe`) do set "PATH=%%~dpsF;%PATH%"
)
"%EMSDK%\python\3.13.3_64bit\python.exe" "%~dp0build.py" %*
exit /b %errorlevel%
