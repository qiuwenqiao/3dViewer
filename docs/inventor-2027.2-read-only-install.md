# 在另一台电脑上安装 Inventor 2027.2 简体中文只读模式

交接日期为 2026-12-28。适用于尚未安装 Inventor 2027 的 Windows 电脑。目标是只安装 **Inventor Read-only Mode**，用它在本地查看 IPT，不购买订阅、不激活专业版。

**新电脑能联网时，直接在新电脑按第 1 节创建只读安装包。** 带一份能正常打开的 `.ipt` 文件用于验收即可。无需复制原电脑的程序目录、注册表、项目仓库或插件。新电脑不能联网时，先看第 2 节。

原电脑只验证了 **2027.0** 能查看 IPT。目标 **2027.2（Build 334）** 增加了只读模式加载自定义插件的能力。若新电脑只要求看图，2027.0 可以满足已验证的用途，但应记录实际版本。

## 1. 新电脑联网安装

按 [Inventor 2027 系统要求](https://help.autodesk.com/view/INVNTOR/2027/ENU/?caas=caas%2Fsfdcarticles%2Fsfdcarticles%2FSystem-requirements-for-Autodesk-Inventor-2027.html)核对 64 位 Windows 11、内存和显卡。官方完整产品的下载、临时解压及安装合计约 40 GB，可按此预留空间。请准备能在新电脑上确认安装权限的账户。

1. 登录 [Autodesk Account](https://manage.autodesk.com/)，打开 **产品和服务 → 自定义安装（Custom Install）→ 创建包（Create Package / Create New）**。
2. 选择账户可用的许可类型，添加 **Inventor 2027**，语言选 **简体中文**。在右侧版本菜单选 **Specific Version…（指定版本）**，若提供 **2027.2** 就直接选它。默认的 Latest 可能对应其他构建。若只有 2027 基础版，可先安装只读基础版，再按第 3 节更新。[官方版本选择说明](https://www.autodesk.com/support/download-install/individuals/configure/install-your-product)
3. 展开 **Customizations（自定义设置）**，按[官方只读安装说明](https://www.autodesk.com/support/technical/article/caas/sfdcarticles/sfdcarticles/Install-Inventor-Read-only-Mode-without-Inventor-itself.html)勾选下面这一项。部分界面需先点 **Next（下一步）** 才能看到。

   **☑ Only install Inventor Read-only mode (without Inventor)**

   如果没有这项，先确认进入了自定义安装并选中了 Inventor，不要继续普通专业版安装。只需查看 IPT 时，可取消资源中心库、电气目录浏览器和 DWG TrueView 等可选项，保留安装器要求的共享组件。
4. 为单台电脑选择 **Install（安装）**，填写包名，例如 `Inventor-2027.2-RO-CHS`。核对目标版本、语言、只读勾选项和组件清单，由安装人阅读并确认许可条款，再下载生成的安装程序。
5. 在新电脑上运行 Autodesk 签名有效的安装程序，保持联网直至下载、安装完成。按安装器提示决定是否重启。打开开始菜单中的 **Inventor Read-only Mode 2027 - 简体中文**，按第 4 节检查实际版本。已经是 2027.2 时无需重复更新。

## 2. 另一台电脑离线，或账户没有可用产品

- **目标机离线**。在联网电脑上按第 1 节选择相同版本、语言和只读选项，选择 **Deploy（部署）**，按 [Autodesk 部署说明](https://help.autodesk.com/cloudhelp/ENU/Autodesk-Installation-Admin-ODIS/files/create_deployments_from_Account.htm)生成完整部署映像。请管理员核对映像包含目标版本所需文件及部署路径在目标机可用，再移交整个映像和配套的 `Install <部署名>.bat`。在目标机确认脚本指向可访问的映像位置后运行。单独复制下载器无法保证离线安装。此路径未在新电脑实测。
- **账户里没有 Inventor 或没有创建包权限**。请有权限的管理员按上述选项提供官方只读部署包。原电脑上次登录网页时没有产品或更新，桌面 Access 当时未登录。换电脑后要重新核实账户可见内容。
- **已有压缩包**。原电脑项目目录下的 `target\inventor-ro-probe\Inventor2027-zh.7z` 为 2027.0 中文基础介质，大小 6,163,546,204 字节。已核对包内有 `Setup.exe`，没有原电脑另行生成的 `InventorRO.xml` 和 `Collection.xml`。直接双击解压后的 `Setup.exe` 不能保证只装查看器。原部署 XML 还含固定路径和原机的许可确认，勿直接套用。
- 需要核对拷贝是否完整时，在压缩包所在目录运行 `Get-FileHash .\Inventor2027-zh.7z -Algorithm SHA256`。原机实测值为 `367B33CDCE6D7122FF1BAE9B60FDDEB0E2F5727C2EC3CC3BDC3DA4844E341B64`，仅用于比对这份基础包。

## 3. 仅在已安装 2027 基础版时更新

[Autodesk 的更新说明](https://help.autodesk.com/cloudhelp/2027/ENU/Inventor-ReleaseNotes/files/Inventor_ReleaseNotes_updates_html.html)指出，更新不能单独卸载。回退需要卸载后重装原版本，升级前保留该电脑的安装源。

1. 在新电脑的 **Autodesk Access** 桌面客户端登录，查找 **Inventor 2027.2 Update**，也可在 Autodesk Account 的“产品和服务 → 产品更新”筛选 Inventor 2027。[可见更新与账户订阅或产品分配有关](https://help.autodesk.com/cloudhelp/ENU/Access-Individuals/files/Access_Help_access_for_individuals_getting_product_updates_with_access_html.html)。
2. 正常关闭 Inventor，确认官方更新适用于当前安装后执行，按提示重启。共享组件更新不会把 Inventor 升到 2027.2。若没有目标更新或安装器不识别只读部署，保留当前能用的版本，记录提示并向管理员或 Autodesk 确认。不要反复运行基础包。

## 4. 在新电脑验收

1. 从开始菜单打开 **Inventor Read-only Mode 2027**。确认窗口显示只读模式，在任务管理器“详细信息”中核对进程为 `InvRO.exe`。若出现专业版激活提示，关闭后重新核对只读入口。默认位置为 `C:\Program Files\Autodesk\Inventor 2027\Bin\InvRO.exe`。
2. 打开“帮助 → 关于”，确认 **2027.2 / Build 334**，对应的[官方安装版本号](https://www.autodesk.com/support/technical/article/caas/sfdcarticles/sfdcarticles/Inventor-Build-Numbers.html)为 `31.20.33400.0000`。开始菜单只写 2027，无法据此区分小版本。
3. 在只读窗口中选择“打开”，选一份本机 IPT。确认能看到实体和模型树，可以旋转、缩放并正常关闭。不要依赖双击 IPT，文件关联可能指向其他软件。
4. 记录电脑名、实际版本、只读进程、样本名及结果。只需看图时，到此结束。若需复核版本，可在程序运行时用 PowerShell 读取实际进程路径和文件版本，无需管理员修改注册表。

```powershell
Get-Process -Name InvRO -ErrorAction Stop |
    Select-Object Id, Path, @{Name='FileVersion'; Expression={$_.FileVersionInfo.FileVersion}}
```

## 5. 安装失败时

| 现象 | 处理 |
|---|---|
| 2027.2 提示计算机不符合最低要求 | [2027.2 官方发行说明](https://help.autodesk.com/cloudhelp/2027/ENU/Inventor-ReleaseNotes/files/updates/Inventor_ReleaseNotes_updates_2027_2_fixed_bugs_november_html.html)建议更新 Autodesk ODIS 后重试。先核对现有版本，获准后再更新。若仍失败，保留日志，请 Autodesk 确认该更新是否适用于只读部署。 |
| 进度停在 2% 或返回 4000 | 先看 `%LOCALAPPDATA%\Autodesk\ODIS\Install.log` 和本次部署日志，定位第一个失败组件、错误码和回滚状态。原电脑上次基础包安装时是协议注册返回 `0x80070005`，随后回滚。仅凭进度或 4000 不能认定是同一原因。 |
| 再次出现注册表拒绝访问 | 仅原电脑出现过此情况。当时管理员对 `HKLM\SOFTWARE\Classes` 根键的权限测试失败，SYSTEM 无写入测试通过。经当次授权，用一次性 SYSTEM 计划任务从受保护的安装源运行官方安装器，返回 `0`，任务已移除。未改注册表权限或关闭防护。具体拒绝机制未确定。新电脑不要预先创建 SYSTEM 任务或放宽权限。 |

## 附录：仅供需要自动采集的开发人员

[2027.2 新功能说明](https://help.autodesk.com/cloudhelp/2027/ENU/Inventor-WhatsNew/files/INV2027-2-GENERAL.htm)确认只读模式可以加载自定义插件，`.addin` 需包含 `<SupportedProductEditions>1536</SupportedProductEditions>`。通用 [Camera.SaveAsBitmap](https://help.autodesk.com/cloudhelp/2027/ENU/Inventor-API/files/Camera_SaveAsBitmap.htm) 文档描述了 PNG 输出，**只读模式下能否完成采集仍须实测**。

原电脑 2027.0 的外部 COM 测试返回 `0x800401E3`，四个文件未产生合格基准图。此结果不能推断 2027.2 插件的表现。

仅在新电脑需要开发验证时，检出 `3dViewer` 仓库并准备 Node.js 项目依赖。采集插件源码、清单、构建脚本和批次工具均在 [tools/model-visual/inventor/](../tools/model-visual/inventor/) 下。选一个空目录放入四个不同的测试 IPT，包含非对称零件。不要拷贝旧批次的 `job.json`，其中含原机绝对路径。

1. 确认获准部署插件后，在仓库根目录运行 `.\tools\model-visual\inventor\build.ps1`。脚本使用本机 VS Roslyn、.NET 8 桌面运行库和 Inventor 2027 Interop，输出到 `target\model-tools\SwzCapture\`。按[插件部署说明](https://help.autodesk.com/cloudhelp/2026/ENU/Inventor-API/files/CreatingAnAddIn_Overview.htm)核对当前用户的插件搜索目录，将 DLL 和同名 `.addin` 放在同一子目录，核对加载项 **SWZ IPT Capture**。只编译不会自动部署。
2. 关闭查看会话。在仓库根目录打开 PowerShell，按实际安装位置核对 `$ro`，再按提示输入放置四个样本的文件夹路径。以下命令会在当前用户临时目录创建独立批次，启动空白只读进程。

```powershell
$ro = 'C:\Program Files\Autodesk\Inventor 2027\Bin\InvRO.exe'
$samples = Read-Host '请输入四个 IPT 所在的目录，不带引号'
$files = @(Get-ChildItem -LiteralPath $samples -File -Filter '*.ipt' -ErrorAction Stop |
    Sort-Object Name | Select-Object -ExpandProperty FullName)
if ($files.Count -ne 4) { throw '样本目录中应有四个 IPT 文件' }
$batch = Join-Path $env:TEMP ('ro-2027-2-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
Write-Output $batch
node .\tools\model-visual\inventor\capture.mjs prepare $batch @files
if ($LASTEXITCODE -ne 0) { throw '任务准备失败，请检查样本路径和批次目录' }
$previous = $env:SWZ_INVENTOR_CAPTURE
try {
    $env:SWZ_INVENTOR_CAPTURE = $batch
    Start-Process -FilePath $ro -ArgumentList '/language=CHS'
} finally {
    $env:SWZ_INVENTOR_CAPTURE = $previous
}
```

3. 在同一 PowerShell 中核对本批 `host.json` 中的 `kProductEditionInventorRO` 和 Build 334。没有该文件时先排查插件加载、环境变量和宿主就绪状态。待出现 `done.json` 或确认失败后，运行 `node .\tools\model-visual\inventor\capture.mjs check $batch`，检查 `results.json`、各模型的 `frames.json` 或 `partial.json` 及错误文件。
4. 四个 IPT 各采 `iso/front/right/top`，共 16 张 512×512 无损 PNG。逐项核对正交投影、语义朝向、包围盒中心和每视角 `unit`，纯色背景 RGB(30, 41, 59)，无坐标轴、阴影、AO 和额外描边。脚本通过后仍要复核实际朝向和像素尺度。失败时保留模型路径、软件、视角及原始错误。未通过前，IPT 仅作人工参照，不接入正式基准。
