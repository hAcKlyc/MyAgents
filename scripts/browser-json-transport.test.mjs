import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { WebStandardStreamableHTTPServerTransport as ESM } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

const path = "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
const { WebStandardStreamableHTTPServerTransport: CJS } = createRequire(
  import.meta.url,
)(path);
const stress = process.env.MYAGENTS_BROWSER_STRESS === "1";
const headers = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};
const make = (id, method = "tools/call") => ({
  jsonrpc: "2.0",
  id,
  method,
  params: {},
});
const data = "x".repeat(102400);

async function connect(Transport, index) {
  const sid = "browser-" + index;
  const transport = new Transport({
    sessionIdGenerator: () => sid,
    enableJsonResponse: true,
  });
  const send = (body, method = "POST") =>
    transport.handleRequest(
      new Request("http://127.0.0.1/mcp/playwright", {
        method,
        headers: {
          ...headers,
          ...(body?.method !== "initialize" ? { "mcp-session-id": sid } : {}),
        },
        body: method === "POST" ? JSON.stringify(body) : undefined,
      }),
    );
  transport.onmessage = (message) => {
    if (!("id" in message)) return;
    void transport.send(
      message.id === "err"
        ? {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32001, message: "interrupted" },
          }
        : {
            jsonrpc: "2.0",
            id: message.id,
            result:
              message.method === "initialize"
                ? {}
                : { content: [{ type: "text", text: data }] },
          },
    );
  };
  const first = await send({
    ...make(1, "initialize"),
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "probe", version: "1" },
    },
  });
  assert.equal(first.status, 200);
  await first.arrayBuffer();
  const verify = () => {
    for (const key of [
      "_streamMapping",
      "_requestToStreamMapping",
      "_requestResponseMap",
    ])
      assert.equal(transport[key].size, 0, key);
  };
  verify();
  return { send, verify };
}

for (const [format, Transport] of [
  ["esm", ESM],
  ["cjs", CJS],
  ["packaged", null],
]) {
  test(`browser JSON mappings are released before DELETE (${format})`, async (t) => {
    let Type = Transport;
    if (!Type) {
      const result = await build({
        stdin: {
          contents: `export { WebStandardStreamableHTTPServerTransport } from "${path}";`,
          resolveDir: process.cwd(),
        },
        bundle: true,
        format: "esm",
        platform: "node",
        write: false,
        metafile: true,
      });
      const file = Object.keys(result.metafile.inputs).find((p) =>
        p.endsWith("/server/webStandardStreamableHttp.js"),
      );
      assert.ok(file);
      assert.match(
        readFileSync(file, "utf8"),
        /_streamMapping.delete\(streamId\); resolve\(response\)/,
      );
      const source =
        'import {createRequire} from "node:module";const require=createRequire(' +
        JSON.stringify(import.meta.url) +
        ");\n" +
        result.outputFiles[0].text;
      Type = (
        await import(
          "data:text/javascript;base64," +
            Buffer.from(source).toString("base64")
        )
      ).WebStandardStreamableHTTPServerTransport;
    }
    const entries = await Promise.all(
      Array.from({ length: 10 }, (_, i) => connect(Type, i)),
    );
    for (let round = 1; round <= 3; round++) {
      for (let i = 0; i < (stress ? 100 : 2); i++) {
        await Promise.all(
          entries.map(async ({ send, verify }) => {
            const response = await send(make(i + 2));
            assert.equal(
              (await response.json()).result.content[0].text.length,
              102400,
            );
            verify();
          }),
        );
      }
      await Promise.all(
        entries.map(async ({ send, verify }) => {
          const batch = await send([make(1), make("1"), make("err")]);
          assert.equal((await batch.json()).length, 3);
          verify();
        }),
      );
      if (stress) {
        assert.equal(typeof globalThis.gc, "function", "Use node --expose-gc");
        globalThis.gc();
        t.diagnostic(
          JSON.stringify({
            round,
            mappings: 0,
            heapUsed: process.memoryUsage().heapUsed,
          }),
        );
      }
    }
    await Promise.all(
      entries.map(async ({ send, verify }) => {
        assert.equal((await send(null, "DELETE")).status, 200);
        verify();
      }),
    );
  });
}
