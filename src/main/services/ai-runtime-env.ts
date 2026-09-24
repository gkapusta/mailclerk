/**
 * Process-spawning details shared by everything that drives the Claude Code
 * CLI (Agent SDK) or the Codex CLI (Codex SDK): the agent providers in the
 * agent worker, and the one-shot subscription calls in llm-service.
 *
 * The routing rule lives here so both paths agree on it: which env vars point
 * a CLI at OpenRouter, and which must be absent so it falls back to the user's
 * own subscription login.
 */
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import path from "node:path";
import { OPENROUTER_BASE_URL } from "../../shared/types";
import { createLogger } from "./logger";

const log = createLogger("ai-runtime");

// This module runs in both the ESM main bundle and the CJS agent worker, so a
// bare `require` isn't available everywhere; Rollup shims import.meta.url in CJS.
const moduleRequire = createRequire(import.meta.url);

/**
 * Resolve the platform-specific `claude` binary the SDK spawns, rewriting any
 * `app.asar` path component to `app.asar.unpacked`.
 *
 * SDK 0.3.x ships the actual `claude` executable as platform-specific optional
 * dependencies (`@anthropic-ai/claude-agent-sdk-<platform>-<arch>`). The SDK
 * resolves it via `createRequire(sdk.mjs).resolve(...)` and spawns it as a
 * native binary. In packaged Electron apps the resolver returns a path inside
 * `app.asar`, but `app.asar` is a single file, not a directory — calling
 * execve() on a path containing it fails at the kernel level with ENOTDIR.
 * Electron's asar shim transparently rewrites I/O paths but does NOT rewrite
 * spawn() targets, so we have to do it ourselves and pass the result via
 * `pathToClaudeCodeExecutable` to bypass the SDK's internal resolver.
 *
 * Mirrors the SDK's K2() resolution (sdk.mjs): tries the appropriate platform
 * suffixes in the same order so we land on the same binary the SDK would.
 *
 * Returns `undefined` when the platform package is missing (e.g. when the user
 * installed with `--omit=optional`); the SDK then surfaces its own clearer
 * "reinstall without --omit=optional" error.
 */
export const resolveClaudeCodeExecutable = (() => {
  let cached: string | null | undefined;
  return (): string | undefined => {
    if (cached !== undefined) return cached ?? undefined;

    try {
      // Anchor resolution at the SDK's main entry (sdk.mjs) so we walk the
      // same node_modules tree the SDK does. The platform package is typically
      // installed as a nested dep of the SDK, not a sibling.
      //
      // Don't try to resolve "<pkg>/package.json" — the SDK's exports map only
      // exposes specific subpaths, so Node throws ERR_PACKAGE_PATH_NOT_EXPORTED
      // for anything not listed. Resolving the package name itself goes through
      // the `.` export and returns sdk.mjs, which gives us a stable anchor.
      const sdkEntryPath = moduleRequire.resolve("@anthropic-ai/claude-agent-sdk");
      const sdkReq = createRequire(sdkEntryPath);
      const ext = process.platform === "win32" ? ".exe" : "";
      const base = "@anthropic-ai/claude-agent-sdk";
      const candidates =
        process.platform === "android"
          ? [`${base}-linux-${process.arch}-android`]
          : process.platform === "linux"
            ? // Match the SDK's K2 probe order: musl-first on a musl runtime,
              // glibc-first on glibc. With both packages installed, the wrong
              // ordering would land on an ELF that exec()s but fails to load
              // its dynamic linker (musl-built binary on glibc, or vice versa).
              isMuslRuntime()
              ? [`${base}-linux-${process.arch}-musl`, `${base}-linux-${process.arch}`]
              : [`${base}-linux-${process.arch}`, `${base}-linux-${process.arch}-musl`]
            : [`${base}-${process.platform}-${process.arch}`];

      for (const candidate of candidates) {
        try {
          const resolved = sdkReq.resolve(`${candidate}/claude${ext}`);
          // Path-separator-aware rewrite: matches `/app.asar/` (POSIX) and
          // `\app.asar\` (Windows). No-op when not inside an asar archive
          // (dev runs, tests).
          const unpacked = resolved.replace(/([\\/])app\.asar([\\/])/, "$1app.asar.unpacked$2");
          if (existsSync(unpacked)) {
            cached = unpacked;
            // Log here (not at every run() call) so the diagnostic fires once
            // per process when the path is first computed.
            log.info(`[ClaudeCode:executable] ${unpacked}`);
            return unpacked;
          }
        } catch {
          // candidate not installed — try the next one
        }
      }
    } catch {
      // SDK itself unresolvable — surface as no override; SDK will throw its own error
    }

    cached = null;
    log.info(`[ClaudeCode:executable] (SDK default)`);
    return undefined;
  };
})();

