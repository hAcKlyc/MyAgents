import { access, appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { setSidecarPort } from "../utils/sidecar-port";
import * as envUtils from "./env-utils";
import * as subprocess from "../utils/subprocess";
import {
  isRuntimeSteerUnavailableError,
  type UnifiedEvent,
} from "./types";
import { AntigravityRuntime } from "./antigravity";
import { PLAYWRIGHT_MCP_PACKAGE_SPEC } from "../../shared/mcpPackages";
import { fingerprintSessionMcp } from "../session-core/mcp-sync-policy";
import { computeAntigravityBinaryFingerprint, readAntigravityModelCache } from "./antigravity-model-cache";

// Keep real SDK framing, pipes and process teardown. Only substitute the external executable.
const fixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
const approvals = new Map();
let model = 'model-a';
let thought = 'high';
let mode = 'accept-edits';
const allowedThoughts = () => model === 'model-a' ? ['medium', 'high'] : ['low'];
const select = (id, currentValue, values) => ({
  id, name:id, type:'select', currentValue,
  options: values.map(value => ({value,name:value})),
});
const configOptions = () => [
  select('model', model, ['model-a','model-b']),
  select('thought_level', thought, allowedThoughts()),
  select('mode', mode, []),
];
let turn;
let settleAuthCancelledPrompt;
let rejectSteerOnCancel;
let recoverAfterFramedQuote = false;
lines.on('line', line => {
  const f = JSON.parse(line);
  const reply = result => send({id:f.id, result});
  if (f.method === 'initialize') return reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}},authMethods:[]});
  if (f.method === 'session/set_config_option') {
    const {configId, value} = f.params;
    if (configId === 'mode' && ['auto','accept-edits','default','plan'].includes(value)) mode = value;
    else if (configId === 'model' && ['model-a','model-b'].includes(value)) {
      if (model !== value) {
        model = value;
        thought = model === 'model-a' ? 'high' : 'low';
      }
    } else if (configId === 'thought_level' && allowedThoughts().includes(value)) thought = value;
    else return send({id:f.id,error:{code:-32602,message:'invalid config option'}});
    return reply({configOptions:configOptions()});
  }
  if (f.method === 'session/new') return reply({
    sessionId:'native',
    configOptions:configOptions(),
    models:{
      currentModelId:'model-a-high',
      availableModels:[
        {modelId:'model-a-high',name:'Model A (High)'},
        {modelId:'model-a-medium',name:'Model A (Medium)'},
        {modelId:'model-b-low',name:'Model B (Low)'},
        {modelId:'model-b-high',name:'Model B (High)'},
      ],
    },
  });
  if (f.method === 'session/resume') return send({id:f.id,error:{code:-32602,message:'unknown session'}});
  if (f.method === 'session/cancel' && settleAuthCancelledPrompt) {
    const settle = settleAuthCancelledPrompt;
    settleAuthCancelledPrompt = undefined;
    return settle();
  }
  if (f.method === 'session/close') return reply({});
  if (f.method === 'session/cancel') {
    rejectSteerOnCancel?.();
    rejectSteerOnCancel = undefined;
    if (turn !== undefined) {
      const cancelled = turn;
      turn = undefined;
      send({id:cancelled,result:{stopReason:'cancelled'}});
    }
    return;
  }
  if (f.method === 'session/prompt') {
    const promptText = f.params.prompt[0]?.text ?? '';
    const update = (data, sessionId = 'native') => send({method:'session/update',params:{sessionId,update:data}});
    const content = text => ({type:'content',content:{type:'text',text}});
    if (turn !== undefined && ['steer-permission-race', 'steer-stop-race', 'steer-near-permission'].includes(promptText)) {
      const reject = () => send({
        id:f.id,
        error:{
          code:-32603,
          message:(promptText === 'steer-near-permission' ? 'Unrelated error: ' : '') + "Can't add this prompt to session native: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again",
        },
      });
      if (promptText === 'steer-stop-race') { rejectSteerOnCancel = reject; return; }
      return reject();
    }
    if (turn !== undefined && promptText === 'steer-invalid') {
      return send({id:f.id,error:{code:-32602,message:'Empty prompt'}});
    }
    const textChunk = text => ({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
    const auth401Text = '\\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.\\n';
    if (promptText.includes('/compact')) {
      update(textChunk(JSON.stringify(f.params.prompt)));
      return reply({stopReason:'end_turn'});
    }
    if (turn !== undefined && ['steer-auth-predecessor', 'steer-auth-successor', 'steer-auth-late-predecessor', 'steer-auth-rejected'].includes(promptText)) {
      const predecessor = turn;
      turn = f.id;
      const predecessorResult = {stopReason:'end_turn',usage:{inputTokens:3,outputTokens:1,totalTokens:4}};
      const successorResult = {stopReason:'end_turn',usage:{inputTokens:4,outputTokens:2,totalTokens:6}};
      if (promptText === 'steer-auth-late-predecessor') {
        update(textChunk('The user follow-up finished first.'));
        reply(successorResult);
        setTimeout(() => {
          turn = undefined;
          update(textChunk(auth401Text));
          send({id:predecessor,result:predecessorResult});
        }, 30);
        return;
      }
      if (promptText === 'steer-auth-predecessor' || promptText === 'steer-auth-rejected') update(textChunk(auth401Text));
      send({id:predecessor,result:predecessorResult});
      setTimeout(() => {
        const successor = turn;
        turn = undefined;
        if (promptText === 'steer-auth-rejected') {
          recoverAfterFramedQuote = true;
          return send({id:successor,error:{code:-32602,message:'The successor was rejected before execution.'}});
        }
        if (promptText === 'steer-auth-successor') {
          recoverAfterFramedQuote = true;
          update(textChunk(auth401Text));
        } else {
          update(textChunk('The user follow-up took over.'));
        }
        send({id:successor,result:successorResult});
      }, 30);
      return;
    }
    if (turn !== undefined && promptText === 'steer-one') {
      const prev = turn;
      turn = f.id;
      send({
        id:prev,
        result:{
          stopReason:'end_turn',
          usage:{inputTokens:100,outputTokens:20,thoughtTokens:5,cachedReadTokens:10,totalTokens:135},
        },
      });
      setTimeout(() => {
        update({sessionUpdate:'tool_call_update',toolCallId:'steer-cmd',status:'completed',content:[content('done')],rawOutput:{exit_code:0,duration_ms:15}});
      }, 15);
      return;
    }
    if (turn !== undefined && promptText === 'steer-two') {
      const prev = turn;
      turn = f.id;
      send({id:prev,result:{stopReason:'end_turn'}});
      setTimeout(() => {
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Final steered answer.'}});
        const finished = turn;
        turn = undefined;
        send({
          id:finished,
          result:{
            stopReason:'end_turn',
            usage:{inputTokens:40,outputTokens:10,thoughtTokens:2,cachedReadTokens:20,totalTokens:72},
          },
        });
      }, 15);
      return;
    }
    if (turn !== undefined && promptText === 'steer-cancel-target') {
      const prev = turn;
      turn = f.id;
      send({id:prev,result:{stopReason:'end_turn'}});
      return;
    }
    if (turn !== undefined && promptText === 'steer-next-first') {
      const prev = turn;
      turn = undefined;
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Early successor reply.'}});
      reply({stopReason:'max_tokens'});
      setTimeout(() => send({id:prev,result:{stopReason:'end_turn'}}), 25);
      return;
    }
    if (turn !== undefined && promptText === 'steer-old-before-rejection') {
      const prev = turn;
      turn = undefined;
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Tail from predecessor.'}});
      send({id:prev,result:{stopReason:'end_turn'}});
      setTimeout(() => {
        update({sessionUpdate:'usage_update',used:42,size:100});
        send({
          id:f.id,
          error:{
            code:-32603,
            message:"Can't add this prompt to session native: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again",
          },
        });
      }, 25);
      return;
    }
    if (turn !== undefined && promptText === 'steer-early-permission') {
      const prev = turn;
      turn = f.id;
      send({
        id:401,
        method:'session/request_permission',
        params:{
          sessionId:'native',
          toolCall:{toolCallId:'perm-401',title:'Approve steered action'},
          options:[
            {kind:'allow_once',optionId:'allow-401',name:'Yes'},
            {kind:'reject_once',optionId:'deny-401',name:'No'},
          ],
        },
      });
      setTimeout(() => send({id:prev,result:{stopReason:'end_turn'}}), 20);
      return;
    }
    turn = f.id;
    if (promptText === 'exit') return process.exit(2);
    if (promptText === 'auth-401-recover' || promptText === 'auth-401-exhaust' || promptText === 'auth-401-cap' || promptText === 'auth-401-cancel') {
      globalThis.__authMode = promptText;
      globalThis.__authCalls = 0;
    }
    if (globalThis.__authMode) {
      globalThis.__authCalls += 1;
      const call = globalThis.__authCalls;
      if (globalThis.__authMode === 'auth-401-recover') {
        if (call === 1) {
          update(textChunk('Started in the original session. '));
          update({sessionUpdate:'tool_call',toolCallId:'pre-401',title:'Check status',kind:'execute',status:'pending',rawInput:{CommandLine:'echo ok'}});
          update({sessionUpdate:'tool_call_update',toolCallId:'pre-401',status:'completed',content:[{type:'content',content:{type:'text',text:'ok'}}],rawOutput:{exit_code:0}});
          update(textChunk(auth401Text));
          return reply({stopReason:'end_turn',usage:{inputTokens:100,outputTokens:20,thoughtTokens:5,cachedReadTokens:30,totalTokens:155}});
        }
        if (f.params.sessionId !== 'native' || f.params.prompt.length !== 1 || !promptText.startsWith('Continue from where you stopped.')) {
          return reply({stopReason:'refusal'});
        }
        if (call === 2) {
          update(textChunk(auth401Text));
          return reply({stopReason:'end_turn',usage:{inputTokens:10,outputTokens:0,thoughtTokens:0,cachedReadTokens:5,totalTokens:15}});
        }
        globalThis.__authMode = null;
        update(textChunk('Recovered in the same session.'));
        return reply({stopReason:'end_turn',usage:{inputTokens:40,outputTokens:12,thoughtTokens:3,cachedReadTokens:20,totalTokens:75}});
      }
      if (globalThis.__authMode === 'auth-401-exhaust') {
        update(textChunk(auth401Text));
        return reply({stopReason:'end_turn',usage:{inputTokens:50,outputTokens:5,thoughtTokens:0,cachedReadTokens:10,totalTokens:65}});
      }
      if (globalThis.__authMode === 'auth-401-cap') {
        // Every attempt makes real progress (a tool call) before hitting 401 again,
        // exercising consecutive-retry reset + hard per-turn cap (4 total retries = 5 total prompts).
        update({sessionUpdate:'tool_call',toolCallId:'step-' + call,title:'Step ' + call,kind:'execute',status:'pending',rawInput:{CommandLine:'echo ' + call}});
        update({sessionUpdate:'tool_call_update',toolCallId:'step-' + call,status:'completed',content:[{type:'content',content:{type:'text',text:String(call)}}],rawOutput:{exit_code:0}});
        update(textChunk(auth401Text));
        return reply({stopReason:'end_turn',usage:{inputTokens:10,outputTokens:1,thoughtTokens:0,cachedReadTokens:0,totalTokens:11}});
      }
      if (globalThis.__authMode === 'auth-401-cancel') {
        if (call === 1) {
          update(textChunk(auth401Text));
          return reply({stopReason:'end_turn',usage:{inputTokens:25,outputTokens:2,thoughtTokens:0,cachedReadTokens:0,totalTokens:27}});
        }
        // Should never be reached if interrupted during backoff.
        update(textChunk('SHOULD_NOT_RUN'));
        return reply({stopReason:'end_turn'});
      }
    }
    if (promptText === 'auth-401-cancel-before-warning' || promptText === 'auth-401-cancel-after-warning') {
      const warningBeforeCancel = promptText === 'auth-401-cancel-after-warning';
      if (warningBeforeCancel) update(textChunk(auth401Text));
      update({sessionUpdate:'usage_update',used:44,size:100});
      settleAuthCancelledPrompt = () => {
        if (!warningBeforeCancel) update(textChunk(auth401Text));
        return reply({stopReason:'end_turn',usage:{inputTokens:25,outputTokens:2,totalTokens:27}});
      };
      return;
    }
    if (promptText === 'auth-401-warning-after-framed-quote') {
      recoverAfterFramedQuote = true;
      update(textChunk(auth401Text));
      update(textChunk(auth401Text));
      return reply({stopReason:'end_turn'});
    }
    if (promptText.startsWith('auth-401-framed-quote-')) {
      update(textChunk(auth401Text));
      return reply({stopReason:promptText.slice('auth-401-framed-quote-'.length)});
    }
    if (promptText === 'auth-401-quoted-final-chunk') {
      update(textChunk('Here is the exact error: '));
      update(textChunk(auth401Text.trim()));
      return reply({stopReason:'end_turn'});
    }
    if (promptText === 'auth-401-quoted') {
      update(textChunk(auth401Text));
      update(textChunk('That error occurs when OAuth2 expires.'));
      return reply({stopReason:'end_turn'});
    }
    if (promptText === 'auth-401-quoted-single-chunk') {
      update(textChunk(auth401Text.trim() + ' That error occurs when OAuth2 expires.'));
      return reply({stopReason:'end_turn'});
    }
    if (promptText === 'auth-401-disconnect-during-backoff') {
      update(textChunk(auth401Text));
      reply({stopReason:'end_turn',usage:{inputTokens:33,outputTokens:7,thoughtTokens:0,cachedReadTokens:5,totalTokens:45}});
      setTimeout(() => { process.stdout.end(); }, 25);
      return;
    }
    if (promptText === 'auth-401-exit-during-backoff') {
      update(textChunk(auth401Text));
      reply({stopReason:'end_turn',usage:{inputTokens:44,outputTokens:6,thoughtTokens:2,cachedReadTokens:12,totalTokens:64}});
      setTimeout(() => { process.exit(3); }, 25);
      return;
    }
    if (promptText.startsWith('Continue from where you stopped.')) {
      update(textChunk(recoverAfterFramedQuote ? 'Continued after warning.' : 'UNEXPECTED_RETRY'));
      recoverAfterFramedQuote = false;
      return reply({stopReason:'end_turn'});
    }
    if (promptText === 'usage') {
      turn = undefined;
      return reply({
        stopReason:'end_turn',
        usage:{inputTokens:100,outputTokens:20,thoughtTokens:5,cachedReadTokens:30,totalTokens:155},
      });
    }
    if (promptText === 'steer-root') {
      update({sessionUpdate:'tool_call',toolCallId:'steer-cmd',title:'sleep 4',kind:'execute',status:'in_progress',rawInput:{CommandLine:'sleep 4'}});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Working before steer.'}});
      return;
    }
    if (promptText === 'steer-root-finishable') {
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Still running.'}});
      setTimeout(() => {
        if (turn === f.id) {
          turn = undefined;
          reply({stopReason:'end_turn'});
        }
      }, 80);
      return;
    }
    if (promptText === 'delegate') {
      const text = text => ({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
      const usage = {sessionUpdate:'usage_update',used:40,size:100};
      update(text('Waiting for delegated work.'));
      turn = undefined;
      reply({stopReason:'end_turn'});
      setTimeout(() => {
        update(usage);
        update(text('Unrelated'), 'foreign');
        update(text('Subagent one reported.'));
        update(usage);
        update(text('Subagents two and three reported. '));
        update(text('Here is the summary.'));
        update(usage);
      }, 25);
      return;
    }
    if (promptText === 'tool projection') {
      update({sessionUpdate:'tool_call',toolCallId:'cmd',title:'printf synthetic-private-value',kind:'execute',status:'pending',rawInput:{CommandLine:'printf synthetic-private-value',toolSummary:'Print a marker'}});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',status:'in_progress',content:[content('first')]});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'still'}});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',content:[content('first and second')]});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',content:[content('revised')]});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:' writing'}});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',status:'failed',content:[content('final output')],rawOutput:{exit_code:6,duration_ms:25}});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',status:'failed',content:[content('do not duplicate')]});
      turn = undefined;
      return reply({stopReason:'end_turn'});
    }
    if (promptText === 'exact permission choices') {
      for (const id of [301,302]) send({id,method:'session/request_permission',params:{
        sessionId:'native',
        toolCall:{toolCallId:String(id),title:'Run synthetic command',kind:'execute',rawInput:{CommandLine:'printf '+ 'x'.repeat(1500)}},
        options:[
          {kind:'allow_always',optionId:'workspace-'+id,name:'Always allow in this workspace'},
          {kind:'allow_always',optionId:'exact-'+id,name:'Always allow this command'},
          {kind:'reject_always',optionId:'reject-'+id,name:'Always deny this command'},
        ],
      }});
      return;
    }
    for (const id of [101,102]) send({id,method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:String(id),title:'file '+id},options:[{kind:'allow_once',optionId:'a'+id,name:'Yes'},{kind:'reject_once',optionId:'d'+id,name:'No'}]}});
  } else if ([301,302].includes(f.id)) {
    approvals.set(f.id,f.result.outcome);
    if (approvals.size === 2 && turn !== undefined) {
      const done = turn;
      turn = undefined;
      send({id:done,result:{
        stopReason: approvals.get(301).optionId === 'exact-301' && approvals.get(302).optionId === 'reject-302'
          ? 'end_turn' : 'refusal',
      }});
    }
  } else if ([101,102].includes(f.id)) {
    approvals.set(f.id,f.result.outcome);
    if(approvals.size === 2 && turn !== undefined) {
      const done = turn;
      turn = undefined;
      const ok = approvals.get(101).optionId === 'a101' && approvals.get(102).optionId === 'd102';
      const cancelled = [...approvals.values()].every(v => v.outcome === 'cancelled');
      send({id:done,result:{stopReason: ok ? 'end_turn' : cancelled ? 'cancelled' : 'refusal'}});
    }
  }
});
`;
const originalSpawn = subprocess.spawn;
const runtime = new AntigravityRuntime();
let directory: string;
let processHandle: Awaited<ReturnType<typeof runtime.startSession>> | undefined;
async function setup() {
  directory = await mkdtemp(join(tmpdir(), "MyAgents 测试 "));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", directory);
  const spawn = vi
    .spyOn(subprocess, "spawn")
    .mockImplementation((argv, options) => {
      const command = argv[1];
      const script = command === "mcp" ? "console.log('No MCP servers configured.')"
        : command === "plugin" ? "console.log('[]')" : fixture;
      return originalSpawn([process.execPath, "-e", script], options);
    });
  const options = {
    workspacePath: directory,
    sessionId: "product",
    scenario: { type: "desktop" as const },
  };
  const events: UnifiedEvent[] = [];
  return {
    options,
    events,
    receive: (e: UnifiedEvent) => {
      events.push(e);
    },
    spawn,
  };
}
afterEach(async () => {
  if (processHandle) await runtime.stopSession(processHandle);
  processHandle = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it.each([['session/new', true], ['session/resume', true], ['session/new', false]] as const)(
  'gates the full workspace list for %s on the advertised ACP capability (%s)', async (method, advertised) => {
    const { options, receive, spawn } = await setup();
    const related = [join(directory, 'shared'), join(directory, 'docs')];
    const source = fixture.replace("sessionCapabilities:{resume:{}}", `sessionCapabilities:{resume:{}${advertised ? ',additionalDirectories:{}' : ''}}`)
      .replace("  if (f.method === 'session/new')", `  if (f.method === '${method}') {
        if (JSON.stringify(f.params.additionalDirectories ?? null) !== ${JSON.stringify(JSON.stringify(advertised ? related : null))}) {
          return send({id:f.id,error:{code:-32602,message:'wrong additional directories'}});
        }
        return reply({sessionId:'native',configOptions:configOptions()});
      }
      if (f.method === 'session/new')`);
    spawn.mockImplementation((_argv, config) => originalSpawn([process.execPath, '-e', source], config));
    processHandle = await runtime.startSession({ ...options, relatedWorkspacePaths: related,
      ...(method === 'session/resume' ? { resumeSessionId: 'native' } : {}),
    }, receive);
    expect(processHandle).toBeDefined();
  },
);

it('accepts a slow session/new response within the normal startup deadline (#741)', async () => {
  const { options, receive, spawn } = await setup();
  const script = fixture.replace("  if (f.method === 'session/new')", `  if (f.method === 'session/new')
    return setTimeout(() => reply({sessionId:'native',configOptions:configOptions()}), 250);
  if (f.method === 'session/new')`);
  spawn.mockImplementationOnce((_argv, childOptions) => originalSpawn([process.execPath, '-e', script], childOptions));
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  processHandle = await runtime.startSession(options, receive);
  expect(timeout).toHaveBeenCalledWith(60_000);
  expect(spawn.mock.calls.filter(([argv]) => argv[1] === 'acp')).toHaveLength(1);
});

it('does not treat a peer -32800 as a local startup timeout (#741)', async () => {
  const { options, receive, spawn } = await setup();
  const script = fixture.replace("  if (f.method === 'session/new')", `  if (f.method === 'session/new')
    return send({id:f.id, error:{code:-32800, message:'cancelled', data:{name:'TimeoutError'}}});
  if (f.method === 'session/new')`);
  spawn.mockImplementationOnce((_argv, childOptions) => originalSpawn([process.execPath, '-e', script], childOptions));
  const result = runtime.startSession(options, receive);
  await expect(result).rejects.toThrow('ACP -32800');
  await expect(result).rejects.not.toHaveProperty('startupFailure');
});

it('distinguishes worker exit while opening from local cancellation (#741)', async () => {
  const { options, receive, spawn } = await setup();
  const script = fixture.replace("  if (f.method === 'session/new')", `  if (f.method === 'session/new') process.exit(7);
  if (f.method === 'session/new')`);
  spawn.mockImplementationOnce((_argv, childOptions) => originalSpawn([process.execPath, '-e', script], childOptions));
  await expect(runtime.startSession(options, receive)).rejects.toMatchObject({
    startupFailure: { phase: 'session/new', reason: 'exited' },
  });
});

it.each(['initialize', 'session/new', 'session/resume'])('classifies a local %s deadline only after the worker exits (#741)', async method => {
  const { options, receive, spawn } = await setup();
  const script = fixture.replace("  if (f.method === 'initialize')", `  if (f.method === '${method}') return;
  if (f.method === 'initialize')`);
  spawn.mockImplementationOnce((_argv, childOptions) => originalSpawn([process.execPath, '-e', script], childOptions));
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadline = method === 'initialize' ? 30_000 : 60_000;
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms === deadline ? 350 : ms));
  await expect(runtime.startSession({
    ...options, startupSignal: new AbortController().signal,
    ...(method === 'session/resume' ? { resumeSessionId: 'native' } : {}),
  }, receive)).rejects.toMatchObject({
    startupFailure: { phase: method, reason: 'timeout', timeoutMs: deadline, elapsedMs: expect.any(Number) },
  });
  await expect(spawn.mock.results[0].value.exited).resolves.toEqual(expect.any(Number));
});

it.each(['initialize', 'session/new', 'session/resume'])('cancels a stalled %s before a prompt or native admission', async method => {
  const { options, receive, spawn } = await setup();
  const marker = join(directory, 'opening');
  const script = fixture.replace("  if (f.method === 'initialize')", `  if (f.method === '${method}') {
    require('node:fs').writeFileSync('opening', '');
    return setTimeout(() => reply(f.method === 'initialize'
      ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
      : { sessionId: 'native', configOptions: configOptions() }), 2500);
  }
  if (f.method === 'initialize')`);
  spawn.mockImplementationOnce((_argv, childOptions) => originalSpawn([process.execPath, '-e', script], childOptions));
  const cancel = new AbortController();
  const start = runtime.startSession({
    ...options, startupSignal: cancel.signal,
    ...(method === 'session/resume' ? { resumeSessionId: 'native' } : {}),
  }, receive).then(handle => { processHandle = handle; return handle; });
  await vi.waitFor(() => access(marker), { timeout: 5000 });
  cancel.abort();
  await expect(start).rejects.toMatchObject({ startupFailure: { phase: method, reason: 'cancelled' } });
  await expect(spawn.mock.results[0].value.exited).resolves.toEqual(expect.any(Number));
});

it("gives native model discovery 30 seconds", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", "console.log('model-id\\tNative Model')"], options));
  expect(await runtime.queryModels()).toEqual([{ value: "model-id", displayName: "Native Model" }]);
  expect(timeout).toHaveBeenCalledWith(30_000);
});

it("spawns the catalog target with its matching PATH without changing the Sidecar environment", async () => {
  const executable = join(tmpdir(), "fresh-cli", "agy");
  const searchPath = join(tmpdir(), "fresh-cli");
  const originalPath = process.env.PATH;
  const spawn = vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", "console.log('fresh\\tFresh')"], options));
  const models = await runtime.queryModels({ catalogTarget: { executable, searchPath, revision: "fresh" } });
  expect(models).toEqual([{ value: "fresh", displayName: "Fresh" }]);
  expect(spawn).toHaveBeenCalledWith([executable, "models"], expect.objectContaining({
    env: expect.objectContaining({ [process.platform === "win32" ? "Path" : "PATH"]: searchPath }),
  }));
  expect(process.env.PATH).toBe(originalPath);
});

it("handshakes an unbound process and applies the latest model on first binding", async () => {
  const { options, receive, events, spawn } = await setup();
  const ready = await runtime.prewarmUnbound(options);
  try {
    expect(ready.accepts({ ...options, permissionMode: 'dangerously-skip-permissions' })).toBe(false);
    expect(events).toEqual([]);
    processHandle = await ready.bind({ ...options, model: 'model-b' }, receive);
    expect(spawn.mock.calls.filter(([argv]) => argv[1] === "acp")).toHaveLength(1);
    expect(events.filter(event => event.kind === 'session_init')).toMatchObject([{ sessionId: 'native', model: 'model-b' }]);
  } finally { if (!processHandle) await ready.stop(); }
});

it("writes one ACP block and adds channel facts only to an explicit /compact follow-up", async () => {
  const { options, events, receive } = await setup();
  const commandReminder = "<system-reminder>\nchannel $&\n</system-reminder>";
  processHandle = await runtime.startSession({
    ...options, initialTurn: {message: "/compact", commandReminder, clientUserMessageId: "compact"},
  }, receive);
  await expect.poll(() => events.filter(e => e.kind === "turn_complete").length).toBe(1);
  await runtime.sendMessage(processHandle, "/compact keep $1\nnext", [], {commandReminder});
  await expect.poll(() => events.filter(e => e.kind === "turn_complete").length).toBe(2);
  const prompts = events.filter(e => e.kind === "text_delta").map(e => JSON.parse(e.text));
  expect(prompts).toEqual([
    [{ type: "text", text: "/compact" }],
    [{ type: "text", text: "/compact " + commandReminder + "\nkeep $1\nnext" }],
  ]);
  expect(events.filter(e => e.kind === "turn_complete").map(e => e.compactResult)).toEqual(["unconfirmed", undefined]);
  expect(events.filter(e => e.kind === "status_change")).toEqual([{ kind: "status_change", state: "compacting" }]);
});

it("confirms only a fresh native checkpoint on a resumed silent ACP turn", async () => {
  const { options, receive, events, spawn } = await setup();
  const nativeId = "a439e68d-ad79-4c24-b603-0ec808a9cb1a";
  const conversations = join(directory, ".gemini", "antigravity-cli", "conversations");
  await mkdir(conversations, { recursive: true });
  const file = join(conversations, nativeId + ".db");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER); INSERT INTO steps VALUES (0,14,3),(1,23,3)");
    const script = fixture
      .replace("if (f.method === 'session/new')", `if (f.method === 'session/resume') return reply({sessionId:f.params.sessionId,configOptions:configOptions()});
      if (f.method === 'session/new')`)
      .replace("if (promptText.includes('/compact')) {", `if (promptText === '/compact') {
        const db = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(file)});
        db.exec("INSERT OR IGNORE INTO steps VALUES (2,14,3),(3,101,3),(4,23,3)");
        db.close();
        return reply({stopReason:'end_turn'});
      }
      if (promptText.includes('/compact')) {`);
    spawn.mockImplementationOnce((_argv, config) => originalSpawn([process.execPath, "-e", script], config));
    processHandle = await runtime.startSession({ ...options, resumeSessionId: nativeId }, receive);
    for (const count of [1, 2]) {
      await runtime.sendMessage(processHandle, "/compact", [], { commandReminder: "<system-reminder>channel</system-reminder>" });
      await expect.poll(() => events.filter(e => e.kind === "turn_complete").length).toBe(count);
    }
    expect(events.filter(e => e.kind === "turn_complete")).toEqual([
      { kind: "turn_complete", status: "completed", compactResult: "success" },
      { kind: "turn_complete", status: "completed", compactResult: "unconfirmed" },
    ]);
    expect(events.some(e => e.kind === "text_delta")).toBe(false);
  } finally {
    db.close();
  }
});

it("keeps a bare /compact interruptible but excludes realtime steering until it settles", async () => {
  const { options, receive, events, spawn } = await setup();
  const script = fixture.replace("if (promptText.includes('/compact')) {", `if (promptText === '/compact') { turn = f.id; return; }
    if (promptText.includes('/compact')) {`);
  spawn.mockImplementationOnce((_argv, config) => originalSpawn([process.execPath, "-e", script], config));
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "/compact");
  expect(events).toContainEqual({ kind: "status_change", state: "compacting" });
  expect(runtime.canSteerMessage(processHandle)).toBe(false);
  await runtime.interruptTurn(processHandle);
  await expect.poll(() => events.find(e => e.kind === "turn_complete")?.status).toBe("cancelled");
  expect(events.find(e => e.kind === "turn_complete")?.compactResult).toBeUndefined();
  await runtime.sendMessage(processHandle, "steer-root");
  expect(runtime.canSteerMessage(processHandle)).toBe(true);
});

it("does not send a conversational continuation after a /compact authentication failure", async () => {
  const { options, receive, events, spawn } = await setup();
  const script = fixture.replace("update(textChunk(JSON.stringify(f.params.prompt)))", "update(textChunk(auth401Text))");
  spawn.mockImplementationOnce((_argv, config) => originalSpawn([process.execPath, "-e", script], config));
  const adapter = new AntigravityRuntime({ authRetryDelaysMs: [1] });
  processHandle = await adapter.startSession(options, receive);
  await adapter.sendMessage(processHandle, "/compact");
  await expect.poll(() => events.find(e => e.kind === "turn_complete")).toMatchObject({
    status: "failed", error: expect.stringContaining("401"),
  });
  expect(events.some(e => e.kind === "text_delta")).toBe(false);
  expect(events.find(e => e.kind === "turn_complete")?.compactResult).toBeUndefined();
});

it("projects real ACP command fields and replaces cumulative output without splitting root text", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "tool projection");
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("completed");
  const projection = events.filter((event) => event.kind.startsWith("tool_") || event.kind.startsWith("text_"));
  expect(projection).toMatchObject([
    { kind: "tool_use_start", toolUseId: "cmd", toolName: "Bash", input: { command: "printf synthetic-private-value", description: "Print a marker" } },
    { kind: "tool_result_update", toolUseId: "cmd", content: "", status: "pending" },
    { kind: "tool_result_update", toolUseId: "cmd", content: "first", status: "in_progress" },
    { kind: "text_delta", text: "still" },
    { kind: "tool_result_update", toolUseId: "cmd", content: "first and second" },
    { kind: "tool_result_update", toolUseId: "cmd", content: "revised" },
    { kind: "text_delta", text: " writing" },
    { kind: "tool_use_stop", toolUseId: "cmd" },
    { kind: "tool_result", toolUseId: "cmd", content: "final output", isError: true, metadata: { status: "failed", exitCode: 6, durationMs: 25 } },
    { kind: "text_stop" },
  ]);
});

it.each(["accept-edits", "auto", "dangerously-skip-permissions"])(
  "applies %s via its native interface and reports when a replacement is needed",
  async mode => {
    const { options, receive, spawn } = await setup();
    processHandle = await runtime.startSession({ ...options, permissionMode: mode }, receive);
    const full = mode === "dangerously-skip-permissions";
    expect(spawn.mock.calls[0][0].includes("--dangerously-skip-permissions")).toBe(full);
    expect(processHandle.requiresPermissionModeRestart("dangerously-skip-permissions")).toBe(!full);
    expect(processHandle.requiresPermissionModeRestart("accept-edits")).toBe(full);
    await expect(runtime.setPermissionMode(processHandle, full ? "auto" : "dangerously-skip-permissions")).rejects.toThrow(/重新启动/);
    if (!full) await runtime.setPermissionMode(processHandle, "auto");
  },
);

it("answers overlapping approvals by native option and request identity in reverse order", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "permissions");
  const approvals = () => events.filter((e) => e.kind === "permission_request");
  await expect.poll(() => approvals().length).toBe(2);
  expect(approvals().every((p) => p.suppressAlwaysAllowRule)).toBe(true);
  await runtime.respondPermission(
    processHandle,
    approvals()[1].requestId,
    "deny",
  );
  await runtime.respondPermission(
    processHandle,
    approvals()[0].requestId,
    "allow_once",
  );
  await expect
    .poll(() => events.find((e) => e.kind === "turn_complete")?.status)
    .toBe("completed");
});
it("settles headless approvals without a card and reports an unexpected worker exit", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(
    {
      ...options,
      scenario: {
        type: "cron",
        taskId: "test",
        intervalMinutes: 1,
        aiCanExit: true,
      },
    },
    receive,
  );
  await runtime.sendMessage(processHandle, "permissions");
  await expect
    .poll(() => events.find((e) => e.kind === "turn_complete")?.status)
    .toBe("cancelled");
  expect(events.some((e) => e.kind === "permission_request")).toBe(false);
  await runtime.sendMessage(processHandle, "exit");
  await expect
    .poll(() => events.find((e) => e.kind === "session_complete")?.subtype)
    .toBe("error");
});
it("preserves a missing native binding and refuses to start a replacement session", async () => {
  const { options, events, receive, spawn } = await setup();
  await expect(
    runtime.startSession({ ...options, resumeSessionId: "missing" }, receive),
  ).rejects.toThrow(/恢复/);
  expect(events.some((e) => e.kind === "session_init")).toBe(false);
  expect(spawn).toHaveBeenCalledTimes(1);
});


it("settles native options by the exact offered ID and retains long command details", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "exact permission choices");
  const approvals = () => events.filter((event) => event.kind === "permission_request");
  await expect.poll(() => approvals().length).toBe(2);
  const [first, second] = approvals();
  expect(first.toolName).toBe("Bash");
  expect(first.input.command).toBe("printf " + "x".repeat(1500));
  expect(first.permissionOptions).toEqual([
    { kind: "allow_always", optionId: "workspace-301", name: "Always allow in this workspace" },
    { kind: "allow_always", optionId: "exact-301", name: "Always allow this command" },
    { kind: "reject_always", optionId: "reject-301", name: "Always deny this command" },
  ]);
  await expect(runtime.respondPermissionOption(processHandle, first.requestId, "exact-302"))
    .rejects.toThrow(/当前请求/);
  await runtime.respondPermissionOption(processHandle, second.requestId, "reject-302");
  await runtime.respondPermissionOption(processHandle, first.requestId, "exact-301");
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status)
    .toBe("completed");
});


it("admits and completes two detached parent replies without another prompt", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "delegate");
  await expect.poll(() => events.filter((event) => event.kind === "turn_complete").length).toBe(3);
  const replies = events.filter((event) =>
    event.kind === "root_turn_admitted" || event.kind === "text_delta" || event.kind === "turn_complete",
  );
  expect(replies).toMatchObject([
    { kind: "text_delta", text: "Waiting for delegated work." },
    { kind: "turn_complete", status: "completed" },
    { kind: "root_turn_admitted", origin: "collaboration" },
    { kind: "text_delta", text: "Subagent one reported." },
    { kind: "turn_complete", status: "completed" },
    { kind: "root_turn_admitted", origin: "collaboration" },
    { kind: "text_delta", text: "Subagents two and three reported. " },
    { kind: "text_delta", text: "Here is the summary." },
    { kind: "turn_complete", status: "completed" },
  ]);
});


it("reports native model and thought choices, resets the override, and switches families", async () => {
  const { options, receive } = await setup();
  processHandle = await runtime.startSession({ ...options, reasoningEffort: "medium" }, receive);
  const readCatalog = () => runtime.queryModels({ process: processHandle });
  expect(await readCatalog()).toMatchObject([
    { value: "model-a", isDefault: true, isCurrent: true, currentReasoningEffort: "medium", defaultReasoningEffort: "high" },
    { value: "model-b" },
  ]);
  await runtime.setReasoningEffort(processHandle, undefined);
  expect((await readCatalog())[0]?.currentReasoningEffort).toBe("high");
  await runtime.setReasoningEffort(processHandle, "medium");
  await runtime.setModel(processHandle, "model-b");
  expect(await readCatalog()).toMatchObject([
    { value: "model-a", isDefault: true },
    {
      value: "model-b", isCurrent: true, currentReasoningEffort: "low", defaultReasoningEffort: "low",
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "low" }],
    },
  ]);
});


it("keeps the prompt usage delta independent from native context-window telemetry", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "usage");
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("completed");
  expect(events).toContainEqual({
    kind: "usage", inputTokens: 100, outputTokens: 25, cacheReadTokens: 30,
    cacheCreationTokens: undefined, semantics: "delta",
  });
  expect(events.some((event) => event.kind === "context_update")).toBe(false);
});

it("silently retries transient mid-turn HTTP 401 warnings without leaking the banner or duplicating the user prompt", async () => {
  const fastRuntime = new AntigravityRuntime({ authRetryDelaysMs: [15, 25] });
  const { options, receive, events } = await setup();
  processHandle = await fastRuntime.startSession(options, receive);
  await fastRuntime.sendMessage(processHandle, "auth-401-recover");

  await expect
    .poll(() => events.filter((event) => event.kind === "turn_complete").length)
    .toBe(1);

  const terminal = events.find((event) => event.kind === "turn_complete");
  expect(terminal).toMatchObject({ kind: "turn_complete", status: "completed" });
  const combinedText = events
    .filter((event): event is Extract<UnifiedEvent, { kind: "text_delta" }> => event.kind === "text_delta")
    .map((event) => event.text)
    .join("");
  expect(combinedText).toBe("Started in the original session. Recovered in the same session.");
  expect(events.filter((event) => event.kind === "tool_result")).toMatchObject([
    { toolUseId: "pre-401", isError: false },
  ]);
  expect(combinedText).not.toContain("UNAUTHENTICATED");

  // Usage across initial + 2 retries is accumulated and emitted once for the Product Turn.
  const usageEvents = events.filter((event) => event.kind === "usage");
  expect(usageEvents).toEqual([
    {
      kind: "usage",
      semantics: "delta",
      inputTokens: 150,
      outputTokens: 40,
      cacheReadTokens: 55,
      cacheCreationTokens: undefined,
    },
  ]);
});

it("escalates to a failed turn once consecutive HTTP 401 retries are exhausted", async () => {
  const fastRuntime = new AntigravityRuntime({ authRetryDelaysMs: [10, 15] });
  const { options, receive, events } = await setup();
  processHandle = await fastRuntime.startSession(options, receive);
  await fastRuntime.sendMessage(processHandle, "auth-401-exhaust");

  await expect
    .poll(() => events.filter((event) => event.kind === "turn_complete").length)
    .toBe(1);

  expect(events.find((event) => event.kind === "turn_complete")).toMatchObject({
    kind: "turn_complete",
    status: "failed",
    error: expect.stringContaining("HTTP 401"),
  });
  expect(events.some((event) => event.kind === "text_delta")).toBe(false);
  // 1 initial attempt + 2 retries = 3 usage contributions accumulated.
  expect(events.filter((event) => event.kind === "usage")).toEqual([
    {
      kind: "usage",
      semantics: "delta",
      inputTokens: 150,
      outputTokens: 15,
      cacheReadTokens: 30,
      cacheCreationTokens: undefined,
    },
  ]);
});

it("resets consecutive retry count after real progress while enforcing the per-turn cap of 4 retries", async () => {
  const fastRuntime = new AntigravityRuntime({ authRetryDelaysMs: [5, 10] });
  const { options, receive, events } = await setup();
  processHandle = await fastRuntime.startSession(options, receive);
  await fastRuntime.sendMessage(processHandle, "auth-401-cap");

  await expect
    .poll(() => events.filter((event) => event.kind === "turn_complete").length)
    .toBe(1);

  expect(events.find((event) => event.kind === "turn_complete")).toMatchObject({
    kind: "turn_complete",
    status: "failed",
    error: expect.stringContaining("HTTP 401"),
  });
  const toolStarts = events.filter((event) => event.kind === "tool_use_start");
  expect(toolStarts).toHaveLength(5);
  expect(events.some((event) => event.kind === "text_delta")).toBe(false);
});

it("cancels cleanly without firing a pending HTTP 401 backoff retry when interrupted", async () => {
  const slowRuntime = new AntigravityRuntime({ authRetryDelaysMs: [2_000, 5_000] });
  const { options, receive, events } = await setup();
  processHandle = await slowRuntime.startSession(options, receive);
  await slowRuntime.sendMessage(processHandle, "auth-401-cancel");

  // Wait until the first 401 attempt has resolved and entered the backoff window.
  await expect
    .poll(() => (processHandle as { isAwaitingAuthRetry?: () => boolean }).isAwaitingAuthRetry?.())
    .toBe(true);
  await slowRuntime.interruptTurn(processHandle);

  await expect
    .poll(() => events.filter((event) => event.kind === "turn_complete").length)
    .toBe(1);
  expect(events.find((event) => event.kind === "turn_complete")).toMatchObject({
    kind: "turn_complete",
    status: "cancelled",
  });
  expect(events.some((event) => event.kind === "text_delta")).toBe(false);
  expect(events.filter((event) => event.kind === "usage")).toEqual([
    {
      kind: "usage",
      semantics: "delta",
      inputTokens: 25,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheCreationTokens: undefined,
    },
  ]);
});

it.each(["before-warning", "after-warning"])(
  "honors cancel %s without interpreting the pending prompt response as success or retrying",
  async (timing) => {
    const reviewRuntime = new AntigravityRuntime({ authRetryDelaysMs: [10, 15] });
    const { options, receive, events } = await setup();
    processHandle = await reviewRuntime.startSession(options, receive);
    await reviewRuntime.sendMessage(processHandle, `auth-401-cancel-${timing}`);
    await expect.poll(() => events.some((event) => event.kind === "context_update")).toBe(true);

    await reviewRuntime.interruptTurn(processHandle);
    await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("cancelled");
    expect(events.filter((event) => event.kind === "usage")).toMatchObject([
      { semantics: "delta", inputTokens: 25, outputTokens: 2 },
    ]);
    expect(events.some((event) => event.kind === "text_delta")).toBe(false);

    await reviewRuntime.sendMessage(processHandle, "usage");
    await expect.poll(() => events.filter((event) => event.kind === "turn_complete").map((event) => event.status))
      .toEqual(["cancelled", "completed"]);
  },
);

it("preserves an unframed warning quoted verbatim in the last model chunk", async () => {
  const fastRuntime = new AntigravityRuntime({ authRetryDelaysMs: [10, 15] });
  const { options, receive, events } = await setup();
  processHandle = await fastRuntime.startSession(options, receive);
  await fastRuntime.sendMessage(processHandle, "auth-401-quoted-final-chunk");
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("completed");
  const text = events.flatMap((event) => event.kind === "text_delta" ? [event.text] : []);
  expect(text).toEqual([
    "Here is the exact error: ",
    "⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.",
  ]);
});

it.each([
  ["max_tokens", "failed"],
  ["cancelled", "cancelled"],
])("keeps a framed warning quote with the native stop reason %s", async (stopReason, status) => {
  const fastRuntime = new AntigravityRuntime({ authRetryDelaysMs: [10, 15] });
  const { options, receive, events } = await setup();
  processHandle = await fastRuntime.startSession(options, receive);
  await fastRuntime.sendMessage(processHandle, `auth-401-framed-quote-${stopReason}`);
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe(status);
  const text = events.flatMap((event) => event.kind === "text_delta" ? [event.text] : []);
  expect(text).toEqual([expect.stringMatching(/^\n⚠ UNAUTHENTICATED .*\n$/)]);
});

it("continues after a final native warning even when the previous chunk was an identical quote", async () => {
  const fastRuntime = new AntigravityRuntime({ authRetryDelaysMs: [10, 15] });
  const { options, receive, events } = await setup();
  processHandle = await fastRuntime.startSession(options, receive);
  await fastRuntime.sendMessage(processHandle, "auth-401-warning-after-framed-quote");
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("completed");
  const text = events.flatMap((event) => event.kind === "text_delta" ? [event.text] : []);
  expect(text).toEqual([expect.stringMatching(/^\n⚠ UNAUTHENTICATED .*\n$/), "Continued after warning."]);
});

it("flushes legitimately quoted 401 warning text intact across split or single chunks", async () => {
  const fastRuntime = new AntigravityRuntime({ authRetryDelaysMs: [10, 15] });
  const { options, receive, events } = await setup();
  processHandle = await fastRuntime.startSession(options, receive);
  await fastRuntime.sendMessage(processHandle, "auth-401-quoted");

  await expect
    .poll(() => events.filter((event) => event.kind === "turn_complete").length)
    .toBe(1);
  expect(events.find((event) => event.kind === "turn_complete")).toMatchObject({
    kind: "turn_complete",
    status: "completed",
  });
  let combinedText = events
    .filter((event): event is Extract<UnifiedEvent, { kind: "text_delta" }> => event.kind === "text_delta")
    .map((event) => event.text)
    .join("");
  expect(combinedText).toContain("⚠ UNAUTHENTICATED (code 401):");
  expect(combinedText).toContain("That error occurs when OAuth2 expires.");

  events.length = 0;
  await fastRuntime.sendMessage(processHandle, "auth-401-quoted-single-chunk");
  await expect
    .poll(() => events.filter((event) => event.kind === "turn_complete").length)
    .toBe(1);
  expect(events.find((event) => event.kind === "turn_complete")).toMatchObject({
    kind: "turn_complete",
    status: "completed",
  });
  combinedText = events
    .filter((event): event is Extract<UnifiedEvent, { kind: "text_delta" }> => event.kind === "text_delta")
    .map((event) => event.text)
    .join("");
  expect(combinedText).toContain("⚠ UNAUTHENTICATED (code 401):");
  expect(combinedText).toContain("That error occurs when OAuth2 expires.");
});

it("settles the turn and flushes accumulated usage when ACP disconnects during auth retry backoff", async () => {
  const slowRuntime = new AntigravityRuntime({ authRetryDelaysMs: [2_000, 5_000] });
  const { options, receive, events } = await setup();
  processHandle = await slowRuntime.startSession(options, receive);
  await slowRuntime.sendMessage(processHandle, "auth-401-disconnect-during-backoff");

  await expect
    .poll(() => events.find((event) => event.kind === "turn_complete"))
    .toMatchObject({
      kind: "turn_complete",
      status: "failed",
    });
  expect(events.filter((event) => event.kind === "usage")).toEqual([
    {
      kind: "usage",
      semantics: "delta",
      inputTokens: 33,
      outputTokens: 7,
      cacheReadTokens: 5,
      cacheCreationTokens: undefined,
    },
  ]);
});

it("flushes accumulated usage before reporting worker exit during auth retry backoff", async () => {
  const slowRuntime = new AntigravityRuntime({ authRetryDelaysMs: [2_000, 5_000] });
  const { options, receive, events } = await setup();
  processHandle = await slowRuntime.startSession(options, receive);
  await slowRuntime.sendMessage(processHandle, "auth-401-exit-during-backoff");

  await expect
    .poll(() => events.find((event) => event.kind === "session_complete"))
    .toMatchObject({
      kind: "session_complete",
      subtype: "error",
    });
  const usageIndex = events.findIndex((event) => event.kind === "usage");
  const sessionCompleteIndex = events.findIndex((event) => event.kind === "session_complete");
  expect(usageIndex).toBeGreaterThanOrEqual(0);
  expect(usageIndex).toBeLessThan(sessionCompleteIndex);
  expect(events[usageIndex]).toEqual({
    kind: "usage",
    semantics: "delta",
    inputTokens: 44,
    outputTokens: 8,
    cacheReadTokens: 12,
    cacheCreationTokens: undefined,
  });
});

it("normalizes flat agy models CLI output into families with reasoning efforts", async () => {
  const cliLines = [
    "gemini-4-neon-high\\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-low\\tGemini 4 Neon (Low)",
    "gemini-pro-orchestrator-neon\\tOrchestrator (Neon)",
    "gpt-oss-120b-medium\\tGPT-OSS 120B (Medium)",
  ].join("\\n");
  vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", `console.log("${cliLines}")`], options));

  expect(await runtime.queryModels()).toEqual([
    {
      value: "gemini-4-neon",
      displayName: "Gemini 4 Neon",
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Low" },
        { reasoningEffort: "high", description: "High" },
        { reasoningEffort: "xhigh", description: "Extra" },
      ],
    },
    { value: "gemini-pro-orchestrator-neon", displayName: "Orchestrator (Neon)" },
    { value: "gpt-oss-120b-medium", displayName: "GPT-OSS 120B (Medium)" },
  ]);
});

it("maps legacy flat model IDs onto ACP family + thought_level options while preserving default reset", async () => {
  const { options, receive } = await setup();
  processHandle = await runtime.startSession({ ...options, model: "model-a-medium" }, receive);
  const readCatalog = () => runtime.queryModels({ process: processHandle });
  expect(await readCatalog()).toMatchObject([
    {
      value: "model-a",
      isDefault: true,
      isCurrent: true,
      currentReasoningEffort: "medium",
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: [
        { reasoningEffort: "medium", description: "medium" },
        { reasoningEffort: "high", description: "high" },
      ],
    },
    { value: "model-b", displayName: "model-b" },
  ]);
  expect((await readCatalog())[1]?.supportedReasoningEfforts).toBeUndefined();

  // Reapplying the persisted model at the next turn boundary keeps the reset.
  await runtime.setReasoningEffort(processHandle, undefined);
  await runtime.setModel(processHandle, "model-a-medium");
  expect((await readCatalog())[0]?.currentReasoningEffort).toBe("high");

  await runtime.setModel(processHandle, "model-b");
  expect((await readCatalog())[1]).toMatchObject({
    isCurrent: true,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "low", description: "low" }],
  });
});

it("fails closed with an actionable error when the CLI session does not offer auto mode, and skips redundant mode RPCs", async () => {
  const restrictedFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
let mode = 'accept-edits';
let setModeCalls = 0;
const select = (id, currentValue, values) => ({
  id, name:id, type:'select', currentValue,
  options: values.map(value => ({value, name:value})),
});
const configOptions = () => [
  select('model', 'model-a', ['model-a']),
  select('thought_level', 'high', ['medium', 'high']),
  select('mode', mode, ['default', 'accept-edits', 'plan']),
];
lines.on('line', line => {
  const f = JSON.parse(line);
  const reply = result => send({id:f.id, result});
  if (f.method === 'initialize') return reply({protocolVersion:1,agentCapabilities:{},authMethods:[]});
  if (f.method === 'session/new') return reply({sessionId:'restricted',configOptions:configOptions()});
  if (f.method === 'session/set_config_option') {
    if (f.params.configId === 'mode') setModeCalls++;
    if (f.params.configId === 'mode' && ['default', 'accept-edits', 'plan'].includes(f.params.value)) {
      mode = f.params.value;
      return reply({configOptions:configOptions()});
    }
    return send({id:f.id, error:{code:-32602, message:'Unknown mode: ' + f.params.value}});
  }
  if (f.method === 'session/prompt') {
    send({method:'session/update',params:{sessionId:'restricted',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'modeCalls=' + setModeCalls}}}});
    return reply({stopReason:'end_turn'});
  }
  if (f.method === 'session/close') return reply({});
});
`;
  directory = await mkdtemp(join(tmpdir(), "MyAgents-agy-restricted-mode-"));
  vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", restrictedFixture], options));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  await expect(
    runtime.startSession(
      { workspacePath: directory, sessionId: "product", scenario: { type: "desktop" }, permissionMode: "auto" },
      () => undefined,
    ),
  ).rejects.toThrow(/帮我批准（auto）.*请求批准/);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("Permission mode 'auto' is not offered"));

  const events: UnifiedEvent[] = [];
  processHandle = await runtime.startSession(
    { workspacePath: directory, sessionId: "product", scenario: { type: "desktop" }, permissionMode: "accept-edits" },
    (e) => events.push(e),
  );
  await runtime.sendMessage(processHandle, "check");
  await expect.poll(() => events.find((e) => e.kind === "turn_complete")?.status).toBe("completed");
  // Mode was already accept-edits on session/new so no redundant set_config_option RPC was sent.
  expect(events.find((e) => e.kind === "text_delta")).toMatchObject({ text: "modeCalls=0" });

  await expect(runtime.setPermissionMode(processHandle, "auto")).rejects.toThrow(/帮我批准（auto）.*请求批准/);
});

