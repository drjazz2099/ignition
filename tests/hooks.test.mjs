import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUARD_HOOK = path.join(ROOT, "hooks/guard-locked-paths.mjs");
const STOP_HOOK = path.join(ROOT, "hooks/verify-before-stop.mjs");

function runHook(scriptPath, payload) {
  const res = spawnSync("node", [scriptPath], {
    cwd: ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `Hook exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function makeTempWorkspace(lockObj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ignition-hook-"));
  if (lockObj) {
    fs.mkdirSync(path.join(dir, ".ignition"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".ignition/active-lock.json"), JSON.stringify(lockObj, null, 2));
  }
  return dir;
}

test("PreToolUse hook stays in fast lane (allows) when no active-lock.json exists", () => {
  const dir = makeTempWorkspace(null);
  try {
    const out = runHook(GUARD_HOOK, {
      hookEventName: "PreToolUse",
      cwd: dir,
      workspacePaths: [dir],
      toolCall: { name: "edit_file", args: { Path: path.join(dir, "tests/acceptance.test.mjs") } },
    });
    assert.equal(out.decision, "allow");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PreToolUse hook denies lockedPaths and out-of-bounds edits when lock is active, allows src/", () => {
  const dir = makeTempWorkspace({
    specId: "swiss-rounding",
    allowedPaths: ["src/"],
    lockedPaths: ["tests/", "package.json"],
  });
  try {
    const denyTest = runHook(GUARD_HOOK, {
      hookEventName: "PreToolUse",
      cwd: dir,
      toolCall: { name: "edit_file", args: { Path: path.join(dir, "tests/acceptance.test.mjs") } },
    });
    assert.equal(denyTest.decision, "deny");
    assert.match(denyTest.reason, /is locked/);

    const denyPkg = runHook(GUARD_HOOK, {
      hookEventName: "PreToolUse",
      cwd: dir,
      toolCall: { name: "write_file", args: { Path: path.join(dir, "package.json") } },
    });
    assert.equal(denyPkg.decision, "deny");

    const denyOutside = runHook(GUARD_HOOK, {
      hookEventName: "PreToolUse",
      cwd: dir,
      toolCall: { name: "write_file", args: { Path: path.join(dir, "scripts/hack.mjs") } },
    });
    assert.equal(denyOutside.decision, "deny");
    assert.match(denyOutside.reason, /outside allowed paths/);

    const allowSrc = runHook(GUARD_HOOK, {
      hookEventName: "PreToolUse",
      cwd: dir,
      toolCall: { name: "edit_file", args: { Path: path.join(dir, "src/invoice.mjs") } },
    });
    assert.equal(allowSrc.decision, "allow");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Stop hook forces continue on failing verifyCmd, stops after maxTries, and auto-unlocks on exit 0", () => {
  const dir = makeTempWorkspace({
    specId: "demo-stop",
    allowedPaths: ["src/"],
    verifyCmd: "node -e \"console.log('ASSERT_FAIL'); process.exit(1)\"",
    maxTries: 2,
    autoUnlock: true,
  });
  try {
    // Attempt 1 fails -> forces continuation with combined output
    const out1 = runHook(STOP_HOOK, {
      hookEventName: "Stop",
      cwd: dir,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(out1.decision, "continue");
    assert.match(out1.reason, /ASSERT_FAIL/);

    // Attempt 2 reaches maxTries (2) -> stops forcing continuation so human can intervene
    const out2 = runHook(STOP_HOOK, {
      hookEventName: "Stop",
      cwd: dir,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(out2.decision, "stop");

    // Passing verifyCmd auto-unlocks and allows stop
    fs.writeFileSync(
      path.join(dir, ".ignition/active-lock.json"),
      JSON.stringify({ specId: "demo-stop", verifyCmd: "node -e \"process.exit(0)\"", maxTries: 3, autoUnlock: true })
    );
    const outPass = runHook(STOP_HOOK, {
      hookEventName: "Stop",
      cwd: dir,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(outPass.decision, "stop");
    assert.equal(fs.existsSync(path.join(dir, ".ignition/active-lock.json")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
