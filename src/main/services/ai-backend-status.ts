/**
 * Credential checks behind Settings → AI. Subscription logins are owned by the
 * CLIs (Keychain for Claude Code, ~/.codex for Codex), so we ask the same
 * binaries the app spawns rather than guessing from files on disk.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { OPENROUTER_BASE_URL, type AiBackendStatus } from "../../shared/types";
import {
  buildCodexEnv,
  buildEnvWithoutLlmRouting,
  resolveClaudeCodeExecutable,
  resolveCodexExecutable,
} from "./ai-runtime-env";

const execFileAsync = promisify(execFile);

const ClaudeAuthStatusSchema = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().optional(),
  email: z.string().optional(),
  subscriptionType: z.string().optional(),
});

async function claudeStatus(): Promise<AiBackendStatus["claude"]> {
  try {
    const { stdout } = await execFileAsync(
      resolveClaudeCodeExecutable() ?? "claude",
      ["auth", "status"],
      { env: buildEnvWithoutLlmRouting(), timeout: 10_000 },
    );
    const status = ClaudeAuthStatusSchema.parse(JSON.parse(stdout));
    if (!status.loggedIn)
      return { loggedIn: false, detail: "Not logged in. Run `claude` and log in." };
    const plan = status.subscriptionType ? ` (${status.subscriptionType})` : "";
    return { loggedIn: true, detail: `${status.email ?? status.authMethod ?? "Logged in"}${plan}` };
  } catch (error) {
    // `claude auth status` exits non-zero when logged out.
    const msg = error instanceof Error ? error.message : String(error);
    return { loggedIn: false, detail: `Not logged in. Run \`claude\` and log in. (${msg})` };
  }
}

async function codexStatus(): Promise<AiBackendStatus["codex"]> {
  try {
    const { stdout, stderr } = await execFileAsync(
      resolveCodexExecutable() ?? "codex",
      ["login", "status"],
      { env: buildCodexEnv(), timeout: 10_000 },
    );
    // Codex prints the status line on stderr in some versions.
    const line = (stdout || stderr).trim().split("\n")[0] ?? "";
    return { loggedIn: true, detail: line || "Logged in" };
  } catch {
    // `codex login status` exits non-zero when logged out.
    return { loggedIn: false, detail: "Not logged in. Run `codex login`." };
  }
}

export async function getAiBackendStatus(
  openrouterApiKey: string | undefined,
): Promise<AiBackendStatus> {
  const [claude, codex] = await Promise.all([claudeStatus(), codexStatus()]);
  return { openrouter: { configured: Boolean(openrouterApiKey) }, claude, codex };
}

/** Returns an error message, or null when the key is valid. */
export async function validateOpenRouterKey(apiKey: string): Promise<string | null> {
  try {
    const res = await fetch(`${OPENROUTER_BASE_URL}/v1/key`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) return "Invalid OpenRouter API key.";
    if (!res.ok) return `OpenRouter key check failed (HTTP ${res.status}).`;
    return null;
  } catch (error) {
    return `Could not reach OpenRouter: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Run the CLI's own login flow (opens the browser). Returns an error message,
 * or null on success. Subscription credentials stay owned by the CLI.
 */
export async function loginAiBackend(backend: "claude" | "codex"): Promise<string | null> {
  const [cmd, args, env] =
    backend === "claude"
      ? [resolveClaudeCodeExecutable() ?? "claude", ["auth", "login"], buildEnvWithoutLlmRouting()]
      : [resolveCodexExecutable() ?? "codex", ["login"], buildCodexEnv()];
  try {
    await execFileAsync(cmd, args, { env, timeout: 180_000 });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
