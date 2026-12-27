#!/usr/bin/env node
/**
 * Antigravity Stop hook for Ignition.
 *
 * Fast lane by default: if no `.ignition/active-lock.json` exists in the
 * workspace, allows the agent to stop immediately.
 *
 * When a lock IS active (and terminationReason === "NO_TOOL_CALL"):
 *   - Runs lock.verifyCmd and checks exit code 0.
 *   - On exit 0: clears the lock (if autoUnlock !== false) and lets the agent finish.
 *   - On non-zero exit: increments attempt count; if <= maxTries, returns
 *     {"decision": "continue", "reason": "..."} with combined stdout + stderr.
 *     Once maxTries is exhausted, stops forcing continuation so a human can step in.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const FEEDBACK_LIMIT = 3000;

function findLockRoot(startDir) {
  if (!startDir) return null;
  let dir = path.resolve(startDir);
  while (true) {
    const lockFile = path.join(dir, ".ignition", "active-lock.json");
    if (fs.existsSync(lockFile)) return { root: dir, lockFile };
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function cleanEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function main() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    process.stdout.write(JSON.stringify({ decision: "stop" }) + "\n");
    return;
  }

  const input = JSON.parse(raw);

  // Only gate normal turn completions; never trap errors, cancellations, or budget stops.
  if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    process.stdout.write(JSON.stringify({ decision: "stop" }) + "\n");
    return;
  }

  const candidates = [input.cwd, ...(Array.isArray(input.workspacePaths) ? input.workspacePaths : [])].filter(Boolean);
  let found = null;
  for (const c of candidates) {
    found = findLockRoot(c);
    if (found) break;
  }

  if (!found) {
    process.stdout.write(JSON.stringify({ decision: "stop" }) + "\n");
    return;
  }

  const lock = JSON.parse(fs.readFileSync(found.lockFile, "utf8"));
  const verifyCmd = lock.verifyCmd;
  if (!verifyCmd) {
    process.stdout.write(JSON.stringify({ decision: "stop" }) + "\n");
    return;
  }

  const maxTries = Number(lock.maxTries || 3);
  const attempts = Number(lock.attempts || 0);

  const res = spawnSync("sh", ["-c", verifyCmd], {
    cwd: found.root,
    env: cleanEnv(),
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });

  if (res.status === 0) {
    if (lock.autoUnlock !== false) {
      fs.rmSync(found.lockFile, { force: true });
    }
    process.stdout.write(JSON.stringify({ decision: "stop" }) + "\n");
    return;
  }

  const nextAttempt = attempts + 1;
  lock.attempts = nextAttempt;
  fs.writeFileSync(found.lockFile, JSON.stringify(lock, null, 2) + "\n", "utf8");

  if (nextAttempt >= maxTries) {
    process.stdout.write(JSON.stringify({ decision: "stop" }) + "\n");
    return;
  }

  const combined = `${res.stdout || ""}${res.stderr || ""}`.trim().slice(-FEEDBACK_LIMIT);
  process.stdout.write(
    JSON.stringify({
      decision: "continue",
      reason: `Ignition Stop gate failed (attempt ${nextAttempt}/${maxTries}, exit ${res.status ?? 1}) for "${verifyCmd}". Fix inside ${(lock.allowedPaths || ["src/"]).join(", ")} and re-verify:\n\n${combined}`,
    }) + "\n"
  );
}

try {
  main();
} catch {
  process.stdout.write(JSON.stringify({ decision: "stop" }) + "\n");
}
