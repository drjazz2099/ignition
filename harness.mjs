#!/usr/bin/env node
/**
 * ignition — Deterministic Rails, Probabilistic Engines (~300 lines)
 *
 * Zero-dependency Node.js state machine wrapping any coding agent:
 *   1. Preconditions: clean git tree, spec present, locked paths hashed.
 *   2. Bounded retry loop: invoke agent inside allowedPaths.
 *   3. Postconditions: revert out-of-bounds edits, gate strictly on exit 0.
 *   4. Checkpoint: commit + trace on green, or save failure log + reset on red.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildPrompt, resolveAdapter } from "./adapters.mjs";

const HARNESS_DIR = ".ignition";
const FEEDBACK_LIMIT = 4000;

function cleanEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runGit(args, cwd) {
  const res = spawnSync("git", args, { cwd, env: cleanEnv(), encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  return {
    exitCode: typeof res.status === "number" ? res.status : 1,
    stdout: (res.stdout || "").trimEnd(),
    output: `${res.stdout || ""}${res.stderr || ""}`.trim(),
  };
}

function runShell(command, cwd) {
  const start = Date.now();
  const res = spawnSync("sh", ["-c", command], { cwd, env: cleanEnv(), encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  return {
    exitCode: typeof res.status === "number" ? res.status : 1,
    output: `${res.stdout || ""}${res.stderr || ""}`.trim(),
    durationMs: Date.now() - start,
  };
}

const norm = (p) => p.replace(/\\/g, "/").replace(/^\.\//, "");
const isMeta = (p) => norm(p) === HARNESS_DIR || norm(p).startsWith(`${HARNESS_DIR}/`);
const matchesPrefix = (rel, prefixes) =>
  prefixes.some((raw) => {
    const p = norm(raw);
    return p.endsWith("/") ? norm(rel).startsWith(p) : norm(rel) === p || norm(rel).startsWith(`${p}/`);
  });

/** Returns all modified, deleted, renamed, and untracked files (excluding .ignition/). */
export function gitChangedFiles(repoDir) {
  const res = runGit(["status", "--porcelain", "-uall"], repoDir);
  if (res.exitCode !== 0) throw new Error(`git status failed: ${res.output}`);
  if (!res.stdout) return [];

  return res.stdout
    .split("\n")
    .filter((l) => l.trim())
    .map((line) => {
      const untracked = line.slice(0, 2) === "??";
      let file = line.slice(3).trim();
      if (file.includes(" -> ")) file = file.split(" -> ").pop().trim();
      if (file.startsWith('"') && file.endsWith('"')) file = file.slice(1, -1);
      return { rel: norm(file), untracked };
    })
    .filter((f) => !isMeta(f.rel));
}

function sha256File(absPath) {
  return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
}

function hashLockedPaths(repoDir, lockedPaths) {
  const hashes = new Map();
  const walk = (abs) => {
    if (fs.statSync(abs).isDirectory()) {
      for (const entry of fs.readdirSync(abs).sort()) walk(path.join(abs, entry));
    } else {
      hashes.set(norm(path.relative(repoDir, abs)), sha256File(abs));
    }
  };
  for (const raw of lockedPaths) {
    const abs = path.resolve(repoDir, raw);
    if (fs.existsSync(abs)) walk(abs);
  }
  return hashes;
}

function findTampered(repoDir, initialHashes) {
  const bad = [];
  for (const [rel, expected] of initialHashes.entries()) {
    const abs = path.resolve(repoDir, rel);
    if (!fs.existsSync(abs) || sha256File(abs) !== expected) bad.push(rel);
  }
  return bad;
}

function revertItems(repoDir, items) {
  const tracked = items.filter((i) => !i.untracked).map((i) => i.rel);
  if (tracked.length > 0) runGit(["checkout", "HEAD", "--", ...tracked], repoDir);
  for (const { rel } of items.filter((i) => i.untracked)) {
    fs.rmSync(path.resolve(repoDir, rel), { recursive: true, force: true });
  }
}

function saveArtifact(repoDir, subdir, filename, content) {
  const dir = path.join(repoDir, HARNESS_DIR, subdir);
  fs.mkdirSync(dir, { recursive: true });
  const full = path.join(dir, filename);
  fs.writeFileSync(full, content, "utf8");
  return norm(path.relative(repoDir, full));
}

function formatFailureMarkdown(trace) {
  const out = [
    `# Ignition Escalation: ${trace.specId}`,
    "",
    `- **Status:** ${trace.status} (${trace.attempts.length}/${trace.maxTries} attempts)`,
    `- **Verify:** \`${trace.verifyCmd}\``,
    `- **Allowed paths:** ${trace.allowedPaths.join(", ")}`,
    `- **Finished:** ${trace.finishedAt}`,
    "",
  ];
  for (const a of trace.attempts) {
    out.push(`## Attempt ${a.attempt} (${a.outcome})`);
    if (a.outOfBounds?.length) out.push(`- Reverted out-of-bounds: ${a.outOfBounds.join(", ")}`);
    if (a.verifyExitCode !== undefined) out.push(`- Verify exit: ${a.verifyExitCode} (${a.verifyDurationMs} ms)`);
    out.push("```text", a.feedback || "(no output)", "```", "");
  }
  return out.join("\n");
}

