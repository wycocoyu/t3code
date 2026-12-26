import type { TextGeneratorKind, TextGeneratorModel } from "@t3tools/contracts/settings";
import type { Operation } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

/** Where a text generator is reached, with its key already read from wherever settings keep it. */
export interface TextGeneratorConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** Names the generator in errors, such as its label or host. */
  readonly label: string;
}

/** Why a model API call failed, worded for the person who configured it. */
export class TextGeneratorRequestError extends Schema.TaggedError<TextGeneratorRequestError>()(
  "TextGeneratorRequestError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/** What a generate call is for: the runner's operation, the grouping pass, or the one-request probe in Settings. */
export type TextGeneratorCall = Operation | "groupThreads" | "probe";

/** The largest reply each call may ask for, sized to the answer that operation writes. */
const OUTPUT_TOKENS: Partial<Record<TextGeneratorCall, number>> = {
  generateThreadTitle: 1_024,
  generateBranchName: 1_024,
  generateCommitMessage: 2_048,
  generatePrContent: 4_096,
  generateTranscriptionPostProcessing: 16_384,
  // A grouping answer is a short JSON array of labels and ids, never prose.
  groupThreads: 2_048,
  probe: 2_048,
};
/** Only reachable if a new operation starts coming through here; review guide never does. */
const DEFAULT_OUTPUT_TOKENS = 4_096;

const outputTokens = (call: TextGeneratorCall) => OUTPUT_TOKENS[call] ?? DEFAULT_OUTPUT_TOKENS;

export interface TextGeneratorDriver {
  readonly kind: TextGeneratorKind;
  readonly generate: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
    call: TextGeneratorCall,
  ) => Effect.Effect<string, TextGeneratorRequestError, HttpClient.HttpClient>;
  readonly listModels: (
    connection: TextGeneratorConnection,
  ) => Effect.Effect<
    ReadonlyArray<TextGeneratorModel>,
    TextGeneratorRequestError,
    HttpClient.HttpClient
  >;
}

const GENERATE_TIMEOUT = "2 minutes";
const LIST_MODELS_TIMEOUT = "25 seconds";
const MAX_MODEL_PAGES = 10;
const MAX_ERROR_DETAIL_LENGTH = 300;

/** Request fields an endpoint may not know, tried in this order: the cap first, then the hint. */
type OptionalField = "outputCap" | "reasoning";
const OPENAI_FIELDS: ReadonlyArray<OptionalField> = ["outputCap", "reasoning"];
/** The Messages API requires max_tokens, so only its reasoning control may be given up. */
const ANTHROPIC_FIELDS: ReadonlyArray<OptionalField> = ["reasoning"];
const PARAM_REJECTION_STATUSES = new Set([400, 422]);
const QUOTED_PARAMETER = /["'`]([a-z_][a-z0-9_]{2,})["'`]/;
const MAX_FIELD_MEMORIES = 64;

/** How long a refusal lasts, so a proxy that 400s once cannot disable a field for the app's lifetime. */
const FIELD_MEMORY_TTL_MILLIS = 10 * 60 * 1000;

/**
 * Per base URL and model: the fields that endpoint refused, each remembered at the size it was asked
 * for, so refusing 16384 tokens does not stop a call that only wants 1024 from being capped.
 */
const refusedFields = new Map<string, { readonly tokens: Set<string>; readonly until: number }>();

const fieldToken = (field: OptionalField, cap: number) =>
  field === "outputCap" ? `max_tokens=${cap}` : field;

const stillRefused = (key: string, now: number) => {
  const remembered = refusedFields.get(key);
  if (remembered === undefined) return undefined;
  if (remembered.until <= now) {
    refusedFields.delete(key);
    return undefined;
  }
  return remembered.tokens;
};

const rememberRefused = (key: string, token: string, now: number) => {
  const tokens = new Set(stillRefused(key, now) ?? []);
  tokens.add(token);
  refusedFields.delete(key);
  refusedFields.set(key, { tokens, until: now + FIELD_MEMORY_TTL_MILLIS });
  const oldest = refusedFields.keys().next();
  if (refusedFields.size > MAX_FIELD_MEMORIES && !oldest.done) refusedFields.delete(oldest.value);
};

/** The fields this endpoint still accepts at this size, given what it refused before. */
const acceptedFields = (
  key: string,
  fields: ReadonlyArray<OptionalField>,
  cap: number,
  now: number,
) => {
  const refused = stillRefused(key, now);
  return new Set(
    refused === undefined ? fields : fields.filter((field) => !refused.has(fieldToken(field, cap))),
  );
};

/**
 * Why a shape was refused: the field the endpoint named, "plain" when it named a parameter we never
 * send, or undefined when there is nothing left to give up. Unnamed refusals blame reasoning first,
 * since a reply bounded by a cap is worth more to the caller than a hint about thinking.
 */
const blamedField = (
  detail: string,
  enabled: ReadonlySet<OptionalField>,
): OptionalField | "plain" | undefined => {
  if (/reasoning_effort|\bthinking\b/i.test(detail)) {
    return enabled.has("reasoning") ? "reasoning" : undefined;
  }
  if (/max_tokens/i.test(detail)) return enabled.has("outputCap") ? "outputCap" : undefined;
  if (QUOTED_PARAMETER.test(detail)) return enabled.size > 0 ? "plain" : undefined;
  if (enabled.has("reasoning")) return "reasoning";
  return enabled.has("outputCap") ? "outputCap" : undefined;
};

const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});
const decodeApiErrorBody = Schema.decodeUnknownOption(ApiErrorBody);

