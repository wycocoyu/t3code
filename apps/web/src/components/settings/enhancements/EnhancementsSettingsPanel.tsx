import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { SlidersHorizontalIcon, XIcon } from "lucide-react";
import {
  DEFAULT_LIVE_THREAD_TITLE_RENAMING_DEBOUNCE_SECONDS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_LIVE_THREAD_TITLE_RENAMING_DEBOUNCE_SECONDS,
  MIN_LIVE_THREAD_TITLE_RENAMING_DEBOUNCE_SECONDS,
  type ThreadTitlePrefix,
} from "@t3tools/contracts/settings";
import { pickModelSelection } from "@t3tools/shared/model";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { Alert, AlertAction, AlertDescription } from "../../ui/alert";
import { Button } from "../../ui/button";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { commitNumberFieldOnEnter } from "../commitNumberFieldOnEnter";
import { providerClients } from "../providerDriverMeta";
import { ScopedSwitch } from "../ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { useSettingsScope } from "../SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../useScopedSettings";
import { getTextGenerationModelOptionsByInstance } from "~/modelSelection";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useTextGenerationTargets } from "~/textGenerators";
import {
  buildGroupSuggestionModelOptions,
  FOLLOW_TEXT_GENERATION_VALUE,
  groupSuggestionModelSelectionValue,
  parseGroupSuggestionModelValue,
} from "./groupSuggestionModelOptions";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

export function EnhancementsSettingsPanel() {
  const gt = useGT();
  const [dismissed, setDismissed] = useLocalStorage(
    "t3code:enhancements-notice-dismissed",
    false,
    Schema.Boolean,
  );
  return (
    <SettingsPageContainer
      banner={
        dismissed ? null : (
          <Alert variant="info">
            <SlidersHorizontalIcon />
            <AlertDescription>
              <T>These settings are exclusive to this custom build of T3 Code.</T>
            </AlertDescription>
            <AlertAction>
              <Button
                aria-label={gt`Dismiss`}
                onClick={() => setDismissed(true)}
                size="icon-xs"
                variant="ghost-muted"
              >
                <XIcon />
              </Button>
            </AlertAction>
          </Alert>
        )
      }
    >
      <SettingsSection title={gt`Threads`}>
        <ThreadTitlePrefixRow />
        <LiveThreadTitlesRow />
        <ThreadGroupSuggestionsRow />
      </SettingsSection>
      <AppearanceSection />
    </SettingsPageContainer>
  );
}

