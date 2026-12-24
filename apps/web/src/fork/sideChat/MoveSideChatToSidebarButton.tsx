/* oxlint-disable t3code/no-untranslated-copy -- fork UI ships in English only */
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { FORK_WS_METHODS } from "@t3tools/contracts/fork/rpc";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { toastManager } from "../../components/ui/toast";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useOpenSurfaceInMainView } from "../../hooks/useOpenSurfaceInMainView";
import type { ThreadSurface } from "../../rightPanelStore";
import { useAtomCommand } from "../../state/use-atom-command";

const promoteSideChat = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:side-chat:promote",
  tag: FORK_WS_METHODS.sideChatPromote,
});

/** Turns the side chat into a regular thread and opens it on the main screen. */
export function MoveSideChatToSidebarButton(props: {
  readonly parentRef: ScopedThreadRef;
  readonly surface: ThreadSurface;
  readonly disabled: boolean;
}) {
  const promote = useAtomCommand(promoteSideChat, { reportFailure: false });
  const openInMainView = useOpenSurfaceInMainView(props.parentRef);
  const [busy, setBusy] = useState(false);

  const moveToSidebar = async () => {
    if (props.disabled || busy) return;
    setBusy(true);
    const result = await promote({
      environmentId: props.parentRef.environmentId,
      input: { threadId: props.surface.threadId },
    });
    setBusy(false);
    if (result._tag === "Success") {
      openInMainView(props.surface);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Could not move the side chat to the sidebar",
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          variant="ghost"
          size="xs"
          aria-disabled={props.disabled || busy || undefined}
          onClick={() => void moveToSidebar()}
        >
          Move to sidebar
        </Button>
      }
      label={
        props.disabled
          ? "Available after the first message."
          : "Makes this side chat a regular thread in the sidebar."
      }
      side="bottom"
    />
  );
}
