import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { preparePlaywrightControlRuntime } from "./prepare-playwright-control-runtime.mjs";

export async function buildBrowserWorker() {
  const control = preparePlaywrightControlRuntime();
  // The dev Worker runs from resources/ rather than the packaged Resources/.
  // Give it the exact same patched runtime, never the unmodified parent install.
  const resources = fileURLToPath(
    new URL("../src-tauri/resources", import.meta.url),
  );
  const modules = join(resources, "node_modules");
  mkdirSync(join(modules, "@playwright"), { recursive: true });
  for (const name of ["@playwright/mcp", "playwright", "playwright-core"]) {
    const target = join(modules, name);
    rmSync(target, { recursive: true, force: true });
    cpSync(join(control, name), target, { recursive: true });
  }
  await build({
    entryPoints: ["src/server/browser-host/worker.ts"],
    outfile: join(resources, "browser-worker.mjs"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    banner: {
      js: 'import {createRequire as __workerRequire} from "node:module";const require=__workerRequire(import.meta.url);',
    },
    external: ["playwright", "@playwright/mcp", "playwright-core", "fsevents"],
  });
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await buildBrowserWorker();