/**
 * Mirror of the SDK's bx() musl detection. process.report.getReport() exposes
 * `header.glibcVersionRuntime` only when the process is linked against glibc;
 * its absence is the cheapest available signal that we're on musl (Alpine,
 * Wolfi). Kept in lockstep with resolveClaudeCodeExecutable's K2 mirror so we
 * land on the same binary the SDK would have chosen.
 */
function isMuslRuntime(): boolean {
  if (process.platform !== "linux") return false;
  if (typeof process.report?.getReport !== "function") return false;
  // Isolate getReport() failures (hardened sandboxes, Node internals bugs) so
  // a musl-detection error doesn't propagate to the outer resolver's catch
  // and force the SDK-default fallback — better to assume glibc order than
  // to drop the whole override.
  let report: unknown;
  try {
    report = process.report.getReport();
  } catch {
    return false;
  }
  // Node's ProcessReport type declares `header: object`, so narrow at the boundary.
  if (typeof report !== "object" || report === null) return false;
  if (!("header" in report)) return false;
  const header = report.header;
  if (typeof header !== "object" || header === null) return false;
  // Present on glibc, absent on musl.
  return !("glibcVersionRuntime" in header);
}

/**
 * Every env var Claude Code's CLI consults for model selection. When routing
 * through OpenRouter all of them must name an OpenRouter slug, otherwise
 * subtasks (title generation, compaction, sub-agents) fall back to bare
 * Anthropic ids that OpenRouter doesn't know.
 */
export const MODEL_ENV_VARS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_CUSTOM_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const;

/** Vars that redirect or authenticate Claude Code. Never leaked to MCP children. */
export const LLM_ROUTING_ENV_VARS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  ...MODEL_ENV_VARS,
] as const;

export type ClaudeCodeRoute =
  | { kind: "openrouter"; apiKey: string; model: string }
  | { kind: "claude-subscription" };

function inheritedEnv(): Record<string, string> {
  // Node's child_process coerces undefined to the string "undefined".
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Process env with every Claude Code routing var removed. */
export function buildEnvWithoutLlmRouting(): Record<string, string> {
  const env = inheritedEnv();
  for (const k of LLM_ROUTING_ENV_VARS) delete env[k];
  // Prevent the CLI from detecting a "nested session" when Exo is launched
  // from a Claude Code terminal.
  delete env.CLAUDECODE;
  return env;
}

/** Env for a spawned Claude Code process, routed per `route`. */
export function buildClaudeCodeEnv(route: ClaudeCodeRoute): Record<string, string> {
  const env = buildEnvWithoutLlmRouting();
  if (route.kind === "openrouter") {
    env.ANTHROPIC_BASE_URL = OPENROUTER_BASE_URL;
    env.ANTHROPIC_AUTH_TOKEN = route.apiKey;
    // Must be present-but-empty: an unset key makes Claude Code fall back to
    // its Keychain OAuth login, which is hardwired to api.anthropic.com and
    // ignores ANTHROPIC_BASE_URL.
    env.ANTHROPIC_API_KEY = "";
    for (const k of MODEL_ENV_VARS) env[k] = route.model;
  }
  // claude-subscription: with no key and no base URL the CLI uses the login
  // stored by `claude` in the macOS Keychain.

  // No telemetry / error reporting side channels from an email client.
  env.DISABLE_TELEMETRY = "1";
  env.DISABLE_ERROR_REPORTING = "1";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  env.DO_NOT_TRACK = "1";
  return env;
}

/**
 * Env for a spawned Codex process. API-key vars are stripped so the CLI uses
 * the ChatGPT login stored by `codex login` rather than per-token billing.
 */
export function buildCodexEnv(): Record<string, string> {
  const env = buildEnvWithoutLlmRouting();
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  delete env.OPENAI_BASE_URL;
  return env;
}

/**
 * Resolve the bundled `codex` binary, rewriting `app.asar` to
 * `app.asar.unpacked` for the same reason as resolveClaudeCodeExecutable:
 * spawn() can't exec a path inside the asar archive. macOS only (this fork is
 * for internal Mac use); elsewhere the SDK's own resolver is used.
 */
export const resolveCodexExecutable = (() => {
  let cached: string | null | undefined;
  return (): string | undefined => {
    if (cached !== undefined) return cached ?? undefined;
    cached = null;
    if (process.platform === "darwin") {
      const triple = process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
      const platformPackage =
        process.arch === "arm64" ? "@openai/codex-darwin-arm64" : "@openai/codex-darwin-x64";
      try {
        const codexReq = createRequire(moduleRequire.resolve("@openai/codex/package.json"));
        const pkgJson = codexReq.resolve(`${platformPackage}/package.json`);
        const binary = path.join(path.dirname(pkgJson), "vendor", triple, "bin", "codex");
        const unpacked = binary.replace(/([\\/])app\.asar([\\/])/, "$1app.asar.unpacked$2");
        if (existsSync(unpacked)) cached = unpacked;
      } catch {
        // not installed — fall through to the SDK default
      }
    }
    log.info(`[Codex:executable] ${cached ?? "(SDK default)"}`);
    return cached ?? undefined;
  };
})();
