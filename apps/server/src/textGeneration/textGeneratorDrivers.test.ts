import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import { expect, vi } from "vite-plus/test";

import {
  TEXT_GENERATOR_DRIVERS,
  type TextGeneratorCall,
  type TextGeneratorConnection,
} from "./textGeneratorDrivers.ts";

type Json = Record<string, unknown>;

const openAI = TEXT_GENERATOR_DRIVERS.openaiCompatible;
const anthropic = TEXT_GENERATOR_DRIVERS.anthropic;

const connection = (host: string): TextGeneratorConnection => ({
  baseUrl: `https://${host}.test/v1`,
  apiKey: "secret",
  label: host,
});

const chatDone = () =>
  Response.json({ choices: [{ finish_reason: "stop", message: { content: "done" } }] });
const messageDone = () =>
  Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "done" }] });
const refused = (message: string, status: number) =>
  Response.json({ error: { message } }, { status });

/** Every body the driver sent, plus the fetch stub that records them. */
const captureFetch = (reply: (attempt: number, body: Json) => Response) => {
  const bodies: Json[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Json;
    bodies.push(body);
    return reply(bodies.length, body);
  });
  return { bodies, fetchImpl };
};

const withFetch = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  fetchImpl: typeof globalThis.fetch,
) =>
  effect.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
  );

const runOpenAI = (host: string, call: TextGeneratorCall, fetchImpl: typeof globalThis.fetch) =>
  withFetch(openAI.generate(connection(host), "model-a", "Name this thread.", call), fetchImpl);

const runAnthropic = (host: string, call: TextGeneratorCall, fetchImpl: typeof globalThis.fetch) =>
  withFetch(anthropic.generate(connection(host), "model-a", "Name this thread.", call), fetchImpl);

it.effect.each([
  { call: "probe", maxTokens: 2_048 },
  { call: "generateThreadTitle", maxTokens: 1_024 },
  { call: "generateBranchName", maxTokens: 1_024 },
  { call: "generateCommitMessage", maxTokens: 2_048 },
  { call: "generatePrContent", maxTokens: 4_096 },
  { call: "generateTranscriptionPostProcessing", maxTokens: 16_384 },
] as const satisfies ReadonlyArray<{ call: TextGeneratorCall; maxTokens: number }>)(
  "an openai-compatible $call reply is capped at $maxTokens tokens",
  ({ call, maxTokens }) =>
    Effect.gen(function* () {
      const { bodies, fetchImpl } = captureFetch(() => chatDone());
      expect(yield* runOpenAI("caps", call, fetchImpl)).toBe("done");
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ max_tokens: maxTokens, reasoning_effort: "minimal" });
    }),
);

it.effect("an anthropic reply is capped and asked not to think", () =>
  Effect.gen(function* () {
    const { bodies, fetchImpl } = captureFetch(() => messageDone());
    expect(yield* runAnthropic("anthropic-caps", "generateCommitMessage", fetchImpl)).toBe("done");
    expect(bodies[0]).toMatchObject({ max_tokens: 2_048, thinking: { type: "disabled" } });
  }),
);

it.effect("a call wanting more than anthropic allows still fits its ceiling", () =>
  Effect.gen(function* () {
    const capped = captureFetch(() => messageDone());
    expect(
      yield* runAnthropic(
        "anthropic-clamp",
        "generateTranscriptionPostProcessing",
        capped.fetchImpl,
      ),
    ).toBe("done");
    expect(capped.bodies[0]?.max_tokens).toBe(8_192);

    const uncapped = captureFetch(() => chatDone());
    expect(
      yield* runOpenAI("openai-clamp", "generateTranscriptionPostProcessing", uncapped.fetchImpl),
    ).toBe("done");
    expect(uncapped.bodies[0]?.max_tokens).toBe(16_384);
  }),
);

it.effect("a gateway refusing reasoning_effort is retried without it and never asked again", () =>
  Effect.gen(function* () {
    const { bodies, fetchImpl } = captureFetch((_, body) =>
      body.reasoning_effort === undefined
        ? chatDone()
        : refused("Unsupported parameters: 'reasoning_effort'", 400),
    );
    expect(yield* runOpenAI("refuses-reasoning", "generateThreadTitle", fetchImpl)).toBe("done");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.reasoning_effort).toBe("minimal");
    expect(bodies[1]?.reasoning_effort).toBeUndefined();
    expect(bodies[1]?.max_tokens).toBe(1_024);

    bodies.length = 0;
    expect(yield* runOpenAI("refuses-reasoning", "generateThreadTitle", fetchImpl)).toBe("done");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.reasoning_effort).toBeUndefined();
  }),
);

