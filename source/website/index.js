import { Loc } from '../engine/core/localization.js';
import { AddDiv, AddDomElement } from '../engine/viewer/domutils.js';
import { Embed } from './embed.js';
import { Website } from './website.js';
import { SetEventHandler, HandleEvent } from './eventhandler.js';
import { PluginType, RegisterPlugin } from './pluginregistry.js';
import { ButtonDialog, ProgressDialog } from './dialog.js';
import { ShowMessageDialog } from './dialogs.js';
import { createViewerTestProbe } from './testprobe.js';
export { createViewerTestProbe };

import * as Engine from '../engine/main.js';
export { Engine };

import './css/icons.css';
import './css/themes.css';
import './css/core.css';
import './css/controls.css';
import './css/dialogs.css';
import './css/treeview.css';
import './css/panelset.css';
import './css/navigator.css';
import './css/sidebar.css';
import './css/website.css';
import './css/embed.css';

export const UI = {
    ButtonDialog,
    ProgressDialog,
    ShowMessageDialog,
    HandleEvent,
    Loc
};

export function SetWebsiteEventHandler (eventHandler)
{
    SetEventHandler (eventHandler);
}

export function RegisterHeaderPlugin (plugin)
{
    RegisterPlugin (PluginType.Header, plugin);
}

export function RegisterToolbarPlugin (plugin)
{
    RegisterPlugin (PluginType.Toolbar, plugin);
}