function AppearanceSection() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsSection title={gt`Appearance`}>
      <SettingsRow
        {...searchableSetting("sidebar-show-single-environment")}
        description={gt`Show the machine name on sidebar thread rows even when only one device is connected. Multiple connected devices always show it unless hidden in Sidebar thread rows.`}
        resetAction={
          settings.sidebarShowSingleEnvironment !==
          DEFAULT_UNIFIED_SETTINGS.sidebarShowSingleEnvironment ? (
            <SettingResetButton
              ariaLabel={gt`Reset device name on single machine to default`}
              onClick={() =>
                updateSettings({
                  sidebarShowSingleEnvironment:
                    DEFAULT_UNIFIED_SETTINGS.sidebarShowSingleEnvironment,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.sidebarShowSingleEnvironment}
            onCheckedChange={(checked) =>
              updateSettings({ sidebarShowSingleEnvironment: Boolean(checked) })
            }
            aria-label={gt`Show device on single machine`}
          />
        }
      />
      <SettingsRow
        {...searchableSetting("provider-marks")}
        description={gt`Hide a provider's mark everywhere; its initials take its place.`}
        resetAction={
          !Equal.equals(
            settings.hiddenProviderMarkDrivers,
            DEFAULT_UNIFIED_SETTINGS.hiddenProviderMarkDrivers,
          ) ? (
            <SettingResetButton
              ariaLabel={gt`Reset hidden provider marks to default`}
              onClick={() =>
                updateSettings({
                  hiddenProviderMarkDrivers: DEFAULT_UNIFIED_SETTINGS.hiddenProviderMarkDrivers,
                })
              }
            />
          ) : null
        }
      >
        <div className="flex flex-wrap items-center gap-1.5 py-2">
          {providerClients.definitions.map((definition) => {
            const shown = !settings.hiddenProviderMarkDrivers.includes(definition.driverKind);
            return (
              <button
                key={definition.driverKind}
                type="button"
                aria-pressed={shown}
                onClick={() =>
                  updateSettings({
                    hiddenProviderMarkDrivers: shown
                      ? [...settings.hiddenProviderMarkDrivers, definition.driverKind]
                      : settings.hiddenProviderMarkDrivers.filter(
                          (driverKind) => driverKind !== definition.driverKind,
                        ),
                  })
                }
                className={cn(
                  "rounded-full border border-border px-2 py-1 text-2xs leading-none",
                  shown ? "text-foreground" : "text-muted-foreground line-through",
                )}
              >
                {definition.label}
              </button>
            );
          })}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}

function ThreadGroupSuggestionsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("thread-group-suggestions")}
      settingKeys={["threadGroupSuggestionsEnabled"]}
      description={gt`A model reads your open threads and proposes grouping the similar ones. Nothing is grouped until you accept a proposal, and one you dismiss is not offered again. Each proposal shows on the threads it covers, with the reason it was made.`}
      control={
        <ScopedSwitch
          settingKeys={["threadGroupSuggestionsEnabled"]}
          checked={settings.threadGroupSuggestionsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ threadGroupSuggestionsEnabled: Boolean(checked) })
          }
          aria-label={gt`Thread grouping suggestions`}
        />
      }
    >
      {settings.threadGroupSuggestionsEnabled ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <ThreadGroupSuggestionModelRow />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function ThreadGroupSuggestionModelRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["threadGroupSuggestionModelSelection"]);
  const { environment, connectedEnvironments } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const gt = useGT();
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const targets = useTextGenerationTargets({
    environmentId: environment?.environmentId ?? null,
    settings,
    providers: serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [
      settings.threadGroupSuggestionModelSelection,
      settings.textGenerationModelSelection,
    ],
  });
  const dedicated = settings.threadGroupSuggestionModelSelection;
  const options = buildGroupSuggestionModelOptions({
    entries: targets.entries,
    modelOptionsByInstance: getTextGenerationModelOptionsByInstance(
      settings,
      targets.providers,
      dedicated?.instanceId ?? null,
      dedicated?.model ?? null,
    ),
    selected: dedicated,
  });
  const selectedValue = mixed
    ? null
    : (groupSuggestionModelSelectionValue(dedicated) ?? FOLLOW_TEXT_GENERATION_VALUE);
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("thread-group-suggestion-model")}
      settingKeys={["threadGroupSuggestionModelSelection"]}
      description={gt`Model that reads the threads a grouping proposal is made from. Following the text generation model uses the same one that writes thread titles.`}
      resetAction={
        mixed || dedicated !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset grouping suggestion model to default`}
            onClick={() => updateSettings({ threadGroupSuggestionModelSelection: null })}
          />
        ) : null
      }
      control={
        connectedEnvironments.length === 0 ? (
          <span className="text-sm text-muted-foreground">
            <T>Connect an environment to choose its grouping suggestion model.</T>
          </span>
        ) : (
          <Select
            value={selectedValue}
            onValueChange={(value) => {
              const picked = parseGroupSuggestionModelValue(String(value ?? ""));
              updateSettings({
                threadGroupSuggestionModelSelection: picked
                  ? pickModelSelection(dedicated, picked.instanceId, picked.model)
                  : null,
              });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-56"
              aria-label={gt`Grouping suggestion model`}
            >
              <SelectValue>
                {(value: string | null) =>
                  value === null
                    ? gt`Mixed`
                    : value === FOLLOW_TEXT_GENERATION_VALUE
                      ? gt`Follow the text generation model`
                      : (options.find((option) => option.value === value)?.label ?? value)
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value={FOLLOW_TEXT_GENERATION_VALUE}>
                {gt`Follow the text generation model`}
              </SelectItem>
              {options.map((option) => (
                <SelectItem key={option.value} hideIndicator value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )
      }
    />
  );
}

function LiveThreadTitlesRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("live-thread-titles")}
      settingKeys={["liveThreadTitleRenamingEnabled"]}
      description={gt`Rename a running thread once its replies have moved away from the title it was given. A thread you renamed yourself keeps that name.`}
      control={
        <ScopedSwitch
          settingKeys={["liveThreadTitleRenamingEnabled"]}
          checked={settings.liveThreadTitleRenamingEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ liveThreadTitleRenamingEnabled: Boolean(checked) })
          }
          aria-label={gt`Rename running threads`}
        />
      }
    >
      {settings.liveThreadTitleRenamingEnabled ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <LiveThreadTitleWindowRow />
        </div>
      ) : null}
    </SettingsRow>
  );
}

const THREAD_TITLE_PREFIX_LABELS: Record<ThreadTitlePrefix, string> = {
  none: msg("No date"),
  mmdd: msg("Month and day"),
};

function ThreadTitlePrefixRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["threadTitlePrefix"]);
  const messages = useMessages();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("thread-title-prefix")}
      settingKeys={["threadTitlePrefix"]}
      description={gt`Put the day a thread started in front of its generated title, as 1224, so a long list reads in date order. The model only writes the subject.`}
      resetAction={
        mixed || settings.threadTitlePrefix !== DEFAULT_SERVER_SETTINGS.threadTitlePrefix ? (
          <SettingResetButton
            ariaLabel={gt`Reset thread title dates to default`}
            onClick={() =>
              updateSettings({ threadTitlePrefix: DEFAULT_SERVER_SETTINGS.threadTitlePrefix })
            }
          />
        ) : null
      }
      control={
        <Select
          value={mixed ? null : settings.threadTitlePrefix}
          onValueChange={(value) => {
            if (value === "none" || value === "mmdd") {
              updateSettings({ threadTitlePrefix: value });
            }
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Thread title dates`}>
            <SelectValue>
              {(value: ThreadTitlePrefix | null) =>
                value === null ? gt`Mixed` : messages(THREAD_TITLE_PREFIX_LABELS[value])
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="none">
              {messages(THREAD_TITLE_PREFIX_LABELS.none)}
            </SelectItem>
            <SelectItem hideIndicator value="mmdd">
              {messages(THREAD_TITLE_PREFIX_LABELS.mmdd)}
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

function LiveThreadTitleWindowRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["liveThreadTitleRenamingDebounceSeconds"]);
  const gt = useGT();
  const seconds = settings.liveThreadTitleRenamingDebounceSeconds;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("live-thread-title-window")}
      settingKeys={["liveThreadTitleRenamingDebounceSeconds"]}
      description={gt`Seconds a running thread must go without a new reply before its title is regenerated.`}
      resetAction={
        mixed || seconds !== DEFAULT_LIVE_THREAD_TITLE_RENAMING_DEBOUNCE_SECONDS ? (
          <SettingResetButton
            ariaLabel={gt`Reset the rename window to default`}
            onClick={() =>
              updateSettings({
                liveThreadTitleRenamingDebounceSeconds:
                  DEFAULT_LIVE_THREAD_TITLE_RENAMING_DEBOUNCE_SECONDS,
              })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : seconds}
            min={MIN_LIVE_THREAD_TITLE_RENAMING_DEBOUNCE_SECONDS}
            max={MAX_LIVE_THREAD_TITLE_RENAMING_DEBOUNCE_SECONDS}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === seconds))
                return;
              updateSettings({ liveThreadTitleRenamingDebounceSeconds: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Rename window in seconds`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}
