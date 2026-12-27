import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2GetThreadProjectionError } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export class ThreadCompactions extends Context.Service<
  ThreadCompactions,
  {
    readonly count: (
      threadId: ThreadId,
    ) => Effect.Effect<number, OrchestrationV2GetThreadProjectionError>;
  }
>()("t3/fork/ThreadCompactions") {}

const completed = { turnItemTypes: ["compaction"], turnItemStatuses: ["completed"] } as const;

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const count = Effect.fn("ThreadCompactions.count")(
    function* (threadId: ThreadId) {
      const local = yield* projections.getThreadRecords(threadId, ["turnItems", "runs"], {
        ...completed,
        runStatuses: ["rolled_back"],
      });
      const rolledBack = new Set(local.runs.map((run) => run.id));
      let total = local.turnItems.filter(
        (item) => item.runId === null || !rolledBack.has(item.runId),
      ).length;

      // Run forks retain the source runs visible at fork time, even after a later rollback.
      // Side chats carry context to the model but display only their own rows.
      let thread = local.thread;
      const seen = new Set([threadId]);
      while (thread.forkedFrom?.type === "run" && !thread.lineage.sideChat) {
        const sourceId = thread.forkedFrom.threadId;
        if (seen.has(sourceId)) break;
        seen.add(sourceId);
        const inherited = new Set(yield* projections.getForkSourceRunIds(thread.id));
        const source = yield* projections.getThreadRecords(sourceId, ["turnItems"], completed);
        thread = source.thread;
        for (const item of source.turnItems) {
          if (
            item.runId === null ? thread.historyOrigin === "v1_import" : inherited.has(item.runId)
          ) {
            total++;
          }
        }
      }
      return total;
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId,
              message: "Failed to count thread compactions.",
              cause,
            }),
        ),
      ),
  );
  return ThreadCompactions.of({ count });
});

export const layer = Layer.effect(ThreadCompactions, make);
