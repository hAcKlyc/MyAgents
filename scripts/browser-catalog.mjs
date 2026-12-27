// Enumerate the pinned server without creating a browser, a profile or a page.
import { createConnection } from "@playwright/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";

const server = await createConnection(
  {
    capabilities: ["storage"],
    browser: { isolated: true, browserName: "chromium" },
  },
  () => {
    throw new Error("Catalog discovery must not acquire a browser");
  },
);
const client = new Client({ name: "myagents-catalog", version: "1" });
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(a);
try {
  await client.connect(b);
  const { tools } = await client.listTools();
  const file = new URL(
    "../src/server/browser-host/browser-catalog.json",
    import.meta.url,
  );
  if (process.argv.includes("--write"))
    await writeFile(file, JSON.stringify(tools, null, 2) + "\n");
  else
    assert.deepEqual(
      JSON.parse(await readFile(file, "utf8")),
      tools,
      "Regenerate and review the pinned browser catalog",
    );
} finally {
  await client.close();
  await server.close();
}