it("translates raw ACP -32602 on mode=auto when the worker omits mode option lists", async () => {
  const opaqueModeFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  const reply = result => send({id:f.id, result});
  if (f.method === 'initialize') return reply({protocolVersion:1,agentCapabilities:{},authMethods:[]});
  if (f.method === 'session/new') return reply({sessionId:'opaque',configOptions:[{id:'mode',name:'mode',type:'select',currentValue:'default',options:[]}]});
  if (f.method === 'session/set_config_option') return send({id:f.id, error:{code:-32602, message:'Unknown mode: auto'}});
  if (f.method === 'session/close') return reply({});
});
`;
  directory = await mkdtemp(join(tmpdir(), "MyAgents-agy-opaque-mode-"));
  vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", opaqueModeFixture], options));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  await expect(
    runtime.startSession(
      { workspacePath: directory, sessionId: "product", scenario: { type: "desktop" }, permissionMode: "auto" },
      () => undefined,
    ),
  ).rejects.toThrow(/帮我批准（auto）.*请求批准/);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("configId=mode value=auto"));
});

it("applies the native default when cleared and rejects unsupported live switches", async () => {
  const { options, receive } = await setup();
  processHandle = await runtime.startSession({ ...options, model: "model-a", reasoningEffort: "medium" }, receive);
  await runtime.setReasoningEffort(processHandle, undefined);
  const catalog = await runtime.queryModels({ process: processHandle });
  expect(catalog[0]).toMatchObject({ value: "model-a", isCurrent: true, currentReasoningEffort: "high" });

  // Explicit live switch to an unsupported level fails clearly instead of leaking raw ACP -32602.
  await expect(runtime.setReasoningEffort(processHandle, "max")).rejects.toThrow(/推理强度 "max".*medium、high/);
});

it("rejects a fresh guarded configuration whose effort cannot be applied", async () => {
  const { options, receive, events } = await setup();
  await expect(runtime.startSession({
    ...options, model: "model-a", reasoningEffort: "max",
  }, receive)).rejects.toThrow(/推理强度 "max".*medium、high/);
  expect(events.some((event) => event.kind === "session_init")).toBe(false);
});

it("maps the Launcher family and effort to a supported flat model for a legacy ACP worker", async () => {
  const legacyFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
const available = [
  {modelId:'legacy-a-high', name:'Legacy A (High)'},
  {modelId:'legacy-a-low', name:'Legacy A (Low)'},
  {modelId:'legacy-b', name:'Legacy B'},
];
let current = 'legacy-b';
lines.on('line', line => {
  const f = JSON.parse(line);
  const reply = result => send({id:f.id, result});
  if (f.method === 'initialize') return reply({protocolVersion:1,agentCapabilities:{},authMethods:[]});
  if (f.method === 'session/new') return reply({sessionId:'legacy',configOptions:[{id:'mode',name:'mode',type:'select',currentValue:'accept-edits',options:[]}],models:{currentModelId:current,availableModels:available}});
  if (f.method === 'session/set_config_option') return send({id:f.id,error:{code:-32602,message:'unsupported config'}});
  if (f.method === 'session/set_model') {
    if (!available.some(m => m.modelId === f.params.modelId)) return send({id:f.id,error:{code:-32602,message:'unknown model'}});
    current = f.params.modelId;
    return reply({});
  }
  if (f.method === 'session/close') return reply({});
});
`;
  directory = await mkdtemp(join(tmpdir(), "MyAgents-legacy-models-"));
  const cliRows = "legacy-a-high\tLegacy A (High)\nlegacy-a-low\tLegacy A (Low)\nlegacy-b\tLegacy B";
  vi.spyOn(subprocess, "spawn").mockImplementation((argv, options) =>
    originalSpawn([
      process.execPath,
      "-e",
      argv[1] === "models" ? `console.log(${JSON.stringify(cliRows)})` : legacyFixture,
    ], options));
  const [family] = await runtime.queryModels();
  expect(family?.value).toBe("legacy-a");
  processHandle = await runtime.startSession(
    {
      workspacePath: directory,
      sessionId: "legacy-product",
      scenario: { type: "desktop" },
      model: family!.value,
      reasoningEffort: "low",
    },
    () => undefined,
  );
  const catalog = await runtime.queryModels({ process: processHandle });
  expect(catalog.map((model) => model.value)).toEqual(["legacy-a-high", "legacy-a-low", "legacy-b"]);
  expect(catalog.find((model) => model.isCurrent)?.value).toBe("legacy-a-low");
  await runtime.setModel(processHandle, "legacy-a-high");
  await runtime.setReasoningEffort(processHandle, "low");
  await runtime.setModel(processHandle, family!.value);
  expect((await runtime.queryModels({ process: processHandle })).find((model) => model.isCurrent)?.value)
    .toBe("legacy-a-low");
  await runtime.stopSession(processHandle);
  processHandle = await runtime.startSession({
    workspacePath: directory,
    sessionId: "legacy-flat-product",
    scenario: { type: "desktop" },
    model: "legacy-a-high",
    reasoningEffort: "low",
  }, () => undefined);
  expect((await runtime.queryModels({ process: processHandle })).find((model) => model.isCurrent)?.value)
    .toBe("legacy-a-low");
});

