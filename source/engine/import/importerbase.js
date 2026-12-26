//////////////////////////////////////////////////////////////////////////
//Desc:  统一管理模型解析、整理及导入结果回调。
import { Direction } from '../geometry/geometry.js';
import { Model } from '../model/model.js';
import { FinalizeModel } from '../model/modelfinalization.js';
import { IsModelEmpty } from '../model/modelutils.js';
import { Loc } from '../core/localization.js';

export class ImporterBase
{
    constructor ()
    {
        this.name = null;
        this.extension = null;
        this.callbacks = null;
        this.model = null;
        this.error = null;
        this.message = null;
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  解析文件并将解析失败传回加载队列。
    //Params: [IN] name 文件名
    //        [IN] extension 扩展名
    //        [IN] content 文件缓冲区
    //        [IN] callbacks 资源读取及结果回调
    Import (name, extension, content, callbacks)
    {
        this.Clear ();

        this.name = name;
        this.extension = extension;
        this.callbacks = callbacks;
        this.model = new Model ();
        this.error = false;
        this.message = null;
        this.ResetContent ();
        let finished = false;
        const finish = () => {
            finished = true;
            this.CreateResult (callbacks);
        };
        try {
            this.ImportContent (content, finish);
        } catch (error) {
            // 消费者回调抛出的异常不能再次触发导入完成通知。
            if (finished) {
                throw error;
            }
            this.SetError (error.message);
            finish ();
        }
    }

    Clear ()
    {
        this.name = null;
        this.extension = null;
        this.callbacks = null;
        this.model = null;
        this.error = null;
        this.message = null;
        this.ClearContent ();
    }

    //////////////////////////////////////////////////////////////////////////
    //Desc:  整理模型，向调用方返回成功或失败并结束本次导入。
    //Params: [IN] callbacks 导入结果回调
    CreateResult (callbacks)
    {
        if (!this.error) {
            try {
                if (IsModelEmpty (this.model)) {
                    this.SetError (Loc ('The model doesn\'t contain any meshes.'));
                } else {
                    FinalizeModel (this.model, {
                        defaultLineMaterialColor : callbacks.getDefaultLineMaterialColor (),
                        defaultMaterialColor : callbacks.getDefaultMaterialColor ()
                    });
                }
            } catch (error) {
                this.SetError (error.message);
            }
        }
        try {
            if (this.error) {
                callbacks.onError ();
            } else {
                callbacks.onSuccess ();
            }
        } finally {
            callbacks.onComplete ();
        }
    }

    CanImportExtension (extension)
    {
        return false;
    }

    GetUpDirection ()
    {
        return Direction.Z;
    }

    ClearContent ()
    {

    }

    ResetContent ()
    {

    }

    ImportContent (fileContent, onFinish)
    {

    }

    GetModel ()
    {
        return this.model;
    }

    SetError (message)
    {
        this.error = true;
        if (message !== undefined && message !== null) {
            this.message = message;
        }
    }

    WasError ()
    {
        return this.error;
    }

    GetErrorMessage ()
    {
        return this.message;
    }
}
