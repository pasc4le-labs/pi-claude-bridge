/**
 * The host API surface, read through namespaces instead of named imports.
 *
 * A static named import is bound when the module is instantiated: if the host
 * module has no such export, loading this extension fails outright — "Export
 * named 'X' not found in module …". oh-my-pi (omp) loads pi extensions by
 * aliasing `@earendil-works/pi-*` onto its own bundled packages through a
 * legacy shim, which lags upstream pi and omits symbols pi ships (and has no
 * `pi-ai/compat` subpath).
 *
 * Reading `namespace.symbol` defers the miss to the call that needs it. Each
 * symbol here therefore resolves in order — host pi, host-renamed equivalent,
 * local fallback — so the extension loads on any host and only the missing
 * nicety degrades. Keep it that way: the cost of a namespace read is one
 * property access, the cost of a named import is the whole extension.
 *
 * `tests/unit-pi-host.mjs` pins both hosts: the upstream shape (every symbol
 * present) and the omp shape (the shim's surface).
 */

import * as piAi from "@earendil-works/pi-ai";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	Context,
	Model,
	ToolCallArgumentsStream as HostToolCallArgumentsStream,
	calculateCost as hostCalculateCost,
	createAssistantMessageEventStream as hostCreateStream,
} from "@earendil-works/pi-ai";
import type { isToolCallEventType as hostIsToolCallEventType } from "@earendil-works/pi-coding-agent";
// Type-only, so it is erased before any host resolves modules: nothing needs
// the `pi-ai/compat` subpath at runtime just because we type against it.
import type { getModels as hostGetModelsType, registerApiProvider as hostRegisterApiProviderType } from "@earendil-works/pi-ai/compat";

/** A host module seen as a bag of maybe-present members. */
type HostModule = Record<string, unknown>;

export interface HostModules {
	ai: HostModule;
	codingAgent: HostModule;
}

const host: HostModules = {
	ai: piAi,
	codingAgent: piCodingAgent,
};

/** Replace the host modules. Tests only: production reads the real imports. */
export function __setHostForTest(modules: Partial<HostModules>): void {
	Object.assign(host, modules);
}

/** The function under `name`, or undefined when the host does not export it. */
function hostFn(module: HostModule, name: string): ((...args: never[]) => unknown) | undefined {
	const value = module[name];
	return typeof value === "function" ? (value as (...args: never[]) => unknown) : undefined;
}

// --- `pi-ai/compat` subpath -------------------------------------------------
// The subpath is real in upstream pi-ai (`dist/compat.js`) and absent under
// omp, which serves the same catalog from the package root — so this cannot be
// a static import: a host without the subpath would fail the whole extension
// at load. Resolved once, behind a catch.
let compatModule: HostModule | undefined;
try {
	compatModule = (await import("@earendil-works/pi-ai/compat")) as HostModule;
} catch {
	compatModule = undefined;
}

/** Replace the resolved compatibility module. Tests only. */
export function __setCompatModuleForTest(module: HostModule | undefined): void {
	compatModule = module;
}

// --- Agent dir / host identity ---------------------------------------------

function expandTilde(p: string): string {
	return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

/** Port of pi's getAgentDir: `PI_CODING_AGENT_DIR` or `~/.pi/agent`. */
export function localGetAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (envDir) return expandTilde(envDir);
	return join(homedir(), ".pi", "agent");
}

/** The agent dir the host thinks it has (state, logs, config live here). */
export function getAgentDir(): string {
	const fn = hostFn(host.codingAgent, "getAgentDir");
	if (fn) {
		try {
			const dir = fn();
			if (typeof dir === "string" && dir) return dir;
		} catch {
			// fall through to the local port
		}
	}
	return localGetAgentDir();
}

/** The host pi version, for diagnostics; "unknown" on a host that hides it. */
export const PI_VERSION: string =
	typeof host.codingAgent.VERSION === "string" ? host.codingAgent.VERSION : "unknown";

// --- Transcript helpers ----------------------------------------------------

type ContextMessage = Context["messages"][number];
type TranscriptTool = NonNullable<Context["tools"]>[number];
type SystemMessageLike = Extract<ContextMessage, { role: "system" }>;

/** Text of a message's content: the string itself, or its text blocks joined. */
export function localContentText(content: string | { type: string; text?: string }[], separator = "\n"): string {
	if (typeof content === "string") return content;
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join(separator);
}

/** The tools a transcript's system messages declare, replaying each delta. */
export function localGetCurrentTools(messages: ContextMessage[]): TranscriptTool[] {
	const tools = new Map<string, TranscriptTool>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		const system = message as SystemMessageLike & {
			toolsAdded?: { name: string }[];
			toolsRemoved?: { name: string }[];
		};
		for (const tool of system.toolsRemoved ?? []) tools.delete(tool.name);
		for (const tool of system.toolsAdded ?? []) tools.set(tool.name, tool);
	}
	return [...tools.values()];
}

