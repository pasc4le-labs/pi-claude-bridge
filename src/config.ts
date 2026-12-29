// User-facing extension config. Loaded once at extension registration from
// the global agent dir (getAgentDir(), e.g. ~/.pi/agent/claude-bridge.json).
// There is no project config: a cloned repo could otherwise point the bridge at
// its own Claude Code executable or turn on metered billing. A missing or
// unparseable file is ignored (error to console.error, empty object returned)
// so the extension always starts.

import { getAgentDir } from "./pi-host.js";
import type { AccountsConfig } from "./accounts.js";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

export interface Config {
	/** Removed: AskClaude is its own package. Read only to warn whoever still has it enabled. */
	askClaude?: { enabled?: boolean };
	/** Per-directory Claude Code accounts. Read from the GLOBAL config file
	 *  only, via loadAccountsConfig(), and validated by accounts.ts — loadConfig
	 *  does not merge it, so a project file cannot reroute a machine. */
	accounts?: AccountsConfig;
	/** Low-level Claude Agent SDK plumbing. Most users won't need these. */
	provider?: {
		strictMcpConfig?: boolean;
		autoMemoryEnabled?: boolean;
		// Set to false to keep Claude Code from reading ~/.claude/settings.json on provider
		// turns: no hooks, plugins, env or apiKeyHelper from it. Default true. Subscription
		// (OAuth) logins are unaffected; Bedrock/Vertex users need the file's env/apiKeyHelper.
		userSettings?: boolean;
		// Stops Claude Code from running the hooks in ~/.claude/settings.json and its plugins
		// inside bridge turns, for setups where a pi extension runs those hooks instead.
		disableAllHooks?: boolean;
		pathToClaudeCodeExecutable?: string;
		// Subscription plan tier. Setting to "max" enables Opus 4.6 at 1M context;
		// newer models get 1M on every plan.
		plan?: "pro" | "max";
		// Set to true to opt into metered 1M context usage ("extra usage" in
		// Anthropic billing). Enables Sonnet 4.6 [1m] on every plan and Opus 4.6
		// [1m] on Pro.
		longContextExtraUsage?: boolean;
		// Model ids (e.g. "claude-future-9") whose declared 1M context Claude Code
		// does not actually serve; pins them to the bare id at 200K.
		forceTwoHundredK?: string[];
		// Claude Code's own preset goes in front of pi's prompt, with pi's whole prompt
		// as its append. On by default (unset or "claude_code"); false or null turns it
		// off, making pi's prompt the whole system prompt. Any other value is a startup
		// error. Loaded config holds "claude_code" when on and omits the key when off.
		systemPromptPreset?: "claude_code" | false | null;
	};
}

function tryParseJson(path: string): Partial<Config> {
	if (!existsSync(path)) return {};
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch (e) {
		console.error(`claude-bridge: failed to parse ${path}: ${e}`);
		return {};
	}
}

export function claudeCodeSettings(provider: Config["provider"] = {}): { autoMemoryEnabled: boolean; disableAllHooks?: true } {
	return { autoMemoryEnabled: provider.autoMemoryEnabled ?? false, ...(provider.disableAllHooks === true ? { disableAllHooks: true as const } : {}) };
}

/** Claude Code setting sources the provider query loads. Only the user's own settings, and
 *  only unless `provider.userSettings` is false. Project settings are never loaded. */
export function settingSources(provider: Config["provider"] = {}): "user"[] {
	return provider.userSettings === false ? [] : ["user"];
}

export function globalConfigPath(): string {
	return join(getAgentDir(), "claude-bridge.json");
}

/** The global config's raw `accounts` block: per-directory Claude Code routing.
 *
 *  Global-only by design. One pi process serves sessions from several
 *  directories (a host like pi-web drives every session off one process cwd),
 *  while the router this feeds decides each Claude Code child's
 *  CLAUDE_CONFIG_DIR — so reading a project-relative file would apply the
 *  routing table of whichever directory happened to start the process.
 *
 *  Returned unvalidated: the caller parses it (see accounts.ts), because a
 *  routing table with a typo has to be reported, not silently ignored. */
export function loadAccountsConfig(): unknown {
	return tryParseJson(globalConfigPath()).accounts;
}

/** Fields that belong INSIDE `accounts` but that a hand-written config puts at
 *  the top level. A misplaced block is not a typo the parser can catch — the
 *  table reads as absent, so every directory silently falls back to the launch
 *  login while nothing looks wrong. Named here so the caller can warn. */
const MISPLACED_ACCOUNT_KEYS = ["paths", "dirs"] as const;

/** Account-routing keys found at the top level of the global config, where they
 *  do nothing. Empty when the block is where it belongs (or absent). */
export function misplacedAccountsKeys(): string[] {
	const raw = tryParseJson(globalConfigPath());
	return MISPLACED_ACCOUNT_KEYS.filter((key) => key in raw && !(key in (raw.accounts ?? {})));
}

export function loadConfig(): Config {
	const global = tryParseJson(globalConfigPath());
	const preset = global.provider?.systemPromptPreset as unknown;
	if (preset !== undefined && preset !== null && preset !== false && preset !== "claude_code") {
		throw new Error(`claude-bridge: provider.systemPromptPreset must be "claude_code" or unset (on), or false/null (off), got ${JSON.stringify(preset)}`);
	}
	// Normalize unset to "claude_code" and false/null to absent so each state hashes one way.
	const provider = { ...global.provider };
	if (preset === undefined || preset === "claude_code") provider.systemPromptPreset = "claude_code";
	else delete provider.systemPromptPreset;
	return { askClaude: global.askClaude, provider };
}
