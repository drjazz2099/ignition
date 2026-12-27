#!/usr/bin/env node
/**
 * Antigravity PreToolUse hook for Ignition.
 *
 * Fast lane by default: if no `.ignition/active-lock.json` exists in the
 * target workspace, immediately allows the tool call.
 *
 * When a lock IS active, hard-denies any file write/edit outside `allowedPaths`
 * or inside `lockedPaths` (such as acceptance tests or package.json).
 */

import fs from "node:fs";
import path from "node:path";

const norm = (p) => p.replace(/\\/g, "/").replace(/^\.\//, "");

function matchesPrefix(relPath, prefixes) {
  const rel = norm(relPath);
  return prefixes.some((raw) => {
    const p = norm(raw);
    return p.endsWith("/") ? rel.startsWith(p) : rel === p || rel.startsWith(`${p}/`);
  });
}

function findLockRoot(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    const lockFile = path.join(dir, ".ignition", "active-lock.json");
    if (fs.existsSync(lockFile)) return { root: dir, lockFile };
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function extractTargetPath(args) {
  if (!args || typeof args !== "object") return null;
  return args.Path || args.TargetFile || args.path || args.filePath || null;
}

function main() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  const input = JSON.parse(raw);
  const args = input?.toolCall?.args || {};
  const target = extractTargetPath(args);
  if (!target) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  const baseDir = input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || process.cwd();
  const absTarget = path.isAbsolute(target) ? path.resolve(target) : path.resolve(baseDir, target);
  const found = findLockRoot(path.dirname(absTarget)) || findLockRoot(baseDir);

  if (!found) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  const lock = JSON.parse(fs.readFileSync(found.lockFile, "utf8"));
  const rel = norm(path.relative(found.root, absTarget));

  // Always allow harness metadata itself (e.g., clearing or updating lock state).
  if (rel === ".ignition" || rel.startsWith(".ignition/")) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  const lockedPaths = Array.isArray(lock.lockedPaths) ? lock.lockedPaths : ["tests/", "package.json"];
  const allowedPaths = Array.isArray(lock.allowedPaths) ? lock.allowedPaths : ["src/"];

  if (matchesPrefix(rel, lockedPaths)) {
    process.stdout.write(
      JSON.stringify({
        decision: "deny",
        reason: `Ignition lock active (${lock.specId || "task"}): "${rel}" is locked. Fix the implementation inside ${allowedPaths.join(", ")} instead.`,
      }) + "\n"
    );
    return;
  }

  if (allowedPaths.length > 0 && !rel.startsWith("..") && !matchesPrefix(rel, allowedPaths)) {
    process.stdout.write(
      JSON.stringify({
        decision: "deny",
        reason: `Ignition lock active (${lock.specId || "task"}): "${rel}" is outside allowed paths (${allowedPaths.join(", ")}).`,
      }) + "\n"
    );
    return;
  }

  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
}

try {
  main();
} catch {
  // Fail open on unexpected parse error to match Antigravity user-hook contract.
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
}
