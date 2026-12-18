#!/usr/bin/env node
// undoturn: undo any AI coding agent turn.
// Every turn is saved as a commit in a shadow git repo that lives outside the project
// (~/.undoturn/<project-id>/), so the project's own .git is never touched.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const HOME = process.env.UNDOTURN_HOME || path.join(os.homedir(), '.undoturn');
const EXCLUDES = ['node_modules/', '.next/', '.nuxt/', '.svelte-kit/', '.turbo/', '.venv/', 'venv/', '__pycache__/', 'target/', 'coverage/', '.cache/', '*.log', '.DS_Store'];
const AGENTS = ['codex', 'claude', 'gemini'];

// ---------- small helpers ----------

const c = process.stdout.isTTY && !process.env.NO_COLOR
  ? { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m` }
  : { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s };

function fail(msg) {
  console.error('undoturn: ' + msg);
  process.exit(1);
}

function ago(iso) {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}

function blobHash(buf) {
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function projectRoot(dir) {
  try {
    return path.resolve(execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return path.resolve(dir);
  }
}

// ---------- the shadow store ----------

class Store {
  constructor(cwd) {
    this.root = projectRoot(cwd);
    let real = this.root;
    try {
      real = fs.realpathSync.native(this.root);
    } catch {}
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    const id = path.basename(real).replace(/[^\w.-]/g, '_').slice(0, 40) + '-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 10);
    this.dir = path.join(HOME, id);
    this.gitDir = path.join(this.dir, 'git');
    this.stateFile = path.join(this.dir, 'turns.json');
  }

  git(args, opts = {}) {
    return execFileSync('git', ['--git-dir=' + this.gitDir, '--work-tree=' + this.root, '-c', 'core.quotepath=false', ...args], {
      cwd: this.root,
      encoding: opts.buffer ? 'buffer' : 'utf8',
      maxBuffer: 512 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      input: opts.input,
      env: { ...process.env, GIT_AUTHOR_NAME: 'undoturn', GIT_AUTHOR_EMAIL: 'undoturn@localhost', GIT_COMMITTER_NAME: 'undoturn', GIT_COMMITTER_EMAIL: 'undoturn@localhost' },
    });
  }

  init() {
    if (fs.existsSync(path.join(this.gitDir, 'HEAD'))) return;
    fs.mkdirSync(this.dir, { recursive: true });
    execFileSync('git', ['init', '-q', '--bare', this.gitDir]);
    for (const [k, v] of [['core.bare', 'false'], ['core.autocrlf', 'false'], ['core.safecrlf', 'false'], ['core.longpaths', 'true'], ['core.symlinks', 'false'], ['gc.auto', '0']]) this.git(['config', k, v]);
    fs.mkdirSync(path.join(this.gitDir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(this.gitDir, 'info', 'exclude'), EXCLUDES.join('\n') + '\n');
    fs.writeFileSync(path.join(this.dir, 'project.txt'), this.root + '\n');
  }

  load() {
    try {
      return JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch {
      return { root: this.root, turns: [], pending: {}, head: null };
    }
  }

  save(state) {
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, this.stateFile);
  }

  // Saves the working tree. Returns the commit; reuses the last one if nothing changed.
  snapshot(state, message) {
    this.init();
    this.git(['add', '-A', '--ignore-errors', '.']);
    const tree = this.git(['write-tree']).trim();
    if (state.head) {
      const headTree = this.git(['rev-parse', state.head + '^{tree}']).trim();
      if (headTree === tree) return state.head;
    }
    const commit = this.git(['commit-tree', tree, ...(state.head ? ['-p', state.head] : []), '-m', message]).trim();
    this.git(['update-ref', 'refs/undoturn/head', commit]);
    state.head = commit;
    return commit;
  }

  changes(from, to) {
    const out = this.git(['diff', '--no-renames', '--numstat', '-z', from, to]);
    const files = [];
    for (const rec of out.split('\0').filter(Boolean)) {
      const [add, del, ...rest] = rec.split('\t');
      files.push({ path: rest.join('\t'), add: add === '-' ? 0 : Number(add), del: del === '-' ? 0 : Number(del), binary: add === '-' });
    }
    return files;
  }

  blobAt(commit, file) {
    try {
      return this.git(['rev-parse', '--verify', '-q', `${commit}:${file}`]).trim() || null;
    } catch {
      return null;
    }
  }

  currentBlob(file) {
    const p = path.join(this.root, file);
    try {
      return blobHash(fs.readFileSync(p));
    } catch {
      return null;
    }
  }

  writeFrom(commit, file) {
    const p = path.join(this.root, file);
    const blob = this.blobAt(commit, file);
    if (!blob) {
      fs.rmSync(p, { force: true });
      // remove folders the agent created that are now empty
      let d = path.dirname(p);
      while (d.startsWith(this.root) && d !== this.root) {
        try {
          fs.rmdirSync(d);
        } catch {
          break;
        }
        d = path.dirname(d);
      }
      return;
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, this.git(['cat-file', 'blob', blob], { buffer: true }));
  }
}

// ---------- turns ----------

function readHookInput() {
  if (process.stdin.isTTY) return {};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function startTurn(store, { agent, session, prompt }) {
  const state = store.load();
  const pre = store.snapshot(state, `before ${agent} turn`);
  state.pending[session || agent] = { pre, agent, prompt: (prompt || '').slice(0, 300), at: new Date().toISOString() };
  store.save(state);
  return pre;
}

function endTurn(store, { agent, session, prompt }) {
  const state = store.load();
  const key = session || agent;
  const pending = state.pending[key];
  const pre = pending ? pending.pre : state.head;
  const post = store.snapshot(state, `after ${agent} turn`);
  delete state.pending[key];
  let turn = null;
  if (pre && pre !== post) {
    const files = store.changes(pre, post);
    if (files.length) {
      turn = {
        n: (state.turns.at(-1)?.n || 0) + 1,
        agent,
        session: session || null,
        prompt: pending?.prompt || (prompt || '').slice(0, 300),
        at: new Date().toISOString(),
        pre,
        post,
        files,
        undone: null,
      };
      state.turns.push(turn);
    }
  }
  store.save(state);
  return turn;
}

function pickTurn(state, arg, wantUndone) {
  if (arg !== undefined) {
    const t = state.turns.find((t) => t.n === Number(String(arg).replace('#', '')));
    if (!t) fail(`no turn ${arg}. Run "undoturn list".`);
    return t;
  }
  const list = state.turns.filter((t) => (wantUndone ? t.undone : !t.undone));
  if (wantUndone) list.sort((a, b) => Date.parse(a.undone.at) - Date.parse(b.undone.at));
  const t = list.at(-1);
  if (!t) fail(wantUndone ? 'nothing to redo.' : 'no turns recorded yet. Run "undoturn install <agent>" or "undoturn watch".');
  return t;
}

// Moves a turn's files from one side to the other, but only files the user has not touched since.
function swap(store, turn, from, to, force) {
  const done = [];
  const skipped = [];
  for (const f of turn.files) {
    const expected = store.blobAt(from, f.path);
    const now = store.currentBlob(f.path);
    if (now !== expected && !force) {
      skipped.push(f.path);
      continue;
    }
    store.writeFrom(to, f.path);
    done.push(f.path);
  }
  return { done, skipped };
}

// ---------- commands ----------

function cmdHook(agent, phase) {
  // Hooks must never break the agent: always exit 0, log problems to a file.
  const input = readHookInput();
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.env.GEMINI_PROJECT_DIR || process.cwd();
  try {
    const store = new Store(cwd);
    const info = { agent, session: input.session_id || input.sessionId || null, prompt: input.prompt || '' };
    if (phase === 'pre') startTurn(store, info);
    else endTurn(store, info);
  } catch (e) {
    try {
      fs.mkdirSync(HOME, { recursive: true });
      fs.appendFileSync(path.join(HOME, 'error.log'), `${new Date().toISOString()} ${agent} ${phase} ${cwd}: ${e.stack || e}\n`);
    } catch {}
  }
  // Codex wants JSON from Stop hooks, Gemini wants JSON always; plain output on a prompt hook
  // would be added to the agent's context, so the prompt hook stays silent for Codex and Claude.
  if (phase === 'post' || agent === 'gemini') process.stdout.write('{}\n');
}

function cmdList(store, args) {
  const state = store.load();
  const all = args.includes('--all');
  const turns = all ? state.turns : state.turns.slice(-15);
  if (!turns.length) {
    console.log('No turns recorded for ' + store.root);
    console.log(c.dim('Set up: undoturn install codex   (or claude, gemini), or run: undoturn watch'));
    return;
  }
  console.log(c.dim(store.root));
  for (const t of turns) {
    const add = t.files.reduce((s, f) => s + f.add, 0);
    const del = t.files.reduce((s, f) => s + f.del, 0);
    const prompt = t.prompt ? '"' + t.prompt.replace(/\s+/g, ' ').slice(0, 60) + (t.prompt.length > 60 ? '...' : '') + '"' : c.dim('(no prompt)');
    const tag = t.undone ? c.yellow(' [undone]') : '';
    console.log(`${c.bold('#' + t.n).padEnd(14)} ${ago(t.at).padEnd(8)} ${t.agent.padEnd(7)} ${String(t.files.length).padStart(3)} file${t.files.length === 1 ? ' ' : 's'} ${c.green('+' + add)} ${c.red('-' + del)}  ${prompt}${tag}`);
  }
  if (!all && state.turns.length > 15) console.log(c.dim(`... ${state.turns.length - 15} older, see --all`));
}

function cmdDiff(store, arg) {
  const state = store.load();
  const t = pickTurn(state, arg, false);
  console.log(c.bold(`#${t.n} ${t.agent} ${ago(t.at)}`) + (t.prompt ? '  "' + t.prompt.replace(/\s+/g, ' ').slice(0, 80) + '"' : ''));
  process.stdout.write(store.git(['diff', '--no-renames', ...(process.stdout.isTTY ? ['--color'] : []), t.pre, t.post]));
}

