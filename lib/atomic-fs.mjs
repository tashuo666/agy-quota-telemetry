import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function atomicWriteFile(filePath, content, { encoding = 'utf8', mode } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, content, mode !== undefined ? { encoding, mode } : { encoding });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw error;
  }
}

export function atomicWriteJson(filePath, value, { indent = 2 } = {}) {
  atomicWriteFile(filePath, `${JSON.stringify(value, null, indent)}\n`, { encoding: 'utf8' });
}
