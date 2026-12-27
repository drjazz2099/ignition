# ignition

**Deterministic rails for probabilistic coding agents**, written in roughly 300 lines of plain, zero-dependency Node.js.

Handing a coding agent a linter, a test runner, and `git` is like leaving a breathalyser in the glovebox: the instrument is solid, yet you are still trusting the driver to use it. `ignition` wires those checks straight into the ignition. Plain code owns every state transition, confines the agent to allowed paths, refuses to commit unless checks exit `0`, and pulls the andon cord after a bounded number of retries.

Companion repository to [Deterministic Rails, Probabilistic Engines: Your First AI Harness in 300 Lines](https://jazzkang.ch/insights/deterministic-rails-probabilistic-engines).

## What It Enforces

1. **Preconditions (before burning a single token):** verifies a clean git working tree, checks that the spec file exists and is non-empty, optionally creates an isolated task branch, and SHA-256 hashes every locked path (`tests/`, `package.json`, or any path you pass via `--lock`).
2. **Bounded retry loop (`--max-tries 3`):** invokes your chosen agent CLI inside a box and passes only the tail of combined `stdout + stderr` back on retry.
3. **Hard postconditions:**
   - Detects and immediately reverts any tracked or untracked edits outside `--allow` paths (stopping agents from loosening acceptance tests or modifying `package.json`).
   - Rejects empty no-op runs.
   - Advances **only** when `--verify` exits with code `0`, ignoring whatever prose the agent prints.
4. **Clean checkpoint or safe escalation:**
   - **On green:** stages only allowed paths, creates a traceable git commit, and writes a structured JSON run trace in `.ignition/traces/`.
   - **On red (after max retries):** saves a Markdown failure report in `.ignition/failures/` first, then runs `git reset --hard HEAD` and `git clean -fd -e .ignition/` so the branch stays spotless while the failure log is preserved for a human.

## Quick Start (Zero API Keys)

Requires Node.js 20 or later. Zero npm dependencies.

```bash
git clone https://github.com/drjazz2099/ignition.git
cd ignition

# Run the self-contained offline demo (no API keys needed)
npm run demo

# Run the automated contract test suite
npm test
```

The offline demo creates two temporary git repositories and demonstrates:
- **Scenario 1:** a builder tries to cheat by weakening `tests/acceptance.test.mjs`, gets caught and reverted on attempt 1, fails Swiss 5-rappen rounding on attempt 2, reads the test output, and lands a clean green commit on attempt 3.
- **Scenario 2:** a stuck builder fails three times, triggers escalation, preserves the Markdown failure log in `.ignition/failures/`, and cleans every modified and untracked file back to `HEAD`.

## Running Against a Real Repository

Drop a spec file in your repository (plus a failing acceptance test under `tests/`) and run:

```bash
# Using Claude Code CLI
node /path/to/ignition/harness.mjs \
  --repo /path/to/your-project \
  --spec specs/fix-rounding.md \
  --allow src/ \
  --lock tests/ \
  --lock package.json \
  --verify "npm run typecheck && npm test" \
  --branch task/fix-rounding \
  --adapter claude

# Using Codex CLI
node /path/to/ignition/harness.mjs --spec specs/fix.md --adapter codex

# Using local Ollama
node /path/to/ignition/harness.mjs --spec specs/fix.md --adapter ollama --model qwen2.5-coder:14b

# Using any custom script or CLI agent
node /path/to/ignition/harness.mjs \
  --spec specs/fix.md \
  --adapter cmd \
  --agent-cmd "./scripts/my-agent.sh"
```

You can also place a `harness.config.json` in the root of your target repository (see [examples/harness.config.json](examples/harness.config.json)). CLI flags override config values.

## Using as an Antigravity Plugin

`ignition` ships as a native Antigravity plugin (`plugin.json`, `hooks.json`, and `skills/ignition/SKILL.md`), bringing the exact same Design-by-Contract rails straight into interactive Antigravity sessions:

- **Global install (all workspaces):**

```bash
ln -s /path/to/ignition ~/.gemini/config/plugins/ignition
```

- **Per-repository install (shared via git):** copy or vendor the repository into `.agents/plugins/ignition/` inside your project.

### How the Plugin Hooks Work

Fast lane stays the default: whenever a workspace has **no** `.ignition/active-lock.json`, both hooks immediately allow normal editing and stopping with zero friction.

When you start a harnessed task and create `.ignition/active-lock.json`:
- **`PreToolUse` (`hooks/guard-locked-paths.mjs`):** hard-denies any file write or edit inside `lockedPaths` or outside `allowedPaths` before a single byte changes.
- **`Stop` (`hooks/verify-before-stop.mjs`):** runs `verifyCmd` before the turn finishes. If it exits non-zero, it feeds the combined `stdout + stderr` back and forces continuation up to `maxTries`. On exit `0`, it auto-clears the lock.

## Files

- `harness.mjs`: the complete zero-dependency deterministic state machine (~320 lines).
- `adapters.mjs`: pluggable CLI wrappers (`claude`, `codex`, `ollama`, `cmd`, or programmatic `adapterFn`).
- `plugin.json`, `hooks.json`, `hooks/`, `skills/ignition/SKILL.md`: native Antigravity plugin manifest, `PreToolUse` path lock, `Stop` verify gate, and skill runbook.
- `demo.mjs`: runnable two-scenario offline demo.
- `tests/`: `node:test` suites covering both the standalone harness and Antigravity lifecycle hooks.

## Licence

MIT (c) 2026 Jazz Kang.
