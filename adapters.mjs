import { spawnSync } from "node:child_process";

/**
 * Pluggable agent adapters for ignition-harness.
 *
 * Every adapter receives:
 *   { prompt, repoDir, specPath, allowedPaths, attempt, feedback, cmd, model }
 * and returns:
 *   { exitCode, output }
 *
 * The harness never trusts an adapter's prose summary. It only inspects the
 * git diff and exit codes produced after the adapter finishes.
 */

function runCommand(command, args, { cwd, input, env }) {
  const res = spawnSync(command, args, {
    cwd,
    input,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });

  if (res.error) {
    return {
      exitCode: 127,
      output: `Failed to spawn "${command}": ${res.error.message}`,
    };
  }

  const combined = `${res.stdout || ""}${res.stderr || ""}`.trim();
  return {
    exitCode: typeof res.status === "number" ? res.status : 1,
    output: combined,
  };
}

export function buildPrompt({ specText, specPath, allowedPaths, lockedPaths, attempt, maxTries, feedback }) {
  const lines = [
    `You are the Builder agent operating inside a deterministic delivery harness (attempt ${attempt} of ${maxTries}).`,
    "",
    "Hard rules enforced by code after you finish:",
    `- You may ONLY edit or create files inside: ${allowedPaths.join(", ")}`,
    ...(lockedPaths.length > 0
      ? [`- Locked paths (do NOT touch, changes will be reverted): ${lockedPaths.join(", ")}`]
      : []),
    "- Do NOT run git commit; the harness commits only after all checks pass with exit code 0.",
    "",
    `Specification (${specPath}):`,
    "---",
    specText.trim(),
    "---",
  ];

  if (feedback) {
    lines.push(
      "",
      "Previous attempt failed. Fix the root cause inside the allowed paths:",
      "---",
      feedback.trim(),
      "---"
    );
  }

  return lines.join("\n");
}

export function resolveAdapter(name, customFn) {
  if (typeof customFn === "function") return customFn;

  switch (name) {
    case "claude":
      return ({ prompt, repoDir, model }) => {
        const args = ["-p", prompt, "--permission-mode", "acceptEdits"];
        if (model) args.push("--model", model);
        return runCommand("claude", args, { cwd: repoDir });
      };

    case "codex":
      return ({ prompt, repoDir, model }) => {
        const args = ["exec", "--full-auto", prompt];
        if (model) args.push("--model", model);
        return runCommand("codex", args, { cwd: repoDir });
      };

    case "ollama":
      return ({ prompt, repoDir, model }) => {
        const targetModel = model || process.env.IGNITION_OLLAMA_MODEL || "qwen2.5-coder:14b";
        return runCommand("ollama", ["run", targetModel], {
          cwd: repoDir,
          input: prompt,
        });
      };

    case "cmd":
      return ({ prompt, repoDir, cmd, attempt, specPath }) => {
        if (!cmd) {
          return { exitCode: 2, output: "Adapter 'cmd' requires --agent-cmd \"<shell command>\"." };
        }
        return runCommand("sh", ["-c", cmd], {
          cwd: repoDir,
          input: prompt,
          env: {
            IGNITION_PROMPT: prompt,
            IGNITION_ATTEMPT: String(attempt),
            IGNITION_SPEC: specPath,
          },
        });
      };

    default:
      throw new Error(
        `Unknown adapter "${name}". Supported adapters: claude, codex, ollama, cmd (or pass a custom function).`
      );
  }
}
