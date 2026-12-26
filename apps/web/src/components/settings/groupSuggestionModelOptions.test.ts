import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ModelEsque } from "../chat/providerIconUtils";

import {
  buildGroupSuggestionModelOptions,
  FOLLOW_TEXT_GENERATION_VALUE,
  groupSuggestionModelSelectionValue,
  parseGroupSuggestionModelValue,
} from "./groupSuggestionModelOptions";

const instance = (id: string, overrides?: Partial<ProviderInstanceEntry>) =>
  ({
    instanceId: ProviderInstanceId.make(id),
    displayName: id,
    enabled: true,
    isAvailable: true,
    ...overrides,
  }) as ProviderInstanceEntry;

const model = (slug: string, overrides?: Partial<ModelEsque>): ModelEsque => ({
  slug,
  name: slug,
  ...overrides,
});

const selection = (instanceId: string, modelSlug: string) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: modelSlug,
});

describe("buildGroupSuggestionModelOptions", () => {
  it("names both the instance and the model, since one list spans every target", () => {
    const options = buildGroupSuggestionModelOptions({
      entries: [instance("openai"), instance("local")],
      modelOptionsByInstance: new Map([
        [ProviderInstanceId.make("openai"), [model("gpt-5.2", { name: "GPT-5.2" })]],
        [ProviderInstanceId.make("local"), [model("llama-3.3")]],
      ]),
      selected: null,
    });
    expect(options).toEqual([
      { value: "openai:gpt-5.2", label: "openai · GPT-5.2" },
      { value: "local:llama-3.3", label: "local · llama-3.3" },
    ]);
  });

  it("skips targets that are off or unavailable, and models that are neither", () => {
    const options = buildGroupSuggestionModelOptions({
      entries: [
        instance("off", { enabled: false }),
        instance("down", { isAvailable: false }),
        instance("ok"),
      ],
      modelOptionsByInstance: new Map([
        [ProviderInstanceId.make("off"), [model("hidden")]],
        [ProviderInstanceId.make("down"), [model("unreachable")]],
        [
          ProviderInstanceId.make("ok"),
          [model("retired", { isUnavailable: true }), model("usable", { name: "Usable" })],
        ],
      ]),
      selected: null,
    });
    expect(options.map((option) => option.value)).toEqual(["ok:usable"]);
  });

  it("keeps a saved model the targets no longer offer rather than showing follow for it", () => {
    const options = buildGroupSuggestionModelOptions({
      entries: [instance("openai")],
      modelOptionsByInstance: new Map([[ProviderInstanceId.make("openai"), [model("gpt-5.2")]]]),
      selected: selection("retired", "small-1"),
    });
    expect(options.map((option) => option.value)).toEqual(["retired:small-1", "openai:gpt-5.2"]);
  });
});

describe("groupSuggestionModelSelectionValue", () => {
  it("has no value while the task follows the text generation model", () => {
    expect(groupSuggestionModelSelectionValue(null)).toBeNull();
    expect(groupSuggestionModelSelectionValue(selection("openai", "gpt-5.2"))).toBe(
      "openai:gpt-5.2",
    );
  });
});

describe("parseGroupSuggestionModelValue", () => {
  it("maps the follow choice back to no model of its own", () => {
    expect(parseGroupSuggestionModelValue(FOLLOW_TEXT_GENERATION_VALUE)).toBeNull();
  });

  it("splits at the first separator, so a namespaced slug survives", () => {
    const picked = parseGroupSuggestionModelValue("openrouter:openai/gpt-5.2");
    expect(picked?.instanceId).toBe(ProviderInstanceId.make("openrouter"));
    expect(picked?.model).toBe("openai/gpt-5.2");
  });

  it("rejects a value with no model", () => {
    expect(parseGroupSuggestionModelValue("openai:")).toBeNull();
    expect(parseGroupSuggestionModelValue(":gpt-5.2")).toBeNull();
    expect(parseGroupSuggestionModelValue("no-separator")).toBeNull();
  });
});
