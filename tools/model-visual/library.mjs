//////////////////////////////////////////////////////////////////////////
//Desc:  读取并校验三维基准库中的 reference.json、各视角无损 PNG 哈希及备选仲裁基准。
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {validateReference} from './inventor/validate.mjs';
import {ENGINES, DEFAULT_VIEWS, enginesCompatible, formatRule} from './formats.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/;

export function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256File(filePath) {
  return sha256Bytes(readFileSync(filePath));
}

export function defaultLibraryDir() {
  return resolve(process.env.SWZ_MODEL_LIBRARY || 'target/model-library');
}

function readCheckedEngineRecord(dir, sha256, shots) {
  const refPath = join(dir, 'reference.json');
  if (!existsSync(refPath)) {
    throw new Error(`缺少三维原生基准记录: ${refPath}`);
  }
  const raw = readFileSync(refPath, 'utf8');
  const ref = JSON.parse(raw);
  if (ref.sha256 !== sha256 || !ref.engine || !Array.isArray(ref.frames) || !ref.frames.length) {
    throw new Error(`基准记录身份无效: ${refPath}`);
  }
  const seen = new Set();
  const frames = ref.frames.map(frame => {
    if (!frame.view || seen.has(frame.view) || !SHA256_RE.test(frame.png || '')) {
      throw new Error(`基准视角记录无效或重复: ${sha256}/${frame.view}`);
    }
    seen.add(frame.view);
    const pngPath = join(dir, `${frame.view}.png`);
    const bytes = readFileSync(pngPath);
    if (sha256Bytes(bytes) !== frame.png) {
      throw new Error(`基准无损 PNG 哈希不符: ${pngPath}`);
    }
    let unlitBytes = null;
    if (frame.unlitPng) {
      if (!SHA256_RE.test(frame.unlitPng)) {
        throw new Error(`基准无光照 PNG 哈希格式无效: ${sha256}/${frame.view}`);
      }
      const unlitPath = join(dir, `${frame.view}.unlit.png`);
      unlitBytes = readFileSync(unlitPath);
      if (sha256Bytes(unlitBytes) !== frame.unlitPng) {
        throw new Error(`基准无光照 PNG 哈希不符: ${unlitPath}`);
      }
    }
    return {view: frame, bytes, unlitBytes};
  });
  for (const required of shots?.map(s => s.view) ?? DEFAULT_VIEWS) {
    if (!seen.has(required)) {
      throw new Error(`基准缺少标准正交视角 ${required}: ${sha256}`);
    }
  }
  if (ref.engine === ENGINES.INVENTOR) {
    validateReference(ref, name => frames.find(f => f.view.view === name).bytes, shots);
  }
  return {
    engine: ref.engine,
    build: ref.build || '',
    sha256: ref.sha256,
    bbox: ref.bbox || null,
    extension: ref.extension,
    meshHash: ref.meshHash,
    meshError: ref.meshError,
    digest: sha256Bytes(Buffer.from(raw, 'utf8')),
    frames,
  };
}

export function loadReference(item, libraryDir = defaultLibraryDir(), shots) {
  if (!item?.sha256 || !SHA256_RE.test(item.sha256)) {
    throw new Error(`清单项缺少有效原件 SHA-256: ${JSON.stringify(item)}`);
  }
  const rule = formatRule(item.file);
  const primaryDir = join(libraryDir, 'primary', item.sha256);
  const ref = readCheckedEngineRecord(primaryDir, item.sha256, shots);
  if (rule.primary === ENGINES.INVENTOR && ref.extension !== rule.extension)
    throw new Error('Inventor 原件与基准扩展名不符');
  if (['iam', 'ipn'].includes(rule.extension)) ref.meshPath = join(primaryDir, 'scene.stl');
  if (!enginesCompatible(ref.engine, rule.primary)) {
    throw new Error(`主基准软件不符 (${item.file}): 记录为 ${ref.engine}，规则要求 ${rule.primary}`);
  }
  return ref;
}

export function loadAlternateReference(item, libraryDir = defaultLibraryDir()) {
  const rule = formatRule(item.file);
  if (!rule.alternate) return null;
  const altDir = join(libraryDir, 'alternate', item.sha256);
  if (!existsSync(join(altDir, 'reference.json'))) return null;
  const ref = readCheckedEngineRecord(altDir, item.sha256);
  if (!enginesCompatible(ref.engine, rule.alternate)) {
    throw new Error(`复核基准软件不符 (${item.file}): 记录为 ${ref.engine}，规则要求 ${rule.alternate}`);
  }
  return ref;
}