const describeStatus = (label: string, status: number, message: string | undefined) => {
  const reason =
    status === 401 || status === 403
      ? "rejected the API key"
      : status === 404
        ? "couldn't find that model or endpoint"
        : status === 429
          ? "is rate-limiting requests"
          : `returned HTTP ${status}`;
  const trimmed = message?.trim();
  const end =
    (trimmed?.codePointAt(MAX_ERROR_DETAIL_LENGTH - 1) ?? 0) > 0xffff
      ? MAX_ERROR_DETAIL_LENGTH - 1
      : MAX_ERROR_DETAIL_LENGTH;
  const detail = trimmed?.slice(0, end);
  return `${label} ${reason}${detail ? `: ${detail}` : "."}`;
};

const endpoint = (connection: TextGeneratorConnection, path: string) => {
  const url = new URL(connection.baseUrl);
  // The settings schema accepts a trailing empty "?" or "#"; drop them so the path lands in the pathname.
  url.search = "";
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  return url.toString();
};

/** Sends a request and reads its JSON body; only an unreachable endpoint fails this effect. */
const fetchBody = Effect.fn("TextGenerator.fetchBody")(function* (
  label: string,
  request: HttpClientRequest.HttpClientRequest,
) {
  const http = yield* HttpClient.HttpClient;
  const response: HttpClientResponse.HttpClientResponse = yield* http.execute(request).pipe(
    // A redirect could carry the key to another origin.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `Couldn't reach ${label}. Check the base URL and your connection.`,
          cause,
        }),
    ),
  );
  const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
  return { status: response.status, body };
});

const refusedBody = (label: string, status: number, body: unknown) => {
  const message = decodeApiErrorBody(body).pipe((option) =>
    option._tag === "Some" ? option.value.error.message : undefined,
  );
  return new TextGeneratorRequestError({ detail: describeStatus(label, status, message) });
};

const decodeReply = <S extends Schema.Top>(label: string, body: unknown, schema: S) =>
  Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `${label} returned a reply T3 Code couldn't read.`,
          cause,
        }),
    ),
  );

/** Sends a request and decodes a 2xx JSON body; anything else becomes a readable error. */
const sendJson = Effect.fn("TextGenerator.sendJson")(function* <S extends Schema.Top>(
  label: string,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
) {
  const { status, body } = yield* fetchBody(label, request);
  if (status < 200 || status >= 300) {
    return yield* refusedBody(label, status, body);
  }
  return yield* decodeReply(label, body, schema);
});

/**
 * Sends a generate request with the fields the endpoint still accepts, and gives one of them up each
 * time the endpoint refuses the shape, so a gateway that knows neither field still answers.
 */
