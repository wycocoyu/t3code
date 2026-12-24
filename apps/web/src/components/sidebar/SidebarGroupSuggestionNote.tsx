import { type MouseEvent as ReactMouseEvent } from "react";
import { useGT } from "gt-react";
import { ListTreeIcon, XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "../../textDirection";
import type { GroupSuggestionAffordance } from "./groupSuggestions";

/**
 * The proposal one sidebar row carries for its whole proposal. It never covers the row's own text
 * and takes no focus: reading it is optional, and the same two answers are on the row's menu.
 *
 * `compact` is for a row with no line to spare, where the proposal shares the title line and the
 * reason is read from the tooltip instead of written out.
 */
export function SidebarGroupSuggestionNote(props: {
  affordance: GroupSuggestionAffordance;
  pending: boolean;
  disabled: boolean;
  onAnswer: (answer: "accept" | "dismiss") => void;
  compact?: boolean | undefined;
}) {
  const gt = useGT();
  const { suggestion, memberCount, offscreenCount } = props.affordance;
  const answer = (event: ReactMouseEvent, kind: "accept" | "dismiss") => {
    event.preventDefault();
    event.stopPropagation();
    props.onAnswer(kind);
  };
  const acceptButton = (
    <button
      type="button"
      disabled={props.disabled}
      aria-busy={props.pending || undefined}
      onClick={(event) => answer(event, "accept")}
      className="min-w-0 shrink cursor-pointer truncate rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:no-underline"
    >
      {gt`Group as "${{ name: suggestion.name }}"`}
    </button>
  );
  const dismissButton = (
    <button
      type="button"
      disabled={props.disabled}
      aria-label={gt`Dismiss grouping proposal`}
      onClick={(event) => answer(event, "dismiss")}
      className="-mr-1 inline-flex shrink-0 cursor-pointer items-center rounded-md bg-transparent px-1 text-secondary-label outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <XIcon aria-hidden className="size-3" />
    </button>
  );
  if (props.compact) {
    return (
      <SharedTooltipTrigger
        side="top"
        label={suggestion.reason}
        render={
          <span
            data-group-suggestion="true"
            className={cn(
              "inline-flex min-w-0 shrink items-center gap-1 text-xs text-info-foreground",
              props.pending && "opacity-64",
            )}
          />
        }
      >
        <ListTreeIcon aria-hidden className="size-3 shrink-0" />
        {acceptButton}
        <span aria-hidden className="shrink-0 text-secondary-label tabular-nums">
          {gt`${{ count: memberCount }} threads`}
        </span>
        {offscreenCount > 0 ? (
          <span className="sr-only">{gt`${{ count: offscreenCount }} not listed here`}</span>
        ) : null}
        {dismissButton}
      </SharedTooltipTrigger>
    );
  }
  return (
    <div
      data-group-suggestion="true"
      className={cn(
        "mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-info-foreground",
        props.pending && "opacity-64",
      )}
    >
      <ListTreeIcon aria-hidden className="size-3 shrink-0" />
      {acceptButton}
      <SharedTooltipTrigger
        side="top"
        label={suggestion.reason}
        render={
          <span
            className="min-w-0 flex-1 truncate text-secondary-label"
            dir={textDirection(suggestion.reason)}
          />
        }
      >
        {suggestion.reason}
      </SharedTooltipTrigger>
      <span className="shrink-0 text-secondary-label tabular-nums">
        {gt`${{ count: memberCount }} threads`}
      </span>
      {offscreenCount > 0 ? (
        <span className="shrink-0 text-secondary-label">
          {gt`${{ count: offscreenCount }} not listed here`}
        </span>
      ) : null}
      {dismissButton}
    </div>
  );
}
