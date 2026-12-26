import { graphemePrefix } from "@t3tools/shared/graphemes";

import { TextGenerationError } from "@t3tools/contracts/git";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const isTextGenerationError = Schema.is(TextGenerationError);
const decodeJsonThreadTitle = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ title: Schema.String })),
);

export function toJsonSchemaObject(schema: Schema.Top): unknown {
  const document = Schema.toJsonSchemaDocument(Schema.toType(schema), {
    onExcessProperty: "error",
  });
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    return { ...document.schema, $defs: document.definitions };
  }
  return document.schema;
}

export function limitSection(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = value.charCodeAt(maxChars - 1);
  const truncated = value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars);
  return `${truncated}\n\n[truncated]`;
}

export function sanitizeCommitSubject(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const withoutTrailingPeriod = singleLine.replace(/[.]+$/g, "").trim();
  if (withoutTrailingPeriod.length === 0) {
    return "Update project files";
  }

  if (withoutTrailingPeriod.length <= 72) {
    return withoutTrailingPeriod;
  }
  return graphemePrefix(withoutTrailingPeriod, 72).trimEnd() || "Update project files";
}

export function sanitizePrTitle(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  if (singleLine.length > 0) {
    return singleLine;
  }
  return "Update project changes";
}

const MAX_THREAD_TITLE_CHARS = 120;

/** A date the model prepends, in a shape the server's own convention uses. */
const BRACKETED_TITLE_DATE = /^\[\s*([^\]]{1,10})\s*\]\s*(?:[|｜:：–—·•-]|\s|$)/u;
const SPOKEN_TITLE_DATE =
  /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2})\s*(?:[|｜:：–—·•-]|\s|$)/u;
const PIPED_TITLE_DATE = /^(\d{4})\s*[|｜]/u;
const TITLE_DATE_SHAPES: ReadonlyArray<RegExp> = [
  BRACKETED_TITLE_DATE,
  SPOKEN_TITLE_DATE,
  PIPED_TITLE_DATE,
];
const TITLE_SEPARATOR_RUN = /^[\s|｜:：–—·•-]+/u;
const DATE_FIELD = /^\d{1,2}$/u;

const isDateField = (value: string | undefined, maximum: number): boolean =>
  value !== undefined && DATE_FIELD.test(value) && Number(value) >= 1 && Number(value) <= maximum;

/** `1224`, `12/24` and `2026-12-24` name a day; `2026` and `1239` are only a leading number. */
function looksLikeCalendarDate(token: string): boolean {
  const fields = token.split(/[-/.]/u);
  if (fields.length === 3) return isDateField(fields[1], 12) && isDateField(fields[2], 31);
  if (fields.length === 2) return isDateField(fields[0], 12) && isDateField(fields[1], 31);
  if (fields.length !== 1 || token.length !== 4) return false;
  return isDateField(token.slice(0, 2), 12) && isDateField(token.slice(2), 31);
}

/**
 * The subject on its own, without a date the model wrote the way the server stamps one. Only a
 * bracketed date, a pipe, or a spelled-out date counts, so `1230 sync meeting notes` stays whole.
 * `ownDatePrefix` names the stamp this thread is about to receive: a reply opening with it echoes
 * that stamp, so `1224 - Fix login` loses the date instead of doubling it in the composed title.
 */
export function stripThreadTitlePrefix(raw: string, ownDatePrefix?: string): string {
  const subject = raw.trim();
  if (ownDatePrefix !== undefined && subject.startsWith(ownDatePrefix)) {
    const echoed = subject.slice(ownDatePrefix.length);
    if (echoed.length === 0 || TITLE_SEPARATOR_RUN.test(echoed)) {
      const rest = echoed.replace(TITLE_SEPARATOR_RUN, "").trim();
      return rest.length === 0 ? subject : rest;
    }
  }
  for (const pattern of TITLE_DATE_SHAPES) {
    const match = pattern.exec(subject);
    if (match === null || !looksLikeCalendarDate(match[1] ?? "")) continue;
    const rest = subject.slice(match[0].length).replace(TITLE_SEPARATOR_RUN, "").trim();
    return rest.length === 0 ? subject : rest;
  }
  const rest = subject.replace(/^[|｜][\s:：]*/u, "").trim();
  return rest.length === 0 ? subject : rest;
}