const generateWithFields = Effect.fn("TextGenerator.generateWithFields")(function* <A>(
  connection: TextGeneratorConnection,
  model: string,
  fields: ReadonlyArray<OptionalField>,
  cap: number,
  build: (enabled: ReadonlySet<OptionalField>) => HttpClientRequest.HttpClientRequest,
  decode: (body: unknown) => Effect.Effect<A, TextGeneratorRequestError>,
  read: (reply: A) => Effect.Effect<string, TextGeneratorRequestError>,
) {
  const { label } = connection;
  const key = `${connection.baseUrl}\n${model}`;
  const now = yield* Clock.currentTimeMillis;
  const enabled = acceptedFields(key, fields, cap, now);
  for (;;) {
    const { status, body } = yield* fetchBody(label, build(enabled));
    if (status >= 200 && status < 300) {
      return yield* read(yield* decode(body));
    }
    const refusal = refusedBody(label, status, body);
    const culprit = PARAM_REJECTION_STATUSES.has(status)
      ? blamedField(refusal.detail, enabled)
      : undefined;
    if (culprit === undefined) {
      return yield* refusal;
    }
    if (culprit === "plain") {
      // The endpoint refused a parameter we never sent, so the honest try is the plain shape, and
      // nothing is remembered: the next call is allowed to ask for its cap and hint again.
      const fallback = yield* fetchBody(label, build(new Set()));
      if (fallback.status >= 200 && fallback.status < 300) {
        return yield* read(yield* decode(fallback.body));
      }
      return yield* refusedBody(label, fallback.status, fallback.body);
    }
    rememberRefused(key, fieldToken(culprit, cap), now);
    enabled.delete(culprit);
  }
});

