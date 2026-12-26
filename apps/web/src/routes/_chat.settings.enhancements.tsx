import { createFileRoute } from "@tanstack/react-router";
import { EnhancementsSettingsPanel } from "../components/settings/enhancements/EnhancementsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/enhancements")({
  component: EnhancementsSettingsPanel,
});
