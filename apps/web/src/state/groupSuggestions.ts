import { type EnvironmentId, CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ThreadGroupSuggestionId } from "@t3tools/contracts/threadGroupSuggestions";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { orchestrationEnvironment } from "./orchestration";
import { useOrchestrationCommand } from "./use-orchestration-command";

const FAILURE_TITLE = msg("Could not answer the grouping proposal.");
const FAILURE_FALLBACK = msg("Check the connection and try again.");

/**
 * Answers a grouping proposal with the one command that names it. The command id is derived from
 * the answer and the proposal rather than randomized, so a double click or a retried request is
 * the same command instead of a second grouping.
 */
export function useAnswerGroupSuggestion() {
  const m = useMessages();
  const send = useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly suggestionId: ThreadGroupSuggestionId;
    readonly answer: "accept" | "dismiss";
  }): Promise<boolean> => {
    const result = await send({
      environmentId: input.environmentId,
      input: {
        type: `thread.groupSuggestion.${input.answer}`,
        commandId: CommandId.make(`group-suggestion:${input.answer}:${input.suggestionId}`),
        threadId: input.threadId,
        suggestionId: input.suggestionId,
      },
    });
    if (result._tag === "Success") return true;
    toastManager.add({
      type: "error",
      title: m(FAILURE_TITLE),
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(FAILURE_FALLBACK),
    });
    return false;
  };
}
