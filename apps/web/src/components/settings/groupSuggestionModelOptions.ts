import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { getDisplayModelName, type ModelEsque } from "../chat/providerIconUtils";

/** The picker's first choice: no model of its own, so the pass follows the text generation model. */
export const FOLLOW_TEXT_GENERATION_VALUE = "follow";

const INSTANCE_MODEL_SEPARATOR = ":";

export interface GroupSuggestionModelOption {
  readonly value: string;
  readonly label: string;
}

export function groupSuggestionModelValue(instanceId: ProviderInstanceId, model: string): string {
  return `${instanceId}${INSTANCE_MODEL_SEPARATOR}${model}`;
}

/** A saved selection's picker value, and null when the task follows the text generation model. */
export function groupSuggestionModelSelectionValue(
  selection: ModelSelection | null | undefined,
): string | null {
  return selection ? groupSuggestionModelValue(selection.instanceId, selection.model) : null;
}

export function parseGroupSuggestionModelValue(
  value: string,
): { readonly instanceId: ProviderInstanceId; readonly model: string } | null {
  if (value === FOLLOW_TEXT_GENERATION_VALUE) return null;
  const at = value.indexOf(INSTANCE_MODEL_SEPARATOR);
  if (at <= 0 || at === value.length - 1) return null;
  return {
    instanceId: ProviderInstanceId.make(value.slice(0, at)),
    model: value.slice(at + 1),
  };
}

/**
 * Every model a grouping pass could be given, one per text generation target, so a label has to
 * name both the instance and the model. A saved selection the targets no longer offer (a model
 * hidden, or a generator removed) is kept as an extra choice instead of dropped, because dropping
 * it would leave the picker showing the follow option while the setting still names that model.
 */
export function buildGroupSuggestionModelOptions(input: {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly selected: ModelSelection | null | undefined;
}): ReadonlyArray<GroupSuggestionModelOption> {
  const options: GroupSuggestionModelOption[] = [];
  let selectedOffered = input.selected == null;
  for (const entry of input.entries) {
    if (!entry.enabled || !entry.isAvailable) continue;
    for (const model of input.modelOptionsByInstance.get(entry.instanceId) ?? []) {
      if (model.isUnavailable) continue;
      options.push({
        value: groupSuggestionModelValue(entry.instanceId, model.slug),
        label: `${entry.displayName} · ${getDisplayModelName(model)}`,
      });
      if (input.selected?.instanceId === entry.instanceId && input.selected.model === model.slug) {
        selectedOffered = true;
      }
    }
  }
  if (!selectedOffered && input.selected) {
    options.unshift({
      value: groupSuggestionModelValue(input.selected.instanceId, input.selected.model),
      label: `${input.selected.instanceId} · ${input.selected.model}`,
    });
  }
  return options;
}
