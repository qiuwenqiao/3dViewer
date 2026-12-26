//////////////////////////////////////////////////////////////////////////
//Desc:  管理导入文件及其相对路径，在同一批文件中解析外部依赖。

import { RunTasks } from '../core/taskrunner.js';
import { FileSource, GetFileExtension, GetFileName, ReadFile, RequestUrl } from '../io/fileutils.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  按引用文件所在目录解析路径，统一 ZIP 和本地目录中的分隔符。
//Params: [IN] path 文件路径
//        [IN] parentFile 引用方路径，省略时从根目录解析
//Result: 消除点目录后的相对路径
export function ResolveFilePath (path, parentFile = '')
{
    const parts = parentFile.replaceAll ('\\', '/').split ('/');
    parts.pop ();
    const normalized = path.replaceAll ('\\', '/');
    if (normalized.startsWith ('/') || normalized.includes (':/')) {
        parts.length = 0;
    }
    for (const part of normalized.split ('/')) {
        if (part === '..') {
            parts.pop ();
        } else if (part !== '' && part !== '.') {
            parts.push (part);
        }
    }
    return parts.join ('/');
}

//////////////////////////////////////////////////////////////////////////
//Desc:  仅在 URL 或模型 URI 进入文件查找时解码，避免把本地文件名再次当成编码。
//Params: [IN] uri 资源地址或模型中的 URI
//Result: 去除查询串及片段的路径，非标准百分号按原文保留
export function DecodeFileUri (uri)
{
    const path = uri.split (/[?#]/, 1)[0];
    try {
        return decodeURIComponent (path);
    } catch (error) {
        if (error instanceof URIError) {
            return path;
        }
        throw error;
    }
}

/**
 * File representation class for importers.
 */
export class InputFile
{
    /**
     * @param {string} name Name of the file.
     * @param {FileSource} source Source of the file.
     * @param {string|File} data If the file source is url, this must be the url string. If the file source
     * is file, this must be a {@link File} object.
     */
    constructor (name, source, data)
    {
        this.name = name;
        this.source = source;
        this.data = data;
    }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从地址生成显示名称已解码的输入文件。
//Params: [IN] urls 待读取的地址列表
//Result: 保留原始请求地址的输入文件列表
export function InputFilesFromUrls (urls)
{
    let inputFiles = [];
    for (let url of urls) {
        let fileName = GetFileName (DecodeFileUri (url));
        inputFiles.push (new InputFile (fileName, FileSource.Url, url));
    }
    return inputFiles;
}

export function InputFilesFromFileObjects (fileObjects)
{
    let inputFiles = [];
    for (let fileObject of fileObjects) {
        let fileName = GetFileName (fileObject.name);
        inputFiles.push (new InputFile (fileName, FileSource.File, fileObject));
    }
    return inputFiles;
}

export class ImporterFile
{
    //////////////////////////////////////////////////////////////////////////
    //Desc:  记录用于显示的名称和用于匹配依赖的完整路径。
    //Params: [IN] name 文件名或压缩包条目路径
    //        [IN] source 文件来源
    //        [IN] data 原始文件或请求地址，解压条目为 null
    constructor (name, source, data)
    {
        const path = source === FileSource.Url ? DecodeFileUri (data) : (data?.webkitRelativePath || data?.name || name);
        this.path = ResolveFilePath (path);
        this.name = GetFileName (name);
        this.extension = GetFileExtension (name);
        this.source = source;
        this.data = data;
        this.content = null;
    }

    SetContent (content)
    {
        this.content = content;
    }
}

export class ImporterFileList
{
    constructor ()
    {
        this.files = [];
    }

    FillFromInputFiles (inputFiles)
    {
        this.files = [];
        for (let inputFile of inputFiles) {
            let file = new ImporterFile (inputFile.name, inputFile.source, inputFile.data);
            this.files.push (file);
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  补入本次选择的依赖文件，按相对路径去重。
    //Params: [IN] fileList 待合并文件列表
    ExtendFromFileList (fileList)
    {
        let files = fileList.GetFiles ();
        for (let i = 0; i < files.length; i++) {
            let file = files[i];
            if (!this.files.some (existing => existing.path === file.path)) {
                this.files.push (file);
            }
        }
    }

    GetFiles ()
    {
        return this.files;
    }

    GetContent (callbacks)
    {
        RunTasks (this.files.length, {
            runTask : (index, onTaskComplete) => {
                callbacks.onFileListProgress (index, this.files.length);
                this.GetFileContent (this.files[index], {
                    onReady : onTaskComplete,
                    onProgress : callbacks.onFileLoadProgress
                });
            },
            onReady : callbacks.onReady
        });
    }

    ContainsFileByPath (filePath)
    {
        return this.FindFileByPath (filePath) !== null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按路径匹配依赖，避免从其他目录误取同名文件。
    //Params: [IN] filePath 解析后的依赖路径
    //Result: 匹配的文件，缺失或存在歧义时返回 null
    FindFileByPath (filePath)
    {
        const path = ResolveFilePath (filePath);
        const exact = this.files.filter (file => file.path === path);
        if (exact.length > 0) {
            return exact.length === 1 ? exact[0] : null;
        }
        const lowerPath = path.toLowerCase ();
        const matches = this.files.filter (file => file.path.toLowerCase () === lowerPath);
        if (matches.length > 0) {
            return matches.length === 1 ? matches[0] : null;
        }
        // 单独选择的伴随文件可能没有目录信息。只允许唯一的同名文件参与补挂。
        const name = GetFileName (path).toLowerCase ();
        const byName = this.files.filter (file => file.name.toLowerCase () === name);
        return byName.length === 1 && (byName[0].source !== FileSource.Decompressed || path === GetFileName (path))
            ? byName[0] : null;
    }

    IsOnlyUrlSource ()
    {
        if (this.files.length === 0) {
            return false;
        }
        for (let i = 0; i < this.files.length; i++) {
            let file = this.files[i];
            if (file.source !== FileSource.Url && file.source !== FileSource.Decompressed) {
                return false;
            }
        }
        return true;
    }

    AddFile (file)
    {
        this.files.push (file);
    }

    GetFileContent (file, callbacks)
    {
        if (file.content !== null) {
            callbacks.onReady ();
            return;
        }
        let loaderPromise = null;
        if (file.source === FileSource.Url) {
            loaderPromise = RequestUrl (file.data, callbacks.onProgress);
        } else if (file.source === FileSource.File) {
            loaderPromise = ReadFile (file.data, callbacks.onProgress);
        } else {
            callbacks.onReady ();
            return;
        }
        loaderPromise.then ((content) => {
            file.SetContent (content);
        }).catch (() => {
        }).finally (() => {
            callbacks.onReady ();
        });
    }
}