it("reports active background task watchdog state and observes native task log progress and settlement", async () => {
  const nativeSid = "87361ac8-8654-4053-91b5-163b1affdfaa";
  const bgFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  const reply = result => send({id:f.id, result});
  if (f.method === 'initialize') return reply({protocolVersion:1,agentCapabilities:{},authMethods:[]});
  if (f.method === 'session/new') return reply({
    sessionId:'${nativeSid}',
    configOptions:[{id:'mode',name:'mode',type:'select',currentValue:'accept-edits',options:[]}],
  });
  if (f.method === 'session/set_config_option') return reply({
    configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[]}],
  });
  if (f.method === 'session/prompt') {
    const update = data => send({method:'session/update',params:{sessionId:'${nativeSid}',update:data}});
    update({
      sessionUpdate:'tool_call',
      toolCallId:'bg-cmd',
      title:'Run spark query',
      kind:'execute',
      status:'completed',
      rawInput:{CommandLine:'python3 run_sql.py'},
      content:[{type:'content',content:{type:'text',text:'Tool is running as a background task with task id: ${nativeSid}/task-104'}}],
    });
    // Keep session/prompt open while waiting for the background task, matching real agy ACP reactive wakeup.
    return;
  }
  if (f.method === 'session/close') return reply({});
});
`;
  directory = await mkdtemp(join(tmpdir(), "MyAgents-agy-bg-task-"));
  const fakeHome = join(directory, "home");
  const tasksDir = join(fakeHome, ".gemini", "antigravity-cli", "brain", nativeSid, ".system_generated", "tasks");
  const messagesDir = join(fakeHome, ".gemini", "antigravity-cli", "brain", nativeSid, ".system_generated", "messages");
  const logPath = join(tasksDir, "task-104.log");

  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const prevHome = process.env[homeKey];
  process.env[homeKey] = fakeHome;
  try {
    vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
      originalSpawn([process.execPath, "-e", bgFixture], options));
    processHandle = await runtime.startSession(
      { workspacePath: directory, sessionId: "product-bg", scenario: { type: "desktop" } },
      () => undefined,
    );
    await runtime.sendMessage(processHandle, "run long spark query");

    await expect.poll(() => processHandle?.getWatchdogState?.().lastAsyncProgressAt ?? 0).toBeGreaterThan(0);
    expect(processHandle.getWatchdogState?.().activeAsyncWork).toBe(false);
    await mkdir(tasksDir, { recursive: true });
    await mkdir(messagesDir, { recursive: true });
    await writeFile(logPath, "[1s] status=RUNNING\n", "utf8");
    await expect.poll(() => processHandle?.getWatchdogState?.().activeAsyncWork, { timeout: 5_000 }).toBe(true);
    const initialProgress = processHandle.getWatchdogState?.().lastAsyncProgressAt ?? 0;
    expect(initialProgress).toBeGreaterThan(0);

    // The first observation captured the log baseline.
    await appendFile(logPath, "[60s] status=RUNNING\n", "utf8");
    await expect
      .poll(() => processHandle?.getWatchdogState?.().lastAsyncProgressAt ?? 0, { timeout: 5_000 })
      .toBeGreaterThan(initialProgress);
    const progressBeforeFinish = processHandle.getWatchdogState?.().lastAsyncProgressAt ?? 0;

    // Native task completion message settles activeAsyncWork and bumps progress for parent wakeup.
    await writeFile(
      join(messagesDir, "done.json"),
      JSON.stringify({
        id: "done",
        sender: `${nativeSid}/task-104`,
        recipient: nativeSid,
        timestamp: new Date().toISOString(),
        content: `Task id "${nativeSid}/task-104" finished with result:\nCommand exited with code 0.`,
      }),
      "utf8",
    );
    await expect
      .poll(() => processHandle?.getWatchdogState?.().activeAsyncWork, { timeout: 5_000 })
      .toBe(false);
    expect(processHandle.getWatchdogState?.().lastAsyncProgressAt ?? 0).toBeGreaterThan(progressBeforeFinish);
  } finally {
    if (prevHome === undefined) delete process.env[homeKey];
    else process.env[homeKey] = prevHome;
  }
});

it("propagates session-scoped internal myagents CLI env and bin PATH precedence to agy", async () => {
  const { options, receive, spawn } = await setup();
  vi.stubEnv("MYAGENTS_INTERNAL_CLI_TOKEN", "internal-cli-test-token");
  setSidecarPort(41234);
  try {
    processHandle = await runtime.startSession(
      { ...options, sessionId: "product-session-cli-env" },
      receive,
    );
    const spawnEnv = spawn.mock.calls[0]?.[1]?.env as Record<string, string | undefined>;
    expect(spawnEnv).toBeDefined();
    expect(spawnEnv.MYAGENTS_PORT).toBe("41234");
    expect(spawnEnv.MYAGENTS_INTERNAL_CLI_TOKEN).toBe("internal-cli-test-token");
    expect(spawnEnv.MYAGENTS_SESSION_ID).toBe("product-session-cli-env");
    expect(spawnEnv.PWD).toBe(options.workspacePath);
    const pathKey = process.platform === "win32" ? "Path" : "PATH";
    const home = (process.platform === "win32" ? spawnEnv.USERPROFILE : spawnEnv.HOME) || homedir();
    const firstPathEntry = (spawnEnv[pathKey] ?? "").split(delimiter)[0];
    expect(firstPathEntry).toBe(join(home, ".myagents", "bin"));
  } finally {
    setSidecarPort(0);
    vi.unstubAllEnvs();
  }
});

it.each([
  ['session/new', 'available'], ['session/resume', 'available'],
  ['session/new', 'no-http'], ['session/new', 'conflict'], ['session/new', 'uncertain'],
] as const)('projects the Browser on %s only with confirmed ACP HTTP and name availability (%s)', async (method, mode) => {
  const { options, receive, spawn, events } = await setup();
  const expected = mode === 'available';
  await mkdir(join(directory, '.myagents'), { recursive: true });
  await writeFile(join(directory, '.myagents', 'config.json'), JSON.stringify({ mcpEnabledServers: ['myagents-browser'] }));
  const code = fixture
    .replace('agentCapabilities:{', `agentCapabilities:{mcpCapabilities:{http:${mode !== 'no-http'}},`)
    .replace("  if (f.method === 'session/new')", `  if (f.method === '${method}') {
      const servers = f.params.mcpServers;
      const server = servers[0];
      if (${expected} ? servers.length !== 1 || server.name !== 'myagents-browser' ||
        server.type !== 'http' || !server.headers.some(h => h.name === 'Authorization' && h.value.startsWith('Bearer '))
        : servers.length !== 0) return send({id:f.id,error:{code:-32602,message:'incorrect browser projection'}});
      return reply({sessionId:'native',configOptions:configOptions()});
    }
    if (f.method === 'session/new')`);
  vi.stubEnv('MYAGENTS_SIDECAR_ID', 'product');
  setSidecarPort(31337);
  spawn.mockImplementation((argv, config) => {
    if (argv[1] === 'mcp' || argv[1] === 'plugin') {
      const output = argv[1] === 'plugin' ? (mode === 'uncertain' ? 'invalid' : '[]')
        : mode === 'conflict' ? 'NAME TYPE STATUS COMMAND/URL\nmyagents-browser http active loopback'
        : 'No MCP servers configured.';
      return { stdout: new Response(output).body, exited: Promise.resolve(0), kill: () => {} } as unknown as subprocess.Subprocess;
    }
    return originalSpawn([process.execPath, '-e', code], config);
  });
  try {
    processHandle = await runtime.startSession({
      ...options,
      ...(method === 'session/resume' ? { resumeSessionId: 'native' } : {}),
      mcpServers: [{ id: 'myagents-browser', name: 'Browser', type: 'stdio', isBuiltin: true, command: '__browser_host__' }],
    }, receive);
    expect(events.find(e => e.kind === 'mcp_effective_update')).toMatchObject({
      servers: [{ id: 'myagents-browser', state: expected ? 'unreported' : 'failed', toolCount: 0 }],
      tools: [],
    });
  } finally {
    setSidecarPort(0);
  }
});

it.each(['session/new', 'session/resume'])('rechecks the browser grant before ACP %s after inventory', async method => {
  const { options, receive, spawn, events } = await setup();
  const config = join(directory, '.myagents', 'config.json');
  await mkdir(join(directory, '.myagents'), { recursive: true });
  await writeFile(config, JSON.stringify({ mcpEnabledServers: ['playwright', 'fixture'] }));
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<number>();
  const code = fixture.replace("  if (f.method === 'session/new')", `  if (f.method === '${method}') {
    if (f.params.mcpServers.map(s => s.name).join(',') !== 'fixture')
      return send({id:f.id,error:{code:-32602,message:'revoked browser or missing ordinary tool'}});
    return reply({sessionId:'native',configOptions:configOptions()});
  }
  if (f.method === 'session/new')`);
  spawn.mockImplementation((argv, opts) => {
    if (argv[1] === 'mcp' || argv[1] === 'plugin') {
      const list = argv[1] === 'mcp';
      if (list) reached.resolve();
      return { stdout: new Response(list ? 'No MCP servers configured.' : '[]').body,
        exited: list ? release.promise : Promise.resolve(0), kill: vi.fn() } as unknown as subprocess.Subprocess;
    }
    return originalSpawn([process.execPath, '-e', code], opts);
  });
  const ordinary = { id:'fixture', name:'Fixture', type:'stdio' as const, command:'node', isBuiltin:false };
  const starting = runtime.startSession({
    ...options, ...(method === 'session/resume' ? { resumeSessionId:'native' } : {}),
    mcpServers: [ordinary, { id:'playwright', name:'Playwright', type:'stdio', isBuiltin:true,
      command:'npx', args:[PLAYWRIGHT_MCP_PACKAGE_SPEC, '--isolated'] }],
  }, receive);
  await reached.promise;
  try {
    // A shared inventory may outlive the browser-only discovery deadline.
    if (method === 'session/new') await new Promise(resolve => setTimeout(resolve, 450));
    await writeFile(config, JSON.stringify({ mcpEnabledServers:['fixture'] }));
  } finally { release.resolve(0); }
  processHandle = await starting;
  expect(processHandle.sessionMcpFingerprint).toBe(fingerprintSessionMcp([ordinary]));
  expect(events.find(e => e.kind === 'mcp_effective_update')).toMatchObject({
    servers: [{ id:'fixture', state:'unreported' }],
  });
});

it.each([[false, false], [true, false], [false, true], [true, true]] as const)(
  'keeps mixed ACP startup independent of Playwright (queued=%s, denied=%s)', async (queued, denied) => {
  const { options, receive, spawn, events } = await setup();
  vi.stubEnv('MYAGENTS_SIDECAR_ID', 'mixed-acp');
  await mkdir(join(directory,'.myagents'), { recursive:true });
  await writeFile(join(directory,'.myagents','config.json'), JSON.stringify({mcpEnabledServers:['playwright','fixture']}));
  const client = await import('../utils/mcp-startup-admission-client');
  const grant = Promise.withResolvers<void>();
  const lease = { requestId:'browser', executableIdentity:'browser', runtimeGeneration:1, configGeneration:1, leaseEpoch:1 };
  const demand = vi.spyOn(client, 'startMcpStartupDemand').mockReturnValue({
    ...lease, cancel:vi.fn(), ready:queued ? grant.promise.then(() => denied ? null : lease) : Promise.resolve(denied ? null : lease),
  });
  const settle = vi.spyOn(client, 'settleMcpStartupLease').mockResolvedValue(true);
  const code = fixture.replace("  if (f.method === 'session/new')", `  if (f.method === 'session/new') {
    if (f.params.mcpServers.map(s => s.name).join(',') !== '${queued || denied ? 'fixture' : 'fixture,playwright'}')
      return send({id:f.id,error:{code:-32602,message:'incorrect MCP admission'}});
    return reply({sessionId:'native',configOptions:configOptions()});
  }
  if (f.method === 'session/new')`);
  spawn.mockImplementationOnce((_argv, opts) => originalSpawn([process.execPath, '-e', code], opts));
  processHandle = await runtime.startSession({
    ...options, mcpServers:[
      { id:'fixture', name:'Files', type:'stdio', command:'node', isBuiltin:false },
      { id:'playwright', name:'Playwright', type:'stdio', isBuiltin:true, command:'npx', args:[PLAYWRIGHT_MCP_PACKAGE_SPEC,'--isolated'] },
    ],
  }, receive);
  expect(demand.mock.calls.map(([d]) => [d.priority,d.executables.length])).toEqual([['browser',1]]);
  expect(settle).not.toHaveBeenCalled();
  if (denied) {
    grant.resolve();
    await vi.waitFor(() => expect(events.findLast(e => e.kind === 'mcp_effective_update')).toMatchObject({
      servers:[{ id:'fixture',state:'unreported' },{ id:'playwright',state:'failed',errorCode:'MCP_STARTUP_FAILED' }],
    }));
    expect(events.some(e => e.kind === 'mcp_runtime_replacement_required')).toBe(false);
    return;
  }
  expect(events.find(e => e.kind === 'mcp_effective_update')).toMatchObject({
    servers:[{ id:'fixture',state:'unreported' },{ id:'playwright',state:queued ? 'queued' : 'unreported' }],
  });
  await runtime.stopSession(processHandle);
  processHandle = undefined;
  grant.resolve();
  await vi.waitFor(() => expect(settle).toHaveBeenCalledExactlyOnceWith(lease,'released'));
  expect(events.some(e => e.kind === 'mcp_runtime_replacement_required')).toBe(false);
});

it("emits accurate MCP dispatch semantics instead of status_read_failed", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  const emptyMcp = events.find((event) => event.kind === "mcp_effective_update");
  expect(emptyMcp).toMatchObject({
    kind: "mcp_effective_update",
    dispatch: { state: "settled", releaseReason: "ready" },
    servers: [],
    tools: [],
  });
  await runtime.stopSession(processHandle);
  processHandle = undefined;

  events.length = 0;
  processHandle = await runtime.startSession(
    {
      ...options,
      mcpServers: [
        { id: "local-tool", name: "Local Tool", type: "stdio", command: process.execPath, args: ["-v"], isBuiltin: false },
      ],
    },
    receive,
  );
  const projectedMcp = events.find((event) => event.kind === "mcp_effective_update");
  expect(projectedMcp).toMatchObject({
    kind: "mcp_effective_update",
    dispatch: { state: "released", releaseReason: "status_unreported" },
    servers: [expect.objectContaining({ id: "local-tool", desired: true, state: "unreported" })],
  });
  await runtime.stopSession(processHandle);
  processHandle = undefined;

  events.length = 0;
  processHandle = await runtime.startSession(
    {
      ...options,
      mcpServers: [
        { id: "bad-remote", name: "Bad Remote", type: "http", url: "https://example.invalid/mcp", isBuiltin: false },
      ],
    },
    receive,
  );
  const failedMcp = events.find((event) => event.kind === "mcp_effective_update");
  expect(failedMcp).toMatchObject({
    kind: "mcp_effective_update",
    dispatch: { state: "released", releaseReason: "terminal_status" },
    servers: [expect.objectContaining({ id: "bad-remote", desired: true, state: "failed" })],
  });
});

it("keeps global, workspace and enabled plugin names out of the session MCP additions", async () => {
  const { options, receive, events, spawn } = await setup();
  const fallback = spawn.getMockImplementation()!;
  spawn.mockImplementation((argv, spawnOptions) => {
    if (argv[1] === "mcp") {
      return originalSpawn([process.execPath, "-e",
        "console.log('NAME  TYPE  STATUS  COMMAND/URL\\nbase  stdio  Enabled  node')"], spawnOptions);
    }
    if (argv[1] === "plugin") {
      return originalSpawn([process.execPath, "-e",
        "console.log(JSON.stringify([{name:'plugin',enabled:true,mcpServers:['extra']}]))"], spawnOptions);
    }
    return fallback(argv, spawnOptions);
  });
  const folder = join(directory, ".agents");
  await mkdir(folder);
  await writeFile(join(folder, "mcp_config.json"), JSON.stringify({ mcpServers: { project: {} } }));
  await mkdir(join(directory, ".git"));
  await writeFile(join(folder, "plugins.json"), JSON.stringify({ entries: [], inherits: [] }));
  const personalConfig = join(directory, ".gemini", "config");
  await mkdir(personalConfig, { recursive: true });
  await writeFile(join(personalConfig, "plugins.json"), JSON.stringify({ exclude: ["example"] }));
  const localPlugin = join(folder, "plugins", "mcp-plugin");
  const skillPlugin = join(folder, "plugins", "skill-plugin");
  const implicitNamePlugin = join(folder, "plugins", "directory-name");
  await mkdir(join(localPlugin, ".gemini-plugin"), { recursive: true });
  await mkdir(implicitNamePlugin);
  await mkdir(skillPlugin);
  await writeFile(join(localPlugin, "plugin.json"), JSON.stringify({ name: "shadowed" }));
  await writeFile(join(localPlugin, ".gemini-plugin", "plugin.json"), JSON.stringify({ name: "local" }));
  await writeFile(join(implicitNamePlugin, "plugin.json"), JSON.stringify({ version: "1.0.0" }));
  await writeFile(join(implicitNamePlugin, "mcp_config.json"), JSON.stringify({ mcpServers: { tool: {} } }));
  await writeFile(join(localPlugin, "mcp_config.json"), JSON.stringify({ mcpServers: { tool: {} } }));
  await writeFile(join(skillPlugin, "plugin.json"), JSON.stringify({ name: "skill-only" }));
  const child = join(directory, "nested");
  await mkdir(child);
  await mkdir(join(directory, "_agent"));
  await writeFile(join(directory, "_agent", "mcp_config.json"), JSON.stringify({ mcpServers: { legacy_folder: {} } }));
  processHandle = await runtime.startSession({
    ...options,
    workspacePath: child,
    mcpServers: ["base", "project", "legacy_folder", "plugin_extra", "local_tool", "directory-name_tool", "addition"].map(id => ({
      id, name: id, type: "stdio", isBuiltin: false, command: process.execPath, args: ["-v"],
    })),
  }, receive);
  expect(events.find(event => event.kind === "mcp_effective_update")?.servers).toMatchObject([
    { id: "base", state: "failed", errorCode: "MCP_NATIVE_NAME_CONFLICT" },
    { id: "project", state: "failed", errorCode: "MCP_NATIVE_NAME_CONFLICT" },
    { id: "legacy_folder", state: "failed", errorCode: "MCP_NATIVE_NAME_CONFLICT" },
    { id: "plugin_extra", state: "failed", errorCode: "MCP_NATIVE_NAME_CONFLICT" },
    { id: "local_tool", state: "failed", errorCode: "MCP_NATIVE_NAME_CONFLICT" },
    { id: "directory-name_tool", state: "failed", errorCode: "MCP_NATIVE_NAME_CONFLICT" },
    { id: "addition", state: "unreported" },
  ]);
  await runtime.stopSession(processHandle);
  processHandle = undefined;
  events.length = 0;
  processHandle = await runtime.startSession({ ...options, workspacePath: child }, receive);
  await expect.poll(() => events.filter(event => event.kind === "mcp_effective_update").at(-1)?.nativeServerNames)
    .toEqual(["base", "plugin_extra"]);
});

it("leaves native MCP in charge when a plugin manifest references opaque sources", async () => {
  const { options, receive, events } = await setup();
  const folder = join(directory, ".agents");
  await mkdir(folder);
  await writeFile(join(folder, "plugins.json"), JSON.stringify({ inherits: [{ path: "/external/plugins.json" }] }));
  processHandle = await runtime.startSession({
    ...options,
    mcpServers: [{ id: "addition", name: "addition", type: "stdio", isBuiltin: false, command: process.execPath }],
  }, receive);
  expect(events.find(event => event.kind === "mcp_effective_update")?.servers).toMatchObject([
    { id: "addition", state: "failed", errorCode: "MCP_NATIVE_INVENTORY_UNAVAILABLE" },
  ]);
});

it("steers an active prompt in-place via concurrent session/prompt, preserves in-flight tools, and accumulates delta usage", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  expect(runtime.canSteerMessage(processHandle)).toBe(false);
  await expect(
    runtime.steerMessage(processHandle, "too early", undefined, { clientUserMessageId: "u-idle" }),
  ).rejects.toSatisfy(isRuntimeSteerUnavailableError);

  await runtime.sendMessage(processHandle, "steer-root");
  await expect.poll(() => events.some((event) => event.kind === "text_delta")).toBe(true);
  expect(runtime.canSteerMessage(processHandle)).toBe(true);

  await runtime.steerMessage(processHandle, "steer-one", undefined, {
    clientUserMessageId: "u-steer-1",
  });
  expect(events.some((event) => event.kind === "turn_complete")).toBe(false);
  // Pre-steer tool completion settles in the original assistant segment before
  // `steer-one` is confirmed.
  await expect.poll(() => events.some((event) => event.kind === "tool_result" && event.toolUseId === "steer-cmd")).toBe(true);
  expect(events.filter((event) => event.kind === "tool_use_start" && event.toolUseId === "steer-cmd")).toHaveLength(1);
  expect(events.some((event) => event.kind === "user_message_accepted")).toBe(false);
  expect(runtime.canSteerMessage(processHandle)).toBe(true);

  await runtime.steerMessage(processHandle, "steer-two", undefined, {
    clientUserMessageId: "u-steer-2",
  });
  await expect.poll(() => events.filter((event) => event.kind === "turn_complete").length).toBe(1);
  expect(events.find((event) => event.kind === "turn_complete")).toMatchObject({ status: "completed" });
  const stopIdx = events.findIndex((event) => event.kind === "text_stop");
  const accepted1Idx = events.findIndex(
    (event) => event.kind === "user_message_accepted" && event.clientUserMessageId === "u-steer-1",
  );
  const accepted2Idx = events.findIndex(
    (event) => event.kind === "user_message_accepted" && event.clientUserMessageId === "u-steer-2",
  );
  const finalTextIdx = events.findIndex(
    (event) => event.kind === "text_delta" && event.text === "Final steered answer.",
  );
  expect(stopIdx).toBeGreaterThanOrEqual(0);
  expect(accepted1Idx).toBeGreaterThan(stopIdx);
  expect(accepted2Idx).toBeGreaterThan(accepted1Idx);
  expect(finalTextIdx).toBeGreaterThan(accepted2Idx);
  expect(events.filter((event) => event.kind === "user_message_accepted")).toEqual([
    { kind: "user_message_accepted", clientUserMessageId: "u-steer-1" },
    { kind: "user_message_accepted", clientUserMessageId: "u-steer-2" },
  ]);
  const usages = events.filter((event) => event.kind === "usage");
  expect(usages.at(-1)).toEqual({
    kind: "usage",
    inputTokens: 140,
    outputTokens: 37,
    cacheReadTokens: 30,
    cacheCreationTokens: undefined,
    semantics: "delta",
  });
  expect(runtime.canSteerMessage(processHandle)).toBe(false);
});

it("falls back to RuntimeSteerUnavailableError when a permission is pending or races on the wire", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "permissions");
  await expect.poll(() => events.filter((event) => event.kind === "permission_request").length).toBe(2);
  expect(runtime.canSteerMessage(processHandle)).toBe(false);
  await expect(
    runtime.steerMessage(processHandle, "blocked by local pending", undefined, { clientUserMessageId: "u-perm-local" }),
  ).rejects.toSatisfy(isRuntimeSteerUnavailableError);
  await runtime.interruptTurn(processHandle);
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("cancelled");

  const startIdx = events.length;
  await runtime.sendMessage(processHandle, "steer-root-finishable");
  await expect.poll(() => events.slice(startIdx).some((event) => event.kind === "text_delta")).toBe(true);
  await expect(
    runtime.steerMessage(processHandle, "steer-permission-race", undefined, { clientUserMessageId: "u-perm-race" }),
  ).rejects.toSatisfy(isRuntimeSteerUnavailableError);
  expect(events.slice(startIdx).some((event) => event.kind === "user_message_accepted")).toBe(false);
  await expect.poll(() => events.slice(startIdx).find((event) => event.kind === "turn_complete")?.status).toBe("completed");
});

it("cancels a pending steer when an exact permission refusal races with Stop", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "steer-root");
  await expect.poll(() => events.some(event => event.kind === "text_delta")).toBe(true);
  const steer = runtime.steerMessage(processHandle, "steer-stop-race", undefined, { clientUserMessageId: "u-stop-race" });
  await runtime.interruptTurn(processHandle);
  await expect(steer).resolves.toBeUndefined();
  await expect.poll(() => events.find(event => event.kind === "turn_complete")?.status).toBe("cancelled");
  expect(events.filter(event => "clientUserMessageId" in event && event.clientUserMessageId === "u-stop-race"))
    .toEqual([{ kind: "user_message_cancelled", clientUserMessageId: "u-stop-race" }]);
});

it("preserves the active turn on non-retryable steer errors and cancels a steered turn cleanly", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "steer-root");
  await expect.poll(() => events.some((event) => event.kind === "text_delta")).toBe(true);

  const invalidError = await runtime
    .steerMessage(processHandle, "steer-invalid", undefined, { clientUserMessageId: "u-invalid" })
    .then(() => null, (error: unknown) => error);
  expect(invalidError).toBeInstanceOf(Error);
  expect(isRuntimeSteerUnavailableError(invalidError)).toBe(false);
  await expect(runtime.steerMessage(processHandle, "steer-near-permission", undefined, { clientUserMessageId: "u-near-match" }))
    .rejects.toSatisfy((error: unknown) => !isRuntimeSteerUnavailableError(error));
  expect(events.some((event) => event.kind === "turn_complete")).toBe(false);
  expect(runtime.canSteerMessage(processHandle)).toBe(true);

  await runtime.steerMessage(processHandle, "steer-cancel-target", undefined, {
    clientUserMessageId: "u-cancel",
  });
  await runtime.interruptTurn(processHandle);
  expect(runtime.canSteerMessage(processHandle)).toBe(false);
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("cancelled");
  expect(events).toContainEqual({ kind: "user_message_cancelled", clientUserMessageId: "u-cancel" });
  expect(events.some((event) => event.kind === "user_message_accepted")).toBe(false);
  expect(events.filter((event) => event.kind === "turn_complete")).toHaveLength(1);
});

it("preserves the successor terminal when out-of-order responses settle the steered prompt first", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "steer-root");
  await expect.poll(() => events.some((event) => event.kind === "text_delta")).toBe(true);

  await runtime.steerMessage(processHandle, "steer-next-first", undefined, {
    clientUserMessageId: "u-next-first",
  });
  await expect.poll(() => events.some((event) => event.kind === "turn_complete")).toBe(true);
  expect(events.find((event) => event.kind === "turn_complete")).toMatchObject({
    status: "failed",
    error: "Antigravity 已达到此轮输出长度上限",
  });
  const acceptedIdx = events.findIndex(
    (event) => event.kind === "user_message_accepted" && event.clientUserMessageId === "u-next-first",
  );
  const earlyTextIdx = events.findIndex(
    (event) => event.kind === "text_delta" && event.text === "Early successor reply.",
  );
  const completeIdx = events.findIndex((event) => event.kind === "turn_complete");
  expect(acceptedIdx).toBeGreaterThanOrEqual(0);
  expect(earlyTextIdx).toBeGreaterThan(acceptedIdx);
  expect(completeIdx).toBeGreaterThan(earlyTextIdx);
});

it("defers a late permission rejection without treating predecessor tail text as consumption", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "steer-root");
  await expect.poll(() => events.some((event) => event.kind === "text_delta")).toBe(true);

  await runtime.steerMessage(processHandle, "steer-old-before-rejection", undefined, {
    clientUserMessageId: "u-late-reject",
  });
  await expect.poll(() => events.some((event) => event.kind === "turn_complete")).toBe(true);
  expect(events).toContainEqual({ kind: "text_delta", text: "Tail from predecessor." });
  expect(events.some((event) => event.kind === "context_update")).toBe(true);
  expect(events.some((event) => event.kind === "user_message_accepted")).toBe(false);
  const deferredIdx = events.findIndex(
    (event) => event.kind === "user_message_deferred" && event.clientUserMessageId === "u-late-reject",
  );
  const completeIdx = events.findIndex((event) => event.kind === "turn_complete");
  expect(deferredIdx).toBeGreaterThanOrEqual(0);
  expect(events.filter(event => "clientUserMessageId" in event && event.clientUserMessageId === "u-late-reject"))
    .toEqual([{ kind: "user_message_deferred", clientUserMessageId: "u-late-reject" }]);
  expect(completeIdx).toBeGreaterThan(deferredIdx);
  expect(events[completeIdx]).toMatchObject({ status: "completed" });
});

it("confirms a steered prompt when an unanswered permission stays open across handoff", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "steer-root");
  await expect.poll(() => events.some((event) => event.kind === "text_delta")).toBe(true);

  await runtime.steerMessage(processHandle, "steer-early-permission", undefined, {
    clientUserMessageId: "u-early-perm",
  });
  await expect.poll(() => events.some((event) => event.kind === "permission_request")).toBe(true);
  expect(events).toContainEqual({
    kind: "user_message_accepted",
    clientUserMessageId: "u-early-perm",
  });

  await runtime.interruptTurn(processHandle);
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("cancelled");
  expect(events.some((event) => event.kind === "user_message_cancelled")).toBe(false);
});

it.each([
  ["steer-auth-predecessor", "The user follow-up took over.", true],
  ["steer-auth-successor", "Continued after warning.", true],
  ["steer-auth-late-predecessor", "The user follow-up finished first.", true],
  ["steer-auth-rejected", "Continued after warning.", false],
])("keeps recovery on the owning prompt when %s reports an auth warning", async (steer, reply, consumed) => {
  const adapter = new AntigravityRuntime({ authRetryDelaysMs: [5] });
  const { options, receive, events } = await setup();
  processHandle = await adapter.startSession(options, receive);
  await adapter.sendMessage(processHandle, "steer-root");
  await expect.poll(() => events.some((event) => event.kind === "text_delta")).toBe(true);
  await adapter.steerMessage(processHandle, steer, undefined, { clientUserMessageId: "follow-up" });
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("completed");
  const text = events.flatMap((event) => event.kind === "text_delta" ? [event.text] : []);
  expect(text.join("")).toBe("Working before steer." + reply);
  expect(events.filter((event) => event.kind === "user_message_accepted")).toEqual(consumed ? [
    { kind: "user_message_accepted", clientUserMessageId: "follow-up" },
  ] : []);
  expect(events.filter((event) => event.kind === "user_message_cancelled")).toEqual(consumed ? [] : [
    { kind: "user_message_cancelled", clientUserMessageId: "follow-up" },
  ]);
  expect(events.filter((event) => event.kind === "turn_complete")).toHaveLength(1);
  expect(events.filter((event) => event.kind === "usage")).toMatchObject([
    { semantics: "delta", inputTokens: consumed ? 7 : 3, outputTokens: consumed ? 3 : 1 },
  ]);
});

it("falls back to cached ACP catalog when agy models fails eligibility, clears on auth_required, and invalidates on binary change", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "MyAgents-agy-catalog-fallback-"));
  directory = workDir;
  const fakeAgy = join(workDir, "agy");
  const cachePath = join(workDir, "cache", "antigravity-acp-models.json");
  await writeFile(fakeAgy, "#!/bin/sh\necho agy-v1\n");
  await chmod(fakeAgy, 0o755);
  const catalogTarget = { executable: fakeAgy, searchPath: workDir, revision: "rev-1" };
  let cliMode: "ineligible" | "auth" | "ok" = "ineligible";
  vi.spyOn(envUtils, "resolveCommand").mockImplementation((cmd) => (cmd === "agy" ? fakeAgy : cmd));

  vi.spyOn(subprocess, "spawn").mockImplementation((argv, options) => {
    if (argv[1] === "models") {
      if (cliMode === "ineligible") {
        return originalSpawn([
          process.execPath,
          "-e",
          `console.error("Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location."); process.exit(1);`,
        ], options);
      }
      if (cliMode === "auth") {
        return originalSpawn([
          process.execPath,
          "-e",
          `console.error("Error: You are not logged in."); process.exit(1);`,
        ], options);
      }
      return originalSpawn([
        process.execPath,
        "-e",
        `console.log("model-a-high\\tModel A (High)\\nmodel-a-low\\tModel A (Low)");`,
      ], options);
    }
    return originalSpawn([process.execPath, "-e", fixture], options);
  });

  const adapter = new AntigravityRuntime({ modelCachePath: cachePath });

  const failedDiscovery = () => adapter.queryModels({ catalogTarget }).then(
    () => { throw new Error("Expected the live catalog to fail"); },
    (error: unknown) => error,
  );

  // Live-only discovery reports the structured error even when a snapshot exists.
  const eligibility = await failedDiscovery();
  expect(eligibility).toMatchObject({ errorCode: "account_ineligible_location", exitCode: 1 });
  await expect(adapter.readModelCatalogFallback(eligibility, { catalogTarget })).resolves.toBeNull();

  // 2. Starting a real ACP session persists the session-neutral catalog snapshot.
  processHandle = await adapter.startSession(
    { workspacePath: workDir, sessionId: "product-cache", scenario: { type: "desktop" } },
    () => undefined,
  );
  await adapter.stopSession(processHandle);
  processHandle = undefined;

  // 3. Subsequent unbound query hitting eligibility error falls back cleanly to cached ACP catalog.
  expect(await failedDiscovery()).toMatchObject({ errorCode: "account_ineligible_location" });
  await expect.poll(() => adapter.readModelCatalogFallback(eligibility, { catalogTarget })).toEqual([
    {
      value: "model-a",
      displayName: "model-a",
      supportedReasoningEfforts: [
        { reasoningEffort: "medium", description: "medium" },
        { reasoningEffort: "high", description: "high" },
      ],
    },
    {
      value: "model-b",
      displayName: "model-b",
    },
  ]);
  processHandle = await adapter.startSession(
    { workspacePath: workDir, sessionId: "product-cache-model-b", scenario: { type: "desktop" }, model: "model-b" },
    () => undefined,
  );
  await expect(adapter.queryModels({ process: processHandle })).resolves.toContainEqual(expect.objectContaining({
    value: "model-b",
    supportedReasoningEfforts: [{ reasoningEffort: "low", description: "low" }],
  }));
  await adapter.stopSession(processHandle);
  processHandle = undefined;

  // 4. Changing the agy binary invalidates the cached catalog.
  await writeFile(fakeAgy, "#!/bin/sh\necho agy-v2-upgraded-binary\n");
  await expect(adapter.readModelCatalogFallback(await failedDiscovery(), { catalogTarget })).resolves.toBeNull();

  // 5. Re-populate via live agy models success, then verify auth_required clears cache and never falls back.
  cliMode = "ok";
  await expect(adapter.queryModels({ catalogTarget })).resolves.toEqual([
    {
      value: "model-a",
      displayName: "Model A",
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Low" },
        { reasoningEffort: "high", description: "High" },
      ],
    },
  ]);

  // A failed probe from before the upgrade cannot serve the replacement's cached rows.
  await expect(adapter.readModelCatalogFallback(eligibility, { catalogTarget })).resolves.toBeNull();

  cliMode = "auth";
  const auth = await failedDiscovery();
  expect(auth).toMatchObject({ errorCode: "auth_required" });
  await expect(adapter.readModelCatalogFallback(auth, { catalogTarget })).resolves.toBeNull();
  cliMode = "ineligible";
  await expect(adapter.readModelCatalogFallback(await failedDiscovery(), { catalogTarget })).resolves.toBeNull();
});


it("does not publish an old ACP worker's rows under a replacement executable", async () => {
  directory = await mkdtemp(join(tmpdir(), "MyAgents-agy-catalog-upgrade-"));
  const workDir = directory;
  const fakeAgy = join(workDir, "agy");
  const cachePath = join(workDir, "catalog.json");
  await writeFile(fakeAgy, "#!/bin/sh\n# original\n");
  await chmod(fakeAgy, 0o755);
  const oldFingerprint = (await computeAntigravityBinaryFingerprint(fakeAgy))!;
  vi.spyOn(envUtils, "resolveCommand").mockImplementation(cmd => cmd === "agy" ? fakeAgy : cmd);
  vi.spyOn(subprocess, "spawn").mockImplementation((argv, options) => argv[1] === "models"
    ? originalSpawn([process.execPath, "-e", "console.error('Eligibility check failed');process.exitCode=1"], options)
    : originalSpawn([process.execPath, "-e", fixture], options));
  const adapter = new AntigravityRuntime({ modelCachePath: cachePath });
  const config = { workspacePath: workDir, sessionId: "catalog-upgrade", scenario: { type: "desktop" as const } };
  const ready = await adapter.prewarmUnbound(config);
  try {
    await writeFile(fakeAgy, "#!/bin/sh\n# replacement executable\n");
    processHandle = await ready.bind(config, () => undefined);
    await expect.poll(() => readAntigravityModelCache({ binaryFingerprint: oldFingerprint, cachePath }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ value: "model-a" })]));

    const catalogTarget = { executable: fakeAgy, searchPath: workDir, revision: "upgraded" };
    const error: unknown = await adapter.queryModels({ catalogTarget }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ errorCode: "account_ineligible" });
    await expect(adapter.readModelCatalogFallback(error, { catalogTarget })).resolves.toBeNull();
  } finally {
    await ready.stop();
    processHandle = undefined;
  }
});

it("does not restore cached rows when an older CLI discovery finishes after auth failure", async () => {
  directory = await mkdtemp(join(tmpdir(), "MyAgents-agy-catalog-auth-race-"));
  const fakeAgy = join(directory, "agy");
  const cachePath = join(directory, "catalog.json");
  const releasePath = join(directory, "release");
  await writeFile(fakeAgy, "#!/bin/sh\n");
  await chmod(fakeAgy, 0o755);
  const catalogTarget = { executable: fakeAgy, searchPath: directory, revision: "fixture" };
  const started = Promise.withResolvers<void>();
  let probe = 0;
  vi.spyOn(subprocess, "spawn").mockImplementation((_, options) => {
    probe += 1;
    if (probe === 1) {
      started.resolve();
      return originalSpawn([process.execPath, "-e", `
        const fs = require("node:fs");
        const timer = setInterval(() => {
          if (!fs.existsSync(process.argv[1])) return;
          console.log("past-model\\tPast Model");
          clearInterval(timer);
        }, 10);
      `, releasePath], options);
    }
    const error = probe === 2 ? "You are not logged in." : "Eligibility check failed";
    return originalSpawn([process.execPath, "-e", "console.error(process.argv[1]);process.exitCode=1", error], options);
  });

  // Separate adapters share the same cache file, as Global and Session Sidecars do.
  const older = new AntigravityRuntime({ modelCachePath: cachePath });
  const newer = new AntigravityRuntime({ modelCachePath: cachePath });
  const pending = older.queryModels({ catalogTarget });
  await started.promise;
  try {
    await expect(newer.queryModels({ catalogTarget })).rejects.toMatchObject({ errorCode: "auth_required" });
  } finally {
    await writeFile(releasePath, "");
    await expect(pending).resolves.toEqual([{ value: "past-model", displayName: "Past Model" }]);
  }
  const error: unknown = await newer.queryModels({ catalogTarget }).catch((failure: unknown) => failure);
  expect(error).toMatchObject({ errorCode: "account_ineligible" });
  await expect(newer.readModelCatalogFallback(error, { catalogTarget })).resolves.toBeNull();
});
