import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** 数据根目录：VISAGENT_DATA_DIR 或 ~/.visagent */
export function getDataDir(): string {
  return process.env.VISAGENT_DATA_DIR
    ? path.resolve(process.env.VISAGENT_DATA_DIR)
    : path.join(os.homedir(), '.visagent');
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, value: unknown): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
