---
name: ignition
description: >-
  Enforce deterministic Design-by-Contract rails around coding tasks: lock acceptance
  tests and config paths via PreToolUse hooks, gate completion on exit-code-0 checks
  via the Stop hook, or run the standalone 300-line Ignition CLI harness unattended.
  Use when the user asks to run a task with Ignition, lock acceptance tests before
  coding, wrap an agent in deterministic rails, or turn a recurring slip into a
  permanent zero-token check.
---

# Ignition: Deterministic Rails, Probabilistic Engines

Ignition applies Design by Contract to coding-agent work without turning tiny edits into bureaucracy.

## Choose Your Lane First

- **Fast lane (default):** For five-line copy tweaks, CSS nudges, or throwaway spikes, do **not** activate a lock. Work interactively as normal.
- **Harnessed lane (in-session):** For features, bug fixes on shared services, or acceptance-test-driven work inside Antigravity, activate `.ignition/active-lock.json` so the bundled `PreToolUse` and `Stop` hooks enforce your rails deterministically.
- **Unattended CLI lane:** For repeatable headless runs (with `claude`, `codex`, `ollama`, or any custom CLI), run `harness.mjs` from the plugin root.

## Workflow A: Harnessed Lane Inside Antigravity

1. **Lock the acceptance contract with the user first.**
   Confirm or write the failing acceptance test under `tests/` (or the project's test path) and confirm it fails for the right reason.
2. **Activate the deterministic lock** by writing `.ignition/active-lock.json` in the repository root:

   ```json
   {
     "specId": "short-task-name",
     "allowedPaths": ["src/"],
     "lockedPaths": ["tests/", "package.json"],
     "verifyCmd": "npm test",
     "maxTries": 3,
     "autoUnlock": true
   }
   ```

   While this file exists:
   - The **`PreToolUse`** hook (`hooks/guard-locked-paths.mjs`) deterministically **denies** any write or edit to `lockedPaths` or outside `allowedPaths`.
   - The **`Stop`** hook (`hooks/verify-before-stop.mjs`) runs `verifyCmd` before you finish. If it exits non-zero, it injects the combined `stdout + stderr` back and forces continuation up to `maxTries`. On exit `0`, it auto-removes `.ignition/active-lock.json`.
3. **Implement strictly inside `allowedPaths`** until `verifyCmd` exits `0`.
4. **If `maxTries` is exhausted**, stop cleanly, summarise what failed, and ask the user before widening scope or unlocking tests.

## Workflow B: Unattended CLI Harness

Run the standalone ~300-line Node.js state machine directly:

```bash
node "$PLUGIN_ROOT/harness.mjs" \
  --repo . \
  --spec specs/task.md \
  --allow src/ \
  --lock tests/ \
  --lock package.json \
  --verify "npm test" \
  --max-tries 3 \
  --branch task/my-feature \
  --adapter claude
```

To try the self-contained offline demo (zero API keys):

```bash
node "$PLUGIN_ROOT/demo.mjs"
```

## Workflow C: Turning a Recurring Slip Into a Permanent $0 Check

When an agent repeats the same mistake twice:
1. Write a tiny standalone check script (15–30 lines) plus one unit test proving it catches the failure.
2. Wire it into the repo's `verifyCmd` (for example `npm run lint && npm test`).
3. Never rely on prompt wording alone for a rule plain code can guarantee.