/** Every system message replayed into one: content appended, sections patched by
 *  name, tools resolved like `localGetCurrentTools`. */
export function localGetCurrentSystemMessage(messages: ContextMessage[]): SystemMessageLike | undefined {
	const content: string[] = [];
	const sections = new Map<string, unknown>();
	let timestamp: number | undefined;
	for (const message of messages) {
		if (message.role !== "system") continue;
		const system = message as SystemMessageLike & { sections?: Record<string, unknown> };
		timestamp ??= system.timestamp;
		const text = localContentText(system.content as string | { type: string; text?: string }[]);
		if (text.length > 0) content.push(text);
		for (const [name, value] of Object.entries(system.sections ?? {})) {
			if (value === null) sections.delete(name);
			else sections.set(name, value);
		}
	}
	const tools = localGetCurrentTools(messages);
	if (timestamp === undefined && tools.length === 0) return undefined;
	return {
		role: "system",
		content: content.join("\n\n"),
		...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
		...(tools.length > 0 ? { toolsAdded: tools } : {}),
		timestamp: timestamp ?? 0,
	} as SystemMessageLike;
}

/** A system message's full text: its content plus its sections, blank-line joined. */
export function localGetSystemMessageText(message: SystemMessageLike): string {
	const parts = [localContentText(message.content as string | { type: string; text?: string }[])];
	const sections = (message as SystemMessageLike & { sections?: Record<string, unknown> }).sections;
	for (const text of Object.values(sections ?? {})) {
		if (text !== null && text !== undefined) parts.push(String(text));
	}
	return parts.filter((part) => part.length > 0).join("\n\n");
}

/** Host helper when the host has it (upstream pi-ai), else the local port —
 *  omp's pi-ai carries none of these. Resolved per call, so a namespace read
 *  also honours a host swapped in after load (tests). */
function hostOrLocal<T>(moduleName: "ai" | "codingAgent", name: string, local: T): T {
	return ((...args: never[]) => {
		const hostF = hostFn(host[moduleName], name);
		if (hostF) {
			try {
				const result = hostF(...args);
				if (result !== undefined) return result;
			} catch (error) {
				console.error(`claude-bridge: host ${name} failed: ${error}`);
			}
		}
		return (local as (...a: never[]) => unknown)(...args);
	}) as T;
}

export const contentText: typeof localContentText = hostOrLocal("ai", "contentText", localContentText);
export const getCurrentTools: typeof localGetCurrentTools = hostOrLocal("ai", "getCurrentTools", localGetCurrentTools);
export const getCurrentSystemMessage: typeof localGetCurrentSystemMessage = hostOrLocal(
	"ai",
	"getCurrentSystemMessage",
	localGetCurrentSystemMessage,
);
export const getSystemMessageText: typeof localGetSystemMessageText = hostOrLocal(
	"ai",
	"getSystemMessageText",
	localGetSystemMessageText,
);

// --- Extension tool-call guard --------------------------------------------

export const isToolCallEventType = ((toolName: string, event: unknown) => {
	const hostF = hostFn(host.codingAgent, "isToolCallEventType");
	if (hostF) {
		try {
			return hostF(toolName as never, event as never);
		} catch {
			// fall through to the local check
		}
	}
	return (event as { toolName?: unknown } | null)?.toolName === toolName;
}) as typeof hostIsToolCallEventType;

// --- Streaming event stream ------------------------------------------------

export const createAssistantMessageEventStream: typeof hostCreateStream = ((...args: never[]) => {
	const hostF = hostFn(host.ai, "createAssistantMessageEventStream");
	if (!hostF) {
		throw new Error("claude-bridge: this host does not export createAssistantMessageEventStream from @earendil-works/pi-ai");
	}
	return hostF(...args);
}) as typeof hostCreateStream;

// --- Tool-call argument streaming ------------------------------------------

/**
 * Fallback for pi-ai's `ToolCallArgumentsStream` (missing on older host
 * bundles). Re-parses the accumulated text instead of streaming it
 * incrementally: partial arguments simply lag until the JSON is complete,
 * while `finish()` reports a malformed document the same way the host does.
 */
