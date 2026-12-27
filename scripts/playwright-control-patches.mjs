// Only the staged, pinned Playwright control runtime may be patched. Never
// modify the npm cache or node_modules. Re-review each hunk on lockfile changes.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const hook = 'globalThis[Symbol.for("myagents.browser.worker")]';

function replace(source, needle, replacement) {
  if (source.split(needle).length !== 2) throw new Error('Unexpected Playwright control patch site: ' + needle);
  return source.replace(needle, () => replacement);
}

// Store bounded renderable rows. Holding Request/ConsoleMessage handles would
// keep the page, redirect chain, post bodies and remote object graphs alive.
const windowClass = `
class RecentRows {
  rows = [];
  bytes = 0;
  dropped = 0;
  add(value, bytes) {
    if (bytes > 2097152) {
      this.dropped++;
      return;
    }
    this.rows.push({ value, bytes });
    this.bytes += bytes;
    while (this.rows.length > 500 || this.bytes > 2097152) {
      this.bytes -= this.rows.shift().bytes;
      this.dropped++;
    }
  }
  values() { return this.rows.map(row => row.value); }
  clear() { this.rows.length = this.bytes = this.dropped = 0; }
}
`;

const patches = [
  // A console listener creates a remote JSHandle for each argument, even when
  // MCP keeps only the text. Use Playwright's regular per-connection GC bucket
  // (10k) for these handles in both bundled presets. Preserve the 100k bucket
  // for script-created handles and element handles.
  ['playwright-core/lib/server/dispatchers/jsHandleDispatcher.js', '750f3fff764f517913a90e61e04b000a7d777e4ef947fca5bc03b43b8ff70c74', source => {
    source = replace(source, 'constructor(scope, jsHandle) {', 'constructor(scope, jsHandle, gcBucket) {');
    source = replace(source, 'preview: jsHandle.toString()\n    });', 'preview: jsHandle.toString()\n    }, gcBucket);');
    // Dispatcher GC drops the protocol wrapper but leaves Chromium object IDs live.
    source = replace(source, '  async dispose(_, progress) {', `  _onDispose() {
    if (this._gcBucket === "ConsoleArgument") this._object.dispose();
  }
  async dispose(_, progress) {`);
    source = replace(source, 'static fromJSHandle(scope, handle) {', 'static fromJSHandle(scope, handle, gcBucket) {');
    return replace(source, 'new JSHandleDispatcher(scope, handle);', 'new JSHandleDispatcher(scope, handle, gcBucket);');
  }],
  ['playwright-core/lib/server/dispatchers/browserContextDispatcher.js', 'd33c5e818af4fb493628bf1cdeb040026a1d7cfb6e3b4777ee97fd644bc9a8c8', source =>
    replace(source, 'JSHandleDispatcher.fromJSHandle(jsScope, a);',
      'JSHandleDispatcher.fromJSHandle(jsScope, a, "ConsoleArgument");')],
  ['playwright-core/lib/server/utils/processLauncher.js', '844be6d74a90082c394c58186ff2ad37f3505d8d144f067db8996e4a4b3170a2', source => {
    // Only the Rust-owned Worker sets managedGroup. Its parent owns the tree.
    source += '\nglobalThis[Symbol.for("myagents.browser.managed-launcher")] = 1;\n';
    source = replace(source, 'detached: process.platform !== "win32",',
      `detached: process.platform !== "win32" && !${hook}?.managedGroup,`);
    return replace(source, 'process.kill(-spawnedProcess.pid, "SIGKILL");',
      'process.kill(spawnOptions.detached ? -spawnedProcess.pid : spawnedProcess.pid, "SIGKILL");');
  }],
  ['playwright-core/lib/remote/playwrightServer.js', '72ce7f7088d1b888428ef1492fdc546e8819ba5f3adf33538ccb8e4aca1d3c17', source =>
    replace(source, 'onConnection: (request, url, ws, id) => {', `onConnection: (request, url, ws, id) => {
        ${hook}?.opened?.(id, request.headers["x-myagents-connection"]);`)],
  ['playwright-core/lib/remote/playwrightConnection.js', 'a5f44b644efc49cfc9c8d308dd6be0fa039cd3c2f4cc9bb326e95482802a0987', source => {
    source = replace(source, 'browser.on(import_browser.Browser.Events.Disconnected, () => {\n          this.close({ code: 1001, reason: "Browser closed" });\n        });',
      `const disconnect = () => this.close({ code: 1001, reason: "Browser closed" });
        browser.on(import_browser.Browser.Events.Disconnected, disconnect);
        this._cleanups.push(async () => browser.off(import_browser.Browser.Events.Disconnected, disconnect));`);
    source = replace(source, 'async _onDisconnect(error) {', 'async _onDisconnect(error) {\n    if (this._disconnected) return;');
    return replace(source, 'for (const cleanup of this._cleanups)\n      await cleanup().catch(() => {\n      });',
      `let closed = true;
    for (const cleanup of this._cleanups)
      await cleanup().catch(() => { closed = false; });
    ${hook}?.released?.(this._id, closed);`);
  }],
  ['playwright/lib/mcp/browser/context.js', 'c57771ad52c7e372acb0af37791fa7c445818a0b81a714457e2418893c369933', source =>
    replace(source, 'await tab.page.bringToFront();', `if (!${hook}) await tab.page.bringToFront();`)],
  ['playwright/lib/mcp/browser/config.js', 'c55136305c5a99a7afbb74b045cd0c3f812a1920dd1ba1876d0f84af96941bfb', source =>
    replace(source, 'await checkFile(config, clientInfo, resolvedFile, options);',
      `if (${hook}?.output) return await ${hook}.output(resolvedFile);
  await checkFile(config, clientInfo, resolvedFile, options);`)],
  ['playwright/lib/mcp/browser/response.js', '60c98e6dc94c06f76d5ecb26512e45e8998a6e7c8f2773d988d4faa9dc22c9ee', source => {
    // The original image has already been saved. Avoid expanding a very tall
    // PNG into hundreds of MB of RGBA just to produce the inline preview.
    source = replace(source, 'const scaledData = (0, import_screenshot.scaleImageToFitMessage)(imageResult.data, imageResult.imageType);',
      `const data = imageResult.data;
        const pixels = imageResult.imageType === "png" && data.length >= 24 ? data.readUInt32BE(16) * data.readUInt32BE(20) : 0;
        if (data.length > 8388608 || pixels > 16777216) {
          content.push({ type: "text", text: "Image preview omitted. Use the linked screenshot file." });
          continue;
        }
        const scaledData = (0, import_screenshot.scaleImageToFitMessage)(data, imageResult.imageType);
        if (scaledData.length > 614400) {
          content.push({ type: "text", text: "Image preview omitted. Use the linked screenshot file." });
          continue;
        }`);
    source = replace(source, 'const tabSnapshot = this._context.currentTab() ?',
      `const selected = this._context.currentTab();
    const selectedUrl = selected?.page.url();
    const tabSnapshot = selected ?`);
    source = replace(source, 'addSection("Page", renderTabMarkdown(tabHeaders[0]));',
      `const current = tabHeaders.find(tab => tab.current);
      if (current) addSection("Page", renderTabMarkdown(current));`);
    return replace(source, 'if (this._includeSnapshot !== "none" || tabHeaders.some',
      `if (selected !== this._context.currentTab() || selectedUrl !== selected?.page.url()) {
      addSection("Error", ["STALE_REFERENCE: Page changed during capture. Read a fresh snapshot."]);
      return sections;
    }
    if (this._includeSnapshot !== "none" || tabHeaders.some`);
  }],
  ['playwright/lib/mcp/browser/tab.js', 'fba18775b5bad4a1eee59e9ea715341dfe7f36db29fd464eb0fced242d7846f4', source => {
    source = replace(source, 'class Tab extends', windowClass + 'class Tab extends');
    source = replace(source, 'this._requests = [];', `this._requests = new RecentRows();
    this._consoleRows = new RecentRows();
    this._logBytes = 0;
    this._logEntries = 0;
    this._requestRows = new WeakMap();`);
    source = replace(source, 'this._initializedPromise = this._initialize();',
      `this._initializedPromise = this._initialize();
    ${hook}?.tab?.(this);`);
    source = replace(source, 'this.emit(TabEvents.modalState, modalState);',
      `this.emit(TabEvents.modalState, modalState);
    ${hook}?.modal?.(this, modalState);`);
    source = replace(source, 'ariaSnapshot: snapshot.full,',
      `ariaSnapshot: ${hook}?.snapshot?.(this.page, snapshot.full) ?? snapshot.full,`);
    source = replace(source, 'ariaSnapshotDiff: this._needsFullSnapshot ? void 0 : snapshot.incremental,',
      `ariaSnapshotDiff: this._needsFullSnapshot || !snapshot.incremental ? void 0
          : (${hook}?.snapshot?.(this.page, snapshot.incremental) ?? snapshot.incremental),`);
    // The managed host can respond to a modal directly, while the original
    // callback remains awaited. The independent CLI keeps its native race.
    source = replace(source, 'await this._raceAgainstModalStates(() => (0, import_utils2.waitForCompletion)(this, callback));',
      `if (${hook}) return await (0, import_utils2.waitForCompletion)(this, callback);
    await this._raceAgainstModalStates(() => (0, import_utils2.waitForCompletion)(this, callback));`);
    source = replace(source, 'this._downloads.push(entry);', 'this._downloads.push(entry);\n    if (this._downloads.length > 500) this._downloads.shift();');
    source = replace(source, 'void this._downloadStarted(download);',
      `void this._downloadStarted(download).catch(() => {
        this._handleConsoleMessage({ type: "error", timestamp: Date.now(), toString: () => "Download could not be saved." });
      });`);
    source = source.replaceAll('this._requests.length = 0;', 'this._requests.clear();');
    source = replace(source, 'this._downloads.length = 0;', `this._downloads.length = 0;
    this._consoleRows.clear();
    this._requestRows = new WeakMap();
    this._logBytes = this._logEntries = 0;`);
    source = source.replaceAll('this._recentEventEntries = [];', 'this._recentEventEntries = new RecentRows();');
    source = replace(source, 'this._recentEventEntries.length = 0;', 'this._recentEventEntries.clear();');
    source = replace(source, 'tabSnapshot.events = this._recentEventEntries;', `tabSnapshot.events = this._recentEventEntries.values();
      if (this._recentEventEntries.dropped) {
        const notice = this._recentEventEntries.dropped + " earlier page events omitted";
        tabSnapshot.events.unshift({ type: "console", message: { type: "warning", toString: () => notice } });
      }`);
    source = replace(source, 'this._recentEventEntries.push(entry);',
      `if (entry.type !== "request") this._recentEventEntries.add(entry, entry.type === "console" ? Buffer.byteLength(entry.message.toString()) : 256);`);
    source = source.replaceAll('this._requests.push(request);', 'this._rememberRequest(request);');
    source = replace(source, '  _handleResponse(response) {', `  _rememberRequest(request) {
    let row = this._requestRows.get(request);
    if (!row) {
      row = { method: request.method(), url: request.url(), resourceType: request.resourceType() };
      this._requestRows.set(request, row);
      this._requests.add(row, Buffer.byteLength(row.url) + 1024);
    }
    const response = request.existingResponse();
    if (response) {
      row.status = response.status();
      row.statusText = response.statusText().slice(0, 120);
    }
    row.failure = request.failure()?.errorText.slice(0, 120);
  }
  _handleResponse(response) {
    this._rememberRequest(response.request());`);
    source = replace(source, 'return this._requests;', `return this._requests.values().map(row => ({
      method: () => row.method, url: () => row.url, resourceType: () => row.resourceType,
      existingResponse: () => row.status === undefined ? null : { status: () => row.status, statusText: () => row.statusText },
      failure: () => row.failure ? { errorText: row.failure } : null
    }));`);
    source = replace(source, 'const wallTime = message.timestamp;', `const rendered = message.toString();
    message = { type: message.type, timestamp: message.timestamp, toString: () => rendered };
    this._consoleRows.add(message, Buffer.byteLength(rendered));
    const wallTime = message.timestamp;`);
    // The log writer itself queues closures. Bound the per-page file as well
    // as the in-memory window so an error storm cannot queue unlimited writes.
    source = replace(source, 'this._consoleLog.appendLine(wallTime, () => message.toString());',
      `this._logConsole(wallTime, rendered);
  }
  _logConsole(wallTime, rendered) {
    if (this._logEntries > 500) return;
    this._logBytes += Buffer.byteLength(rendered) + 32;
    if (++this._logEntries > 500 || this._logBytes > 2097152) {
      this._logEntries = 501;
      this._consoleLog.appendLine(wallTime, () => "Log limit reached. Use browser_console_messages for recent events.");
      return;
    }
    this._consoleLog.appendLine(wallTime, () => rendered);`);
    const start = source.indexOf('  async consoleMessageCount()');
    const end = source.indexOf('  async clearConsoleMessages()');
    source = source.slice(0, start) + `  async consoleMessageCount() {
    await this._initializedPromise;
    const rows = this._consoleRows.values();
    return { total: rows.length, errors: rows.filter(row => row.type === "error").length,
      warnings: rows.filter(row => row.type === "warning").length };
  }
  async consoleMessages(level) {
    await this._initializedPromise;
    return this._consoleRows.values().filter(row => shouldIncludeMessage(level, row.type));
  }
` + source.slice(end);
    return replace(source, 'await Promise.all([\n      this.page.clearConsoleMessages(),',
      'this._consoleRows.clear();\n    await Promise.all([\n      this.page.clearConsoleMessages(),');
  }],
  ['playwright/lib/mcp/browser/tools/network.js', '0da4629561bf521b245c23b100ea35c9d729176d9fdc204124b6cd67af59e898', source =>
    replace(source, 'const text = [];', 'const text = tab._requests.dropped ? [tab._requests.dropped + " earlier requests omitted"] : [];')],
  ['playwright/lib/mcp/browser/tools/utils.js', '34442e8793ececb256e19209fa29452795f7c893c503b0e2b3fe4c86e3fa80a4', source => {
    // The action waiter keeps a second array of live Request objects until
    // the callback settles. Navigation is significant even after eviction.
    source = replace(source, 'const requestListener = (request) => requests.push(request);',
      `let requestedNavigation = false;
  const requestListener = (request) => {
    requestedNavigation ||= request.isNavigationRequest();
    if (requests.length === 500) requests.shift();
    requests.push(request);
  };`);
    source = replace(source, 'const requestedNavigation = requests.some((request) => request.isNavigationRequest());', '');
    source = replace(source, 'const timeout = new Promise((resolve) => setTimeout(resolve, 5e3));',
      'let timer;\n  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, 5e3); });');
    return replace(source, 'await Promise.race([Promise.all(promises), timeout]);',
      'await Promise.race([Promise.all(promises), timeout]).finally(() => clearTimeout(timer));');
  }],
  ['playwright/lib/mcp/browser/tools/console.js', 'b78af24e000b1fcfd4f1e82408f9bc2b943c8cdcf87856dd99593d1073025ad7', source =>
    replace(source, 'const messages = await tab.consoleMessages(params.level);',
      'if (tab._consoleRows.dropped) header.push(tab._consoleRows.dropped + " earlier console messages omitted");\n    const messages = await tab.consoleMessages(params.level);')],
];

export function patchPlaywrightControl(root, sourceRoot, checkOnly = false) {
  for (const [file, digest, transform] of patches) {
    const original = readFileSync(join(sourceRoot, file), 'utf8');
    if (createHash('sha256').update(original).digest('hex') !== digest)
      throw new Error('Playwright control source changed. Review patch for ' + file);
    const patched = transform(original);
    const target = join(root, file);
    if (!checkOnly) writeFileSync(target, patched);
    if (readFileSync(target, 'utf8') !== patched)
      throw new Error('Playwright control staging mismatch: ' + file);
  }
}
