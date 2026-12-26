import type { ThreadGroupSuggestion } from "@t3tools/contracts/threadGroupSuggestions";

/**
 * One grouping proposal, written against the single row that should speak for it. A proposal is
 * carried by every thread it names, so without this the sidebar would repeat it once per member.
 */
export interface GroupSuggestionAffordance {
  readonly suggestion: ThreadGroupSuggestion;
  /** Threads the proposal claims, as the pass counted them. */
  readonly memberCount: number;
  /** Claimed threads whose row is not in the list right now, so the count is never a surprise. */
  readonly offscreenCount: number;
}

/**
 * Picks one row per proposal: the focused row when it carries one, else the first listed row that
 * does. `rows` is a map rather than a callback, so the caller's render can be memoized.
 */
export function groupSuggestionAffordances(input: {
  readonly orderedKeys: readonly string[];
  readonly rows: ReadonlyMap<
    string,
    { readonly groupSuggestion?: ThreadGroupSuggestion | null | undefined }
  >;
  readonly focusedKey: string | null;
}): ReadonlyMap<string, GroupSuggestionAffordance> {
  const bySuggestion = new Map<
    string,
    { readonly suggestion: ThreadGroupSuggestion; readonly first: string; carriers: string[] }
  >();
  for (const key of input.orderedKeys) {
    const suggestion = input.rows.get(key)?.groupSuggestion;
    if (!suggestion) continue;
    const seen = bySuggestion.get(suggestion.id);
    if (seen) seen.carriers.push(key);
    else bySuggestion.set(suggestion.id, { suggestion, first: key, carriers: [key] });
  }
  const hosts = new Map<string, GroupSuggestionAffordance>();
  for (const { suggestion, first, carriers } of bySuggestion.values()) {
    const host =
      input.focusedKey !== null && carriers.includes(input.focusedKey) ? input.focusedKey : first;
    hosts.set(host, {
      suggestion,
      memberCount: suggestion.threadIds.length,
      offscreenCount: Math.max(0, suggestion.threadIds.length - carriers.length),
    });
  }
  return hosts;
}
