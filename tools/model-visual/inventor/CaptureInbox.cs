using System;
using System.IO;

// 只读宿主每次轮询最多接收一个批次。请求路径须与首批位于同一暂存目录。
public sealed class CaptureInbox
{
    private int busy;

    public string Accept(string inbox, string staging)
    {
        var request = Path.Combine(inbox, "request");
        if (!File.Exists(request) || File.Exists(Path.Combine(inbox, "error.txt"))) return null;
        try {
            var next = Path.GetFullPath(File.ReadAllText(request));
            if (!string.Equals(Path.GetDirectoryName(next), staging, StringComparison.OrdinalIgnoreCase) ||
                !Path.GetFileName(next).StartsWith("inventor-", StringComparison.Ordinal) ||
                !File.Exists(Path.Combine(next, "job.json")))
                throw new InvalidOperationException("批次目录无效");
            File.Move(request, Path.Combine(next, "accepted.txt"));
            busy = 0;
            return next;
        } catch (IOException ex) when (ex.HResult == unchecked((int)0x80070020) && busy < 4) {
            // 发布或移动请求时可能暂时独占文件。交还界面线程，下一个 500 ms 周期再试。
            busy++;
            return null;
        }
    }
}
