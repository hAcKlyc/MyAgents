#!/usr/bin/env node
// Offline exercise for a local v0.6.3 tag and a prebuilt Rust lib test binary.
// node scripts/check-session-compatibility.mjs src-tauri/target/debug/deps/app_lib-<hash>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const repo = resolve(import.meta.dirname, '..');
const release = 'v0.6.3';

// Each invocation starts a cold process, with a separate module cache and no
// live transcript writer or SQLite connection shared across version changes.
async function sessionWorker(actions) {
  const base = realpathSync(process.env.MYAGENTS_UPGRADE_FIXTURE);
  assert(basename(base).startsWith('myagents-index-check.'));
  const home = join(base, 'ui');
  assert.equal(homedir(), home);
  assert.equal(process.env.USERPROFILE, home);
  assert.equal(realpathSync(join(home, '.myagents')), join(home, '.myagents'));
  const store = await import(pathToFileURL(resolve('src/server/SessionStore.ts')).href);
  const workspace = join(home, 'workspace');
  for (const { create, append, rename, remove, expect, interruptedRemoval, resume } of actions) {
    if (interruptedRemoval) {
      const index = await import(pathToFileURL(resolve('src/server/session-index.ts')).href);
      // Simulate a process exit between the committed intent and its afterCommit cleanup.
      const removal = await index.captureRemoval(interruptedRemoval, 'v2');
      await index.writeMetadata(tx => {
        tx.select([interruptedRemoval]);
        tx.save([]);
        tx.reserveRemoval(removal);
      });
    }
    if (resume) await store.resumeSessionRemovals();
    if (expect) {
      const ids = store.getAllSessionMetadata().map(row => row.id).sort();
      assert.deepEqual(ids, Object.keys(expect).sort());
      for (const [id, [title, ...messages]] of Object.entries(expect)) {
        const data = await store.getSessionData(id);
        assert.equal(data.title, title, id);
        assert.equal(data.projectId, 'project');
        assert.equal(data.runtimeBinding?.id, 'claude-agent-sdk');
        assert.deepEqual(data.userTags, ['sample']);
        if (messages[0] === null) {
          assert.equal(data.transcriptRecovery, 'unavailable', id);
          continue;
        }
        assert.equal(data.transcriptRecovery, undefined, id);
        assert.deepEqual(data.messages.map(m => m.content), messages, id);
        if (id === 'A') {
          const file = store.getAttachmentPath(data.messages[0].attachments[0].path);
          assert.equal(readFileSync(file, 'utf8'), 'attachment-A');
        }
      }
    }
    if (remove) {
      assert.deepEqual(await store.deleteSession(remove, { kind: 'user-delete' }), { deleted: true });
    }
    if (create) {
      const row = await store.createSession(workspace, {
        id: create, title: create, projectId: 'project', userTags: ['sample'],
      });
      assert.equal(row.id, create);
    }
    if (append) {
      const [id, content] = append;
      const { cursor, messages } = await store.loadSessionTranscript(id);
      const message = { id: 'm' + messages.length, role: 'user', content, timestamp: new Date().toISOString() };
      if (create === 'A') {
        const body = Buffer.from('attachment-A').toString('base64');
        const path = store.saveAttachment(id, 'note', 'note.txt', body, 'text/plain');
        message.attachments = [{ id: 'note', name: 'note.txt', mimeType: 'text/plain', path }];
      }
      const result = await store.appendSessionMessages(id, cursor, [message]);
      assert(result.ok, JSON.stringify(result));
      assert(await store.publishSessionForHandoff(id));
    }
    if (rename) {
      const [id, title] = rename;
      assert.equal((await store.updateSessionMetadata(id, { title }))?.title, title);
    }
  }
  await store.drainSessionTranscripts(3000);
}

