/**
 * The host compatibility layer (pi-host.ts).
 *
 * pi extensions run under more than one host: upstream pi, and oh-my-pi (omp),
 * which aliases `@earendil-works/pi-*` onto its own bundled packages through a
 * legacy shim. That shim lags upstream pi: it lacks several exported symbols
 * and has no `pi-ai/compat` subpath. Under a static named import any missing
 * symbol is a fatal load error ("Export named 'X' not found in module …"), so
 * every runtime host symbol goes through pi-host and has a local fallback.
 * These tests pin both the upstream shape and the omp shape.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import * as piAi from "@earendil-works/pi-ai";
import {
	PI_VERSION,
	ToolCallArgumentsStream,
	LocalToolCallArgumentsStream,
	__setCompatModuleForTest,
	__setHostForTest,
	calculateCost,
	contentText,
	createAssistantMessageEventStream,
	getAgentDir,
	getCurrentSystemMessage,
	getCurrentTools,
	getModels,
	getSystemMessageText,
	isToolCallEventType,
	localCalculateCost,
	localContentText,
	localGetAgentDir,
	localGetCurrentSystemMessage,
	localGetCurrentTools,
	localGetSystemMessageText,
	registerApiProvider,
} from "../src/pi-host.js";

/** The upstream subpath's module, which pi-host resolves at load. Read here so
 *  a test that clears it can put the real one back. */
const compatModule = await import("@earendil-works/pi-ai/compat");

const restoreHost = () => {
	__setHostForTest({ ai: piAi, codingAgent: piCodingAgent });
	__setCompatModuleForTest(compatModule);
};

afterEach(restoreHost);

