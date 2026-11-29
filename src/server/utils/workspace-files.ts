import { mkdir, stat, writeFile } from 'fs/promises';
import { basename, extname, join, relative } from 'path';
import { assertSessionPrimaryDirectory } from './session-workspace-directories';

export interface Base64FileEntry {
  name: string;
  content: string;
}

export interface WrittenFile {
  relativePath: string;
  absolutePath: string;
  finalName: string;
  renamed: boolean;
}

/** Hard cap so a malicious or buggy caller can't pin us in the suffix loop forever. */
const MAX_COLLISION_SUFFIX = 9999;

/**
 * Write base64-encoded files into a target directory.
 *
 * - Sanitizes the filename (strips chars that are invalid on Windows / NTFS).
 * - On filename collision, suffixes `_1`, `_2`, ... before the extension.
 * - Returns relative paths from `agentDir` so callers can build `@reference`
 *   strings without re-doing the relativization.
 *
 * Creates the image fallback directory beneath an existing workspace.
 *
 * Concurrency: uses the `wx` write flag (O_CREAT | O_EXCL) so two callers
 * racing for the same name can never silently overwrite each other. On
 * EEXIST we bump the suffix and retry, mirroring the pre-existing
 * `existsSync` loop semantics but without the TOCTOU window for concurrent turns.
 */
export async function writeBase64FilesToAgentDir(
  files: Base64FileEntry[],
  agentDir: string,
): Promise<WrittenFile[]> {
  assertSessionPrimaryDirectory(agentDir);
  const targetDir = join(agentDir, 'myagents_files');
  try {
    await mkdir(targetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await stat(targetDir)).isDirectory()) throw error;
  }

  const results: WrittenFile[] = [];

  for (const file of files) {
    const safeName = file.name.replace(/[<>:"/\\|?*]/g, '_');
    const ext = extname(safeName);
    const base = basename(safeName, ext);
    const buffer = Buffer.from(file.content, 'base64');

    let finalName = safeName;
    let counter = 0;
    let renamed = false;
    let destination = '';

    while (true) {
      destination = join(targetDir, finalName);
      try {
        await writeFile(destination, buffer, { flag: 'wx' });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
        counter++;
        if (counter > MAX_COLLISION_SUFFIX) {
          throw new Error(`Too many filename collisions for ${safeName} in ${targetDir}`);
        }
        finalName = `${base}_${counter}${ext}`;
        renamed = true;
      }
    }

    results.push({
      relativePath: relative(agentDir, destination),
      absolutePath: destination,
      finalName,
      renamed,
    });
  }

  return results;
}
