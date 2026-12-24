/* oxlint-disable t3code/no-untranslated-copy -- fork UI ships in English only */
import { useAtomValue } from "@effect/atom-react";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { FORK_WS_METHODS } from "@t3tools/contracts/fork/rpc";
import {
  isDelegatedAppThread,
  isProviderNativeSubagentThread,
  type OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { toastManager } from "../../components/ui/toast";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useQuietThreadProjection, useThreadShell } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";

const promoteDelegatedThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:delegated-thread:promote",
  tag: FORK_WS_METHODS.delegatedThreadPromote,
});

const isRunActive = (status: OrchestrationV2RunStatus) =>
  status === "preparing" ||
  status === "queued" ||
  status === "starting" ||
  status === "running" ||
  status === "waiting";

/** Turns a delegated agent thread into a regular sidebar thread. */
export function MoveDelegatedThreadToSidebarButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly disabled?: boolean | undefined;
  readonly onPromoted?: (() => void) | undefined;
}) {
  const shell = useThreadShell(props.threadRef);
  const projection = useQuietThreadProjection(props.threadRef)?.projection;
  const canPromote = useAtomValue(
    promoteDelegatedThread.permissionAtom(props.threadRef.environmentId),
  );
  const promote = useAtomCommand(promoteDelegatedThread, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  const threadMeta = shell?.source ?? projection?.thread ?? null;
  if (
    threadMeta === null ||
    threadMeta.archivedAt !== null ||
    threadMeta.lineage.workflowStep === true ||
    isProviderNativeSubagentThread(threadMeta) ||
    !isDelegatedAppThread(threadMeta)
  ) {
    return null;
  }

  const isWorking =
    shell !== null
      ? threadRuntimeIsActive(shell.runtime)
      : projection !== undefined && projection.runs.some((run) => isRunActive(run.status));
  const isDisabled = props.disabled === true || !canPromote || isWorking;

  const moveToSidebar = async () => {
    if (isDisabled || busy) return;
    setBusy(true);
    const result = await promote({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId },
    });
    setBusy(false);
    if (result._tag === "Success") {
      props.onPromoted?.();
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Could not move this thread to the sidebar",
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
          aria-disabled={isDisabled || busy || undefined}
          onClick={() => void moveToSidebar()}
        >
          Move to sidebar
        </Button>
      }
      label={
        isWorking
          ? "Wait for the agent to finish or stop it first."
          : "Makes this delegated thread a regular thread in the sidebar."
      }
      side="bottom"
    />
  );
}
