import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { FORK_WS_METHODS } from "@t3tools/contracts/fork/rpc";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useGT, useMessages } from "gt-react";
import { Minimize2Icon } from "lucide-react";

import { selectCompactionRows } from "../components/chat/threadSelections";
import { connectionAtomRuntime } from "../connection/runtime";
import { useFormattingLocale } from "../i18n/I18nProvider";
import { useEnvironmentQuerySelector } from "../state/query";
import { environmentThreadDetails } from "../state/threads";

const compactionCount = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "fork:thread:compaction-count",
  tag: FORK_WS_METHODS.threadCompactionCount,
  // Share ChatView's selection. Paged rows signal a completion or rollback, never the total.
  refreshTrigger: ({ environmentId, input }) =>
    Atom.map(
      environmentThreadDetails.quietVisibleTurnItemsValueAtom(
        { environmentId, threadId: input.threadId },
        selectCompactionRows,
      ),
      (rows) => rows.findLast(({ item }) => item.status === "completed")?.item.id,
    ),
});

const selectCount = (result: AsyncResult.AsyncResult<number, unknown>) =>
  result._tag === "Success" ? result.value : null;

export function useThreadCompactions(ref: ScopedThreadRef | null) {
  const count = useEnvironmentQuerySelector(
    ref
      ? compactionCount({ environmentId: ref.environmentId, input: { threadId: ref.threadId } })
      : null,
    selectCount,
  );
  const locale = useFormattingLocale();
  const gt = useGT();
  const m = useMessages();
  if (!count) return null;
  const value = count.toLocaleString(locale);
  return {
    detail: gt`${{ label: m(msg("Context compacted")) }}: ${{ value }}`,
    inline: (
      <span
        aria-hidden
        className="ms-1.5 inline-flex items-center gap-0.5 align-middle text-2xs tabular-nums"
      >
        <Minimize2Icon className="size-3" />
        {value}
      </span>
    ),
  };
}
