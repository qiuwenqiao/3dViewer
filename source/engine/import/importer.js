//////////////////////////////////////////////////////////////////////////
//Desc:  调度主文件导入、压缩包展开及外部依赖读取。

import { RunTaskAsync } from '../core/taskrunner.js';
import { FileSource } from '../io/fileutils.js';
import { RGBColor } from '../model/color.js';
import { DecodeFileUri, ImporterFile, ImporterFileList, ResolveFilePath } from './importerfiles.js';
import { Importer3dm } from './importer3dm.js';
import { Importer3ds } from './importer3ds.js';
import { ImporterGltf } from './importergltf.js';
import { ImporterIfc } from './importerifc.js';
import { ImporterObj } from './importerobj.js';
import { ImporterOff } from './importeroff.js';
import { ImporterPly } from './importerply.js';
import { ImporterOcct } from './importerocct.js';
import { ImporterStl } from './importerstl.js';
import { ImporterBim } from './importerbim.js';
import { ImporterThreeAmf, ImporterThree3mf, ImporterThreeDae, ImporterThreeFbx, ImporterThreeWrl } from './importerthree.js';
import { ImporterFcstd } from './importerfcstd.js';

import * as fflate from 'fflate';

export class ImportSettings
{
    constructor ()
    {
        this.defaultLineColor = new RGBColor (100, 100, 100);
        this.defaultColor = new RGBColor (200, 200, 200);
    }
}

export const ImportErrorCode =
{
    NoImportableFile : 1,
    FailedToLoadFile : 2,
    ImportFailed : 3,
    UnknownError : 4
};

export class ImportError
{
    constructor (code)
    {
        this.code = code;
        this.mainFile = null;
        this.message = null;
    }
}

export class ImportResult
{
    constructor ()
    {
        this.model = null;
        this.mainFile = null;
        this.upVector = null;
        this.usedFiles = null;
        this.missingFiles = null;
    }
}

export class ImporterFileAccessor
{
    constructor (getBufferCallback)
    {
        this.getBufferCallback = getBufferCallback;
        this.fileBuffers = new Map ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  按完整路径缓存伴随文件，区分不同目录下的同名资源。
    //Params: [IN] filePath 依赖路径
    //Result: 文件缓冲区，未找到时返回 null
    GetFileBuffer (filePath)
    {
        if (!this.fileBuffers.has (filePath)) {
            this.fileBuffers.set (filePath, this.getBufferCallback (filePath));
        }
        return this.fileBuffers.get (filePath);
    }
}

export class Importer
{
    constructor ()
    {
        this.importers = [
            new ImporterObj (),
            new ImporterStl (),
            new ImporterOff (),
            new ImporterPly (),
            new Importer3ds (),
            new ImporterGltf (),
            new ImporterBim (),
            new Importer3dm (),
            new ImporterIfc (),
            new ImporterOcct (),
            new ImporterFcstd (),
            new ImporterThreeFbx (),
            new ImporterThreeDae (),
            new ImporterThreeWrl (),
            new ImporterThree3mf (),
            new ImporterThreeAmf ()
        ];
        this.fileList = new ImporterFileList ();
        this.model = null;
        this.usedFiles = [];
        this.missingFiles = [];
    }

	AddImporter (importer)
	{
		this.importers.push (importer);
	}

    //////////////////////////////////////////////////////////////////////////
    //Desc:  读取输入文件并将解压或解析失败通知加载器。
    //Params: [IN] inputFiles 参与导入的文件列表
    //        [IN] settings 导入选项
    //        [IN] callbacks 进度、选择主文件及完成回调
    ImportFiles (inputFiles, settings, callbacks)
    {
        callbacks.onLoadStart ();
        this.LoadFiles (inputFiles, {
            onReady : () => {
                callbacks.onImportStart ();
                RunTaskAsync (() => {
                    const error = this.DecompressArchives (this.fileList);
                    if (error !== null) {
                        callbacks.onImportError (error);
                        return;
                    }
                    this.ImportLoadedFiles (settings, callbacks);
                });
            },
            onFileListProgress : callbacks.onFileListProgress,
            onFileLoadProgress : callbacks.onFileLoadProgress
        });
    }

