//////////////////////////////////////////////////////////////////////////
//Desc:  由 Emscripten 编入两种内核，向同步文件接口提供只读、可定位的模型输入。
//Note:  虚拟节点只记录长度和读操作，不能用 MEMFS 的 writeFile 存放解密后的数据。

//////////////////////////////////////////////////////////////////////////
//Desc:  在本次解析期间把内核的 read 和 seek 对接到文件句柄。
//Params: [IN] source 范围句柄或本地文件字节
//        [IN] format 内核格式名，决定虚拟文件的扩展名
//        [IN] parse 同步读取指定路径的内核函数
//        [IN] patches IGES 固定列修正，按偏移升序排列的字节对
//Result: 内核解析结果，读取失败时向调用方抛出错误。
Module['withModelFile'] = function (source, format, parse, patches = []) {
    const path = '/model.' + format;
    const size = source.byteLength;
    const node = FS.create(path, 0o444);
    try {
        node.usedBytes = size;
        node.stream_ops = {
            llseek: node.stream_ops.llseek,
            //////////////////////////////////////////////////////////////////////////
            //Desc:  只提供内核当前请求的区间，跳过的部分无需读出，重复访问重新解密。
            //Params: [IN] stream 文件流，[OUT] heap 内核输出区，[IN] offset 写入位置
            //        [IN] length 申请字节数，[IN] position 文件偏移
            //Result: 实际读取长度，到文件尾时返回零。
            read(stream, heap, offset, length, position) {
                if (position >= size) return 0;
                const count = Math.min(length, size - position);
                for (let done = 0; done < count;) {
                    // 大块直读也分段交付，小文件的首次读取限定在文件头。
                    const n = Math.min(count - done, position + done === 0 ? 32 : 16384);
                    const start = position + done;
                    if (source.readInto) {
                        // 文件系统给出的地址属于本实例，直接在最终目标区完成读取与解密。
                        if (heap.buffer !== HEAPU8.buffer) throw new Error('模型目标区不属于当前内核');
                        source.readInto(start, n, heap.byteOffset + offset + done, HEAPU8);
                    } else if (source.readAt) {
                        const bytes = new Uint8Array(source.readAt(start, n));
                        try {
                            if (bytes.length !== n) throw new Error('模型读取不完整');
                            heap.set(bytes, offset + done);
                        } finally {
                            bytes.fill(0);
                        }
                    } else {
                        heap.set(source.subarray(start, start + n), offset + done);
                    }
                    done += n;
                }
                // 目录可能有数万项，随机定位时从本次范围内的第一项开始修正。
                let lo = 0, hi = patches.length;
                while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (patches[mid][0] < position) lo = mid + 1;
                    else hi = mid;
                }
                for (; lo < patches.length && patches[lo][0] < position + count; lo++) {
                    const [at, value] = patches[lo];
                    heap[offset + at - position] = value;
                }
                return count;
            }
        };
        return parse(path);
    } finally {
        FS.unlink(path);
    }
};
