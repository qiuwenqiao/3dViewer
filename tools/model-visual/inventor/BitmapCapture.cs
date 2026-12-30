using System;

// 每次打开文档独立导出一组正交视角。
public sealed class BitmapCapture
{
    private bool initialized;

    public void Save(string path, Action<string> saveAsBitmap)
    {
        // Build 334 在新开文档上即使已经 View.Update，第一次导出仍可能只画出
        // 部分实体。用同一相机完成首次绘制，原图留在暂存目录供复查。
        if (!initialized) {
            saveAsBitmap(path + ".initial.png");
            initialized = true;
        }
        saveAsBitmap(path);
    }
}
