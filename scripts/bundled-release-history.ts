import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';
import { releaseChangelog } from './release-changelog.mjs';

export const bundledReleaseHistory = (root: string): Plugin => ({
  name: 'bundled-release-history',
  resolveId(id) {
    if (id === 'virtual:release-history') return '\0' + id;
  },
  load(id) {
    if (id !== '\0virtual:release-history') return;
    const source = resolve(root, 'CHANGELOG.md');
    this.addWatchFile(source);
    const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    const { catalog } = releaseChangelog(readFileSync(source, 'utf8'), version);
    return `export default ${JSON.stringify(catalog.releases)};`;
  },
});
