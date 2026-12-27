// Keep the renderer and stdio preflight in sync with the actual CLI parser.
// Regenerate only after reviewing a Playwright update with --write.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { devices } from 'playwright';

const require = createRequire(import.meta.url);
const destination = new URL('../src/shared/playwright-options.json', import.meta.url);

export function verifyPlaywrightOptions(write = false) {
  const pkg = dirname(require.resolve('playwright/package.json'));
  const source = readFileSync(join(pkg, 'lib/mcp/browser/config.js'), 'utf8');
  const branches = source.match(/switch \(cliOptions\.browser\) \{([\s\S]*?)\n {2}\}/)?.[1];
  const browsers = [...(branches ?? '').matchAll(/case "([^"]+)":/g)].map((match) => match[1]);
  const defaultChannel = source.match(/const defaultConfig = \{[\s\S]*?channel: "([^"]+)"/)?.[1];
  assert.ok(
    defaultChannel &&
      browsers.includes(defaultChannel) &&
      browsers.includes('firefox') &&
      browsers.includes('webkit'),
  );
  const options = {
    defaultChannel,
    browsers,
    mobile: Object.fromEntries(Object.entries(devices).map(([name, device]) => [name, device.isMobile])),
  };
  if (write) writeFileSync(destination, JSON.stringify(options, null, 2) + '\n');
  else
    assert.deepEqual(
      JSON.parse(readFileSync(destination, 'utf8')),
      options,
      'Review and regenerate Playwright options',
    );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  verifyPlaywrightOptions(process.argv.includes('--write'));