it.effect("a gateway refusing max_tokens loses its cap and keeps minimal reasoning", () =>
  Effect.gen(function* () {
    const { bodies, fetchImpl } = captureFetch((_, body) =>
      body.max_tokens === undefined ? chatDone() : refused("Unknown parameter: 'max_tokens'", 422),
    );
    expect(yield* runOpenAI("refuses-cap", "generateBranchName", fetchImpl)).toBe("done");
    expect(bodies.map((body) => [body.max_tokens, body.reasoning_effort])).toEqual([
      [1_024, "minimal"],
      [undefined, "minimal"],
    ]);

    bodies.length = 0;
    expect(yield* runOpenAI("refuses-cap", "generateBranchName", fetchImpl)).toBe("done");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.max_tokens).toBeUndefined();
    expect(bodies[0]?.reasoning_effort).toBe("minimal");
  }),
);

it.effect("a refusal that names no field gives up reasoning before the cap", () =>
  Effect.gen(function* () {
    const { bodies, fetchImpl } = captureFetch((_, body) =>
      body.max_tokens === undefined && body.reasoning_effort === undefined
        ? chatDone()
        : refused("Bad Request", 400),
    );
    expect(yield* runOpenAI("refuses-both", "generateBranchName", fetchImpl)).toBe("done");
    expect(bodies.map((body) => [body.max_tokens, body.reasoning_effort])).toEqual([
      [1_024, "minimal"],
      [1_024, undefined],
      [undefined, undefined],
    ]);

    bodies.length = 0;
    expect(yield* runOpenAI("refuses-both", "generateBranchName", fetchImpl)).toBe("done");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.max_tokens).toBeUndefined();
    expect(bodies[0]?.reasoning_effort).toBeUndefined();
  }),
);

it.effect("an anthropic gateway refusing thinking is retried without it", () =>
  Effect.gen(function* () {
    const { bodies, fetchImpl } = captureFetch((_, body) =>
      body.thinking === undefined
        ? messageDone()
        : refused("thinking.type.disabled: not allowed", 400),
    );
    expect(yield* runAnthropic("refuses-thinking", "generateThreadTitle", fetchImpl)).toBe("done");
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.max_tokens).toBe(1_024);
  }),
);

it.effect.each([
  { status: 401, detail: /rejected the API key/ },
  { status: 403, detail: /rejected the API key/ },
  { status: 429, detail: /rate-limiting requests/ },
  { status: 500, detail: /returned HTTP 500/ },
])("a $status response is not retried and asks for minimal reasoning again", ({ status, detail }) =>
  Effect.gen(function* () {
    const host = `status-${status}`;
    const { bodies, fetchImpl } = captureFetch(() => refused("temporary trouble", status));
    const failure = yield* Effect.flip(runOpenAI(host, "generateThreadTitle", fetchImpl));
    expect(failure.detail).toMatch(detail);
    expect(bodies).toHaveLength(1);

    bodies.length = 0;
    yield* Effect.flip(runOpenAI(host, "generateThreadTitle", fetchImpl));
    expect(bodies[0]?.reasoning_effort).toBe("minimal");
  }),
);

it.effect("a refusal of the big transcript cap leaves the small title cap alone", () =>
  Effect.gen(function* () {
    const { bodies, fetchImpl } = captureFetch((_, body) =>
      body.max_tokens !== 16_384
        ? chatDone()
        : refused("max_tokens: 16384 is greater than the available context", 400),
    );
    const call: TextGeneratorCall = "generateTranscriptionPostProcessing";
    expect(yield* runOpenAI("small-context", call, fetchImpl)).toBe("done");
    expect(bodies.map((body) => body.max_tokens)).toEqual([16_384, undefined]);

    bodies.length = 0;
    expect(yield* runOpenAI("small-context", "generateThreadTitle", fetchImpl)).toBe("done");
    expect(bodies[0]?.max_tokens).toBe(1_024);
    expect(bodies[0]?.reasoning_effort).toBe("minimal");
  }),
);

