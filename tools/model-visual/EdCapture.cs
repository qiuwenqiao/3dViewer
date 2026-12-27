//////////////////////////////////////////////////////////////////////////
//Desc:  在临时非输入桌面中托管 SOLIDWORKS eDrawings 2027 控件，只读采集正交多视角无损 PNG 与精确相机矩阵。
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using eDrawings.Interop.EModelViewControl;

public class EdHost : AxHost {
    public EdHost() : base("22945A69-1191-4DCF-9E6F-409BDE94D101") {}
    public IEModelViewControl Control { get { return (IEModelViewControl)this.GetOcx(); } }
}

public static class EdCapture {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO {
        public int cb;
        public string reserved, desktop, title;
        public int x, y, width, height, xChars, yChars, fill, flags;
        public short show, reserved2;
        public IntPtr extra, input, output, error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION {
        public IntPtr process, thread;
        public int pid, tid;
    }

    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", EntryPoint = "CreateDesktopW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateDesktop(string name, string device, IntPtr devmode, int flags, int access, IntPtr security);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", EntryPoint = "GetUserObjectInformationW", SetLastError = true)]
    private static extern bool GetDesktopInputState(IntPtr handle, int field, out int receivesInput, int length, out int needed);
    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string executable, StringBuilder arguments, IntPtr p, IntPtr t, bool inherit, int flags, IntPtr environment, string directory, ref STARTUPINFO startup, out PROCESS_INFORMATION spawned);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateProcess(IntPtr handle, uint exitCode);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

    private static string Num(double v) {
        return v.ToString("R", CultureInfo.InvariantCulture);
    }

    private static string JsonArray(double[] arr) {
        var parts = new string[arr.Length];
        for (int i = 0; i < arr.Length; i++) parts[i] = Num(arr[i]);
        return "[" + string.Join(",", parts) + "]";
    }

    private static double[] Norm(double[] v) {
        double len = Math.Sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
        if (len < 1e-12) throw new InvalidOperationException("Zero camera vector");
        return new double[] { v[0] / len, v[1] / len, v[2] / len };
    }

