//////////////////////////////////////////////////////////////////////////
//Desc:  在 Inventor 2027.2 只读进程中逐件打开 IPT，输出四向正交 PNG 与毫米制取景记录。
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using Inventor;
using File = System.IO.File;
using Path = System.IO.Path;
using Timer = System.Windows.Forms.Timer;

[ComVisible(true), Guid("C9391897-F391-4DB0-97B5-C2F2E16BB2D9"), ClassInterface(ClassInterfaceType.None)]
public sealed class SwzCapture : ApplicationAddInServer
{
    private Application app;
    private Timer timer;
    private string root;
    private const string Engine = "Inventor 2027.2 Read-Only";

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取启动器传入的专用目录，普通查看会话不执行任何操作。
    //Params: [IN] site 当前宿主的插件入口
    //        [IN] firstTime 宿主首次加载标记，本插件不创建界面
    public void Activate(ApplicationAddInSite site, bool firstTime)
    {
        root = System.Environment.GetEnvironmentVariable("SWZ_INVENTOR_CAPTURE");
        if (string.IsNullOrEmpty(root)) return;
        app = site.Application;
        // 激活时 Inventor 还在加载其他插件，必须回到宿主界面线程后再打开零件。
        timer = new Timer { Interval = 500 };
        timer.Tick += OnReady;
        timer.Start();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  宿主就绪后只运行一次，拒绝使用专业版或旧版的输出充当只读版证据。
    //Params: [IN] sender 界面定时器
    //        [IN] args 消息循环事件参数
    private void OnReady(object sender, EventArgs args)
    {
        timer.Stop();
        try {
            if (!app.Ready) {
                timer.Start();
                return;
            }
            var version = app.SoftwareVersion;
            var build = version.BuildIdentifier;
            var edition = version.ProductEdition;
            File.WriteAllText(Path.Combine(root, "host.json"), JsonSerializer.Serialize(new {
                version.DisplayName, version.Major, version.Minor, build, edition = edition.ToString()
            }));
            if (edition != ProductEditionEnum.kProductEditionInventorRO || version.Major != 31 || build != 334)
                throw new InvalidOperationException($"要求 2027.2 只读版，实际为 {version.DisplayName} {edition} / {build}");
            if (app.Documents.Count != 0)
                throw new InvalidOperationException("仅在空白独立会话中采集，当前已有打开的文档。");

            using var job = JsonDocument.Parse(File.ReadAllText(Path.Combine(root, "job.json")));
            var options = app.DisplayOptions;
            bool indicator = options.Show3DIndicator;
            bool silent = app.SilentOperation;
            try {
                app.SilentOperation = true;
                options.Show3DIndicator = false;
                foreach (var item in job.RootElement.GetProperty("items").EnumerateArray())
                    CapturePart(item, job.RootElement, build);
            } finally {
                try { options.Show3DIndicator = indicator; }
                finally { app.SilentOperation = silent; }
            }
            File.WriteAllText(Path.Combine(root, "done.json"), JsonSerializer.Serialize(new { build }));
        } catch (Exception ex) {
            File.WriteAllText(Path.Combine(root, "error.txt"), ex.ToString());
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取实体精确包围盒，逐视角记录错误并关闭本次打开的零件，避免修改原件。
    //Params: [IN] item 原件路径与输出目录
    //        [IN] job 仓库标准视角、分辨率与背景
    //        [IN] build 实际运行的 Inventor 构建号
    private void CapturePart(JsonElement item, JsonElement job, int build)
    {
        string file = item.GetProperty("file").GetString();
        string dir = item.GetProperty("outDir").GetString();
        string stage = "open";
        try {
            var doc = app.Documents.Open(file, true);
            try {
                stage = "prepare";
                var part = (PartDocument)doc;
                var box = part.ComponentDefinition.PreciseRangeBox;
                var min = Millimeters(box.MinPoint);
                var max = Millimeters(box.MaxPoint);
                var view = part.Views[1];
                view.DisplayMode = DisplayModeEnum.kShadedRendering;
                view.ShowAmbientShadows = false;
                view.ShowGroundPlane = false;
                view.ShowGroundReflections = false;
                view.ShowGroundShadows = false;
                view.ShowObjectShadows = false;
                if (app.DisplayOptions.Show3DIndicator || view.DisplayMode != DisplayModeEnum.kShadedRendering ||
                    view.ShowAmbientShadows || view.ShowGroundPlane || view.ShowGroundReflections ||
                    view.ShowGroundShadows || view.ShowObjectShadows)
                    throw new InvalidOperationException("显示设置回读与采集要求不符。");

                var frames = new List<object>();
                foreach (var axes in job.GetProperty("views").EnumerateArray()) {
                    string name = axes.GetProperty("view").GetString();
                    try {
                        frames.Add(CaptureView(view, min, max, job, axes, Path.Combine(dir, name + ".png")));
                    } catch (Exception ex) {
                        File.WriteAllText(Path.Combine(dir, name + ".error.txt"), $"{Engine} {file} {name}\n{ex}");
                    }
                }
                // 部分视角失败时仍保留其他视角的真实取景数据，单独标记为不完整。
                string receipt = frames.Count == 4 ? "frames.json" : "partial.json";
                File.WriteAllText(Path.Combine(dir, receipt), JsonSerializer.Serialize(new {
                    engine = Engine, build, file, bbox = new { min, max }, frames
                }));
                stage = "close";
            } finally {
                doc.Close(true);
            }
        } catch (Exception ex) {
            File.WriteAllText(Path.Combine(dir, "error.txt"), $"{Engine} {file} {stage}\n{ex}");
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将 Inventor 内部厘米坐标转换为查看器使用的毫米坐标。
    //Params: [IN] point 模型空间点
    //Result: 按 XYZ 排列的毫米坐标
    private static double[] Millimeters(Point point) => new[] { point.X * 10, point.Y * 10, point.Z * 10 };

    //////////////////////////////////////////////////////////////////////////
    //Desc:  用包围盒在图像平面上的投影跨度确定每像素毫米数，沿用现有采集器的留白。
    //Params: [IN] view 零件当前视图
    //        [IN] min 包围盒下界，毫米
    //        [IN] max 包围盒上界，毫米
    //        [IN] job 输出尺寸与纯色背景
    //        [IN] axes 视角名称及正交基向量
    //        [IN] path 要输出的 PNG 文件路径
    //Result: 与回放器一致的取景数据，无法确认正交相机时抛出异常
    private object CaptureView(View view, double[] min, double[] max, JsonElement job, JsonElement axes, string path)
    {
        var size = job.GetProperty("size").Deserialize<int[]>();
        var rgb = job.GetProperty("rgb").Deserialize<int[]>();
        var normal = axes.GetProperty("normal").Deserialize<double[]>();
        var right = axes.GetProperty("right").Deserialize<double[]>();
        var up = axes.GetProperty("up").Deserialize<double[]>();
        var center = new double[3];
        double spanX = 0, spanY = 0, squared = 0;
        for (int i = 0; i < 3; ++i) {
            center[i] = (min[i] + max[i]) / 2;
            double d = max[i] - min[i];
            spanX += Math.Abs(right[i]) * d;
            spanY += Math.Abs(up[i]) * d;
            squared += d * d;
        }
        double diag = Math.Sqrt(squared);
        if (!(diag > 0)) throw new InvalidDataException("零件包围盒为空。");
        double unit = 1.12 * Math.Max(spanX / size[0], Math.Max(spanY, diag * 0.25) / size[1]);
        var geo = app.TransientGeometry;
        var camera = view.Camera;
        camera.Perspective = false;
        camera.Target = geo.CreatePoint(center[0] / 10, center[1] / 10, center[2] / 10);
        camera.Eye = geo.CreatePoint((center[0] + 2 * diag * normal[0]) / 10,
            (center[1] + 2 * diag * normal[1]) / 10, (center[2] + 2 * diag * normal[2]) / 10);
        camera.UpVector = geo.CreateUnitVector(up[0], up[1], up[2]);
        // 直接导出相机，避免把正方形取景适配到桌面窗口的长宽比。
        camera.SetExtents(unit * size[0] / 10, unit * size[1] / 10);
        camera.GetExtents(out double width, out double height);
        if (camera.Perspective || Math.Abs(width * 10 / unit - size[0]) > 0.01 ||
            Math.Abs(height * 10 / unit - size[1]) > 0.01)
            throw new InvalidOperationException($"相机回读异常 Perspective={camera.Perspective}, 范围 {width} × {height} cm");
        var target = Millimeters(camera.Target);
        var eye = Millimeters(camera.Eye);
        var actualUp = camera.UpVector;
        var direction = new[] { actualUp.X, actualUp.Y, actualUp.Z };
        for (int i = 0; i < 3; ++i) {
            if (Math.Abs(target[i] - center[i]) > unit * 0.01 ||
                Math.Abs((eye[i] - target[i]) / (2 * diag) - normal[i]) > 1e-6 ||
                Math.Abs(direction[i] - up[i]) > 1e-6)
                throw new InvalidOperationException("相机中心或朝向回读异常。");
        }
        var background = app.TransientObjects.CreateColor((byte)rgb[0], (byte)rgb[1], (byte)rgb[2]);
        camera.SaveAsBitmap(path, size[0], size[1], background);
        return new { view = axes.GetProperty("view").GetString(), size, center, right, up, normal, unit,
            planarEdgeOn = Math.Min(spanX, spanY) < diag * 1e-5 };
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  卸载时停止等待宿主就绪并释放引用。
    public void Deactivate()
    {
        timer?.Dispose();
        app = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  本插件不注册旧式命令。
    //Params: [IN] commandId 宿主传入的旧命令编号
    public void ExecuteCommand(int commandId) { }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  不向外部进程开放自动化接口。
    //Result: 始终返回空引用
    public object Automation => null;
}