function exercise(base, binary) {
  const home = join(base, 'ui');
  const root = join(home, '.myagents');
  const legacy = join(base, 'legacy');
  mkdirSync(root, { recursive: true });
  mkdirSync(join(home, 'workspace'));
  mkdirSync(legacy);
  const env = {
    ...Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR'].filter(key => process.env[key])
      .map(key => [key, process.env[key]])),
    HOME: home, USERPROFILE: home, TMPDIR: base, TMP: base, TEMP: base,
    MYAGENTS_UPGRADE_FIXTURE: base, GIT_NO_LAZY_FETCH: '1', GIT_LFS_SKIP_SMUDGE: '1',
  };
  const run = (cwd, program, args, extra = {}) => execFileSync(program, args, {
    cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000, stdio: 'pipe',
  });
  const archive = join(base, 'legacy.tar');
  run(repo, 'git', ['archive', '--format=tar', '-o', archive, release, 'package.json', 'tsconfig.json', 'src/shared', 'src/server']);
  run(legacy, 'tar', ['-xf', archive]);
  symlinkSync(join(repo, 'node_modules'), join(legacy, 'node_modules'), 'junction');

  const worker = (cwd, actions) => run(cwd, process.execPath,
    ['--import', 'tsx/esm', import.meta.filename, '--session-worker', JSON.stringify(actions)]);
  const old = (...actions) => worker(legacy, actions);
  const current = (...actions) => worker(repo, actions);
  const host = (action) => {
    const output = run(base, binary, ['--ignored', '--exact', 'session_index::tests::upgrade_fixture'], {
      ...(process.platform === 'darwin' ? { DYLD_FALLBACK_LIBRARY_PATH: '/usr/lib/swift' } : {}),
      ...(action ? { MYAGENTS_UPGRADE_ACTION: action } : {}),
    });
    assert.match(output, /test result: ok\. 1 passed/, 'Missing Rust upgrade fixture: ' + output);
  };
  const sequence = () => {
    const db = new DatabaseSync(join(root, 'sessions.sqlite', 'index.db'), { readOnly: true });
    try {
      return db.prepare('SELECT seq FROM catalog WHERE id=1').get().seq;
    } finally {
      db.close();
    }
  };
  const json = join(root, 'sessions.json');
  const checkUnchanged = () => {
    const before = sequence();
    host();
    assert.equal(sequence(), before, 'Unchanged legacy state advanced the SQLite catalog');
  };
  const publish = () => {
    host('publish');
    const snapshotStamp = () => {
      const { ino, size, mtimeNs, ctimeNs } = statSync(json, { bigint: true });
      return { ino, size, mtimeNs, ctimeNs };
    };
    const published = snapshotStamp();
    checkUnchanged();
    host('publish');
    assert.deepEqual(snapshotStamp(), published, 'Rewrote an unchanged compatibility snapshot');
  };
  const create = id => ({ create: id, append: [id, 'body-' + id] });
  const original = join(root, 'sessions.json.pre-sqlite');
  const body = id => join(root, 'sessions-v2', id + '.jsonl');
  old(create('A'), create('X'));
  const firstIndex = readFileSync(json);
  const firstBody = readFileSync(body('A'));
  host();
  assert.deepEqual(readFileSync(original), firstIndex);
  assert.deepEqual(readFileSync(body('A')), firstBody);
  const initial = { A: ['A', 'body-A'], X: ['X', 'body-X'] };
  assert.deepEqual(readFileSync(json), firstIndex);
  old({ expect: initial });
  current({ expect: initial },
    { append: ['A', 'new turn'], rename: ['A', '新版标题'] }, create('B'));
  // No exit handoff yet. The original list must remain readable even after
  // writing a new SQLite-only session. The shared transcript has advanced.
  assert.deepEqual(readFileSync(json), firstIndex);
  old({ expect: { ...initial, A: ['A', 'body-A', 'new turn'] } });
  host();
  console.log('PASS  Immediate downgrade and unclean exit retain the original history');
  publish();
  const snapshot = { A: ['新版标题', 'body-A', 'new turn'], B: ['B', 'body-B'], X: ['X', 'body-X'] };
  old({ expect: snapshot }, { append: ['A', 'legacy turn'], rename: ['A', '旧版标题'] }, create('C'));
  console.log('PASS  Upgrade and snapshot, including a shared transcript and attachment');

  // A shared ID retains its SQLite metadata. The old client can still append
  // to the same V2 file. New IDs are imported once, even across several visits.
  const merged = { ...snapshot, A: [...snapshot.A, 'legacy turn'], C: ['C', 'body-C'] };
  host();
  current({ expect: merged });
  checkUnchanged();
  old(create('D'));
  host();
  merged.D = ['D', 'body-D'];
  current({ expect: merged });
  checkUnchanged();
  publish();
  old({ expect: merged });
  console.log('PASS  Repeated imports, unchanged SQLite revision and preserved current titles');

  // A clean exit removes D from the old list. Without an exit snapshot the
  // old client still has X in its stale index and writes it back with E.
  current({ remove: 'D' });
  delete merged.D;
  publish();
  old({ expect: merged });
  current({ remove: 'X' });
  assert(!existsSync(body('X')));
  old({ rename: ['X', '过期快照'] }, create('E'));
  host();
  delete merged.X;
  merged.E = ['E', 'body-E'];
  current({ expect: merged });
  checkUnchanged();
  console.log('PASS  Normal exit and stale legacy writes both keep deleted Sessions removed');

  // Temporarily lose the body of one newly-created legacy session. The
  // other one is safe to import. A retry must work without editing the index.
  old(create('G'), create('H'));
  const unresolved = readFileSync(json);
  const saved = join(base, 'G.jsonl');
  renameSync(body('G'), saved);
  host();
  merged.H = ['H', 'body-H'];
  current({ expect: merged });
  checkUnchanged();
  assert.deepEqual(readFileSync(json), unresolved);
  renameSync(saved, body('G'));
  host();
  merged.G = ['G', 'body-G'];
  current({ expect: merged });
  publish();
  old({ expect: merged });
  console.log('PASS  Missing legacy content blocks only that import and remains retryable');

  current({ interruptedRemoval: 'G' });
  old({ append: ['G', 'new legacy message after deletion'] });
  const advanced = readFileSync(body('G'));
  host();
  delete merged.G;
  current({ resume: true, expect: merged });
  publish();
  old({ expect: merged });
  assert.deepEqual(readFileSync(body('G')), advanced);
  console.log('PASS  Retried deletion preserves subsequent legacy writes without resurrecting the ID');

  // A v0.6.3 delete removes the shared file. There is no transcript copy in
  // SQLite. Its row still exists and the missing history must be explicit.
  old({ remove: 'B' }, create('F'));
  assert(!existsSync(body('B')));
  host();
  current({ expect: { ...merged, B: ['B', null], F: ['F', 'body-F'] } });
  checkUnchanged();
  assert.deepEqual(readFileSync(original), firstIndex);
  console.log('PASS  Legacy deletion leaves missing history visible and other Sessions intact');
}

if (process.argv[2] === '--session-worker') {
  await sessionWorker(JSON.parse(process.argv[3]));
} else {
  assert.equal(process.argv.length, 3, 'Usage: node scripts/check-session-compatibility.mjs <Rust lib test binary>');
  const binary = realpathSync(process.argv[2]);
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'myagents-index-check.')));
  try {
    exercise(base, binary);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