    private static double[] Cross(double[] a, double[] b) {
        return new double[] {
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0]
        };
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  在隔离桌面只读打开模型，保存多视角图像、相机参数与控件实际版本。
    //Params: [IN] filePath 模型原件路径
    //        [IN] outDir 采集结果目录
    //        [IN] width 目标图像宽度，单位为像素
    //        [IN] height 目标图像高度，单位为像素
    //Result: 成功返回 0，开图、取景或保存失败返回对应的非零退出码
    private static int RunWorker(string filePath, string outDir, int width, int height) {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Directory.CreateDirectory(outDir);

        using (var form = new Form()) {
            form.FormBorderStyle = FormBorderStyle.None;
            form.StartPosition = FormStartPosition.Manual;
            form.Location = new Point(32, 32);
            // AxHost 控件在窗体内含 1px 客户区边框，外框 +2 保证导出 PNG 严格为 width × height
            form.ClientSize = new Size(width + 2, height + 2);
            form.ShowInTaskbar = false;

            var host = new EdHost();
            host.Dock = DockStyle.Fill;
            form.Controls.Add(host);
            form.Show();
            Application.DoEvents();

            var ctrl = host.Control;
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVEnableSilentMode, true);
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVReadOnly, true);
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVTriad, false);
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVDisableGradientBackground, true);
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVSuppressToolbars, true);
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVSuppressStatusBar, true);
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVSuppressTabs, true);
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVSuppressSavePrompt, true);
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVDisableSNLCheckout, true);

            bool loaded = false, failed = false, saved = false;
            string errMsg = "";
            var ev = (EModelViewControl)ctrl;
            ev.OnFinishedLoadingDocument += (string f) => { loaded = true; };
            ev.OnFailedLoadingDocument += (string f, int code, string msg) => { failed = true; errMsg = code + ": " + msg; };
            ev.OnFinishedSavingDocument += () => { saved = true; };
            ev.OnFailedSavingDocument += (string f, int code, string msg) => { failed = true; errMsg = "save " + code + ": " + msg; };

            ctrl.OpenDoc(filePath, false, false, true, "");
            var deadline = DateTime.UtcNow.AddSeconds(45);
            while (!loaded && !failed && DateTime.UtcNow < deadline) {
                Application.DoEvents();
                Thread.Sleep(20);
            }
            if (!loaded) {
                File.WriteAllText(Path.Combine(outDir, "error.txt"), "eDrawings 开图失败: " + errMsg, Encoding.UTF8);
                return 2;
            }

            // 背景色 #1E293B -> COLORREF 0x00BBGGRR = 0x003B291E
            ctrl.set_EnableFeature(EMVEnableFeatures.eMVTriad, false);
            ctrl.BackgroundColorOverride = true;
            ctrl.BackgroundColorGradient = false;
            ctrl.BackgroundColor = 0x003B291E;
            ctrl.ShadowsEnabled = false;
            ctrl.AmbientOcclusionEnabled = false;
            ctrl.ShowShadedEdges = false;
            ctrl.set_ViewState(EMVViewState.eMVPerspective, false);
            ctrl.set_ViewState(EMVViewState.eMVShaded, true);
            Application.DoEvents();

            var views = new Tuple<string, EMVViewOrientation>[] {
                Tuple.Create("iso", EMVViewOrientation.eMVOrientationIsoMetric),
                Tuple.Create("front", EMVViewOrientation.eMVOrientationFront),
                Tuple.Create("right", EMVViewOrientation.eMVOrientationRight),
                Tuple.Create("top", EMVViewOrientation.eMVOrientationTop),
            };

            var framesJson = new List<string>();
            foreach (var item in views) {
                string viewName = item.Item1;
                ctrl.ViewOrientation = item.Item2;
                ctrl.ViewOrientation = EMVViewOrientation.eMVOrientationZoomToFit;
                ctrl.set_ViewState(EMVViewState.eMVPerspective, false);
                Application.DoEvents();
                Thread.Sleep(30);
                Application.DoEvents();

                if (ctrl.CameraProjection != "orthographic") {
                    File.WriteAllText(Path.Combine(outDir, "error.txt"), "eDrawings 未处于正交投影: " + ctrl.CameraProjection, Encoding.UTF8);
                    return 3;
                }

                var rawCam = ctrl.ViewCamera as double[];
                if (rawCam == null || rawCam.Length < 11) {
                    File.WriteAllText(Path.Combine(outDir, "error.txt"), "无法读取 eDrawings ViewCamera", Encoding.UTF8);
                    return 4;
                }

                string pngPath = Path.Combine(outDir, viewName + ".png");
                if (File.Exists(pngPath)) File.Delete(pngPath);
                saved = false;
                failed = false;
                ctrl.Save(pngPath, false, "");
                deadline = DateTime.UtcNow.AddSeconds(20);
                while (!saved && !failed && DateTime.UtcNow < deadline) {
                    Application.DoEvents();
                    Thread.Sleep(20);
                }
                if (!saved || !File.Exists(pngPath)) {
                    File.WriteAllText(Path.Combine(outDir, "error.txt"), "保存视图失败 " + viewName + ": " + errMsg, Encoding.UTF8);
                    return 5;
                }

                int actualW, actualH;
                using (var bmp = new Bitmap(pngPath)) {
                    actualW = bmp.Width;
                    actualH = bmp.Height;
                }

                var eye = new double[] { rawCam[0], rawCam[1], rawCam[2] };
                var center = new double[] { rawCam[3], rawCam[4], rawCam[5] };
                var upRaw = new double[] { rawCam[6], rawCam[7], rawCam[8] };
                var normal = Norm(new double[] { eye[0] - center[0], eye[1] - center[1], eye[2] - center[2] });
                var right = Norm(Cross(upRaw, normal));
                var up = Norm(Cross(normal, right));
                double unit = Math.Max(rawCam[9] / actualW, rawCam[10] / actualH);

                framesJson.Add(
                    "{\"view\":\"" + viewName + "\"," +
                    "\"size\":[" + actualW + "," + actualH + "]," +
                    "\"center\":" + JsonArray(center) + "," +
                    "\"up\":" + JsonArray(up) + "," +
                    "\"right\":" + JsonArray(right) + "," +
                    "\"normal\":" + JsonArray(normal) + "," +
                    "\"unit\":" + Num(unit) + "," +
                    "\"rawCamera\":" + JsonArray(rawCam) + "}"
                );
            }

            string buildVersion = ctrl.BuildNumber ?? "";
            var dotIdx = buildVersion.IndexOf('.');
            int major;
            if (dotIdx <= 0 || !int.TryParse(buildVersion.Substring(0, dotIdx), out major) || major < 30) {
                throw new InvalidOperationException("无法识别 eDrawings 版本: " + buildVersion);
            }
            string engineName = "eDrawings " + (1992 + major);
            File.WriteAllText(
                Path.Combine(outDir, "frames.json"),
                "{\"engine\":\"" + engineName + "\",\"build\":\"" + buildVersion.Replace("\"", "") + "\",\"frames\":[" + string.Join(",", framesJson) + "]}",
                new UTF8Encoding(false)
            );
            ctrl.CloseActiveDoc("");
            form.Close();
        }
        return 0;
    }

    // Supervisor 模式：建立非输入隔离桌面并在其中启动 Worker 子进程，绝不干扰当前用户桌面
    private static int RunIsolated(string filePath, string outDir, int width, int height) {
        string deskName = "SwzEd_" + Guid.NewGuid().ToString("N");
        IntPtr desktop = CreateDesktop(deskName, null, IntPtr.Zero, 0, 0x000F01FF, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw new Win32Exception();
        IntPtr procHandle = IntPtr.Zero;
        try {
            int receivesInput, needed;
            if (!GetDesktopInputState(desktop, 6, out receivesInput, sizeof(int), out needed)) throw new Win32Exception();
            if (receivesInput != 0) throw new InvalidOperationException("新建桌面并非非输入隔离桌面");

            string exe = Process.GetCurrentProcess().MainModule.FileName;
            var cmd = new StringBuilder("\"" + exe + "\" --worker \"" + filePath + "\" \"" + outDir + "\" " + width + " " + height);
            var setup = new STARTUPINFO {
                cb = Marshal.SizeOf(typeof(STARTUPINFO)),
                desktop = deskName,
                flags = 1,
                show = 0
            };
            PROCESS_INFORMATION info;
            if (!CreateProcess(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, Path.GetDirectoryName(exe), ref setup, out info)) {
                throw new Win32Exception();
            }
            CloseHandle(info.thread);
            procHandle = info.process;

            uint waitRes = WaitForSingleObject(procHandle, 120000);
            if (waitRes == 0x00000102) {
                TerminateProcess(procHandle, 99);
                throw new TimeoutException("eDrawings 隔离采集超时 (120s)");
            }
            uint exitCode;
            if (!GetExitCodeProcess(procHandle, out exitCode)) throw new Win32Exception();
            if (exitCode != 0) {
                string errFile = Path.Combine(outDir, "error.txt");
                string detail = File.Exists(errFile) ? File.ReadAllText(errFile, Encoding.UTF8) : ("退出码 " + exitCode);
                Console.Error.WriteLine(detail);
                return (int)exitCode;
            }
            return 0;
        } finally {
            if (procHandle != IntPtr.Zero) CloseHandle(procHandle);
            CloseDesktop(desktop);
        }
    }

    [STAThread]
    public static int Main(string[] args) {
        try {
            if (args.Length == 5 && args[0] == "--worker") {
                return RunWorker(args[1], args[2], int.Parse(args[3]), int.Parse(args[4]));
            }
            if (args.Length == 4) {
                return RunIsolated(Path.GetFullPath(args[0]), Path.GetFullPath(args[1]), int.Parse(args[2]), int.Parse(args[3]));
            }
            Console.Error.WriteLine("Usage: EdCapture.exe <modelPath> <outDir> <width> <height>");
            return 1;
        } catch (Exception ex) {
            Console.Error.WriteLine(ex.Message);
            return 10;
        }
    }
}
