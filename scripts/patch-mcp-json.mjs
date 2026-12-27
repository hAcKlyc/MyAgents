// SDK 1.29 leaves the resolved JSON response reachable until transport.close().
// Keep this repair restricted to the two audited artifacts. Remove on SDK upgrade.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const known = {
  esm: "177d73106a8dbed5950e26e326bad5864817dc54c571959b070a95d502ba08a6",
  cjs: "c546706eff0103eb0962d55cc6319a4619b1f877dd825b35d602baba33c82974",
};
const before = "resolveJson: resolve,";
const after =
  "resolveJson: response => { this._streamMapping.delete(streamId); resolve(response); },";
for (const [format, digest] of Object.entries(known)) {
  const file = new URL(
    `../node_modules/@modelcontextprotocol/sdk/dist/${format}/server/webStandardStreamableHttp.js`,
    import.meta.url,
  );
  const source = readFileSync(file, "utf8");
  const original = source.replace(after, before);
  if (
    createHash("sha256").update(original).digest("hex") !== digest ||
    original.split(before).length !== 2
  ) {
    throw new Error(
      `Unexpected MCP transport (${format}). Revalidate long-lived JSON responses before upgrading.`,
    );
  }
  if (source !== original) continue;
  if (process.argv.includes("--check"))
    throw new Error(
      "Missing MCP JSON cleanup. Run node scripts/patch-mcp-json.mjs",
    );
  writeFileSync(file, source.replace(before, after));
}
