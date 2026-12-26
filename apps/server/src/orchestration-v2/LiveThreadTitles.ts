import {
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/** A run that has been started and has not settled yet; the guard test ties it to the original. */
export const WORKING_RUN_STATUSES = [
  "preparing",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;

/**
 * Whether a running thread may be renamed from output it has settled. Off, a title the user typed,
 * a thread no list shows, a rename already running, and output no newer than the last rename's
 * answer all keep the title. `output` needs a run still working; `run_end` needs the completion of
 * the run whose reply ended it.
 */
export function liveThreadTitleRenamingDue(input: {
  readonly enabled: boolean;
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "lineage" | "titleRenamed" | "titleRegeneration" | "lastTitleRegeneration"
  >;
  readonly run: OrchestrationV2Run | undefined;
  readonly trigger: "output" | "run_end";
  readonly outputAtMs: number;
}): boolean {
  if (
    !input.enabled ||
    input.thread.titleRenamed === true ||
    !isListedThreadLineage(input.thread.lineage) ||
    input.thread.titleRegeneration != null
  )
    return false;
  const run = input.run;
  if (run === undefined) return false;
  const worthTitling =
    input.trigger === "output"
      ? (WORKING_RUN_STATUSES as ReadonlyArray<OrchestrationV2Run["status"]>).includes(run.status)
      : run.status === "completed";
  if (!worthTitling) return false;
  const last = input.thread.lastTitleRegeneration;
  return last == null || input.outputAtMs > DateTime.toEpochMillis(last.completedAt);
}
