//////////////////////////////////////////////////////////////////////////
//Desc:  同一输出目录只允许一个提交检查。命名管道或本地套接字不传输任何内容。
import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

export async function lockBuild(directory = process.env.CARGO_TARGET_DIR || 'target') {
  const windows = process.platform === 'win32';
  const root = resolve(directory);
  const key = createHash('sha256').update(windows ? root.toLowerCase() : root).digest('hex').slice(0,24);
  const name = 'swz-build-' + key;
  const endpoint = windows ? '\\\\.\\pipe\\' + name : join(tmpdir(), name + '.sock');
  const server = createServer(socket => socket.destroy());
  await new Promise((ready, reject) => {
    server.once('error', error => reject(error.code === 'EADDRINUSE'
      ? new Error('已有提交检查占用构建目录 ' + root) : error));
    server.listen(endpoint, ready);
  });
  return server;
}
