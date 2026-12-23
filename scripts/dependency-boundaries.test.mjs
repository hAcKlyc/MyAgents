import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('erased imports count for reachability but cannot turn into runtime violations', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'myagents-deps-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'src/server/session-core'), { recursive: true });
  const write = (file, text) => writeFileSync(join(cwd, file), text);
  write('tsconfig.json', '{"compilerOptions":{"module":"ESNext","target":"ES2022"}}');
  write('src/server/contract.ts', "import type { value } from './session-core/check'; export type Id = typeof value;");
  write('src/server/session-core/check.ts', "import type { Id } from '../contract'; export const value = 1; export type Key = Id;");
  write('src/server/client.ts', 'export const send = () => 1;');
  write('src/server/session-core/leak.ts', "export { send } from '../client';");
  // Every runtime edge has a shorter, type-only path back to its source.
  for (const [here, next, prev] of [['a', 'b', 'c'], ['b', 'c', 'a'], ['c', 'a', 'b']]) {
    write('src/' + here + '.ts', `import type { ${prev} } from './${prev}';
      import { ${next} } from './${next}';
      export const ${here} = (): typeof ${prev} => ${next}();`);
  }
  write('src/unused.ts', 'export type Unused = string;');

  function check(config) {
    const result = spawnSync(process.execPath, [
      resolve('node_modules/dependency-cruiser/bin/dependency-cruise.mjs'),
      '--config', resolve(config), '--output-type', 'json', 'src',
    ], { cwd, encoding: 'utf8' });
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout).summary.violations;
  }
  const runtime = check('.dependency-cruiser.cjs');
  assert.deepEqual(runtime.map(v => v.rule.name).sort(), ['no-circular', 'session-core-no-server-effects']);
  const orphans = check('.dependency-cruiser-orphans.mjs');
  assert.deepEqual(orphans.map(v => v.from), ['src/unused.ts']);
});
