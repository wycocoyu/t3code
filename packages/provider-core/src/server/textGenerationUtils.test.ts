import { describe, expect, it } from "vite-plus/test";

import {
  MAX_THREAD_TITLE_SUBJECT_CODE_POINTS,
  rejectThreadTitleSubject,
  sanitizeThreadTitle,
  stripThreadTitlePrefix,
} from "./textGenerationUtils.ts";

const limit = MAX_THREAD_TITLE_SUBJECT_CODE_POINTS;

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
    { raw: "12/24 | Fix login redirect", expected: "Fix login redirect" },
    { raw: "[1224] Fix login redirect", expected: "Fix login redirect" },
    { raw: "[12/24] Fix login redirect", expected: "Fix login redirect" },
    { raw: "2026-12-24 | Fix login redirect", expected: "Fix login redirect" },
    { raw: "1224|Fix login redirect", expected: "Fix login redirect" },
    { raw: "1224｜Fix login redirect", expected: "Fix login redirect" },
    { raw: "| Fix login redirect", expected: "Fix login redirect" },
    { raw: "｜Fix login redirect", expected: "Fix login redirect" },
    { raw: "Fix login redirect", expected: "Fix login redirect" },
  ])("removes the stamped shape from $raw", ({ raw, expected }) => {
    expect(stripThreadTitlePrefix(raw)).toBe(expected);
  });

  it.each([
    "1224 - Fix login redirect",
    "1224: Fix login redirect",
    "1224 Fix login redirect",
    "1230 sync meeting notes",
    "0101 rollback runbook",
    "1130 incident review",
    "3.14 pi release notes",
    "12-24 hour turnaround",
    "2026 roadmap review",
    "12 - Signs the importer misses",
    "[1239] errors in the batch worker",
    "[API] #4821 - retry webhook deliveries",
    "1224",
  ])("leaves a subject that only starts with a number alone: %s", (raw) => {
    expect(stripThreadTitlePrefix(raw)).toBe(raw);
  });

  it.each([
    { raw: "1224 - Fix login redirect", expected: "Fix login redirect" },
    { raw: "1224: Fix login redirect", expected: "Fix login redirect" },
    { raw: "1224 Fix login redirect", expected: "Fix login redirect" },
    { raw: "1224", expected: "1224" },
  ])("removes the stamp this thread is about to get from $raw", ({ raw, expected }) => {
    expect(stripThreadTitlePrefix(raw, "1224")).toBe(expected);
  });

  it.each(["1230 sync meeting notes", "1130 incident review", "2026 roadmap review"])(
    "keeps a leading number that is not this thread's stamp: %s",
    (raw) => {
      expect(stripThreadTitlePrefix(raw, "1224")).toBe(raw);
    },
  );
});

describe("rejectThreadTitleSubject", () => {
  it.each([
    "Fix login redirect after SSO",
    "修复登录后无法跳转的问题",
    "Create title metadata for shared threads",
    "Generate title suggestions for the sidebar",
    "Write title-case helpers for the export CLI",
    "Regenerate the title for an existing thread",
    "The title is duplicated in the PDF export",
    "Provide title fallbacks when a thread has no messages",
  ])("accepts a usable subject: %s", (raw) => {
    expect(rejectThreadTitleSubject(raw, limit)).toBeUndefined();
  });

  it.each([
    "Fix login redirect\nThe session store drops the cookie.",
    "Fix login redirect\n\nBased on the conversation",
  ])("rejects a reply that is not one line: %s", (raw) => {
    expect(rejectThreadTitleSubject(raw, limit)).toBe("The model returned more than one line.");
  });

  it("rejects a code fence", () => {
    expect(rejectThreadTitleSubject("```Fix login redirect```", limit)).toBe(
      "The model returned a Markdown code fence.",
    );
  });

  it.each(["## Fix login redirect", "# Fix login redirect"])("rejects a heading: %s", (raw) => {
    expect(rejectThreadTitleSubject(raw, limit)).toBe("The model returned a Markdown heading.");
  });

  it.each(["User: fix the login redirect", "助手：修复登录跳转", "Assistant: fix login"])(
    "rejects a role label: %s",
    (raw) => {
      expect(rejectThreadTitleSubject(raw, limit)).toBe("The model returned a role label.");
    },
  );

  it.each([
    "title: Fix login redirect",
    "标题：修复登录跳转",
    "根据对话内容，标题是修复登录",
    "Based on the conversation, fix login",
    "According to the thread the login redirect breaks",
  ])("rejects a meta prefix: %s", (raw) => {
    expect(rejectThreadTitleSubject(raw, limit)).toBe("The model returned a meta prefix.");
  });

  it.each([
    "Generate a title that will help the user recognize this thread weeks later",
    "Regenerate the title for an existing T3 Code thread so the user can recognize it",
    "Return JSON with keys title and needsRefinement",
    "Editorial rules for the title",
    "Subject: login redirect",
  ])("rejects an echoed instruction: %s", (raw) => {
    expect(rejectThreadTitleSubject(raw, limit)).toBe("The model returned an echoed instruction.");
  });

  it("rejects a subject longer than the limit without shortening it", () => {
    const tooLong = `${"a".repeat(limit)} b`;
    expect(rejectThreadTitleSubject(tooLong, limit)).toBe(
      `The model returned a title longer than ${limit} characters.`,
    );
    expect(rejectThreadTitleSubject("a".repeat(limit), limit)).toBeUndefined();
  });

  it("keeps the long reply the repo already treats as a valid title", () => {
    const typical = "Reconnect failures after restart because the session state does not recover";
    expect([...typical].length).toBeGreaterThan(60);
    expect([...typical].length).toBeLessThan(limit);
    expect(rejectThreadTitleSubject(typical, limit)).toBeUndefined();
  });

  it("leaves length to the sanitizer when no limit is given", () => {
    const long = "r".repeat(110);
    expect(sanitizeThreadTitle(long)).toBe(long);
    expect(rejectThreadTitleSubject(long, limit)).toBe(
      `The model returned a title longer than ${limit} characters.`,
    );
    expect(rejectThreadTitleSubject(long)).toBeUndefined();
  });

  it("counts code points, not UTF-16 units", () => {
    const flags = "🇺🇸".repeat(24);
    expect(flags.length).toBeGreaterThan(limit);
    expect(rejectThreadTitleSubject(`${flags} review`, limit)).toBeUndefined();
  });
});
