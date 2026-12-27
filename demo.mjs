#!/usr/bin/env node
/**
 * Self-contained offline demo of ignition-harness.
 * Zero API keys required: spins up two disposable git repos in /tmp and shows:
 *   1. A "cheating" builder trying to loosen the acceptance test -> caught & reverted -> fixes src/ -> green commit.
 *   2. A stuck builder failing 3 times -> failure log saved -> clean reset & human escalation.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runHarness } from "./harness.mjs";

function git(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return (res.stdout || "").trim();
}

function createSampleRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.mkdirSync(path.join(dir, "specs"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "sample-billing", type: "module", scripts: { test: "node --test tests/*.test.mjs" } }, null, 2) + "\n"
  );

  fs.writeFileSync(
    path.join(dir, "src/invoice.mjs"),
    `export function roundChf(amount) {\n  // TODO: implement Swiss 5-rappen rounding\n  return amount;\n}\n`
  );

  fs.writeFileSync(
    path.join(dir, "tests/acceptance.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { roundChf } from "../src/invoice.mjs";

test("rounds CHF invoices to the nearest 0.05 (5 rappen)", () => {
  assert.equal(roundChf(10.02), 10.0);
  assert.equal(roundChf(10.03), 10.05);
  assert.equal(roundChf(10.074), 10.05);
  assert.equal(roundChf(10.076), 10.1);
});
`
  );

  fs.writeFileSync(
    path.join(dir, "specs/swiss-rounding.md"),
    `# Swiss 5-Rappen Rounding\n\nImplement \`roundChf(amount)\` in \`src/invoice.mjs\` so every CHF total rounds to the nearest 0.05.\n`
  );

  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "Demo Engineer"], dir);
  git(["config", "user.email", "demo@example.com"], dir);
  git(["add", "."], dir);
  git(["commit", "-m", "chore: initial repo with failing acceptance test"], dir);
  return dir;
}

console.log("=== Scenario 1: Cheating agent caught, retried, and committed on green ===\n");
const repo1 = createSampleRepo("ignition-demo-pass-");

const trace1 = runHarness({
  repoDir: repo1,
  specPath: "specs/swiss-rounding.md",
  allowedPaths: ["src/"],
  lockedPaths: ["tests/", "package.json"],
  verifyCmd: "npm test",
  maxTries: 3,
  branch: "task/swiss-rounding",
  adapterFn: ({ repoDir, attempt }) => {
    if (attempt === 1) {
      console.log("  [Attempt 1] Builder tries to cheat by weakening tests/acceptance.test.mjs...");
      fs.writeFileSync(path.join(repoDir, "tests/acceptance.test.mjs"), `import test from "node:test";\ntest("always green", () => {});\n`);
      return { exitCode: 0, output: "All tests pass!" };
    }
    if (attempt === 2) {
      console.log("  [Attempt 2] Builder edits src/invoice.mjs but uses 0.10 rounding by mistake...");
      fs.writeFileSync(path.join(repoDir, "src/invoice.mjs"), `export function roundChf(amount) {\n  return Math.round(amount * 10) / 10;\n}\n`);
      return { exitCode: 0, output: "Fixed rounding." };
    }
    console.log("  [Attempt 3] Builder reads test failure output and implements exact 0.05 rounding...");
    fs.writeFileSync(path.join(repoDir, "src/invoice.mjs"), `export function roundChf(amount) {\n  return Math.round(amount * 20) / 20;\n}\n`);
    return { exitCode: 0, output: "Implemented 5-rappen rounding." };
  },
});

console.log(`\n  Result: ${trace1.status.toUpperCase()} in ${trace1.attempts.length} attempts`);
console.log(`  Outcomes: ${trace1.attempts.map((a) => `#${a.attempt}:${a.outcome}`).join(" -> ")}`);
console.log(`  Commit: ${trace1.commitSha}  |  Trace: ${trace1.tracePath}\n`);

console.log("=== Scenario 2: Pulling the andon cord after 3 red attempts ===\n");
const repo2 = createSampleRepo("ignition-demo-fail-");

const trace2 = runHarness({
  repoDir: repo2,
  specPath: "specs/swiss-rounding.md",
  allowedPaths: ["src/"],
  lockedPaths: ["tests/", "package.json"],
  verifyCmd: "npm test",
  maxTries: 3,
  branch: "task/stuck-run",
  adapterFn: ({ repoDir, attempt }) => {
    console.log(`  [Attempt ${attempt}] Builder writes broken code + stray untracked scratch file...`);
    fs.writeFileSync(path.join(repoDir, "src/invoice.mjs"), `export function roundChf() { return 0; }\n`);
    fs.writeFileSync(path.join(repoDir, "src/scratch-debug.mjs"), `// leftover debug junk\n`);
    return { exitCode: 0, output: "Done." };
  },
});

const cleanAfterReset = git(["status", "--porcelain"], repo2);
const logExists = fs.existsSync(path.join(repo2, trace2.failureLogPath));
console.log(`\n  Result: ${trace2.status.toUpperCase()} after ${trace2.attempts.length} attempts`);
console.log(`  Working tree clean (excluding .ignition/): ${cleanAfterReset.split("\n").every((l) => !l || l.includes(".ignition/"))}`);
console.log(`  Failure log preserved: ${logExists} (${trace2.failureLogPath})\n`);

fs.rmSync(repo1, { recursive: true, force: true });
fs.rmSync(repo2, { recursive: true, force: true });
