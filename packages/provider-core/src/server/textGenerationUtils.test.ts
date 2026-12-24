import { describe, expect, it } from "vite-plus/test";

import {
  MAX_THREAD_TITLE_SUBJECT_CODE_POINTS,
  rejectThreadTitleSubject,
  sanitizeThreadTitle,
  stripThreadTitlePrefix,
} from "./textGenerationUtils.ts";

describe("sanitizeThreadTitle", () => {
  it.each([{ raw: '"Fix login redirect"', expected: "Fix login redirect" }])(
    "unwraps only a quote pair around the whole title: $raw",
    ({ raw, expected }) => {
      expect(sanitizeThreadTitle(raw)).toBe(expected);
    },
  );

  it("does not split a flag at the truncation point", () => {
    const prefix = "a".repeat(115);
    expect(sanitizeThreadTitle(`${prefix}🇺🇸 and more words`)).toBe(`${prefix}...`);
  });
});

describe("stripThreadTitlePrefix", () => {
  it.each([
    { raw: "1224 | Fix login redirect", expected: "Fix login redirect" },
    { raw: "2026-12-24 Fix login redirect", expected: "Fix login redirect" },
    { raw: "12/24 Fix login redirect", expected: "Fix login redirect" },
    { raw: "[1224] Fix login redirect", expected: "Fix login redirect" },
    { raw: "1224|Fix login redirect", expected: "Fix login redirect" },
    { raw: "1224 - Fix login redirect", expected: "Fix login redirect" },
    { raw: "1224: Fix login redirect", expected: "Fix login redirect" },
    { raw: " 1224  Fix login redirect ", expected: "Fix login redirect" },
    { raw: "| Fix login redirect", expected: "Fix login redirect" },
    { raw: "｜Fix login redirect", expected: "Fix login redirect" },
    { raw: "Fix login redirect", expected: "Fix login redirect" },
    { raw: "2026 roadmap review", expected: "2026 roadmap review" },
    { raw: "12 - Signs the importer misses", expected: "12 - Signs the importer misses" },
    {
      raw: "[API] #4821 - retry webhook deliveries",
      expected: "[API] #4821 - retry webhook deliveries",
    },
    { raw: "1239 errors in the batch worker", expected: "1239 errors in the batch worker" },
    { raw: "1224", expected: "1224" },
  ])("keeps only the subject: $raw", ({ raw, expected }) => {
    expect(stripThreadTitlePrefix(raw)).toBe(expected);
  });
});

describe("rejectThreadTitleSubject", () => {
  it("accepts a plain subject", () => {
    expect(rejectThreadTitleSubject("Fix login redirect after SSO")).toBeUndefined();
    expect(rejectThreadTitleSubject("修复登录后无法跳转的问题")).toBeUndefined();
  });

  it.each([
    "Fix login redirect\nThe session store drops the cookie.",
    "Fix login redirect\n\nBased on the conversation",
  ])("rejects a reply that is not one line: %s", (raw) => {
    expect(rejectThreadTitleSubject(raw)).toBe("The model returned more than one line.");
  });

  it("rejects a code fence", () => {
    expect(rejectThreadTitleSubject("```Fix login redirect```")).toBe(
      "The model returned a Markdown code fence.",
    );
  });

  it.each(["## Fix login redirect", "# Fix login redirect"])("rejects a heading: %s", (raw) => {
    expect(rejectThreadTitleSubject(raw)).toBe("The model returned a Markdown heading.");
  });

  it.each(["User: fix the login redirect", "助手：修复登录跳转", "Assistant: fix login"])(
    "rejects a role label: %s",
    (raw) => {
      expect(rejectThreadTitleSubject(raw)).toBe("The model returned a role label.");
    },
  );

  it.each([
    "title: Fix login redirect",
    "The title is a login redirect fix",
    "标题：修复登录跳转",
    "根据对话内容，标题是修复登录",
    "Based on the conversation, fix login",
    "According to the thread the login redirect breaks",
  ])("rejects a meta prefix: %s", (raw) => {
    expect(rejectThreadTitleSubject(raw)).toBe("The model returned a meta prefix.");
  });

  it.each([
    "Generate a title that helps the user recognize this thread",
    "Regenerate the title for an existing T3 Code thread",
    "Return JSON with keys title and needsRefinement",
    "Editorial rules for the title",
    "Subject: login redirect",
    "Here is the title for this conversation",
  ])("rejects an echoed instruction: %s", (raw) => {
    expect(rejectThreadTitleSubject(raw)).toBe("The model returned an echoed instruction.");
  });

  it("rejects a subject longer than the limit without truncating it", () => {
    const tooLong = `${"a".repeat(MAX_THREAD_TITLE_SUBJECT_CODE_POINTS)} b`;
    expect(rejectThreadTitleSubject(tooLong)).toBe(
      `The model returned a title longer than ${MAX_THREAD_TITLE_SUBJECT_CODE_POINTS} characters.`,
    );
    expect(
      rejectThreadTitleSubject("a".repeat(MAX_THREAD_TITLE_SUBJECT_CODE_POINTS)),
    ).toBeUndefined();
  });

  it("counts code points, not UTF-16 units", () => {
    const flags = "🇺🇸".repeat(16);
    expect(flags.length).toBeGreaterThan(MAX_THREAD_TITLE_SUBJECT_CODE_POINTS);
    expect(rejectThreadTitleSubject(`${flags} review`)).toBeUndefined();
  });

  it("rejects rather than shortens a long title", () => {
    const long = "Fix login redirect because the session state does not recover after a restart";
    expect(sanitizeThreadTitle(long)).toBe(long);
    expect(rejectThreadTitleSubject(long)).toBeDefined();
  });
});
