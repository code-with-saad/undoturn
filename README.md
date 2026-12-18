# undoturn

Undo any AI coding agent turn.

Your agent just rewrote six files and broke the build. `git stash` throws away your own
work too, and Codex no longer has `/undo`
([openai/codex#9203](https://github.com/openai/codex/issues/9203),
[#11626](https://github.com/openai/codex/issues/11626)).

```
undoturn undo
```

That puts back exactly the files the last turn changed. Nothing else.

## Setup (30 seconds)

```
npm i -g undoturn
undoturn install codex      # or: claude, gemini
```

From now on every agent turn is saved. Using Cursor, Aider, opencode or anything else?

```
undoturn watch
```

A pause after a burst of edits counts as one turn.

## Commands

| | |
|---|---|
| `undoturn list` | every turn: agent, prompt, files, +/- lines |
| `undoturn diff 4` | what turn 4 changed |
| `undoturn undo` | undo the last turn |
| `undoturn undo 4` | undo only turn 4, keep everything after it |
| `undoturn redo` | changed your mind |

```
#3   12m ago  codex     2 files +40 -3   "add stripe webhooks"
#4   6m ago   codex     6 files +210 -95 "refactor the auth flow"   [undone]
#5   1m ago   claude    1 file  +4 -1    "fix typo in header"
```

## Safe by design

- **Your edits win.** If you changed a file after the agent did, undo leaves it alone and
  tells you. `--force` overrides.
- **Your git stays clean.** Snapshots live in a shadow repo in `~/.undoturn`, never in
  your project or its `.git`. No commits, no stash, no branches.
- **Byte exact.** Line endings and binary files come back exactly as they were.
- **Never breaks the agent.** Hooks always exit cleanly; problems go to
  `~/.undoturn/error.log`.
- **Zero dependencies.** One file, Node 18+ and git.

## How it works

Before a turn (`UserPromptSubmit` in Codex and Claude Code, `BeforeAgent` in Gemini CLI)
undoturn snapshots the working tree; after the turn (`Stop`, `AfterAgent`) it snapshots
again. The difference is the turn. Your `.gitignore` is respected, and `node_modules`,
build caches and logs are skipped.

`undoturn install` only adds its own two hooks to the agent's config, keeps a backup of
the file, and `undoturn uninstall` removes exactly those hooks. Codex asks you to trust
new hooks once with `/hooks`.

MIT license. Tested live with Claude Code; Codex and Gemini CLI hooks follow their official hook docs.