function cmdUndo(store, args) {
  const force = args.includes('--force');
  const arg = args.find((a) => !a.startsWith('--'));
  const state = store.load();
  const t = pickTurn(state, arg, false);
  if (t.undone) fail(`turn #${t.n} is already undone. Use "undoturn redo ${t.n}".`);
  const backup = store.snapshot(state, `before undo of #${t.n}`);
  const { done, skipped } = swap(store, t, t.post, t.pre, force);
  t.undone = { at: new Date().toISOString(), backup, skipped };
  store.snapshot(state, `after undo of #${t.n}`);
  store.save(state);
  console.log(`Undid turn #${t.n} (${t.agent}): restored ${done.length} file${done.length === 1 ? '' : 's'}.`);
  for (const f of done) console.log('  ' + c.green('restored') + ' ' + f);
  for (const f of skipped) console.log('  ' + c.yellow('kept    ') + ' ' + f + c.dim('  (changed after the turn; --force to overwrite)'));
  console.log(c.dim(`Changed your mind? undoturn redo ${t.n}`));
}

function cmdRedo(store, args) {
  const force = args.includes('--force');
  const arg = args.find((a) => !a.startsWith('--'));
  const state = store.load();
  const t = pickTurn(state, arg, true);
  if (!t.undone) fail(`turn #${t.n} is not undone.`);
  const { done, skipped } = swap(store, t, t.pre, t.post, force);
  t.undone = null;
  store.snapshot(state, `after redo of #${t.n}`);
  store.save(state);
  console.log(`Redid turn #${t.n} (${t.agent}): ${done.length} file${done.length === 1 ? '' : 's'} back.`);
  for (const f of skipped) console.log('  ' + c.yellow('kept    ') + ' ' + f + c.dim('  (changed since the undo; --force to overwrite)'));
}

