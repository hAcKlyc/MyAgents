import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { MessagePort } from 'node:worker_threads';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createConnection } from '@playwright/mcp';
import { chromium, type Page, type Dialog, type FileChooser } from 'playwright';

import { browserTools, validateBrowserCatalog } from './catalog';
import { BrowserContextRegistry } from './context-registry';
import { workerIdentityClient } from './identity-client';
import { compileBrowserRuntimeSettings } from './runtime-settings';
import { boundResult, validateWorkerFiles, workerArtifactFile } from './worker-files';
import {
  failure,
  type ThreadCommand,
  type ThreadConfig,
  type ThreadReply,
  type ToolOperation,
  type WorkerResult,
} from './worker-protocol';

type Modal = { type: 'dialog'; dialog: Dialog } | { type: 'fileChooser'; fileChooser: FileChooser };
interface Tab {
  page: Page;
  context: { currentTab(): Tab | undefined; tabs(): Tab[]; selectTab(index: number): Promise<Tab> };
  clearModalState(modal: Modal): void;
}

function mapReferences(value: unknown, epoch: string): void {
  if (!value || typeof value !== 'object') return;
  for (const [key, field] of Object.entries(value)) {
    if (['ref', 'startRef', 'endRef'].includes(key)) {
      if (typeof field !== 'string' || !field.startsWith(epoch + '_')) throw new Error('STALE_REFERENCE');
      (value as Record<string, unknown>)[key] = field.slice(epoch.length + 1);
    } else {
      mapReferences(field, epoch);
    }
  }
}

const freshEpoch = () => randomBytes(8).toString('hex');
const text = (message: string): CallToolResult => ({ content: [{ type: 'text', text: message }] });