/** Past this, a stamped subject reads as the model's reasoning rather than as a label. */
export const MAX_THREAD_TITLE_SUBJECT_CODE_POINTS = 90;

const REJECTED_TITLE_SUBJECTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^#{1,6}\s/u, "a Markdown heading"],
  [/^##/u, "a Markdown heading"],
  [/^(?:user|assistant|agent|human|system|用户|助手|回复|模型)\s*[:：]/iu, "a role label"],
  [/^title\s*[:：]/iu, "a meta prefix"],
  [/^(?:标题|题目)\s*[:：]/u, "a meta prefix"],
  [/^(?:根据|基于)对话/u, "a meta prefix"],
  [/^(?:based on|according to) the (?:conversation|thread)\b/iu, "a meta prefix"],
  [/^(?:subject|outcome)\s*[:：]/iu, "an echoed instruction"],
  [/^editorial\s+rules?\b/iu, "an echoed instruction"],
  [/^return\s+json\b/iu, "an echoed instruction"],
  [/^generate a title that will help\b/iu, "an echoed instruction"],
  [/^regenerate the title for an existing t3 code thread/iu, "an echoed instruction"],
];

/**
 * Why a generated title cannot be a thread subject, or undefined when it can. Rejecting keeps the
 * thread's current title, since a half-truncated answer still reads as if it were meant.
 *
 * `maxSubjectCodePoints` is optional because only the dated convention asks for a short subject:
 * an unstamped thread keeps whatever upstream's sanitizer can fit.
 */
export function rejectThreadTitleSubject(
  raw: string,
  maxSubjectCodePoints?: number,
): string | undefined {
  if (
    raw
      .trim()
      .split(/\r?\n/u)
      .filter((line) => line.trim().length > 0).length > 1
  ) {
    return "The model returned more than one line.";
  }
  if (raw.includes("```")) {
    return "The model returned a Markdown code fence.";
  }
  const subject = sanitizeThreadTitle(raw);
  const rejection = REJECTED_TITLE_SUBJECTS.find(([pattern]) => pattern.test(subject));
  if (rejection !== undefined) return `The model returned ${rejection[1]}.`;
  if (maxSubjectCodePoints !== undefined && [...subject].length > maxSubjectCodePoints) {
    return `The model returned a title longer than ${maxSubjectCodePoints} characters.`;
  }
  return undefined;
}

export function sanitizeThreadTitle(raw: string): string {
  // Unwrap a JSON-formatted title before truncation can cut off the closing brace.
  const decoded = decodeJsonThreadTitle(raw);
  const title = Option.isSome(decoded) ? decoded.value.title : raw;
  const normalized = title
    .trim()
    .split(/\r?\n/g)[0]
    ?.trim()
    .replace(/^(['"`])((?:(?!\1).)*)\1$/, "$2")
    .trim()
    .replace(/\s+/g, " ");

  if (!normalized || normalized.trim().length === 0) {
    return "New thread";
  }

  if (normalized.length <= MAX_THREAD_TITLE_CHARS) {
    return normalized;
  }

  return `${graphemePrefix(normalized, MAX_THREAD_TITLE_CHARS - 3).trimEnd()}...`;
}

function cliLabel(cliName: string): string {
  const capitalized = cliName.charAt(0).toUpperCase() + cliName.slice(1);
  return `${capitalized} CLI (\`${cliName}\`)`;
}

export function normalizeCliError(
  cliName: string,
  operation: string,
  error: unknown,
  fallback: string,
): TextGenerationError {
  if (isTextGenerationError(error)) {
    return error;
  }

  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (
      error.message.includes(`Command not found: ${cliName}`) ||
      lower.includes(`spawn ${cliName}`) ||
      lower.includes("enoent")
    ) {
      return new TextGenerationError({
        operation,
        detail: `${cliLabel(cliName)} is required but not available on PATH.`,
        cause: error,
      });
    }
    return new TextGenerationError({
      operation,
      detail: fallback,
      cause: error,
    });
  }

  return new TextGenerationError({
    operation,
    detail: fallback,
    cause: error,
  });
}