function cmdSnap(store, args) {
  const label = args.find((a) => !a.startsWith('--')) || 'manual';
  const state = store.load();
  const before = state.head;
  if (!before) {
    store.snapshot(state, 'baseline');
    store.save(state);
    console.log('Saved a baseline snapshot of ' + store.root);
    return;
  }
  const turn = endTurn(store, { agent: label, session: null, prompt: '' });
  console.log(turn ? `Saved turn #${turn.n}: ${turn.files.length} changed file(s).` : 'Nothing changed since the last snapshot.');
}

async function cmdWatch(store, args) {
  const quiet = Number(args[args.indexOf('--quiet') + 1]) || 4;
  const label = args.includes('--label') ? args[args.indexOf('--label') + 1] : 'watch';
  let state = store.load();
  store.snapshot(state, 'watch start');
  store.save(state);
  console.log(`Watching ${store.root}. A pause of ${quiet}s after changes counts as one turn. Ctrl+C to stop.`);
  let lastTree = store.git(['rev-parse', state.head + '^{tree}']).trim();
  let changedAt = 0;
  setInterval(() => {
    try {
      store.git(['add', '-A', '--ignore-errors', '.']);
      const tree = store.git(['write-tree']).trim();
      if (tree !== lastTree) {
        lastTree = tree;
        changedAt = Date.now();
        return;
      }
      if (changedAt && Date.now() - changedAt >= quiet * 1000) {
        changedAt = 0;
        const turn = endTurn(store, { agent: label, session: null, prompt: '' });
        if (turn) console.log(`#${turn.n}  ${turn.files.length} file(s)  ${turn.files.slice(0, 4).map((f) => f.path).join(', ')}${turn.files.length > 4 ? ', ...' : ''}`);
      }
    } catch (e) {
      console.error(c.red('watch: ' + (e.message || e)));
    }
  }, 1000);
  await new Promise(() => {});
}

// ---------- install ----------

