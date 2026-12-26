//////////////////////////////////////////////////////////////////////////
//Desc:  定义导出器接口，管理输出文件和伴随贴图。

import { ArrayBufferToUtf8String, Utf8StringToArrayBuffer } from '../io/bufferutils.js';
import { GetFileName } from '../io/fileutils.js';
import { Loc } from '../core/localization.js';

export class ExportedFile
{
	constructor (name)
	{
		this.name = name;
		this.content = null;
	}

	GetName ()
	{
		return this.name;
	}

	SetName (name)
	{
		this.name = name;
	}

	GetTextContent ()
	{
		let text = ArrayBufferToUtf8String (this.content);
		return text;
	}

	GetBufferContent ()
	{
		return this.content;
	}

	SetTextContent (content)
	{
		let buffer = Utf8StringToArrayBuffer (content);
		this.content = buffer;
	}

	SetBufferContent (content)
	{
		this.content = content;
	}
}

//////////////////////////////////////////////////////////////////////////
//Desc:  在平铺导出目录中复用同一图片，为不同目录的同名图片分配独立文件名。
//Params: [IN] texture 有效贴图
//        [IN/OUT] files 本次导出的文件列表
//Result: 材质应引用的输出文件名
export function AddTextureFile (texture, files)
{
    const existing = files.find (file => file.GetBufferContent () === texture.buffer);
    if (existing) {
        return existing.GetName ();
    }
    const original = GetFileName (texture.name);
    let name = original;
    let suffix = 1;
    while (files.some (file => file.GetName ().toLowerCase () === name.toLowerCase ())) {
        name = suffix++ + '_' + original;
    }
    const file = new ExportedFile (name);
    file.SetBufferContent (texture.buffer);
    files.push (file);
    return name;
}

export class ExporterBase
{
    constructor ()
    {

    }

    CanExport (format, extension)
    {
        return false;
    }

	Export (exporterModel, format, onFinish)
	{
		let files = [];
		this.ExportContent (exporterModel, format, files, () => {
			onFinish (files);
		});
	}

	ExportContent (exporterModel, format, files, onFinish)
	{

	}

	GetExportedMaterialName (originalName)
	{
		return this.GetExportedName (originalName, Loc ('Material'));
	}

	GetExportedMeshName (originalName)
	{
		return this.GetExportedName (originalName, Loc ('Mesh'));
	}

	GetExportedName (originalName, defaultName)
	{
		if (originalName.length === 0) {
			return defaultName;
		}
		return originalName;
	}
}
