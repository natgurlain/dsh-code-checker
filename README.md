<div align="center">

<img src="icon.svg" width="96" alt="">

# dsh-code-checker

**The agent sees the errors its edit introduced, in the result of that edit.**<br>
Type errors, undefined names and missing imports, found by the checker your project already has.

[![npm](https://img.shields.io/npm/v/%40natgurlain%2Fdsh-code-checker?label=npm)](https://www.npmjs.com/package/@natgurlain/dsh-code-checker)
[![CI](https://github.com/natgurlain/dsh-code-checker/actions/workflows/ci.yml/badge.svg)](https://github.com/natgurlain/dsh-code-checker/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-0.2.3--alpha.4-success)

[Quick start](#quick-start) · [What is checked](#what-is-checked) · [Delay](#delay) · [Safety](#safety) · [Configuration](#configuration) · [Limits](#limits)

</div>

---

```text
The file /work/shop/src/cart.ts has been updated successfully.
This change introduced 2 errors (TypeScript 6.0.3):
src/cart.ts:14:9 TS2322: Type 'string' is not assignable to type 'number'.
src/cart.ts:21:3 TS2304: Cannot find name 'formatPrice'.
```

<sub>What the model reads after an <code>edit</code>. Without new errors the result is exactly what DSH wrote.</sub>

## Why

- **Found at once.** The agent fixes a wrong type in its next step, not after a build at the end.
- **Only its own errors.** Errors that were there before the edit are never listed, so an old project does not flood the conversation.
- **Short.** One line per error with file, line and column, eight at most.
- **Never in the way.** A check has a time limit, and nothing that goes wrong in it can fail an edit.
- **Nothing to set up.** It uses the project's own checker and is silent where there is none. It installs and downloads nothing.

## Quick start

In the DeepSeek Harness app, open **Plugins → Add plugin**, enter `@natgurlain/dsh-code-checker` and install. For `dsh web`:

```sh
dsh plugin --profile web add @natgurlain/dsh-code-checker
```

Restart DSH. There is nothing else to do.

<details>
<summary><b>Install from a checkout</b></summary>

You need Node.js 24.9+ and pnpm.

```sh
git clone https://github.com/natgurlain/dsh-code-checker.git && cd dsh-code-checker
pnpm install && pnpm run build
dsh plugin --profile web add -w "@natgurlain/dsh-code-checker@link:$PWD"
```

</details>

## What is checked

The files that a successful `edit`, `write` or `apply_patch` changed, with:

| Language | Checker | Used when |
|---|---|---|
| TypeScript, JavaScript | the project's `typescript` (7, and earlier versions with a JavaScript compiler) | it is in `node_modules` and a `tsconfig.json` or `jsconfig.json` covers the file |
| Python | pyright 1.1.398 or later, or basedpyright 1.28.2 or later | it is in the project's `node_modules` or `.venv` |
| Python, without pyright | mypy, and ruff for undefined names and syntax errors | they are in the project's `.venv` |

A Python checker on your `PATH` is used when the project's files set it up, for example with `[tool.mypy]` in `pyproject.toml`. The `pyright` package from PyPI only downloads the real one on its first run; the plugin never runs it, and uses the downloaded copy once it is there.

The project's own settings decide what is an error. Warnings, style rules and "declared but never used" are left out: an import is always unused until the next edit uses it.

**How old errors are told apart.** DSH's tools return a file's text before and after the edit. The checker looks at both, and an error counts as old when the same one was reported on the same unchanged line, or anywhere else in the file.

When DSH works on another machine over SSH with [dsh-remote](https://github.com/natgurlain/dsh-remote), the plugin runs there, next to the files.

## Delay

Starting a compiler for every edit would take seconds, so one stays running per project and re-reads only what changed. It starts when the agent first reads a source file, and stops after ten minutes without use.

How long an edit waited for its check, on a two-core Linux machine:

| Project | Checker | Starting, once | Each edit (median) | Slowest edit |
|---|---|---|---|---|
| this plugin | TypeScript 6.0.3 | 2.3 s | 0.14 s | 0.19 s |
| TypeORM, 3,300 files in one `tsconfig.json` | TypeScript 6.0.3 | 5.6 s | 0.37 s | 0.91 s |
| the same | TypeScript 7.0.2 | 1.6 s | 0.15 s | 0.37 s |

An edit never waits longer than `timeLimitMs`, two seconds by default. When a check does not finish in time, the result stays as it is, and the conversation's next check covers that edit too. On a machine that is busy with other work these times grow several times over, and more checks run out of time.

Measure your own project with `node scripts/measure.mjs <folder> <file> [<file> ...]`. It changes nothing there.

## Safety

A project's checker is code from that project: whoever wrote the project decides what `node_modules/typescript` does. DSH already has an answer to running such code, the sandbox around the agent's shell commands, and the plugin stays inside it:

- A checker runs in DSH's sandbox in **read-only** mode, whatever the conversation may do. It cannot change your files, even with full access. Mypy needs a place for its cache and gets a private temporary folder, removed when it stops.
- Where DSH cannot sandbox a command, it refuses to run it, and the plugin refuses too. Only in a conversation with **full access**, whose commands DSH runs without a sandbox anyway, does the checker then run without one.
- An agent that has no tool to run programs gets no checks.
- A file outside the conversation's workspace is checked only with full access.
- Your keys are not passed on: the process gets the same cleaned-up environment as DSH's own commands.

DSH's sandbox limits writing, not reading or the network. A checker can therefore read files and open connections, like any command the agent runs. It also starts without asking, in conversations where you approve or review the agent's commands one by one. If you open projects you do not trust that far, turn the plugin off.

TypeScript's own habit of installing missing type packages is turned off, and plugins named in `tsconfig.json` are not loaded. Plugins named in mypy's settings are, because mypy's results depend on them.

## Configuration

Set these in `cordis.patch.yml` or in the profile's plugin settings.

| Key | Default | |
|---|---|---|
| `timeLimitMs` | `2000` | the longest an edit may wait for its check, in milliseconds |
| `maxErrors` | `8` | how many errors one result lists; the rest is a count |
| `typescript` | `true` | check TypeScript and JavaScript |
| `python` | `true` | check Python |
| `warmUp` | `true` | start the checker when the agent reads a source file; with `false` it starts at the first edit, which is then usually not checked in time |
| `idleMinutes` | `10` | stop a checker that was not used for this long |

## Limits

- Only the changed files are checked. Renaming a function shows no errors in the files that still use the old name; a full check at the end is still worth it.
- A check that ran out of time is made up for by the next edit. If there is no next edit, its errors are not shown.
- A file that no `tsconfig.json` covers is not checked. In many projects that includes the tests.
- JavaScript gets type errors only with `checkJs` or `// @ts-check`.
- Projects that use Yarn without a `node_modules` folder are not supported, nor are Vue, Svelte and other files that contain TypeScript.
- Edits made by shell commands are not checked.
- With pyright and without a `.venv`, missing packages are not reported, because every package would look missing.
- A running checker holds the project in memory: about 750 MB for TypeORM with TypeScript 6. At most four run at a time.
- Files changed in another environment that DSH itself connects to are not checked. Windows is not supported: the plugin does nothing there.

## Development

```sh
pnpm install
python3 -m venv .venv-test && .venv-test/bin/pip install mypy ruff   # optional, for the mypy and ruff tests
pnpm run typecheck
pnpm test            # vitest, with real TypeScript 6 and 7, pyright, mypy and ruff
pnpm run build
pnpm run smoke       # the built plugin in a real DSH with a temporary home and a stand-in model
```

Releases: bump `package.json`, push a `vX.Y.Z` tag, and the release workflow tests, attests and publishes to npm through trusted publishing.

## More DSH plugins

| | Plugin | What it does |
|---|---|---|
| <img src="https://github.com/natgurlain/dsh-browser-agent/blob/main/packages/browser/bridge-browser/icon.svg?raw=true" width="36" alt=""> | [**dsh-browser-agent**](https://github.com/natgurlain/dsh-browser-agent) | An AI agent for your real browser that asks before it acts |
| <img src="https://github.com/natgurlain/dsh-dreaming/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-dreaming**](https://github.com/natgurlain/dsh-dreaming) | Turns past sessions into reviewed, versioned memory while you're idle |
| <img src="https://github.com/natgurlain/dsh-remote/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-remote**](https://github.com/natgurlain/dsh-remote) | Work on a remote machine over SSH; keys and models stay local |
| <img src="https://github.com/natgurlain/dsh-token-usage/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-token-usage**](https://github.com/natgurlain/dsh-token-usage) | Where your tokens go, by day, model, project and session |
| <img src="https://github.com/natgurlain/dsh-free-web-search/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-free-web-search**](https://github.com/natgurlain/dsh-free-web-search) | `web_search` without paying for a search API |
| <img src="https://github.com/natgurlain/dsh-self-context/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-self-context**](https://github.com/natgurlain/dsh-self-context) | The agent keeps a working graph and folds finished steps, so long tasks fit in context |
| <img src="https://github.com/natgurlain/dsh-prompt-improver/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-prompt-improver**](https://github.com/natgurlain/dsh-prompt-improver) | An Improve button for the composer that knows your project's files |
| <img src="https://github.com/natgurlain/dsh-health-check/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-health-check**](https://github.com/natgurlain/dsh-health-check) | One page showing whether models, plugins, SSH hosts and the browser work |
| <img src="https://github.com/natgurlain/dsh-backup-model/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-backup-model**](https://github.com/natgurlain/dsh-backup-model) | When a model server can't be reached, requests go to a model you chose |
| <img src="https://github.com/natgurlain/dsh-approvals-relay/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-approvals-relay**](https://github.com/natgurlain/dsh-approvals-relay) | Approval cards that reach you, with Mac and phone notifications |
| <img src="https://github.com/natgurlain/dsh-dev-ports/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-dev-ports**](https://github.com/natgurlain/dsh-dev-ports) | Agents take ports from your machine's registry and hand you friendly URLs |
| <img src="https://github.com/natgurlain/dsh-queue-keeper/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-queue-keeper**](https://github.com/natgurlain/dsh-queue-keeper) | Queued messages survive restarts |

## License

[MIT](LICENSE) © 2026 Nat Gurlain
