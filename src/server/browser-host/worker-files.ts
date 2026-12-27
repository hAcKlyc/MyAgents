import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { compileBrowserRuntimeSettings } from './runtime-settings';

// Reserve room for the outer JSON-RPC envelope, including the DSH transport.
const MAX_RESULT_BYTES = 900 * 1024;
const MAX_TEXT_BYTES = 120 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const DENIED = 'BROWSER_FILE_ACCESS_DENIED';

function inside(root: string, path: unknown) {
  if (typeof path !== 'string' || !path) throw new Error(DENIED);
  const target = resolve(root, path);
  const component = relative(root, target);
  if (!component || component === '..' || component.startsWith('..' + sep) || isAbsolute(component))
    throw new Error(DENIED);
  return target;
}

async function workspaceFile(root: string, path: unknown, writing: boolean) {
  const target = inside(root, path);
  const parent = await realpath(dirname(target));
  if (parent !== dirname(target)) throw new Error(DENIED);
  const file = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (writing && error.code === 'ENOENT') return undefined;
    throw new Error(DENIED);
  });
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error(DENIED);
  return target;
}

/** All named and automatic outputs use the same Session directory. Check
 * existing parents one by one so mkdir does not follow an escaped symlink. */
export async function workerArtifactFile(workspace: string, outputDir: string, path: unknown) {
  const target = inside(inside(workspace, outputDir), path);
  let parent = workspace;
  for (const part of relative(workspace, dirname(target)).split(sep)) {
    parent = join(parent, part);
    await mkdir(parent).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(parent)).isDirectory()) throw new Error(DENIED);
  }
  return workspaceFile(outputDir, target, true);
}

export async function validateWorkerFiles(
  root: string,
  name: string,
  args: Record<string, unknown>,
  outputDir?: string,
) {
  if (name === 'browser_file_upload' && args.paths !== undefined) {
    if (!Array.isArray(args.paths) || args.paths.length > 256) throw new Error(DENIED);
    args.paths = await Promise.all(args.paths.map((path) => workspaceFile(root, path, false)));
  }
  if (args.filename !== undefined) {
    if (name === 'browser_set_storage_state') args.filename = await workspaceFile(root, args.filename, false);
    else if (outputDir) args.filename = await workerArtifactFile(root, outputDir, args.filename);
    else throw new Error(DENIED);
  }
}

// These tools can submit forms or run arbitrary site actions. A clipped
// reply can hide the only receipt, including in an attached page snapshot.
const maySubmit = new Set([
  'browser_click', 'browser_press_key', 'browser_type', 'browser_fill_form',
  'browser_select_option', 'browser_drag', 'browser_file_upload',
  'browser_handle_dialog', 'browser_evaluate', 'browser_run_code',
]);

/** Keep the real snapshot accessible to tools without pushing megabytes through the model. */
export async function boundResult(
  input: CallToolResult,
  workspace: string,
  productSessionId: string,
  name: string,
): Promise<{ result: CallToolResult; code?: 'BROWSER_DELIVERY_UNCONFIRMED' }> {
  let clipped = false;
  const content: CallToolResult['content'] = [];
  let total = 0;
  let textBytes = 0;
  for (const part of input.content) {
    if (part.type === 'image') {
      if (part.data.length + total < MAX_RESULT_BYTES) {
        content.push(part);
        total += part.data.length + 128;
      } else {
        // Playwright always emits the actual screenshot file link alongside this preview.
        content.push({ type: 'text', text: 'Image preview omitted. Use the linked screenshot file.' });
      }
      continue;
    }
    if (part.type !== 'text') continue;
    const bytes = Buffer.byteLength(part.text);
    if (bytes + textBytes < MAX_TEXT_BYTES && total + bytes * 6 < MAX_RESULT_BYTES) {
      content.push(part);
      textBytes += bytes;
      total += Buffer.byteLength(JSON.stringify(part));
      continue;
    }
    clipped = true;
    let notice = '[Output truncated to fit the tool response.]';
    // Only spill page content explicitly requested by these tools. Do not
    // create a second persistent copy of cookies, storage or script output.
    if (name === 'browser_snapshot' || name === 'browser_navigate' || name === 'browser_tabs') {
      if (bytes <= MAX_FILE_BYTES) {
        try {
          const root = compileBrowserRuntimeSettings(productSessionId, workspace).connectionConfig.outputDir!;
          const path = await workerArtifactFile(workspace, root, `snapshot-${randomUUID()}.md`);
          await writeFile(path, part.text, { flag: 'wx', mode: 0o600 });
          notice = `[Output truncated. Full snapshot](${relative(workspace, path).split(sep).join('/')})`;
        } catch {
          /* preserving the result takes precedence over the optional attachment */
        }
      }
    }
    const preview = part.text.slice(0, Math.max(0, Math.min(32_000, MAX_TEXT_BYTES - textBytes) / 4));
    content.push({ type: 'text', text: notice + '\n' + preview });
    break;
  }
  const result = { content, isError: input.isError };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) {
    clipped = true;
    result.content = [{ type: 'text', text: 'Output omitted. Response too large. Do not repeat a submission.' }];
  }
  if (clipped && !input.isError && maySubmit.has(name)) {
    return { code: 'BROWSER_DELIVERY_UNCONFIRMED', result };
  }
  return { result };
}
