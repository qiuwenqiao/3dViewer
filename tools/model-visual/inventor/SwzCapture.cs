//////////////////////////////////////////////////////////////////////////
//Desc:  在 Inventor 2027.2 只读进程中逐件打开 IPT、IAM、IPN，输出四向正交 PNG 与毫米制取景记录。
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
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", EntryPoint = "GetUserObjectInformationW")]
    private static extern bool GetDesktopInputState(IntPtr desktop, int field, out int input, int length, out int needed);

    private Application app;
    private Timer timer;
    private string root;
    private string inbox;
    private string staging;
    private const string Engine = "Inventor 2027.2 Read-Only";

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取启动器传入的专用目录，普通查看会话不执行任何操作。
    //Params: [IN] site 当前宿主的插件入口
    //        [IN] firstTime 宿主首次加载标记，本插件不创建界面
    public void Activate(ApplicationAddInSite site, bool firstTime)
    {
        root = System.Environment.GetEnvironmentVariable("SWZ_INVENTOR_CAPTURE");
        if (string.IsNullOrEmpty(root)) return;
        inbox = System.Environment.GetEnvironmentVariable("SWZ_INVENTOR_SESSION");
        staging = Path.GetDirectoryName(root);
        File.WriteAllText(Path.Combine(root, "activated.txt"), "activated");
        app = site.Application;
        // 激活时 Inventor 还在加载其他插件，必须回到宿主界面线程后再打开零件。
        timer = new Timer { Interval = 500 };
        timer.Tick += OnReady;
        timer.Start();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  在宿主界面线程串行处理任务，执行期间停止轮询，防止 COM 消息重入。
    //Params: [IN] sender 界面定时器
    //        [IN] args 消息循环事件参数
    private void OnReady(object sender, EventArgs args)
    {
        timer.Stop();
        try {
            if (!app.Ready) return;
            if (root == null) {
                if (File.Exists(Path.Combine(inbox, "stop"))) {
                    if (app.Documents.Count != 0) return;
                    app.Quit();
                    return;
                }
                var request = Path.Combine(inbox, "request");
                if (!File.Exists(request)) return;
                var next = Path.GetFullPath(File.ReadAllText(request));
                if (!string.Equals(Path.GetDirectoryName(next), staging, StringComparison.OrdinalIgnoreCase) ||
                    !Path.GetFileName(next).StartsWith("inventor-", StringComparison.Ordinal) ||
                    !File.Exists(Path.Combine(next, "job.json")))
                    throw new InvalidOperationException("批次目录无效");
                File.Move(request, Path.Combine(next, "accepted.txt"));
                root = next;
            }
            RunJob();
            root = null;
        } catch (Exception ex) {
            File.WriteAllText(Path.Combine(root ?? inbox, "error.txt"), ex.ToString());
            root = null;
        } finally {
            if (app != null) {
                if (root != null || !string.IsNullOrEmpty(inbox)) timer.Start();
                else if (app.Documents.Count == 0) app.Quit();
            }
        }
    }

    private void RunJob()
    {
        var desktop = GetThreadDesktop(GetCurrentThreadId());
        if (!GetDesktopInputState(desktop, 6, out int input, sizeof(int), out _) || input != 0)
            throw new InvalidOperationException("采集插件未运行在非输入桌面");
        app.Visible = false;
        var version = app.SoftwareVersion;
        var internalBuild = version.BuildIdentifier;
        var build = internalBuild == 312334000 && version.Major == 31 && version.Minor == 2 && version.DisplayName.Contains("334") ? 334 : -1;
        var edition = version.ProductEdition;
        File.WriteAllText(Path.Combine(root, "host.json"), JsonSerializer.Serialize(new {
            version.DisplayName, version.Major, version.Minor, internalBuild, build, edition = edition.ToString(),
            processId = System.Environment.ProcessId, inputDesktop = input != 0, visible = app.Visible,
            window = (long)app.MainFrameHWND
        }));
        if (edition != ProductEditionEnum.kProductEditionInventorRO || version.Major != 31 || build != 334)
            throw new InvalidOperationException($"要求 2027.2 只读版，实际为 {version.DisplayName} {edition} / {build}");
        if (app.Documents.Count != 0)
            throw new InvalidOperationException("仅在空白独立会话中采集，当前已有打开的文档。");

        using var job = JsonDocument.Parse(File.ReadAllText(Path.Combine(root, "job.json")));
        var options = app.DisplayOptions;
        var notebook = app.NotebookOptions;
        bool icons = notebook.DisplayNoteIcons;
        bool text = notebook.DisplayNoteText;
        bool indicator = options.Show3DIndicator;
        bool silent = app.SilentOperation;
        try {
            app.SilentOperation = true;
            options.Show3DIndicator = false;
            // 设计笔记与三维标注是独立开关，图标也会被 SaveAsBitmap 导出。
            try {
                notebook.DisplayNoteIcons = false;
                notebook.DisplayNoteText = false;
                foreach (var item in job.RootElement.GetProperty("items").EnumerateArray())
                    CaptureModel(item, job.RootElement, build);
            } finally {
                try { notebook.DisplayNoteText = text; }
                finally { notebook.DisplayNoteIcons = icons; }
            }
        } finally {
            try { options.Show3DIndicator = indicator; }
            finally { app.SilentOperation = silent; }
        }
        File.WriteAllText(Path.Combine(root, "done.tmp"), JsonSerializer.Serialize(new { build }));
        File.Move(Path.Combine(root, "done.tmp"), Path.Combine(root, "done.json"));
    }

    //////////////////////////////////////////////////////////////////////////
    // 装配代理实体使用顶层装配坐标，避免重复应用零件变换。
    private static void AddOccurrence(ComponentOccurrence occurrence, List<SurfaceBody> bodies)
    {
        if (occurrence.Suppressed || !occurrence.Visible) return;
        if (occurrence.DefinitionDocumentType == DocumentTypeEnum.kAssemblyDocumentObject) {
            foreach (ComponentOccurrence child in occurrence.SubOccurrences) AddOccurrence(child, bodies);
        } else if (occurrence.DefinitionDocumentType == DocumentTypeEnum.kPartDocumentObject) {
            foreach (SurfaceBody body in occurrence.SurfaceBodies)
                if (body.Visible) bodies.Add(body);
        }
    }

    private Box ExplodedBounds(PresentationDocument doc, List<SurfaceBody> parts, List<Matrix> transforms)
    {
        var exploded = doc.ActiveExplodedView;
        var assembly = (AssemblyDocument)exploded.ReferencedDocumentDescriptor.ReferencedDocument;
        Box bounds = null;
        foreach (ComponentOccurrence leaf in assembly.ComponentDefinition.Occurrences.AllLeafOccurrences) {
            if (leaf.Suppressed || !exploded.GetVisibility(leaf)) continue;
            var transform = exploded.GetTransform(leaf);
            foreach (SurfaceBody body in ((PartComponentDefinition)leaf.Definition).SurfaceBodies) {
                if (!body.Visible) continue;
                var copy = app.TransientBRep.Copy(body);
                app.TransientBRep.Transform(copy, transform);
                parts.Add(body);
                transforms.Add(transform);
                if (bounds == null) bounds = copy.RangeBox.Copy();
                bounds.Extend(copy.RangeBox.MinPoint);
                bounds.Extend(copy.RangeBox.MaxPoint);
            }
        }
        return bounds ?? throw new InvalidOperationException("爆炸视图没有可见实体");
    }

    private static void AddScene(PresentationComponent component, List<PresentationBody> bodies)
    {
        if (!component.Visible) return;
        foreach (PresentationBody body in component.SurfaceBodies) bodies.Add(body);
        foreach (PresentationComponent child in component.SubComponents) AddScene(child, bodies);
    }

    // COM 的 SAFEARRAY 出参需要显式按引用传递，保留宿主返回的完整数组。
    private static object[] Facets(object body, string method, int firstOutput, params object[] args)
    {
        var modifier = new System.Reflection.ParameterModifier(args.Length);
        for (int i = firstOutput; i < args.Length; ++i) modifier[i] = true;
        body.GetType().InvokeMember(method, System.Reflection.BindingFlags.InvokeMethod,
            null, body, args, new[] { modifier }, null, null);
        return args;
    }

    // PreciseRangeBox 可能漏掉圆弧极值，保存的显示网格也可能超出解析面。
    // 仅合入可见实体的显示三角形。所有级别使用同一个毫米包围盒。
    private static void IncludeDisplayMesh(SurfaceBody body, double[] min, double[] max)
    {
        var sets = Facets(body, "GetExistingFacetTolerances", 0, 0, Array.Empty<double>());
        if ((int)sets[0] == 0) return;
        foreach (double tolerance in (double[])sets[1]) {
            var data = Facets(body, "GetExistingFacets", 1,
                tolerance, 0, 0, Array.Empty<double>(), Array.Empty<double>(), Array.Empty<int>());
            var points = (double[])data[3];
            var indices = (int[])data[5];
            if (points.Length != 3 * (int)data[1] || indices.Length != 3 * (int)data[2])
                throw new InvalidDataException("显示网格坐标或索引数量异常");
            foreach (int index in indices) {
                for (int k = 0; k < 3; ++k) {
                    double mm = 10 * points[3 * (index - 1) + k];
                    min[k] = Math.Min(min[k], mm);
                    max[k] = Math.Max(max[k], mm);
                }
            }
        }
    }

    // STEP 导入器把 PMI 保存在客户端图形中，普通三维标注开关不控制这些图形。
    private static void HideImportedAnnotations(PartComponentDefinition part, List<string> settings)
    {
        const string pmiClient = "{FED04CF7-03CB-4BD0-AFD0-716867B48219}";
        const GraphicsVisibilityEnum hidden = GraphicsVisibilityEnum.kNoGraphicsVisible;
        foreach (ClientFeature feature in part.Features.ClientFeatures) {
            if (!string.Equals(feature.ClientId, pmiClient, StringComparison.OrdinalIgnoreCase)
                || feature.ClientGraphicsVisible == hidden) continue;
            try { feature.ClientGraphicsVisible = hidden; }
            catch (COMException ex) when (ex.HResult == unchecked((int)0x80004005) &&
                                          feature.ClientGraphicsVisible == hidden) {
                settings.Add(feature.Name + " 0x80004005, verified off");
            }
            if (feature.ClientGraphicsVisible != hidden)
                throw new InvalidOperationException("导入标注未关闭 " + feature.Name);
            settings.Add("ClientGraphics " + feature.Name + " -> off");
        }
    }

    // STL 仅供浏览器回放，基准始终由原件 Camera.SaveAsBitmap 生成。
    private static void ExportMesh(string dir, List<SurfaceBody> parts, List<PresentationBody> scene, List<Matrix> transforms)
    {
        try {
            using var writer = new BinaryWriter(File.Create(Path.Combine(dir, "scene.stl")));
            writer.Write(new byte[84]);
            int total = 0;
            void Write(double[] coordinates, int[] indices) {
                for (int i = 0; i < indices.Length; i += 3) {
                    writer.Write(0f); writer.Write(0f); writer.Write(0f);
                    for (int j = i; j < i + 3; ++j)
                        for (int k = 0; k < 3; ++k)
                            writer.Write((float)(10 * coordinates[3 * (indices[j] - 1) + k]));
                    writer.Write((ushort)0);
                    ++total;
                }
            }
            void Tessellate(object body, Matrix transform = null) {
                var args = Facets(body, "CalculateFacets", 1, .005, 0, 0,
                    Array.Empty<double>(), Array.Empty<double>(), Array.Empty<int>());
                var points = (double[])args[3];
                if (transform != null) {
                    var m = new double[3,4];
                    for (int r = 0; r < 3; r++)
                        for (int c = 0; c < 4; c++) m[r,c] = transform.Cell[r+1,c+1];
                    for (int i = 0; i < points.Length; i += 3) {
                        double x = points[i], y = points[i+1], z = points[i+2];
                        for (int r = 0; r < 3; r++)
                            points[i+r] = m[r,0]*x + m[r,1]*y + m[r,2]*z + m[r,3];
                    }
                }
                Write(points, (int[])args[5]);
            }
            for (int i = 0; i < parts.Count; i++) Tessellate(parts[i], transforms.Count == 0 ? null : transforms[i]);
            foreach (var body in scene) Tessellate(body);
            if (total == 0) throw new InvalidOperationException("场景没有可见三角面");
            writer.Seek(80, SeekOrigin.Begin);
            writer.Write(total);
        } catch (Exception ex) {
            File.WriteAllText(Path.Combine(dir, "mesh.error.txt"), ex.ToString());
        }
    }

    // 独立批次必须包含完整的四个标准视角。局部复核按每个模型的计划取景。
    private static JsonElement CaptureShots(JsonElement item, JsonElement job)
    {
        bool planned = item.TryGetProperty("shots", out var shots);
        if (!planned) shots = job.GetProperty("views");
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var shot in shots.EnumerateArray()) {
            string name = shot.GetProperty("view").GetString();
            if (string.IsNullOrWhiteSpace(name) || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                !names.Add(name))
                throw new InvalidDataException($"视角名称无效或重复：{name}");
        }
        if (names.Count == 0 || (!planned && !names.SetEquals(new[] { "iso", "front", "right", "top" })))
            throw new InvalidDataException("缺少采集视角或默认四视角不完整");
        return shots;
    }

    // 原件只读打开，逐视角保留真实相机与失败记录。
    private void CaptureModel(JsonElement item, JsonElement job, int build)
    {
        string file = item.GetProperty("file").GetString();
        string dir = item.GetProperty("outDir").GetString();
        string stage = "views";
        void Progress(string operation, string viewName = null)
        {
            File.AppendAllText(Path.Combine(root, "progress.jsonl"), JsonSerializer.Serialize(new {
                time = DateTime.UtcNow, file, operation, view = viewName, processId = System.Environment.ProcessId
            }) + "\n");
        }
        try {
            var shots = CaptureShots(item, job);
            stage = "open";
            Progress(stage);
            var doc = app.Documents.Open(file, true);
            try {
                stage = "prepare";
                Progress(stage);
                var parts = new List<SurfaceBody>();
                var scene = new List<PresentationBody>();
                var transforms = new List<Matrix>();
                Box box;
                var ext = Path.GetExtension(file).ToLowerInvariant();
                if (ext == ".ipt") {
                    var part = ((PartDocument)doc).ComponentDefinition;
                    box = part.PreciseRangeBox;
                    // 记录当前视图的实体状态，供多画与缺面复核使用。
                    var bodies = new List<object>();
                    foreach (SurfaceBody body in part.SurfaceBodies)
                        bodies.Add(new { body.Name, body.Visible, faces = body.Faces.Count });
                    File.WriteAllText(Path.Combine(dir, "bodies.json"), JsonSerializer.Serialize(bodies));
                }
                else {
                    if (doc.HasReferencesMissing) throw new InvalidOperationException("缺少模型引用");
                    if (ext == ".iam") {
                        var assembly = ((AssemblyDocument)doc).ComponentDefinition;
                        box = assembly.PreciseRangeBox;
                        foreach (ComponentOccurrence occurrence in assembly.Occurrences) AddOccurrence(occurrence, parts);
                    } else {
                        var presentation = (PresentationDocument)doc;
                        try {
                            var selected = presentation.Scenes.Count == 1 ? presentation.Scenes[1] : presentation.ActiveScene;
                            AddScene(selected.TopSceneComponent, scene);
                            if (scene.Count == 0) throw new InvalidOperationException("当前演示场景没有可见实体");
                            box = scene[0].RangeBox.Copy();
                            foreach (var body in scene) {
                                box.Extend(body.RangeBox.MinPoint);
                                box.Extend(body.RangeBox.MaxPoint);
                            }
                        } catch (COMException ex) {
                            File.WriteAllText(Path.Combine(dir, "scene-api.txt"), ex.ToString());
                            scene.Clear();
                            box = ExplodedBounds(presentation, parts, transforms);
                        }
                    }
                }
                var min = Millimeters(box.MinPoint);
                var max = Millimeters(box.MaxPoint);
                var view = doc.Views[1];
                var defs = app.CommandManager.ControlDefinitions;
                var settings = new List<string>();
                foreach (var name in new[] {
                    "AppAllWorkfeaturesCmd", "AppSketchesVisibilityCmd", "App3DSketchesVisibilityCmd",
                    "App3DAnnotationsVisibilityCmd", "AppUCSTriadsVisibilityCmd"
                }) {
                    var cmd = (ButtonDefinition)defs[name];
                    var before = cmd.Pressed;
                    if (before && cmd.Enabled) {
                        try { cmd.Execute(); }
                        // 只读宿主可能在实际关闭后返回 E_FAIL，必须再次核对状态。
                        catch (COMException ex) when (ex.HResult == unchecked((int)0x80004005) && !cmd.Pressed) {
                            settings.Add(name + " 0x80004005, verified off");
                        }
                    }
                    if (cmd.Pressed) throw new InvalidOperationException(name + " remains enabled");
                    settings.Add(name + " " + before + " -> " + cmd.Pressed);
                    File.WriteAllLines(Path.Combine(dir, "settings.txt"), settings);
                }
                if (ext == ".ipt") {
                    var part = ((PartDocument)doc).ComponentDefinition;
                    HideImportedAnnotations(part, settings);
                    File.WriteAllLines(Path.Combine(dir, "settings.txt"), settings);
                }
                // 文档的环境照片会覆盖 SaveAsBitmap 的纯色背景。保留环境光本身。
                var lighting = ext == ".ipt" ? ((PartDocument)doc).ActiveLightingStyle
                    : ext == ".iam" ? ((AssemblyDocument)doc).ActiveLightingStyle
                    : ((PresentationDocument)doc).ActiveLightingStyle;
                if (lighting.LightingStyleType == LightingStyleTypeEnum.kImageBasedLightingStyle &&
                    lighting.ImageBasedLightingShowImage) {
                    try { lighting.ImageBasedLightingShowImage = false; }
                    catch (COMException ex) when (ex.HResult == unchecked((int)0x80004005) &&
                                                  !lighting.ImageBasedLightingShowImage) {
                        settings.Add("ImageBasedLightingShowImage 0x80004005, verified off");
                    }
                    if (lighting.ImageBasedLightingShowImage)
                        throw new InvalidOperationException("环境光背景图片未关闭");
                    settings.Add("ImageBasedLightingShowImage True -> False");
                    File.WriteAllLines(Path.Combine(dir, "settings.txt"), settings);
                }
                view.Update();
                view.DisplayMode = DisplayModeEnum.kShadedRendering;
                view.ShowAmbientShadows = false;
                view.ShowGroundPlane = false;
                view.ShowGroundReflections = false;
                view.ShowGroundShadows = false;
                view.ShowObjectShadows = false;
                if (app.NotebookOptions.DisplayNoteIcons || app.NotebookOptions.DisplayNoteText ||
                    app.DisplayOptions.Show3DIndicator || view.DisplayMode != DisplayModeEnum.kShadedRendering ||
                    view.ShowAmbientShadows || view.ShowGroundPlane || view.ShowGroundReflections ||
                    view.ShowGroundShadows || view.ShowObjectShadows)
                    throw new InvalidOperationException("显示设置回读与采集要求不符。");

                if (ext == ".ipt") {
                    foreach (SurfaceBody body in ((PartDocument)doc).ComponentDefinition.SurfaceBodies)
                        if (body.Visible && body.Faces.Count > 0) IncludeDisplayMesh(body, min, max);
                }
                var frames = new List<object>();
                foreach (var axes in shots.EnumerateArray()) {
                    string name = axes.GetProperty("view").GetString();
                    try {
                        Progress("render", name);
                        frames.Add(CaptureView(view, min, max, job, axes, Path.Combine(dir, name + ".png")));
                    } catch (Exception ex) {
                        File.WriteAllText(Path.Combine(dir, name + ".error.txt"), $"{Engine} {file} {name}\n{ex}");
                    }
                }
                // 部分视角失败时仍保留其他视角的真实取景数据，单独标记为不完整。
                string receipt = frames.Count == shots.GetArrayLength() ? "frames.json" : "partial.json";
                File.WriteAllText(Path.Combine(dir, receipt), JsonSerializer.Serialize(new {
                    engine = Engine, build, file, bbox = new { min, max }, frames
                }));
                if (ext != ".ipt") {
                    Progress("export");
                    ExportMesh(dir, parts, scene, transforms);
                }
                stage = "close";
            } finally {
                try { Progress("close"); }
                finally { doc.Close(true); }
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
        var size = (axes.TryGetProperty("size", out var pixels) ? pixels : job.GetProperty("size")).Deserialize<int[]>();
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
        // 局部中心用原全图左上角为原点的归一化坐标表示，向下为负 up。
        if (axes.TryGetProperty("zoom", out var zoom)) {
            double dx = (axes.GetProperty("x").GetDouble() - 0.5) * unit * size[0];
            double dy = (0.5 - axes.GetProperty("y").GetDouble()) * unit * size[1];
            for (int i = 0; i < 3; i++) center[i] += right[i] * dx + up[i] * dy;
            unit /= zoom.GetDouble();
        }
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
        camera.ApplyWithoutTransition();
        view.Update();
        var active = view.Camera;
        active.GetExtents(out double aw, out double ah);
        var ae = Millimeters(active.Eye);
        var at = Millimeters(active.Target);
        var au = active.UpVector;
        var actual = new { eye = ae, target = at, up = new[]{au.X,au.Y,au.Z}, perspective = active.Perspective, width = aw * 10, height = ah * 10 };
        if (app.Visible) throw new InvalidOperationException("只读宿主在采集时重新显示");
        camera.SaveAsBitmap(path, size[0], size[1], background);
        return new { view = axes.GetProperty("view").GetString(), size, center, right, up, normal, unit, actual,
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
