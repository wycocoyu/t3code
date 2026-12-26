import { msg } from "gt-react";
import type { SettingsSearchItem } from "../settingsSearch";

export const enhancementSearchItems = [
  {
    id: "thread-group-suggestions",
    title: msg("Thread grouping suggestions"),
    to: "/settings/enhancements",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "beta suggest group similar threads proposal propose accept dismiss ignore reason organize by topic automatic clustering",
      ),
    ],
  },
  {
    id: "thread-group-suggestion-model",
    title: msg("Grouping suggestion model"),
    to: "/settings/enhancements",
    // Shown only while suggestions are on, so search lands on the switch that turns them on.
    targetId: "thread-group-suggestions",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "beta suggest group model text generator cheap fast follow thread titles naming proposals",
      ),
    ],
  },
  {
    id: "live-thread-titles",
    title: msg("Rename running threads"),
    to: "/settings/enhancements",
    scope: "environment-defaults",
    searchTerms: [msg("beta live title rename regenerate drift running thread intent name")],
  },
  {
    id: "live-thread-title-window",
    title: msg("Rename window"),
    to: "/settings/enhancements",
    // Shown only while live renaming is on, so search lands on the switch that turns it on.
    targetId: "live-thread-titles",
    scope: "environment-defaults",
    searchTerms: [msg("live title rename window seconds quiet debounce delay regenerate")],
  },
  {
    id: "thread-title-prefix",
    title: msg("Thread title dates"),
    to: "/settings/enhancements",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "beta date prefix day month mmdd stamp numbering generated thread title convention order",
      ),
    ],
  },
  {
    id: "sidebar-show-single-environment",
    title: msg("Show device on single machine"),
    to: "/settings/enhancements",
    searchTerms: [
      msg(
        "device machine environment host name show hide sidebar thread row single one computer laptop desktop duplicate",
      ),
    ],
  },
  {
    id: "provider-marks",
    title: msg("Provider marks"),
    to: "/settings/enhancements",
    searchTerms: [msg("hide logo icon mark pi codex claude ugly model picker sidebar")],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