const withTimeout =
  (label: string, duration: typeof GENERATE_TIMEOUT | typeof LIST_MODELS_TIMEOUT) =>
  <A, R>(effect: Effect.Effect<A, TextGeneratorRequestError, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} took too long to respond.` }),
          ),
      }),
    );

const sortModels = (models: Iterable<TextGeneratorModel>) =>
  [...models].sort((left, right) => left.id.localeCompare(right.id));

const readModel = (entry: { readonly id: string; readonly name?: string | null | undefined }) => {
  const id = entry.id.trim();
  return id ? { id, name: entry.name?.trim() || id } : undefined;
};

const outputLimitDetail = (label: string) => `${label} reached its output limit.`;
const reasoningOnlyDetail = (label: string) =>
  `${label} spent its whole reply budget on reasoning and wrote no answer. Turn reasoning off for it, or choose a model that answers without reasoning.`;
const noTextDetail = (label: string) => `${label} returned no text.`;

const ChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
    }),
  ),
  usage: Schema.optional(
    Schema.Struct({
      completion_tokens_details: Schema.optional(
        Schema.Struct({ reasoning_tokens: Schema.optional(Schema.Number) }),
      ),
    }),
  ),
});
const OpenAIModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});

const readChatCompletion = (label: string) => (completion: typeof ChatCompletion.Type) => {
  const choice = completion.choices[0];
  const text = choice?.message.content?.trim();
  const reasoningTokens = completion.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  if (choice?.finish_reason === "length") {
    return Effect.fail(new TextGeneratorRequestError({ detail: outputLimitDetail(label) }));
  }
  if (!text && reasoningTokens > 0) {
    return Effect.fail(new TextGeneratorRequestError({ detail: reasoningOnlyDetail(label) }));
  }
  return text
    ? Effect.succeed(text)
    : Effect.fail(new TextGeneratorRequestError({ detail: noTextDetail(label) }));
};

const openAICompatible: TextGeneratorDriver = {
  kind: "openaiCompatible",
  generate: (connection, model, prompt, call) => {
    const { label } = connection;
    const url = endpoint(connection, "/chat/completions");
    const cap = outputTokens(call);
    return generateWithFields(
      connection,
      model,
      OPENAI_FIELDS,
      cap,
      (enabled) => {
        const body: Record<string, unknown> = {
          model,
          messages: [{ role: "user", content: prompt }],
        };
        if (enabled.has("outputCap")) body.max_tokens = cap;
        if (enabled.has("reasoning")) body.reasoning_effort = "minimal";
        let request = HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body));
        if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
        return request;
      },
      (body) => decodeReply(label, body, ChatCompletion),
      readChatCompletion(label),
    ).pipe(withTimeout(label, GENERATE_TIMEOUT));
  },
  listModels: (connection) => {
    const { label } = connection;
    let request = HttpClientRequest.get(endpoint(connection, "/models"));
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(label, request, OpenAIModelList).pipe(
      Effect.map((list) => sortModels(list.data.flatMap((entry) => readModel(entry) ?? []))),
      withTimeout(label, LIST_MODELS_TIMEOUT),
    );
  },
};

const ANTHROPIC_VERSION = "2023-06-01";
/** The Messages API requires max_tokens and cannot negotiate it away, so this driver never asks above it. */
const ANTHROPIC_MAX_OUTPUT_TOKENS = 8_192;
const AnthropicMessage = Schema.Struct({
  stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});
const AnthropicModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      display_name: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const anthropicRequest = (request: HttpClientRequest.HttpClientRequest, apiKey: string) =>
  request.pipe(
    HttpClientRequest.setHeader("x-api-key", apiKey),
    HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
  );

const readAnthropicMessage = (label: string) => (message: typeof AnthropicMessage.Type) => {
  if (message.stop_reason === "max_tokens") {
    return Effect.fail(new TextGeneratorRequestError({ detail: outputLimitDetail(label) }));
  }
  const text = message.content
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("")
    .trim();
  if (!text && message.content.some((block) => block.type !== "text")) {
    return Effect.fail(new TextGeneratorRequestError({ detail: reasoningOnlyDetail(label) }));
  }
  return text
    ? Effect.succeed(text)
    : Effect.fail(new TextGeneratorRequestError({ detail: noTextDetail(label) }));
};

const anthropic: TextGeneratorDriver = {
  kind: "anthropic",
  generate: (connection, model, prompt, call) => {
    const { label } = connection;
    const url = endpoint(connection, "/messages");
    const cap = Math.min(outputTokens(call), ANTHROPIC_MAX_OUTPUT_TOKENS);
    return generateWithFields(
      connection,
      model,
      ANTHROPIC_FIELDS,
      cap,
      (enabled) => {
        const body: Record<string, unknown> = {
          model,
          max_tokens: cap,
          messages: [{ role: "user", content: prompt }],
        };
        if (enabled.has("reasoning")) body.thinking = { type: "disabled" };
        return anthropicRequest(
          HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
          connection.apiKey,
        );
      },
      (body) => decodeReply(label, body, AnthropicMessage),
      readAnthropicMessage(label),
    ).pipe(withTimeout(label, GENERATE_TIMEOUT));
  },
  listModels: Effect.fn("TextGenerator.anthropic.listModels")(
    function* (connection) {
      const { label } = connection;
      const models = new Map<string, TextGeneratorModel>();
      let after: string | undefined;
      for (let page = 0; page < MAX_MODEL_PAGES; page++) {
        let request = HttpClientRequest.get(endpoint(connection, "/models")).pipe(
          HttpClientRequest.setUrlParam("limit", "1000"),
        );
        if (after) request = HttpClientRequest.setUrlParam(request, "after_id", after);
        const result = yield* sendJson(
          label,
          anthropicRequest(request, connection.apiKey),
          AnthropicModelPage,
        );
        for (const entry of result.data) {
          const model = readModel({ id: entry.id, name: entry.display_name });
          if (model) models.set(model.id, model);
        }
        if (!result.has_more || !result.last_id || result.last_id === after) break;
        after = result.last_id;
      }
      return sortModels(models.values());
    },
    (effect, connection) => effect.pipe(withTimeout(connection.label, LIST_MODELS_TIMEOUT)),
  ),
};

export const TEXT_GENERATOR_DRIVERS: Readonly<Record<TextGeneratorKind, TextGeneratorDriver>> = {
  openaiCompatible: openAICompatible,
  anthropic,
};