describe("getAgentDir", () => {
	it("takes the host's agent dir when it exports one", () => {
		assert.equal(getAgentDir(), piCodingAgent.getAgentDir());
	});

	it("falls back to PI_CODING_AGENT_DIR / ~/.pi/agent when the host drops it (omp)", () => {
		const { getAgentDir: _dropped, ...codingAgent } = piCodingAgent;
		__setHostForTest({ codingAgent });
		const previous = process.env.PI_CODING_AGENT_DIR;
		try {
			delete process.env.PI_CODING_AGENT_DIR;
			assert.equal(localGetAgentDir(), join(homedir(), ".pi", "agent"));
			assert.equal(getAgentDir(), join(homedir(), ".pi", "agent"));
			process.env.PI_CODING_AGENT_DIR = "~/custom-agent";
			assert.equal(getAgentDir(), join(homedir(), "custom-agent"));
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	});

	it("reports the host pi version, falling back to unknown", () => {
		assert.equal(PI_VERSION, piCodingAgent.VERSION);
	});
});

describe("transcript helpers", () => {
	const sys = (over = {}) => ({ role: "system", content: "", timestamp: 7, ...over });

	it("contentText returns strings as-is and joins only text blocks", () => {
		assert.equal(contentText("plain"), "plain");
		assert.equal(
			contentText([{ type: "text", text: "a" }, { type: "thinking", thinking: "t" }, { type: "text", text: "b" }]),
			"a\nb",
		);
		assert.equal(contentText([{ type: "text", text: "a" }, { type: "text", text: "b" }], " "), "a b");
	});

	it("getCurrentTools replays additions and removals across system messages", () => {
		const messages = [
			sys({ toolsAdded: [{ name: "read" }, { name: "bash" }] }),
			{ role: "user", content: "hi", timestamp: 8 },
			sys({ toolsRemoved: [{ name: "bash" }], toolsAdded: [{ name: "grep" }] }),
		];
		assert.deepEqual(getCurrentTools(messages).map((tool) => tool.name), ["read", "grep"]);
	});

	it("getCurrentSystemMessage appends content, patches sections and keeps the first timestamp", () => {
		const messages = [
			sys({ content: "base", sections: { docs: "d1", skills: "s1" }, toolsAdded: [{ name: "read" }] }),
			sys({ content: "patched", sections: { docs: "d2", skills: null }, timestamp: 99 }),
		];
		const merged = getCurrentSystemMessage(messages);
		assert.equal(merged.content, "base\n\npatched");
		assert.deepEqual(merged.sections, { docs: "d2" });
		assert.equal(merged.timestamp, 7, "the first system message owns the timestamp");
		assert.deepEqual((merged.toolsAdded ?? []).map((tool) => tool.name), ["read"]);
	});

	it("matches the host's helpers byte for byte where the host has them", () => {
		const messages = [
			sys({ content: "base", sections: { docs: "d1" }, toolsAdded: [{ name: "read" }, { name: "bash" }] }),
			sys({ content: [{ type: "text", text: "more" }], sections: { docs: null }, toolsRemoved: [{ name: "bash" }] }),
		];
		assert.deepEqual(localGetCurrentTools(messages), piAi.getCurrentTools(messages));
		assert.deepEqual(localGetCurrentSystemMessage(messages), piAi.getCurrentSystemMessage(messages));
		assert.equal(localContentText([{ type: "text", text: "x" }, { type: "text", text: "y" }]), piAi.contentText([{ type: "text", text: "x" }, { type: "text", text: "y" }]));
		const merged = localGetCurrentSystemMessage(messages);
		assert.equal(localGetSystemMessageText(merged), piAi.getSystemMessageText(merged));
	});

	it("uses the local ports when the host carries none (omp)", () => {
		const {
			contentText: _a, getCurrentTools: _b, getCurrentSystemMessage: _c, getSystemMessageText: _d,
			...aiWithoutTranscript
		} = piAi;
		__setHostForTest({ ai: aiWithoutTranscript });
		assert.equal(contentText("plain"), "plain");
		assert.deepEqual(getCurrentTools([sys({ toolsAdded: [{ name: "read" }] })]).map((tool) => tool.name), ["read"]);
		const merged = getCurrentSystemMessage([sys({ content: "base", sections: { docs: "d1" } })]);
		assert.equal(merged.content, "base");
		assert.equal(getSystemMessageText(merged), "base\n\nd1");
	});
});

describe("isToolCallEventType", () => {
	it("matches the host behavior", () => {
		const event = { toolName: "bash", input: {} };
		assert.equal(isToolCallEventType("bash", event), true);
		assert.equal(isToolCallEventType("read", event), false);
	});

	it("falls back to a toolName check when the host dropped it (omp)", () => {
		const { isToolCallEventType: _dropped, ...codingAgent } = piCodingAgent;
		__setHostForTest({ codingAgent });
		assert.equal(isToolCallEventType("bash", { toolName: "bash" }), true);
		assert.equal(isToolCallEventType("bash", { toolName: "read" }), false);
	});
});

describe("calculateCost", () => {
	it("matches the host's cost calculation", () => {
		const model = buildModel();
		const usageA = sampleUsage();
		const usageB = sampleUsage();
		assert.deepEqual(localCalculateCost(model, usageA), piAi.calculateCost(model, usageB));
		assert.deepEqual(calculateCost(model, sampleUsage()), piAi.calculateCost(model, sampleUsage()));
	});

	it("uses the local port when the host lacks calculateCost (omp)", () => {
		const { calculateCost: _dropped, ...aiWithoutCost } = piAi;
		__setHostForTest({ ai: aiWithoutCost });
		const result = calculateCost(buildModel(), sampleUsage());
		assert.equal(result.total, piAi.calculateCost(buildModel(), sampleUsage()).total);
	});
});

function buildModel() {
	return {
		id: "claude-test",
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	};
}
function sampleUsage() {
	return {
		input: 1000, output: 500, cacheRead: 200, cacheWrite: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

describe("getModels", () => {
	it("resolves the anthropic catalog", () => {
		const models = getModels("anthropic");
		assert.ok(Array.isArray(models) && models.length > 0, "the dev dependency's catalog must resolve");
		assert.ok(models.some((model) => String(model.id).startsWith("claude-")), "and it must be the anthropic catalog");
	});

	it("reports an empty catalog instead of throwing when no source has it", () => {
		const errors = [];
		const original = console.error;
		console.error = (message) => errors.push(String(message));
		try {
			const { getModels: _dropped, ...aiWithoutCatalog } = piAi;
			__setHostForTest({ ai: aiWithoutCatalog });
			__setCompatModuleForTest(undefined);
			assert.deepEqual(getModels("anthropic"), []);
			assert.match(errors.join("\n"), /no anthropic model catalog from this host/);
		} finally {
			console.error = original;
			restoreHost();
		}
	});
});

describe("registerApiProvider", () => {
	it("degrades to a warning when the host has no provider registry (omp)", () => {
		const errors = [];
		const original = console.error;
		console.error = (message) => errors.push(String(message));
		try {
			const { registerApiProvider: _dropped, ...aiWithoutRegistry } = piAi;
			__setHostForTest({ ai: aiWithoutRegistry });
			__setCompatModuleForTest(undefined);
			registerApiProvider({ api: "test-api", stream: () => { throw new Error("unused"); }, streamSimple: () => { throw new Error("unused"); } });
			assert.match(errors.join("\n"), /registerApiProvider/);
		} finally {
			console.error = original;
			restoreHost();
		}
	});
});

describe("createAssistantMessageEventStream", () => {
	it("returns the host's event stream", () => {
		const stream = createAssistantMessageEventStream();
		assert.equal(typeof stream.push, "function");
		assert.equal(typeof stream.end, "function");
	});
});

describe("ToolCallArgumentsStream", () => {
	it("is the host's class when the host exports one", () => {
		assert.equal(ToolCallArgumentsStream, piAi.ToolCallArgumentsStream);
	});

	it("has a local fallback that streams partials and reports malformed arguments", () => {
		const stream = new LocalToolCallArgumentsStream();
		assert.deepEqual(stream.append('{"a":'), {});
		assert.deepEqual(stream.append("1}"), { a: 1 });
		assert.equal(stream.text, '{"a":1}');
		assert.deepEqual(stream.finish(), { arguments: { a: 1 } });

		const replaced = new LocalToolCallArgumentsStream();
		assert.deepEqual(replaced.replace('{"b":'), { delta: '{"b":', arguments: {} });
		assert.deepEqual(replaced.replace('{"b":20}'), { delta: "20}", arguments: { b: 20 } });

		const malformed = new LocalToolCallArgumentsStream();
		malformed.append("{not json");
		const finished = malformed.finish();
		assert.deepEqual(finished.arguments, {});
		assert.match(finished.argumentsError, /Received arguments/);
	});
});
