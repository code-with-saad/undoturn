import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/undoturn.mjs', import.meta.url));

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'undoturn-'));
  const project = path.join(base, 'project');
  const home = path.join(base, 'home');
  fs.mkdirSync(project);
  const run = (args, input) =>
    execFileSync(process.execPath, [BIN, ...args], { cwd: project, input: input ?? '', encoding: 'utf8', env: { ...process.env, UNDOTURN_HOME: home, NO_COLOR: '1' } });
  const write = (f, s) => {
    fs.mkdirSync(path.dirname(path.join(project, f)), { recursive: true });
    fs.writeFileSync(path.join(project, f), s);
  };
  const read = (f) => (fs.existsSync(path.join(project, f)) ? fs.readFileSync(path.join(project, f), 'utf8') : null);
  const turn = (agent, fn, prompt = 'do something') => {
    const input = JSON.stringify({ cwd: project, session_id: 's1', prompt, hook_event_name: 'x' });
    const preOut = run(['hook', agent, 'pre'], input);
    fn();
    const postOut = run(['hook', agent, 'post'], input);
    return { preOut, postOut };
  };
  return { base, project, home, run, write, read, turn };
}

test('undo puts back edited, created and deleted files; redo reapplies', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.write('c.txt', 'keep me\n');
  t.turn('codex', () => {
    t.write('a.txt', 'one\ntwo\n');
    t.write('src/new/b.txt', 'new file\n');
    fs.rmSync(path.join(t.project, 'c.txt'));
  });
  const list = t.run(['list']);
  assert.match(list, /#1 .*codex\s+3 files/);
  assert.match(list, /"do something"/);

  t.run(['undo']);
  assert.equal(t.read('a.txt'), 'one\n');
  assert.equal(t.read('src/new/b.txt'), null);
  assert.equal(fs.existsSync(path.join(t.project, 'src')), false, 'empty folders the agent made are removed');
  assert.equal(t.read('c.txt'), 'keep me\n');
  assert.match(t.run(['list']), /\[undone\]/);

  t.run(['redo']);
  assert.equal(t.read('a.txt'), 'one\ntwo\n');
  assert.equal(t.read('src/new/b.txt'), 'new file\n');
  assert.equal(t.read('c.txt'), null);
});

test('files the user changed after the turn are kept unless --force', () => {
  const t = setup();
  t.write('a.txt', 'a0');
  t.write('b.txt', 'b0');
  t.turn('claude', () => {
    t.write('a.txt', 'a1');
    t.write('b.txt', 'b1');
  });
  t.write('a.txt', 'a-user');
  const out = t.run(['undo']);
  assert.match(out, /kept\s+a\.txt/);
  assert.equal(t.read('a.txt'), 'a-user');
  assert.equal(t.read('b.txt'), 'b0');
  t.run(['redo']);
  t.run(['undo', '1', '--force']);
  assert.equal(t.read('a.txt'), 'a0');
});

test('undo a specific older turn only touches that turn', () => {
  const t = setup();
  t.write('a.txt', 'a0');
  t.write('b.txt', 'b0');
  t.turn('codex', () => t.write('a.txt', 'a1'), 'first');
  t.turn('codex', () => t.write('b.txt', 'b1'), 'second');
  t.run(['undo', '1']);
  assert.equal(t.read('a.txt'), 'a0');
  assert.equal(t.read('b.txt'), 'b1');
});

test('bytes are restored exactly: CRLF and binary', () => {
  const t = setup();
  const crlf = Buffer.from('line1\r\nline2\r\n');
  const bin = Buffer.from([0, 255, 13, 10, 1, 2, 3, 0]);
  fs.writeFileSync(path.join(t.project, 'w.txt'), crlf);
  fs.writeFileSync(path.join(t.project, 'img.bin'), bin);
  t.turn('gemini', () => {
    fs.writeFileSync(path.join(t.project, 'w.txt'), 'changed\n');
    fs.writeFileSync(path.join(t.project, 'img.bin'), Buffer.from([9, 9]));
  });
  t.run(['undo']);
  assert.deepEqual(fs.readFileSync(path.join(t.project, 'w.txt')), crlf);
  assert.deepEqual(fs.readFileSync(path.join(t.project, 'img.bin')), bin);
});