it.effect.each([
  {
    name: "a reply cut off by the cap",
    reply: { choices: [{ finish_reason: "length", message: { content: "half an answer" } }] },
    detail: /reached its output limit/,
  },
  {
    name: "a budget spent entirely on reasoning",
    reply: {
      choices: [{ finish_reason: "stop", message: { content: "" } }],
      usage: { completion_tokens: 432, completion_tokens_details: { reasoning_tokens: 424 } },
    },
    detail: /whole reply budget on reasoning/,
  },
  {
    name: "a reply with neither text nor reasoning",
    reply: { choices: [{ finish_reason: "stop", message: { content: null } }] },
    detail: /returned no text/,
  },
])("reads openai-compatible failures apart: $name", ({ reply, detail }) =>
  Effect.gen(function* () {
    const { fetchImpl } = captureFetch(() => Response.json(reply));
    const failure = yield* Effect.flip(
      runOpenAI("openai-failures", "generateThreadTitle", fetchImpl),
    );
    expect(failure.detail).toMatch(detail);
  }),
);

it.effect("a budget spent on reasoning is not reported as a silent model", () =>
  Effect.gen(function* () {
    const { fetchImpl } = captureFetch(() =>
      Response.json({
        choices: [{ finish_reason: "stop", message: { content: "" } }],
        usage: { completion_tokens_details: { reasoning_tokens: 424 } },
      }),
    );
    const failure = yield* Effect.flip(
      runOpenAI("reasoning-not-silent", "generateThreadTitle", fetchImpl),
    );
    expect(failure.detail).not.toMatch(/returned no text/);
  }),
);

it.effect.each([
  {
    name: "a reply cut off by the cap",
    reply: {
      stop_reason: "max_tokens",
      content: [{ type: "text", text: "half an answer" }],
    },
    detail: /reached its output limit/,
  },
  {
    name: "a reply that only thought",
    reply: { stop_reason: "end_turn", content: [{ type: "thinking", text: null }] },
    detail: /whole reply budget on reasoning/,
  },
  {
    name: "a reply with no blocks",
    reply: { stop_reason: "end_turn", content: [] },
    detail: /returned no text/,
  },
])("reads anthropic failures apart: $name", ({ reply, detail }) =>
  Effect.gen(function* () {
    const { fetchImpl } = captureFetch(() => Response.json(reply));
    const failure = yield* Effect.flip(
      runAnthropic("anthropic-failures", "generateThreadTitle", fetchImpl),
    );
    expect(failure.detail).toMatch(detail);
  }),
);

it.effect("a refusal naming a field we never send costs one extra call and remembers nothing", () =>
  Effect.gen(function* () {
    let refusedOnce = false;
    const { bodies, fetchImpl } = captureFetch(() => {
      if (refusedOnce) return chatDone();
      refusedOnce = true;
      return refused("Unsupported parameter: 'temperature'", 400);
    });
    expect(yield* runOpenAI("other-parameter", "generateThreadTitle", fetchImpl)).toBe("done");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.max_tokens).toBe(1_024);
    expect(bodies[1]?.max_tokens).toBeUndefined();
    expect(bodies[1]?.reasoning_effort).toBeUndefined();

    bodies.length = 0;
    expect(yield* runOpenAI("other-parameter", "generateThreadTitle", fetchImpl)).toBe("done");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.max_tokens).toBe(1_024);
    expect(bodies[0]?.reasoning_effort).toBe("minimal");
  }),
);

it.effect("a refusal is forgotten once its memory expires", () =>
  Effect.gen(function* () {
    {
      const { bodies, fetchImpl } = captureFetch((_, body) =>
        body.reasoning_effort === undefined
          ? chatDone()
          : refused("Unsupported parameters: 'reasoning_effort'", 400),
      );
      expect(yield* runOpenAI("expires", "generateThreadTitle", fetchImpl)).toBe("done");
      expect(bodies).toHaveLength(2);

      bodies.length = 0;
      yield* TestClock.adjust("9 minutes");
      expect(yield* runOpenAI("expires", "generateThreadTitle", fetchImpl)).toBe("done");
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.reasoning_effort).toBeUndefined();

      bodies.length = 0;
      yield* TestClock.adjust("2 minutes");
      expect(yield* runOpenAI("expires", "generateThreadTitle", fetchImpl)).toBe("done");
      expect(bodies).toHaveLength(2);
      expect(bodies[0]?.reasoning_effort).toBe("minimal");
    }
  }),
);

it.effect("reasoning that still produced text is not an error", () =>
  Effect.gen(function* () {
    const { fetchImpl } = captureFetch(() =>
      Response.json({
        choices: [{ finish_reason: "stop", message: { content: "three words here" } }],
        usage: { completion_tokens_details: { reasoning_tokens: 424 } },
      }),
    );
    expect(yield* runOpenAI("reasoning-ok", "generateThreadTitle", fetchImpl)).toBe(
      "three words here",
    );
  }),
);
