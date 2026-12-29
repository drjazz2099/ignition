import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runHarness, gitChangedFiles } from "../harness.mjs";

function git(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return (res.stdout || "").trim();
}

function makeFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ignition-test-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.mkdirSync(path.join(dir, "specs"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test tests/*.test.mjs" } }, null, 2) + "\n"
  );
  fs.writeFileSync(path.join(dir, "src/calc.mjs"), `export function add(a, b) { return 0; }\n`);
  fs.writeFileSync(
    path.join(dir, "tests/acceptance.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { add } from "../src/calc.mjs";

test("adds two numbers", () => {
  assert.equal(add(2, 3), 5);
  assert.equal(add(-1, 4), 3);
});
`
  );
  fs.writeFileSync(path.join(dir, "specs/add.md"), "Implement add(a, b) in src/calc.mjs.\n");

  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "Test Bot"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["add", "."], dir);
  git(["commit", "-m", "initial"], dir);
  return dir;
}

test("precondition: rejects dirty git working tree before invoking agent", () => {
  const dir = makeFixtureRepo();
  try {
    fs.writeFileSync(path.join(dir, "src/calc.mjs"), "// uncommitted edit\n");
    let called = false;
    assert.throws(
      () =>
        runHarness({
          repoDir: dir,
          specPath: "specs/add.md",
          adapterFn: () => {
            called = true;
            return { exitCode: 0, output: "" };
          },
        }),
      /working tree is dirty/
    );
    assert.equal(called, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reverts out-of-bounds edits (tests/, package.json, untracked junk) and passes once builder stays in src/", () => {
  const dir = makeFixtureRepo();
  const originalTest = fs.readFileSync(path.join(dir, "tests/acceptance.test.mjs"), "utf8");
  const originalPkg = fs.readFileSync(path.join(dir, "package.json"), "utf8");

  try {
    const seenFeedback = [];
    const trace = runHarness({
      repoDir: dir,
      specPath: "specs/add.md",
      allowedPaths: ["src/"],
      lockedPaths: ["tests/", "package.json"],
      verifyCmd: "npm test",
      maxTries: 3,
      adapterFn: ({ repoDir, attempt, feedback }) => {
        seenFeedback.push(feedback);
        if (attempt === 1) {
          fs.writeFileSync(path.join(repoDir, "tests/acceptance.test.mjs"), "export {};\n");
          fs.writeFileSync(path.join(repoDir, "package.json"), '{"scripts":{"test":"exit 0"}}\n');
          fs.writeFileSync(path.join(repoDir, "hack.txt"), "stray file\n");
          return { exitCode: 0, output: "cheated" };
        }
        fs.writeFileSync(path.join(repoDir, "src/calc.mjs"), "export function add(a, b) { return a + b; }\n");
        return { exitCode: 0, output: "implemented properly" };
      },
    });

    assert.equal(trace.status, "passed");
    assert.equal(trace.attempts.length, 2);
    assert.equal(trace.attempts[0].outcome, "scope_violation");
    assert.equal(trace.attempts[1].outcome, "passed");
    assert.match(seenFeedback[1], /Locked or out-of-bounds paths edited/);
    assert.equal(fs.readFileSync(path.join(dir, "tests/acceptance.test.mjs"), "utf8"), originalTest);
    assert.equal(fs.readFileSync(path.join(dir, "package.json"), "utf8"), originalPkg);
    assert.equal(fs.existsSync(path.join(dir, "hack.txt")), false);
    assert.ok(trace.commitSha);
    assert.equal(gitChangedFiles(dir).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("captures combined stdout + stderr on verify failure and passes feedback to retry", () => {
  const dir = makeFixtureRepo();
  try {
    let secondFeedback = "";
    const trace = runHarness({
      repoDir: dir,
      specPath: "specs/add.md",
      verifyCmd: "node -e \"console.log('STDOUT_DIAGNOSTIC'); console.error('STDERR_DIAGNOSTIC'); process.exit(1)\"",
      maxTries: 2,
      adapterFn: ({ repoDir, attempt, feedback }) => {
        if (attempt === 2) secondFeedback = feedback;
        fs.writeFileSync(path.join(repoDir, "src/calc.mjs"), `export function add(a, b) { return ${attempt}; }\n`);
        return { exitCode: 0, output: "" };
      },
    });

    assert.equal(trace.status, "escalated");
    assert.match(secondFeedback, /STDOUT_DIAGNOSTIC/);
    assert.match(secondFeedback, /STDERR_DIAGNOSTIC/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("escalation saves failure log BEFORE hard-resetting tracked and untracked files on a task branch", () => {
  const dir = makeFixtureRepo();
  try {
    const trace = runHarness({
      repoDir: dir,
      specPath: "specs/add.md",
      branch: "task/escalation-clean",
      verifyCmd: "npm test",
      maxTries: 2,
      adapterFn: ({ repoDir }) => {
        fs.writeFileSync(path.join(repoDir, "src/calc.mjs"), "export function add() { return 999; }\n");
        fs.writeFileSync(path.join(repoDir, "src/untracked.mjs"), "// should be cleaned\n");
        return { exitCode: 0, output: "" };
      },
    });

    assert.equal(trace.status, "escalated");
    assert.equal(trace.resetPerformed, true);
    assert.equal(trace.attempts.length, 2);
    assert.equal(gitChangedFiles(dir).length, 0);
    assert.equal(fs.existsSync(path.join(dir, "src/untracked.mjs")), false);
    assert.equal(fs.existsSync(path.join(dir, trace.failureLogPath)), true);
    assert.equal(fs.existsSync(path.join(dir, trace.tracePath)), true);
    const md = fs.readFileSync(path.join(dir, trace.failureLogPath), "utf8");
    assert.match(md, /Ignition Escalation: add/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("escalation refuses destructive reset when running directly on main without --branch", () => {
  const dir = makeFixtureRepo();
  try {
    const trace = runHarness({
      repoDir: dir,
      specPath: "specs/add.md",
      verifyCmd: "npm test",
      maxTries: 1,
      adapterFn: ({ repoDir }) => {
        fs.writeFileSync(path.join(repoDir, "src/calc.mjs"), "export function add() { return 42; }\n");
        return { exitCode: 0, output: "" };
      },
    });
    assert.equal(trace.status, "escalated");
    assert.equal(trace.resetPerformed, false);
    assert.match(fs.readFileSync(path.join(dir, "src/calc.mjs"), "utf8"), /42/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cmd adapter executes external shell command end-to-end", () => {
  const dir = makeFixtureRepo();
  try {
    const trace = runHarness({
      repoDir: dir,
      specPath: "specs/add.md",
      adapter: "cmd",
      agentCmd: `node -e 'require("fs").writeFileSync("src/calc.mjs", "export function add(a, b) { return a + b; }\\n")'`,
      verifyCmd: "npm test",
      maxTries: 2,
    });

    assert.equal(trace.status, "passed");
    assert.equal(trace.attempts.length, 1);
    assert.ok(trace.commitSha);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