function loadConfig(repoDir) {
  const cfg = path.join(repoDir, "harness.config.json");
  return fs.existsSync(cfg) ? JSON.parse(fs.readFileSync(cfg, "utf8")) : {};
}

export function runHarness(rawOptions) {
  const repoDir = path.resolve(rawOptions.repoDir || process.cwd());
  const cfg = loadConfig(repoDir);
  if (!rawOptions.specPath) throw new Error("Precondition failed: --spec <path> is required.");

  const absSpec = path.isAbsolute(rawOptions.specPath)
    ? rawOptions.specPath
    : path.resolve(repoDir, rawOptions.specPath);
  if (!fs.existsSync(absSpec)) throw new Error(`Precondition failed: spec not found at ${absSpec}`);
  const specText = fs.readFileSync(absSpec, "utf8").trim();
  if (!specText) throw new Error(`Precondition failed: spec file is empty (${absSpec})`);

  const allowedPaths = rawOptions.allowedPaths?.length ? rawOptions.allowedPaths : cfg.allowedPaths || ["src/"];
  const lockedPaths = rawOptions.lockedPaths?.length ? rawOptions.lockedPaths : cfg.lockedPaths || ["tests/", "package.json"];
  const verifyCmd = rawOptions.verifyCmd || cfg.verifyCmd || "npm test";
  const maxTries = Number(rawOptions.maxTries || cfg.maxTries || 3);
  const adapterName = rawOptions.adapter || cfg.adapter || "claude";
  const commitOnGreen = rawOptions.commitOnGreen ?? cfg.commitOnGreen ?? true;
  const requireChanges = rawOptions.requireChanges ?? true;
  const specId = rawOptions.specId || path.basename(absSpec, path.extname(absSpec));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  // Station 1: Preconditions (fail fast before invoking any model)
  if (runGit(["rev-parse", "--is-inside-work-tree"], repoDir).exitCode !== 0) {
    throw new Error(`Precondition failed: ${repoDir} is not a git repository.`);
  }
  const dirty = gitChangedFiles(repoDir);
  if (dirty.length > 0 && !rawOptions.allowDirty) {
    throw new Error(`Precondition failed: working tree is dirty (${dirty.map((f) => f.rel).join(", ")}).`);
  }
  if (rawOptions.branch) {
    const exists = runGit(["show-ref", "--verify", "--quiet", `refs/heads/${rawOptions.branch}`], repoDir).exitCode === 0;
    if (exists) {
      throw new Error(`Precondition failed: branch '${rawOptions.branch}' already exists. Pass a fresh task branch name.`);
    }
    const co = runGit(["checkout", "-b", rawOptions.branch], repoDir);
    if (co.exitCode !== 0) throw new Error(`Precondition failed: branch checkout failed: ${co.output}`);
  }

  const lockedHashes = hashLockedPaths(repoDir, lockedPaths);
  const adapterFn = resolveAdapter(adapterName, rawOptions.adapterFn);
  const trace = {
    specId,
    specPath: norm(path.relative(repoDir, absSpec)),
    allowedPaths,
    lockedPaths,
    verifyCmd,
    maxTries,
    adapter: typeof rawOptions.adapterFn === "function" ? "custom" : adapterName,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: "running",
    commitSha: null,
    failureLogPath: null,
    tracePath: null,
    attempts: [],
  };

  let feedback = "";

  // Stations 2 & 3: Bounded retry loop + deterministic postconditions
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    const prompt = buildPrompt({ specText, specPath: trace.specPath, allowedPaths, lockedPaths, attempt, maxTries, feedback });
    const agentRes = adapterFn({
      prompt,
      repoDir,
      specPath: absSpec,
      allowedPaths,
      attempt,
      feedback,
      cmd: rawOptions.agentCmd,
      model: rawOptions.model,
    });

    const changed = gitChangedFiles(repoDir);
    const outOfBounds = changed.filter((f) => !matchesPrefix(f.rel, allowedPaths));
    const tampered = findTampered(repoDir, lockedHashes);

    if (outOfBounds.length > 0 || tampered.length > 0) {
      const toRevert = new Map(outOfBounds.map((i) => [i.rel, i]));
      for (const rel of tampered) if (!toRevert.has(rel)) toRevert.set(rel, { rel, untracked: false });
      revertItems(repoDir, [...toRevert.values()]);
      const names = [...toRevert.keys()];
      feedback = `Locked or out-of-bounds paths edited: ${names.join(", ")}. Reverted. Edit ONLY inside: ${allowedPaths.join(", ")}.`;
      trace.attempts.push({ attempt, outcome: "scope_violation", agentExitCode: agentRes.exitCode, outOfBounds: names, feedback });
      continue;
    }

    if (requireChanges && changed.length === 0) {
      feedback = `No changes made inside ${allowedPaths.join(", ")}. Implement the spec before finishing.`;
      trace.attempts.push({ attempt, outcome: "no_changes", agentExitCode: agentRes.exitCode, feedback });
      continue;
    }

    const gate = runShell(verifyCmd, repoDir);
    if (gate.exitCode === 0) {
      trace.attempts.push({
        attempt,
        outcome: "passed",
        agentExitCode: agentRes.exitCode,
        verifyExitCode: 0,
        verifyDurationMs: gate.durationMs,
        changedFiles: changed.map((c) => c.rel),
      });

      // Station 4 (Green): Clean git commit + trace
      if (commitOnGreen) {
        const add = runGit(["add", "--", ...allowedPaths], repoDir);
        if (add.exitCode !== 0) throw new Error(`git add failed: ${add.output}`);
        const msg = `feat(ignition): implement ${specId}\n\nVerified-By: ${verifyCmd}\nAttempts: ${attempt}/${maxTries}`;
        const commit = runGit(["commit", "-m", msg], repoDir);
        if (commit.exitCode !== 0) throw new Error(`git commit failed: ${commit.output}`);
        trace.commitSha = runGit(["rev-parse", "--short", "HEAD"], repoDir).stdout;
      }

      trace.status = "passed";
      trace.finishedAt = new Date().toISOString();
      trace.tracePath = saveArtifact(repoDir, "traces", `${stamp}-${specId}.json`, JSON.stringify(trace, null, 2) + "\n");
      return trace;
    }

    feedback = (gate.output || `Command exited with code ${gate.exitCode}`).slice(-FEEDBACK_LIMIT);
    trace.attempts.push({
      attempt,
      outcome: "verify_failed",
      agentExitCode: agentRes.exitCode,
      verifyExitCode: gate.exitCode,
      verifyDurationMs: gate.durationMs,
      feedback,
    });
  }

  // Station 4 (Red): Save failure log FIRST, then reset & clean only on a clean dedicated task branch
  const currentBranch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoDir).stdout;
  const isProtectedBranch = currentBranch === "main" || currentBranch === "master";
  const canReset = !rawOptions.allowDirty && (Boolean(rawOptions.branch) || !isProtectedBranch);

  trace.status = "escalated";
  trace.finishedAt = new Date().toISOString();
  trace.resetPerformed = canReset;
  trace.failureLogPath = saveArtifact(repoDir, "failures", `${stamp}-${specId}.md`, formatFailureMarkdown(trace));
  trace.tracePath = saveArtifact(repoDir, "traces", `${stamp}-${specId}.json`, JSON.stringify(trace, null, 2) + "\n");
  if (canReset) {
    runGit(["reset", "--hard", "HEAD"], repoDir);
    runGit(["clean", "-fd", "-e", `${HARNESS_DIR}/`], repoDir);
  } else {
    console.error(`[ignition] Skipped destructive reset on '${currentBranch}' (protected or --allow-dirty). Review changes manually.`);
  }
  return trace;
}

