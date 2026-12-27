import { constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from './utils/subprocess';

/** Export only unified logs modified in the last three days. */
export async function exportRecentLogs(logsDir: string, desktopDir: string): Promise<string | null> {
  const now = new Date();
  const cutoff = now.getTime() - 3 * 24 * 60 * 60 * 1000;
  const files: string[] = [];
  for (const name of await readdir(logsDir)) {
    if (!name.startsWith('unified-') || !name.endsWith('.log')) continue;
    const path = join(logsDir, name);
    try {
      const info = await lstat(path);
      if (info.isFile() && info.mtimeMs > cutoff) files.push(path);
    } catch (error) {
      // Rotation or retention can remove a log between readdir and lstat.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (!files.length) return null;
  files.sort();

  // zip updates an existing archive in place, keeping unrelated entries.
  // Always start from a fresh path and publish only a completed export.
  const staging = await mkdtemp(join(desktopDir, '.myagents-logs-'));
  const archive = join(staging, 'logs.zip');
  try {
    if (process.platform === 'win32') {
      const { default: AdmZip } = await import('adm-zip');
      const zip = new AdmZip();
      for (const file of files) zip.addLocalFile(file);
      await writeFile(archive, zip.toBuffer());
    } else {
      // Ignore progress so large exports cannot block on undrained pipes.
      const proc = spawn(['zip', '-j', archive, ...files], { stdout: 'ignore', stderr: 'ignore' });
      const code = await proc.exited;
      if (code !== 0) throw proc.error ?? new Error(`Log export failed (zip exit code ${code})`);
    }
    const result = await lstat(archive);
    if (!result.isFile() || !result.size) throw new Error('No log archive was produced');

    const base = `MyAgents-logs-${now.toISOString().slice(0, 10)}`;
    for (let number = 1; ; number++) {
      const path = join(desktopDir, `${base}${number === 1 ? '' : `-${number}`}.zip`);
      try {
        await copyFile(archive, path, constants.COPYFILE_EXCL);
        return path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
