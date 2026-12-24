import type { ThreadGroupSuggestion } from "@t3tools/contracts";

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
 * Picks one row per proposal: the row the user is looking at when it carries the proposal, and
 * otherwise the first listed row that does. `orderedKeys` is the sidebar's visible order, so a
 * proposal whose rows are all hidden by a collapsed group simply goes unhosted.
 */
export function groupSuggestionAffordances(input: {
  readonly orderedKeys: readonly string[];
  readonly suggestionOf: (key: string) => ThreadGroupSuggestion | null | undefined;
  readonly focusedKey: string | null;
}): ReadonlyMap<string, GroupSuggestionAffordance> {
  const bySuggestion = new Map<string, { readonly first: string; readonly carriers: string[] }>();
  for (const key of input.orderedKeys) {
    const suggestion = input.suggestionOf(key);
    if (!suggestion) continue;
    const seen = bySuggestion.get(suggestion.id);
    if (seen) seen.carriers.push(key);
    else bySuggestion.set(suggestion.id, { first: key, carriers: [key] });
  }
  const hosts = new Map<string, GroupSuggestionAffordance>();
  for (const { first, carriers } of bySuggestion.values()) {
    const suggestion = input.suggestionOf(first)!;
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
