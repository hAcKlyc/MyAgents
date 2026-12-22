import { createHash } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve both modules together. An old process importing PDF for the first
// time during an update must never silently bind to a different worker pair.
export function lazyPdfModules() {
  const files = ['pdf.mjs', 'pdf.worker.mjs'].map(name => {
    const url = import.meta.resolve('pdfjs-dist/legacy/build/' + name);
    return { name, bytes: readFileSync(fileURLToPath(url)) };
  });
  const hash = createHash('sha256');
  for (const file of files) hash.update(file.bytes);
  const version = hash.digest('hex');
  return {
    name: 'lazy-pdf-modules',
    setup(build) {
      const resolved = new Set();
      build.onResolve({ filter: /^pdfjs-dist\/legacy\/build\/pdf(\.worker)?\.mjs$/ }, args => {
        if (args.kind !== 'dynamic-import') throw new Error('PDF must stay lazy');
        const name = args.path.split('/').at(-1);
        resolved.add(name);
        return { path: './pdfjs/' + version + '/' + name, external: true };
      });
      build.onEnd(async result => {
        if (result.errors.length) return;
        if (resolved.size !== 2) throw new Error('Expected both PDF modules in Sidecar');
        const root = join(dirname(build.initialOptions.outfile), 'pdfjs');
        const dir = join(root, version);
        await mkdir(dir, { recursive: true });
        for (const { name, bytes } of files) await writeFile(join(dir, name), bytes);
        for (const previous of await readdir(root)) {
          if (previous !== version && /^[0-9a-f]{64}$/.test(previous)) {
            await rm(join(root, previous), { recursive: true, force: true });
          }
        }
      });
    },
  };
}