test('a turn with no file changes is not recorded; node_modules is ignored', () => {
  const t = setup();
  t.write('a.txt', 'x');
  t.turn('codex', () => t.write('node_modules/pkg/index.js', 'x'));
  assert.match(t.run(['list']), /No turns recorded/);
});

test('hook output: silent on prompt hooks, JSON on stop hooks, JSON always for gemini', () => {
  const t = setup();
  const codex = t.turn('codex', () => t.write('a.txt', '1'));
  assert.equal(codex.preOut, '');
  assert.equal(codex.postOut.trim(), '{}');
  const gem = t.turn('gemini', () => t.write('a.txt', '2'));
  assert.equal(gem.preOut.trim(), '{}');
  assert.equal(gem.postOut.trim(), '{}');
});

test('a broken hook input never fails the agent', () => {
  const t = setup();
  const out = execFileSync(process.execPath, [BIN, 'hook', 'codex', 'post'], {
    cwd: t.project,
    input: 'not json',
    encoding: 'utf8',
    env: { ...process.env, UNDOTURN_HOME: t.home },
  });
  assert.equal(out.trim(), '{}');
});

test('the project own .git is never touched', () => {
  const t = setup();
  execFileSync('git', ['init', '-q'], { cwd: t.project });
  t.write('a.txt', '1');
  const before = fs.readdirSync(path.join(t.project, '.git')).sort().join(',');
  t.turn('codex', () => t.write('a.txt', '2'));
  t.run(['undo']);
  assert.equal(fs.readdirSync(path.join(t.project, '.git')).sort().join(','), before);
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: t.project, encoding: 'utf8' });
  assert.match(status, /\?\? a\.txt/);
  assert.equal(fs.existsSync(path.join(t.project, '.git', 'refs', 'undoturn')), false);
});

test('install merges with existing hooks, is idempotent, and uninstall removes only ours', () => {
  const t = setup();
  for (const agent of ['codex', 'claude', 'gemini']) {
    const file = path.join(t.base, agent + '.json');
    const theirs = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo theirs' }] }] } };
    fs.writeFileSync(file, JSON.stringify(theirs));
    t.run(['install', agent, '--file', file]);
    t.run(['install', agent, '--file', file]);
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const all = JSON.stringify(cfg.hooks);
    assert.equal(cfg.model, 'x');
    assert.equal((all.match(/undoturn\.mjs/g) || []).length, agent === 'codex' ? 4 : 2, agent + ' installs twice without duplicating');
    assert.match(all, /echo theirs/);
    if (agent === 'gemini') assert.ok(cfg.hooks.BeforeAgent[0].matcher === '*');
    else assert.ok(cfg.hooks.UserPromptSubmit);
    t.run(['uninstall', agent, '--file', file]);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(after.hooks, theirs.hooks);
  }
});

test('watch mode records a burst of edits as one turn', async () => {
  const t = setup();
  t.write('a.txt', '0');
  const child = spawn(process.execPath, [BIN, 'watch', '--quiet', '2'], { cwd: t.project, env: { ...process.env, UNDOTURN_HOME: t.home, NO_COLOR: '1' } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const until = async (re, ms) => {
    for (const end = Date.now() + ms; Date.now() < end && !re.test(out); ) await new Promise((r) => setTimeout(r, 200));
  };
  try {
    await until(/Watching/, 15000);
    await new Promise((r) => setTimeout(r, 1500));
    t.write('a.txt', '1');
    t.write('b.txt', 'b');
    await until(/#1/, 20000);
  } finally {
    child.kill();
  }
  assert.match(out, /#1\s+2 file/);
  t.run(['undo']);
  assert.equal(t.read('a.txt'), '0');
  assert.equal(t.read('b.txt'), null);
});