    LoadFiles (inputFiles, callbacks)
    {
        let newFileList = new ImporterFileList ();
        newFileList.FillFromInputFiles (inputFiles);

        let reset = false;
        if (this.HasImportableFile (newFileList)) {
            reset = true;
        } else {
            let foundMissingFile = false;
            for (let i = 0; i < this.missingFiles.length; i++) {
                let missingFile = this.missingFiles[i];
                if (newFileList.ContainsFileByPath (missingFile)) {
                    foundMissingFile = true;
                }
            }
            if (!foundMissingFile) {
                reset = true;
            } else {
                this.fileList.ExtendFromFileList (newFileList);
                reset = false;
            }
        }
        if (reset) {
            this.fileList = newFileList;
        }
        this.fileList.GetContent ({
            onReady : callbacks.onReady,
            onFileListProgress : callbacks.onFileListProgress,
            onFileLoadProgress : callbacks.onFileLoadProgress
        });
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  选择待解析的主文件，同名条目显示相对路径。
    //Params: [IN] settings 导入选项
    //        [IN] callbacks 文件选择和导入结果回调
    ImportLoadedFiles (settings, callbacks)
    {
        let importableFiles = this.GetImportableFiles (this.fileList);
        if (importableFiles.length === 0) {
            callbacks.onImportError (new ImportError (ImportErrorCode.NoImportableFile));
            return;
        }

        // 首项装配体与随附零件一起打开时，零件供外部引用解析。
        const assembly = importableFiles[0].file.extension === 'sldasm' &&
            importableFiles.slice(1).every(({ file }) => file.extension === 'sldprt');
        // 宿主明确指定的 STEP 主件和随附零件是一套装配，不能再次弹出主文件选择框。
        const stepAssembly = importableFiles[0].file.data?.stepId !== undefined;
        if (stepAssembly || assembly || importableFiles.length === 1 || !callbacks.onSelectMainFile) {
            let mainFile = importableFiles[0];
            this.ImportLoadedMainFile (mainFile, settings, callbacks);
        } else {
            let fileNames = importableFiles.map (({ file }) => file.source === FileSource.Decompressed ? file.path : file.name);
            callbacks.onSelectMainFile (fileNames, (mainFileIndex) => {
                if (mainFileIndex === null) {
                    callbacks.onImportError (new ImportError (ImportErrorCode.NoImportableFile));
                    return;
                }
                RunTaskAsync (() => {
                    let mainFile = importableFiles[mainFileIndex];
                    this.ImportLoadedMainFile (mainFile, settings, callbacks);
                });
            });
        }
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  基于主文件的目录解析伴随资源。
    //Params: [IN] mainFile 主文件与匹配的导入器
    //        [IN] settings 材质等导入选项
    //        [IN] callbacks 成功和失败回调
    async ImportLoadedMainFile (mainFile, settings, callbacks)
    {
        if (mainFile === null || mainFile.file === null || mainFile.file.content === null) {
            let error = new ImportError (ImportErrorCode.FailedToLoadFile);
            if (mainFile !== null && mainFile.file !== null) {
                error.mainFile = mainFile.file.name;
            }
            callbacks.onImportError (error);
            return;
        }

        this.model = null;
        this.usedFiles = [];
        this.missingFiles = [];
        this.usedFiles.push (mainFile.file.name);

        let importer = mainFile.importer;
        let input = null;
        let content = mainFile.file.content;
        const stepFiles = mainFile.file.data?.stepId !== undefined &&
            ['stp', 'step'].includes (mainFile.file.extension) ? this.fileList.GetFiles () : null;
        try {
            // 这些内核自己管理文件输入，主线程只负责分派，避免重复打开主文件。
            const inKernel = importer instanceof ImporterOcct || importer instanceof Importer3dm || importer instanceof ImporterIfc;
            // STEP 的每个受控句柄都由同一 OCCT 工作线程授权和读取。
            if (!stepFiles) input = await this.openInput?.(importer, this.fileList.GetFiles (), inKernel ? content : null);
            if (input) {
                content = input.read (content, true);
            }
        } catch (cause) {
            input?.close ();
            // 文件已在本地，授权失败应向宿主传递原因，不能误报远程文件或跨域错误。
            let error = new ImportError (ImportErrorCode.ImportFailed);
            error.mainFile = mainFile.file.name;
            error.message = cause.message || '模型文件读取失败';
            callbacks.onImportError (error);
            return;
        }
        let fileAccessor = new ImporterFileAccessor ((fileName) => {
            let fileBuffer = null;
            let file = this.fileList.FindFileByPath (fileName);
            if (file === null || file.content === null) {
                this.missingFiles.push (fileName);
                fileBuffer = null;
            } else {
                this.usedFiles.push (fileName);
                fileBuffer = file.content;
            }
            return fileBuffer;
        });

        importer.Import (mainFile.file.name, mainFile.file.extension, content, {
            getDefaultLineMaterialColor : () => {
                return settings.defaultLineColor;
            },
            getDefaultMaterialColor : () => {
                return settings.defaultColor;
            },
            onOverview : settings.onOverview,
            stepFiles : stepFiles?.map (file => ({
                id: file.data.stepId, refs: file.data.stepRefs, name: file.name, buffer: file.content
            })),
            getFileBuffer : (filePath, ranged = true) => {
                const path = importer instanceof ImporterGltf ? DecodeFileUri (filePath) : filePath;
                const buffer = fileAccessor.GetFileBuffer (ResolveFilePath (path, mainFile.file.path));
                return input ? input.read (buffer, ranged) : buffer;
            },
            onSuccess : () => {
                this.model = importer.GetModel ();
                let result = new ImportResult ();
                result.mainFile = mainFile.file.name;
                result.model = this.model;
                result.usedFiles = this.usedFiles;
                result.missingFiles = this.missingFiles;
                result.upVector = importer.GetUpDirection ();
                callbacks.onImportSuccess (result);
            },
            onError : () => {
                let error = new ImportError (ImportErrorCode.ImportFailed);
                error.mainFile = mainFile.file.name;
                error.message = importer.GetErrorMessage ();
                callbacks.onImportError (error);
            },
            onComplete : () => {
                input?.close ();
                importer.Clear ();
            }
        });
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  将 ZIP 内容加入待导入列表，让解压失败走正常的错误回调。
    //Params: [IN/OUT] fileList 待展开的文件列表
    //Result: 成功返回 null，失败返回含压缩包名称的导入错误
    DecompressArchives (fileList)
    {
        // 补选缺失的伴随文件时会复用原文件列表，重复展开会产生同路径的重复主文件和依赖。
        const archives = fileList.GetFiles ().filter (file => file.extension === 'zip' && !file.archiveExpanded);
        for (const archiveFile of archives) {
            if (archiveFile.content === null) {
                const error = new ImportError (ImportErrorCode.FailedToLoadFile);
                error.mainFile = archiveFile.name;
                return error;
            }
            let decompressed;
            try {
                decompressed = fflate.unzipSync (new Uint8Array (archiveFile.content));
            } catch (cause) {
                const error = new ImportError (ImportErrorCode.ImportFailed);
                error.mainFile = archiveFile.name;
                error.message = '无法解压 ZIP 文件。' + cause.message;
                return error;
            }
            for (const fileName in decompressed) {
                if (Object.prototype.hasOwnProperty.call (decompressed, fileName)) {
                    let file = new ImporterFile (fileName, FileSource.Decompressed, null);
                    file.SetContent (decompressed[fileName].buffer);
                    fileList.AddFile (file);
                }
            }
            archiveFile.archiveExpanded = true;
        }
        return null;
    }

    GetFileList ()
    {
        return this.fileList;
    }

    HasImportableFile (fileList)
    {
        let importableFiles = this.GetImportableFiles (fileList);
        return importableFiles.length > 0;
    }

    GetImportableFiles (fileList)
    {
        function FindImporter (file, importers)
        {
            for (let importerIndex = 0; importerIndex < importers.length; importerIndex++) {
                let importer = importers[importerIndex];
                if (importer.CanImportExtension (file.extension)) {
                    return importer;
                }
            }
            return null;
        }

        let importableFiles = [];
        let files = fileList.GetFiles ();
        for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
            let file = files[fileIndex];
            let importer = FindImporter (file, this.importers);
            if (importer !== null) {
                importableFiles.push ({
                    file : file,
                    importer : importer
                });
            }
        }
        return importableFiles;
    }
}