function hookCommand(agent, phase) {
  const node = process.execPath.replace(/\\/g, '/');
  const self = SELF.replace(/\\/g, '/');
  return `"${node}" "${self}" hook ${agent} ${phase}`;
}

function targetFile(agent, args) {
  const i = args.indexOf('--file');
  if (i > -1) return path.resolve(args[i + 1]);
  const project = args.includes('--project');
  const base = process.cwd();
  if (agent === 'codex') return project ? path.join(base, '.codex', 'hooks.json') : path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'hooks.json');
  if (agent === 'claude') return project ? path.join(base, '.claude', 'settings.json') : path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
  return project ? path.join(base, '.gemini', 'settings.json') : path.join(os.homedir(), '.gemini', 'settings.json');
}

const EVENTS = { codex: ['UserPromptSubmit', 'Stop'], claude: ['UserPromptSubmit', 'Stop'], gemini: ['BeforeAgent', 'AfterAgent'] };

function stripOurs(config) {
  if (!config.hooks) return;
  for (const ev of Object.keys(config.hooks)) {
    if (!Array.isArray(config.hooks[ev])) continue;
    config.hooks[ev] = config.hooks[ev]
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !String(h.command || '').includes('undoturn')) }))
      .filter((g) => g.hooks.length);
    if (!config.hooks[ev].length) delete config.hooks[ev];
  }
}

function cmdInstall(args, remove) {
  const agent = args.find((a) => !a.startsWith('--') && AGENTS.includes(a));
  if (!agent) fail(`usage: undoturn ${remove ? 'uninstall' : 'install'} <${AGENTS.join('|')}> [--project] [--file path]`);
  const file = targetFile(agent, args);
  let config = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    try {
      config = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      fail(`${file} is not valid JSON, so it was left alone.`);
    }
    fs.writeFileSync(file + '.undoturn-backup', raw);
  }
  stripOurs(config);
  if (!remove) {
    config.hooks ||= {};
    const [preEv, postEv] = EVENTS[agent];
    for (const [ev, phase] of [[preEv, 'pre'], [postEv, 'post']]) {
      const handler = { type: 'command', command: hookCommand(agent, phase) };
      if (agent === 'codex') {
        handler.commandWindows = handler.command;
        handler.timeout = 60;
      }
      if (agent === 'gemini') handler.name = 'undoturn-' + phase;
      const group = agent === 'gemini' ? { matcher: '*', hooks: [handler] } : { hooks: [handler] };
      (config.hooks[ev] ||= []).push(group);
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  if (remove) return console.log(`Removed undoturn hooks from ${file}`);
  console.log(`Added undoturn hooks to ${file}`);
  if (agent === 'codex') console.log('Codex asks you to trust new hooks once: open Codex and run /hooks.');
  console.log('Every turn is now saved. Undo the last one with: undoturn undo');
}

// ---------- main ----------

const HELP = `undoturn: undo any AI coding agent turn

  undoturn install <codex|claude|gemini> [--project]   save every turn automatically
  undoturn uninstall <codex|claude|gemini> [--project]
  undoturn watch [--quiet 4]       for any other agent or editor: a pause after changes is one turn
  undoturn list [--all]            recorded turns, newest last
  undoturn diff [n]                what turn n changed (default: the last one)
  undoturn undo [n] [--force]      put back the files turn n changed (default: the last one)
  undoturn redo [n] [--force]      reapply an undone turn
  undoturn snap [label]            save a turn by hand
  undoturn where                   where the snapshots for this project live

Files you edited yourself after a turn are never overwritten unless you pass --force.
Snapshots live in ~/.undoturn, never in your project or its .git.`;

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') console.log(HELP);
  else if (cmd === '--version' || cmd === '-v') console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  else if (cmd === 'hook') cmdHook(rest[0] || 'agent', rest[1] === 'pre' ? 'pre' : 'post');
  else if (cmd === 'install') cmdInstall(rest, false);
  else if (cmd === 'uninstall') cmdInstall(rest, true);
  else {
    const store = new Store(process.cwd());
    if (cmd === 'list' || cmd === 'ls') cmdList(store, rest);
    else if (cmd === 'diff') cmdDiff(store, rest[0]);
    else if (cmd === 'undo') cmdUndo(store, rest);
    else if (cmd === 'redo') cmdRedo(store, rest);
    else if (cmd === 'snap') cmdSnap(store, rest);
    else if (cmd === 'watch') await cmdWatch(store, rest);
    else if (cmd === 'where') console.log(store.dir);
    else fail(`unknown command "${cmd}". Run "undoturn help".`);
  }
} catch (e) {
  const msg = e.stderr ? String(e.stderr).trim() : e.message;
  fail(msg || String(e));
}