function isSameOriginParent () {
    try { return window.parent.location.origin === window.location.origin; }
    catch { return false; }
}
export function StartWebsite (onReady)
{
    window.addEventListener ('load', () => {
        if (window.self !== window.top && !isSameOriginParent ()) {
            let noEmbeddingDiv = AddDiv (document.body, 'noembed');
            AddDiv (noEmbeddingDiv, null, Loc ('Embedding Online 3D Viewer in an iframe is not supported.'));
            let link = AddDomElement (noEmbeddingDiv, 'a', null, Loc ('Open Online 3D Viewer'));
            link.target = '_blank';
            link.href = window.self.location;
            return;
        }

        Engine.SetLocalizedStrings ({"Display Style":{"zh-CN":"显示样式","zh-TW":"顯示樣式"},"Shaded With Edges":{"zh-CN":"带边线上色","zh-TW":"帶邊線彩現"},"Shaded":{"zh-CN":"上色","zh-TW":"彩現"},"Hidden Lines Removed":{"zh-CN":"消除隐藏线","zh-TW":"移除隱藏線"},"Hidden Lines Visible":{"zh-CN":"隐藏线可见","zh-TW":"顯示隱藏線"},"Wireframe":{"zh-CN":"线架图","zh-TW":"線架構"},"Play animation":{"zh-TW":"播放動畫","zh-CN":"播放动画"},"Pause animation":{"zh-TW":"暫停動畫","zh-CN":"暂停动画"},"Select animation":{"zh-TW":"選擇動畫","zh-CN":"选择动画"},"Material variants":{"zh-TW":"材質變體","zh-CN":"材质变体"},"Model cameras":{"zh-TW":"內置相機","zh-CN":"内置相机"},"XMP Metadata":{"zh-TW":"XMP 元數據","zh-CN":"XMP 元数据"},"Show all meshes":{"zh-CN":"显示全部网格"},"Hide mesh":{"zh-CN":"隐藏网格"},"Fit mesh to window":{"zh-CN":"网格适应窗口"},"Remove isolation":{"zh-CN":"取消隔离"},"Isolate mesh":{"zh-CN":"隔离网格"},"Environment":{"zh-CN":"环境"},"Physical":{"zh-CN":"物理材质"},"Vertex colors":{"zh-CN":"顶点颜色"},"Loading Model":{"zh-CN":"正在加载模型"},"Select Model":{"zh-CN":"选择模型"},"Multiple importable models found. Select the model you would like to import from the list below.":{"zh-CN":"找到多个模型，请选择要打开的模型。"},"Drag and drop 3D models here.":{"zh-TW":"拖拉3D模型到這裡","zh-CN":"拖拉3D模型到这裡"},"Check an example file:":{"zh-TW":"查看範例文件：","zh-CN":"查看范例文件："},"Fit model to window":{"zh-TW":"自行調整窗口","zh-CN":"适应窗口"},"Set Y axis as up vector":{"zh-TW":"Y軸向上","zh-CN":"Y 轴向上"},"Set Z axis as up vector":{"zh-TW":"Z軸向上","zh-CN":"Z 轴向上"},"Flip up vector":{"zh-TW":"上下翻轉","zh-CN":"翻转"},"Fixed up vector":{"zh-TW":"固定移動","zh-CN":"锁定竖轴"},"Free orbit":{"zh-TW":"自由移動","zh-CN":"自由旋转"},"Perspective camera":{"zh-TW":"透視相機","zh-CN":"透视"},"Orthographic camera":{"zh-TW":"等距相機","zh-CN":"正交"},"Files":{"zh-TW":"文件","zh-CN":"文件"},"Materials":{"zh-TW":"材質","zh-CN":"材质"},"Meshes":{"zh-TW":"網格","zh-CN":"网格"},"Details":{"zh-TW":"詳情","zh-CN":"详情"},"Calculate":{"zh-TW":"計算","zh-CN":"计算"},"Model Display":{"zh-TW":"模型顯示設定","zh-CN":"显示设置"},"Background Color":{"zh-TW":"背景顏色","zh-CN":"背景颜色"},"Show Edges":{"zh-TW":"顯示邊緣","zh-CN":"显示边缘"},"Edge Color":{"zh-TW":"邊緣顏色","zh-CN":"边缘颜色"},"Edge Angle Threshold":{"zh-TW":"邊角臨界值","zh-CN":"边缘角度阈值"},"Reset to Default":{"zh-TW":"恢復默認設置","zh-CN":"恢复默认设置"},"Importing Model":{"zh-TW":"模型匯入中...","zh-CN":"正在导入模型…"},"Visualizing Model":{"zh-TW":"模型渲染中...","zh-CN":"正在渲染模型…"},"Something went wrong":{"zh-TW":"出錯了！","zh-CN":"出错了！"},"No importable file found.":{"zh-TW":"無法載入要匯入的文件","zh-CN":"无法加载模型文件"},"Failed to load file for import.":{"zh-TW":"無法載入要匯入的文件","zh-CN":"无法加载模型文件"},"The remote server refused to fulfill the request. Check if the url is correct, and make sure that CORS requests are allowed on the remote server.":{"zh-TW":"遠端伺服器拒絕完成請求。請檢查模型URL是否正確，並確保遠端伺服器上允許 CORS 請求。","zh-CN":"远端伺服器拒绝完成请求。请检查模型URL是否正确，并确保远端伺服器上允许 CORS 请求。"},"Failed to import model.":{"zh-TW":"模型匯入失敗","zh-CN":"模型导入失败"},"Unknown error.":{"zh-TW":"未知錯誤","zh-CN":"未知错误"},"OK":{"zh-TW":"確定","zh-CN":"确定"},"Cancel":{"zh-TW":"取消","zh-CN":"取消"},"Close":{"zh-TW":"關閉","zh-CN":"关闭"},"Create":{"zh-TW":"創建","zh-CN":"创建"},"Settings":{"zh-TW":"設置","zh-CN":"设置"},"Light mode":{"zh-TW":"明亮模式","zh-CN":"浅色模式"},"Dark mode":{"zh-TW":"暗黑模式","zh-CN":"深色模式"},"Import Settings":{"zh-TW":"匯入設置","zh-CN":"导入设置"},"Default Color":{"zh-TW":"默認顏色","zh-CN":"默认颜色"},"Default Line Color":{"zh-TW":"默認線條顏色","zh-CN":"默认线条颜色"},"Background Image":{"zh-TW":"背景圖片","zh-CN":"背景图片"},"No Name":{"zh-TW":"未命名","zh-CN":"未命名"},"Info":{"zh-TW":"資訊","zh-CN":"资讯"},"Missing Files":{"zh-TW":"缺失的文件","zh-CN":"缺失的文件"},"Available Files":{"zh-TW":"可用的文件","zh-CN":"可用的文件"},"Open from your device":{"zh-TW":"從設備中打開","zh-CN":"从设备中打开"},"Open from url":{"zh-TW":"從URL中打開","zh-CN":"从URL中打开"},"Here you can load models based on their urls. You can add more lines if your model builds up from multiple files.":{"zh-TW":"在這裡，您可以根據URL匯入模型。如果您的模型由多個文件組成，您可以添加多行。","zh-CN":"在这裡，您可以根据URL汇入模型。如果您的模型由多个文件组成，您可以添加多行。"},"Measure":{"zh-TW":"測量","zh-CN":"测量"},"Download":{"zh-TW":"下載","zh-CN":"下载"},"Export":{"zh-TW":"匯出","zh-CN":"汇出"},"Share":{"zh-TW":"分享","zh-CN":"分享"},"Create snapshot":{"zh-TW":"創建快照","zh-CN":"创建快照"},"Flat list":{"zh-TW":"列表視圖","zh-CN":"列表视图"},"Tree view":{"zh-TW":"樹形視圖","zh-CN":"树形视图"},"Expand all":{"zh-TW":"展開全部","zh-CN":"展开全部"},"Collapse all":{"zh-TW":"折疊全部","zh-CN":"折叠全部"},"Show/hide meshes":{"zh-TW":"顯示/隱藏網格","zh-CN":"显示/隐藏网格"},"Fit meshes to window":{"zh-TW":"網格適應視窗","zh-CN":"网格适应窗口"},"Create Snapshot":{"zh-TW":"創建快照","zh-CN":"创建快照"},"Small":{"zh-TW":"小","zh-CN":"小"},"Medium":{"zh-TW":"中","zh-CN":"中"},"Large":{"zh-TW":"大","zh-CN":"大"},"Custom":{"zh-TW":"自訂","zh-CN":"自订"},"Width":{"zh-TW":"寬","zh-CN":"宽"},"Height":{"zh-TW":"高","zh-CN":"高"},"Transparent background":{"zh-TW":"透明背景","zh-CN":"透明背景"},"Sharing Link":{"zh-TW":"分享連結","zh-CN":"分享连结"},"Embedding Code":{"zh-TW":"嵌入代碼","zh-CN":"嵌入代码"},"Use customized settings":{"zh-TW":"使用自訂設置","zh-CN":"使用自订设置"},"Copy":{"zh-TW":"複製","zh-CN":"複制"},"Copied":{"zh-TW":"已複製","zh-CN":"已複制"},"Select the format from the list below, and adjust the settings of the selected format.":{"zh-TW":"從下面的列表中選擇格式，並調整所選格式的設置。","zh-CN":"从下面的列表中选择格式，并调整所选格式的设置。"},"Export Failed":{"zh-TW":"匯出失敗","zh-CN":"汇出失败"},"The model doesn't contain any meshes.":{"zh-TW":"模型不包含任何網格。","zh-CN":"模型不包含任何网格。"},"Exporting Model":{"zh-TW":"模型匯出中","zh-CN":"模型汇出中"},"Scope":{"zh-TW":"範圍","zh-CN":"范围"},"Rotation":{"zh-TW":"旋轉","zh-CN":"旋转"},"Entire Model":{"zh-TW":"整個模型","zh-CN":"整个模型"},"Visible Only":{"zh-TW":"僅可見部分","zh-CN":"仅可见部分"},"No Rotation":{"zh-TW":"無旋轉","zh-CN":"无旋转"},"-90 Degrees":{"zh-TW":"-90度","zh-CN":"-90度"},"90 Degrees":{"zh-TW":"90度","zh-CN":"90度"},"Select a point.":{"zh-TW":"選擇一個點","zh-CN":"选择一个点"},"Select another point.":{"zh-TW":"選擇另一個點","zh-CN":"选择另一个点"},"Distance of points":{"zh-TW":"兩點之間的距離","zh-CN":"两点之间的距离"},"Distance of parallel faces":{"zh-TW":"平行面之間的距離","zh-CN":"平行面之间的距离"},"Angle of faces":{"zh-TW":"面之間的角度","zh-CN":"面之间的角度"},"Cookies Policy":{"zh-TW":"Cookies政策","zh-CN":"Cookies政策"},"This website uses cookies to offer you better user experience. See the details at the {{- link }} page.":{"zh-TW":"本網站使用cookies為您提供更好的用戶體驗。請查看{{- link }}頁面的詳細資訊。","zh-CN":"本网站使用cookies为您提供更好的用户体验。请查看{{- link }}页面的详细资讯。"},"Accept":{"zh-TW":"接受","zh-CN":"接受"},"Vertices":{"zh-TW":"點","zh-CN":"顶点"},"Lines":{"zh-TW":"線","zh-CN":"线"},"Triangles":{"zh-TW":"三角形","zh-CN":"三角形"},"Unit":{"zh-TW":"單位","zh-CN":"单位"},"Millimeter":{"zh-TW":"毫米","zh-CN":"毫米"},"Centimeter":{"zh-TW":"釐米","zh-CN":"厘米"},"Meter":{"zh-TW":"米","zh-CN":"米"},"Inch":{"zh-TW":"英寸","zh-CN":"英寸"},"Foot":{"zh-TW":"英尺","zh-CN":"英尺"},"Size X":{"zh-TW":"尺寸 X","zh-CN":"尺寸 X"},"Size Y":{"zh-TW":"尺寸 Y","zh-CN":"尺寸 Y"},"Size Z":{"zh-TW":"尺寸 Z","zh-CN":"尺寸 Z"},"Volume":{"zh-TW":"體積","zh-CN":"体积"},"Surface":{"zh-TW":"表面積","zh-CN":"表面积"},"Unknown":{"zh-TW":"未知","zh-CN":"未知"},"Asset properties":{"zh-TW":"資源屬性","zh-CN":"资源属性"},"Mesh properties":{"zh-TW":"網格屬性","zh-CN":"网格属性"},"Scene properties":{"zh-TW":"場景屬性","zh-CN":"场景属性"},"Node properties":{"zh-TW":"節點屬性","zh-CN":"节点属性"},"Default":{"zh-TW":"默認","zh-CN":"默认"},"Model":{"zh-TW":"來自模型","zh-CN":"来自模型"},"Source":{"zh-TW":"來源","zh-CN":"来源"},"Type":{"zh-TW":"類型","zh-CN":"类型"},"Color":{"zh-TW":"顏色","zh-CN":"颜色"},"Ambient":{"zh-TW":"環境光","zh-CN":"环境光"},"Specular":{"zh-TW":"高光","zh-CN":"高光"},"Metalness":{"zh-TW":"金屬度","zh-CN":"金属度"},"Roughness":{"zh-TW":"粗糙度","zh-CN":"粗糙度"},"Opacity":{"zh-TW":"透明度","zh-CN":"透明度"},"Diffuse Map":{"zh-TW":"漫反射貼圖","zh-CN":"漫反射贴图"},"Bump Map":{"zh-TW":"凹凸貼圖","zh-CN":"凹凸贴图"},"Normal Map":{"zh-TW":"法線貼圖","zh-CN":"法线贴图"},"Emissive Map":{"zh-TW":"自發光貼圖","zh-CN":"自发光贴图"},"Specular Map":{"zh-TW":"高光貼圖","zh-CN":"高光贴图"},"Metallic Map":{"zh-TW":"金屬貼圖","zh-CN":"金属贴图"},"Please wait...":{"zh-TW":"請稍等...","zh-CN":"请稍候…"},"Materials ({0})":{"zh-TW":"材質 ({0})","zh-CN":"材质 ({0})"},"Meshes ({0})":{"zh-TW":"網格 ({0})","zh-CN":"网格 ({0})"},"Calculate...":{"zh-TW":"計算...","zh-CN":"计算…"}});
        Engine.SetLanguageCode (document.documentElement.lang);

        let website = new Website ({
            headerDiv : document.getElementById ('header'),
            headerButtonsDiv : document.getElementById ('header_buttons'),
            toolbarDiv : document.getElementById ('toolbar'),
            mainDiv : document.getElementById ('main'),
            introDiv : document.getElementById ('intro'),
            fileNameDiv : document.getElementById ('main_file_name'),
            leftContainerDiv : document.getElementById ('main_left_container'),
            navigatorDiv : document.getElementById ('main_navigator'),
            navigatorSplitterDiv : document.getElementById ('main_navigator_splitter'),
            rightContainerDiv : document.getElementById ('main_right_container'),
            sidebarDiv : document.getElementById ('main_sidebar'),
            sidebarSplitterDiv : document.getElementById ('main_sidebar_splitter'),
            viewerDiv : document.getElementById ('main_viewer'),
            fileInput : document.getElementById ('open_file')
        });
        website.Load ();
        onReady (website);
    });
}

export function StartEmbed ()
{
    window.addEventListener ('load', () => {
        let embed = new Embed ({
            viewerDiv : document.getElementById ('embed_viewer'),
            websiteLinkDiv : document.getElementById ('website_link')
        });
        embed.Load ();
    });
}