/** One execution environment per allocation. No Page object crosses a thread boundary. */
export async function runExecutionThread(port: MessagePort, config: ThreadConfig) {
  const { productSessionId, headless } = config;
  const workspacePath = await realpath(config.workspacePath);
  const live = new Int32Array(config.live);
  const settings = compileBrowserRuntimeSettings(productSessionId, workspacePath, headless);
  const client = new Client({ name: 'myagents-browser', version: '1' }, { capabilities: { roots: {} } });
  let saveState: WorkerResult['saveState'];
  let context: Tab['context'] | undefined;
  let lastPage: Page | undefined;
  let epoch = freshEpoch();
  let manual = false;
  let hadPage = false;
  let crashed = false;
  let crashCount = 0;
  let needSnapshot = false;
  let recovering: Promise<void> | undefined;
  const prompted = new Set<Modal['type']>();
  type Prompt = {
    tab: Tab;
    state: Modal;
    ref: string;
    requireRef: boolean;
    original?: Promise<WorkerResult>;
  };
  let prompts: Prompt[] = [];
  let running: Promise<WorkerResult> | undefined;
  let waiting: number | undefined;
  const send = (id: number, response: WorkerResult, suspended = false) => {
    port.postMessage({ id, response, suspended } satisfies ThreadReply);
  };
  const currentPage = () => {
    const page = context?.currentTab()?.page;
    if (lastPage !== page) {
      lastPage = page;
      epoch = freshEpoch();
    }
    return page;
  };
  const pageState = (): WorkerResult['pageState'] =>
    crashed ? 'lost' : !currentPage() ? 'closed' : manual ? 'manual' : prompts.length ? 'modal' : 'open';
  const status = (): WorkerResult => ({ ok: true, pageState: pageState(), pageEpoch: epoch, saveState });
  const changed = () => send(0, status());
  const registry = new BrowserContextRegistry({
    ...workerIdentityClient(config),
    connectBrowser: () =>
      chromium.connect(config.endpoint, {
        headers: { 'x-myagents-connection': config.connection },
        timeout: 8_000,
      }),
    onCheckpoint(state) {
      if (!config.diagnostic) saveState = state;
      changed();
    },
    onContextClosed() {
      if (!Atomics.load(live, 0)) {
        crashed = true;
        changed();
      }
    },
  });

  function modalPrompt(pending: Prompt) {
    const message =
      pending.state.type === 'dialog'
        ? `Use browser_handle_dialog for this ${pending.state.dialog.type()} dialog: ${pending.state.dialog.message().slice(0, 2048)}`
        : 'Use browser_file_upload for the pending file chooser.';
    const source = pending.tab === context?.currentTab() ? '' : 'This prompt belongs to a background tab. ';
    return `${source}Pass modalRef=${pending.ref} in the response. ${message}`;
  }

  function notifyModal() {
    const modal = prompts[0];
    if (!modal || waiting === undefined) return;
    send(waiting, { ok: true, result: text(modalPrompt(modal)), pageState: 'modal', pageEpoch: epoch }, true);
    waiting = undefined;
  }

  // The pinned control package reports actual Tab objects. It awaits the real
  // tool callback, even after the modal prompt has ended the caller's HTTP wait.
  Reflect.set(globalThis, Symbol.for('myagents.browser.worker'), {
    output(path: string) {
      return workerArtifactFile(workspacePath, settings.connectionConfig.outputDir!, path);
    },
    tab(tab: Tab) {
      context = tab.context;
      hadPage = true;
      tab.page.on('framenavigated', (frame) => {
        if (currentPage() === tab.page && frame === tab.page.mainFrame()) epoch = freshEpoch();
      });
      tab.page.on('crash', () => {
        const selected = currentPage() === tab.page;
        if (selected) {
          crashCount++;
          epoch = freshEpoch();
          needSnapshot = true;
        }
        if (selected && tab.context.tabs().length <= 1) {
          crashed = true;
          changed();
          return;
        }
        // A renderer failure is local to this tab. Keep healthy siblings but
        // require an explicit fresh read before acting on the fallback tab.
        recovering = tab.page
          .close()
          .catch(() => {
            crashed = true;
          })
          .finally(changed);
      });
      tab.page.once('close', () => {
        prompts = prompts.filter((prompt) => prompt.tab !== tab);
        queueMicrotask(changed);
      });
    },
    modal(tab: Tab, state: Modal) {
      if (manual || tab.page.isClosed()) return;
      // Accept legacy arguments for the first prompt only. A delayed reply
      // cannot authorise a second prompt of the same kind.
      prompts.push({
        tab,
        state,
        ref: freshEpoch(),
        requireRef: waiting === undefined || prompted.has(state.type) || tab !== context?.currentTab(),
        original: running,
      });
      prompted.add(state.type);
      changed();
      if (prompts.length === 1) notifyModal();
    },
    snapshot(page: Page, value: string) {
      if (currentPage() !== page) throw new Error('STALE_REFERENCE');
      return value.replace(/\[ref=([\w-]+)\]/g, (_match, ref: string) => `[ref=${epoch}_${ref}]`);
    },
  });

  const server = await createConnection(settings.connectionConfig, () =>
    registry.getContext({
      productSessionId,
      workspacePath,
    }),
  );
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [{ uri: pathToFileURL(workspacePath).href, name: 'MyAgents workspace' }],
  }));
  const [front, backend] = InMemoryTransport.createLinkedPair();
  await server.connect(backend);
  await client.connect(front);
  validateBrowserCatalog((await client.listTools()).tools);

  async function execute(op: ToolOperation): Promise<WorkerResult> {
    if (!browserTools.some((tool) => tool.name === op.name)) return failure('TOOL_DISABLED');
    if (manual) return failure('WAITING_FOR_USER', 'manual');
    if (recovering) await recovering;
    if (crashed || (hadPage && !currentPage())) return failure('PAGE_LOST', pageState());
    if (needSnapshot && op.name !== 'browser_snapshot')
      return failure('BROWSER_STALE_REFERENCE', pageState());
    const before = crashCount;
    const args = op.arguments;
    try {
      await validateWorkerFiles(workspacePath, op.name, args, settings.connectionConfig.outputDir);
    } catch {
      return failure('BROWSER_FILE_ACCESS_DENIED', pageState());
    }
    currentPage();
    if (op.pageEpoch && op.pageEpoch !== epoch && op.name !== 'browser_snapshot')
      return failure('BROWSER_STALE_REFERENCE', pageState());
    try {
      mapReferences(args, epoch);
    } catch {
      return failure('BROWSER_STALE_REFERENCE', pageState());
    }
    if (Atomics.load(live, 0)) return failure('TOOL_DISABLED');
    const result = (await client.callTool({ name: op.name, arguments: args })) as CallToolResult;
    if (before !== crashCount) {
      await recovering;
      return failure(crashed ? 'PAGE_LOST' : 'BROWSER_STALE_REFERENCE', pageState(), true);
    }
    if (op.name === 'browser_snapshot' && !result.isError) needSnapshot = false;
    if (hadPage) registry.scheduleCheckpoint(productSessionId);
    return { ...status(), ...await boundResult(result, workspacePath, productSessionId, op.name) };
  }

  async function respondToModal(op: ToolOperation, pending: Prompt): Promise<WorkerResult> {
    if (pending.tab.page.isClosed() || !context?.tabs().includes(pending.tab)) {
      return failure('BROWSER_STALE_REFERENCE', pageState());
    }
    const { state, tab } = pending;
    const args = op.arguments;
    if (state.type === 'dialog') {
      if (
        op.name !== 'browser_handle_dialog' ||
        typeof args.accept !== 'boolean' ||
        (args.promptText !== undefined && typeof args.promptText !== 'string')
      )
        return failure('MODAL_PENDING', 'modal');
    } else {
      if (op.name !== 'browser_file_upload') return failure('MODAL_PENDING', 'modal');
      try {
        await validateWorkerFiles(workspacePath, op.name, args);
      } catch {
        return failure('BROWSER_FILE_ACCESS_DENIED', 'modal');
      }
    }
    if (prompts[0] !== pending || Atomics.load(live, 0))
      return failure('BROWSER_STALE_REFERENCE', pageState());
    const original = pending.original;
    prompts.shift();
    tab.clearModalState(state);
    if (state.type === 'dialog') {
      if (args.accept) await state.dialog.accept(args.promptText as string | undefined);
      else await state.dialog.dismiss();
    } else {
      await state.fileChooser.setFiles((args.paths ?? []) as string[]);
    }
    notifyModal();
    // Do not reenter the MCP backend. Report the actual original result to
    // the responder, including any late error after dialog.accept resolved.
    const response = original ? await original : { ...status(), result: text('Modal handled.') };
    return {
      ...response,
      pageState: pageState(),
      pageEpoch: epoch,
      outcomeUnknown: !response.ok || response.result?.isError || response.outcomeUnknown,
    };
  }

  async function dispatch(command: ThreadCommand): Promise<WorkerResult> {
    if ('action' in command) {
      if (command.action === 'close') {
        await registry.shutdown();
        await client.close();
        return { ok: true, pageState: 'closed', saveState, result: text('Browser closed.') };
      }
      if (command.action === 'status') return status();
      if (headless) return failure('HEADLESS_REQUIRES_REOPEN', pageState());
      const page = currentPage();
      if (!page || page.isClosed()) return failure('PAGE_LOST', 'closed');
      if (command.action === 'locate') {
        await page.bringToFront();
        return status();
      }
      if (running || prompts.length) return failure('MODAL_PENDING', 'modal');
      if (command.action === 'takeover') {
        manual = true;
        return status();
      }
      if (!manual) return failure('NOT_MANUAL', pageState());
      // Playwright mutates its live tab array on close and selects a
      // neighbour. Never hand that neighbour back using a stale index.
      const tabs = [...(context?.tabs() ?? [])];
      let selected = page;
      if (tabs.length > 1) {
        const visibility = await Promise.all(
          tabs.map((tab) =>
            tab.page
              .evaluate(() => (document.visibilityState === 'visible' ? (document.hasFocus() ? 2 : 1) : 0))
              .catch(() => 0),
          ),
        );
        const active = Math.max(...visibility);
        const index = visibility.indexOf(active);
        if (!active || visibility.lastIndexOf(active) !== index)
          return failure('PAGE_SELECTION_REQUIRED', 'manual');
        const tab = tabs[index];
        selected = tab.page;
        const liveIndex = context!.tabs().indexOf(tab);
        if (liveIndex < 0 || selected.isClosed()) return failure('PAGE_SELECTION_REQUIRED', 'manual');
        await context!.selectTab(liveIndex);
      }
      const samePage = () => currentPage() === selected && !selected.isClosed();
      if (!samePage()) return failure('PAGE_SELECTION_REQUIRED', 'manual');
      epoch = freshEpoch();
      await registry.checkpoint(productSessionId).catch(() => {
        saveState = 'failed';
      });
      if (!samePage()) return failure('PAGE_SELECTION_REQUIRED', 'manual');
      const result = (await client.callTool({ name: 'browser_snapshot', arguments: {} })) as CallToolResult;
      if (result.isError || !samePage()) return failure('PAGE_SELECTION_REQUIRED', pageState());
      const snapshot = await boundResult(result, workspacePath, productSessionId, 'browser_snapshot');
      if (!samePage()) return failure('PAGE_SELECTION_REQUIRED', 'manual');
      manual = false;
      return { ...status(), ...snapshot };
    }
    const modal = prompts[0];
    if (modal) {
      // A page timer can raise a prompt between requests. Only deliver its
      // details to a tool caller, never through the diagnostic status channel.
      const { name, arguments: args } = command.operation;
      const answering = name === 'browser_handle_dialog' || name === 'browser_file_upload';
      if (
        !answering ||
        ((modal.requireRef || modal.tab !== context?.currentTab() || args.modalRef !== undefined) &&
          args.modalRef !== modal.ref)
      ) {
        return {
          ...failure(answering ? 'BROWSER_STALE_REFERENCE' : 'MODAL_PENDING', 'modal'),
          result: { ...text('Requested action did not run. ' + modalPrompt(modal)), isError: true },
        };
      }
      waiting = command.id;
      return respondToModal(command.operation, modal);
    }
    if (
      command.operation.arguments.modalRef !== undefined ||
      command.operation.name === 'browser_handle_dialog'
    )
      return failure('BROWSER_STALE_REFERENCE', pageState());
    if (running) return failure('CAPACITY_BUSY', pageState());
    waiting = command.id;
    const task = execute(command.operation);
    running = task;
    try {
      return await task;
    } finally {
      running = undefined;
    }
  }

  port.on('message', (command: ThreadCommand) => {
    void dispatch(command)
      .catch(() => failure('BROWSER_EXECUTION_FAILED', pageState(), 'operation' in command))
      .then((response) => {
        if (waiting === command.id) waiting = undefined;
        send(command.id, response);
      });
  });
}