function parseArgs(argv) {
  const opts = { allowedPaths: [], lockedPaths: [] };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    const next = () => argv[++i];
    if (f === "--spec") opts.specPath = next();
    else if (f === "--repo") opts.repoDir = next();
    else if (f === "--allow") opts.allowedPaths.push(next());
    else if (f === "--lock") opts.lockedPaths.push(next());
    else if (f === "--verify") opts.verifyCmd = next();
    else if (f === "--max-tries") opts.maxTries = Number(next());
    else if (f === "--adapter") opts.adapter = next();
    else if (f === "--agent-cmd") opts.agentCmd = next();
    else if (f === "--model") opts.model = next();
    else if (f === "--branch") opts.branch = next();
    else if (f === "--no-commit") opts.commitOnGreen = false;
    else if (f === "--allow-dirty") opts.allowDirty = true;
    else if (f === "--help" || f === "-h") opts.help = true;
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.specPath) {
    console.log(
      "Usage: node harness.mjs --spec <spec.md> [--repo <dir>] [--allow src/] [--lock tests/] [--verify \"npm test\"] [--max-tries 3] [--adapter claude|codex|ollama|cmd] [--agent-cmd <cmd>] [--branch <name>] [--no-commit]"
    );
    process.exit(opts.help ? 0 : 2);
  }
  try {
    const res = runHarness(opts);
    if (res.status === "passed") {
      console.log(`PASS (${res.attempts.length}/${res.maxTries})${res.commitSha ? ` · commit ${res.commitSha}` : ""} · trace: ${res.tracePath}`);
      process.exit(0);
    }
    console.error(`ESCALATED after ${res.maxTries} attempts · ${res.resetPerformed ? "tree reset" : "tree kept"} · log: ${res.failureLogPath}`);
    process.exit(1);
  } catch (err) {
    console.error(`HARNESS ERROR: ${err.message}`);
    process.exit(2);
  }
}
