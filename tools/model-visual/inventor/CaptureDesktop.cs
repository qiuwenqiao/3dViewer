using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// 在进程创建时隔离启动画面和所有子窗口。绝不切换用户桌面或继承队列管道。
public static class CaptureDesktop
{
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

    [DllImport("user32.dll", EntryPoint = "CreateDesktopW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateDesktop(string name, string device, IntPtr devmode, int flags, int access, IntPtr security);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", EntryPoint = "GetUserObjectInformationW", SetLastError = true)]
    private static extern bool GetDesktopInputState(IntPtr handle, int field, out int receivesInput, int length, out int needed);
    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string executable, StringBuilder arguments, IntPtr p, IntPtr t, bool inherit, int flags, IntPtr environment, string directory, ref STARTUPINFO startup, out PROCESS_INFORMATION spawned);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr window);

    public static Process Start(string exe)
    {
        string name = "SwzInv_" + Guid.NewGuid().ToString("N");
        IntPtr desktop = CreateDesktop(name, null, IntPtr.Zero, 0, 0x000F01FF, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw new Win32Exception();
        try {
            if (!GetDesktopInputState(desktop, 6, out int input, sizeof(int), out _)) throw new Win32Exception();
            if (input != 0) throw new InvalidOperationException("隔离桌面正在接收用户输入");
            var startup = new STARTUPINFO {
                cb = Marshal.SizeOf<STARTUPINFO>(), desktop = name, flags = 1, show = 0
            };
            var command = new StringBuilder("\"" + exe + "\" /language=CHS");
            if (!CreateProcess(exe, command, IntPtr.Zero, IntPtr.Zero, false, 0x08000000,
                IntPtr.Zero, Path.GetDirectoryName(exe), ref startup, out var info))
                throw new Win32Exception();
            try {
                var process = Process.GetProcessById(info.pid);
                process.WaitForInputIdle(30000);
                return process;
            } finally {
                CloseHandle(info.thread);
                CloseHandle(info.process);
            }
        } finally {
            CloseDesktop(desktop);
        }
    }
}