export class LocalToolCallArgumentsStream {
	#text = "";
	#arguments: Record<string, unknown> = {};
	get text(): string {
		return this.#text;
	}
	append(delta: string): Record<string, unknown> {
		this.#text += delta;
		this.#refresh();
		return this.#arguments;
	}
	replace(text: string): { delta: string | undefined; arguments: Record<string, unknown> } {
		if (text.startsWith(this.#text)) {
			const delta = text.slice(this.#text.length);
			return { delta, arguments: delta === "" ? this.#arguments : this.append(delta) };
		}
		this.#text = "";
		this.#arguments = {};
		return { delta: undefined, arguments: this.append(text) };
	}
	finish(): { arguments: Record<string, unknown>; argumentsError?: string } {
		if (!this.#text.trim()) return { arguments: {} };
		try {
			const parsed = JSON.parse(this.#text);
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
				throw new Error("Tool arguments must be a JSON object");
			}
			return { arguments: parsed as Record<string, unknown> };
		} catch (error) {
			return {
				arguments: {},
				argumentsError: `${error instanceof Error ? error.message : String(error)}\n\nReceived arguments:\n${this.#text}`,
			};
		}
	}
	#refresh(): void {
		try {
			const parsed = JSON.parse(this.#text);
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				this.#arguments = parsed as Record<string, unknown>;
			}
		} catch {
			// still incomplete JSON: keep the last complete partial
		}
	}
}

const HostToolArgsStream = host.ai.ToolCallArgumentsStream as (new () => HostToolCallArgumentsStream) | undefined;
export const ToolCallArgumentsStream = (HostToolArgsStream ??
	LocalToolCallArgumentsStream) as unknown as typeof HostToolCallArgumentsStream;

// --- Cost ---------------------------------------------------------------

export function localCalculateCost(model: Model<any>, usage: Parameters<typeof hostCalculateCost>[1]): ReturnType<typeof hostCalculateCost> {
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	let rates = model.cost as typeof model.cost & { tiers?: { inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number }[] };
	let matchedThreshold = -1;
	for (const tier of (model.cost as { tiers?: typeof rates["tiers"] }).tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			rates = tier as unknown as typeof rates;
			matchedThreshold = tier.inputTokensAbove;
		}
	}
	const longWrite = (usage as { cacheWrite1h?: number }).cacheWrite1h ?? 0;
	const shortWrite = usage.cacheWrite - longWrite;
	usage.cost.input = (rates.input / 1000000) * usage.input;
	usage.cost.output = (rates.output / 1000000) * usage.output;
	usage.cost.cacheRead = (rates.cacheRead / 1000000) * usage.cacheRead;
	usage.cost.cacheWrite = (rates.cacheWrite * shortWrite + rates.input * 2 * longWrite) / 1000000;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	(usage.cost as { totalFromProvider?: boolean }).totalFromProvider = false;
	return usage.cost;
}

export const calculateCost: typeof hostCalculateCost = hostOrLocal("ai", "calculateCost", localCalculateCost);

// --- Model catalog ---------------------------------------------------------

/**
 * The anthropic model catalog. omp re-exports it from its pi-ai root
 * (`getModels` → `getBundledModels`, the pi-ai 15.1.0 home); upstream serves it
 * from the `pi-ai/compat` subpath. Try the root, then the subpath, and only
 * then report an empty catalog — the picker is empty either way, but the log
 * says why.
 */
export function getModels(provider: string): ReturnType<typeof hostGetModelsType> {
	const sources = [hostFn(host.ai, "getModels"), compatModule ? hostFn(compatModule, "getModels") : undefined].filter(
		(source): source is (...args: never[]) => unknown => source !== undefined,
	);

	for (const source of sources) {
		try {
			const models = source(provider as never);
			if (Array.isArray(models) && models.length > 0) {
				return models as ReturnType<typeof hostGetModelsType>;
			}
		} catch (error) {
			console.error(`claude-bridge: host getModels("${provider}") failed: ${error}`);
		}
	}
	console.error(
		`claude-bridge: no ${provider} model catalog from this host — the model picker will be empty. ` +
			`Update @earendil-works/pi-ai (or the host's bundled copy) to a version that exports getModels from its root or its /compat subpath.`,
	);
	return [] as unknown as ReturnType<typeof hostGetModelsType>;
}

// --- One-shot provider registry -------------------------------------------

let registerProviderWarned = false;

/**
 * Register the bridge's direct-call provider with pi-ai's own registry
 * (extensions calling pi-ai's complete()); upstream serves this from
 * `pi-ai/compat`, which a host without that subpath lacks. Degrades to a
 * one-time warning: normal provider turns do not use this path.
 */
export const registerApiProvider: typeof hostRegisterApiProviderType = ((provider: Parameters<typeof hostRegisterApiProviderType>[0], sourceId?: string) => {
	const fn = (compatModule ? hostFn(compatModule, "registerApiProvider") : undefined) ?? hostFn(host.ai, "registerApiProvider");
	if (fn) return fn(provider as never, sourceId as never);
	if (!registerProviderWarned) {
		registerProviderWarned = true;
		console.error(
			"claude-bridge: this host does not expose registerApiProvider, so direct pi-ai complete() calls to claude-bridge models are unavailable (normal turns are unaffected)",
		);
	}
	return undefined;
}) as typeof hostRegisterApiProviderType;
