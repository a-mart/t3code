import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ForkDelegatedThreadError } from "@t3tools/contracts/fork/delegatedThread";
import {
  isDelegatedAppThread,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { threadHasUnfinishedWork } from "../../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";

export class DelegatedThreadPromotion extends Context.Service<
  DelegatedThreadPromotion,
  {
    /**
     * Turns a delegated agent thread (remote `delegatedFrom` or local `delegate_task` subagent)
     * into an ordinary top-level sidebar thread. Its own conversation, title, link origin, and
     * provider session stay; if it auto-settled on completion, it returns to active so it shows up
     * in the sidebar immediately.
     */
    readonly promote: (threadId: ThreadId) => Effect.Effect<void, ForkDelegatedThreadError>;
  }
>()("t3/fork/delegatedThread/DelegatedThreadPromotion") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStoreV2;
  const eventSink = yield* EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;

  const fail = (reason: string) => () => new ForkDelegatedThreadError({ reason });

  // Under the thread lock, so no orchestrator command writes the old row back over this one.
  const promote = Effect.fn("DelegatedThreadPromotion.promote")(function* (threadId: ThreadId) {
    yield* threadCommands.withLock(
      threadId,
      Effect.gen(function* () {
        const records = yield* projections
          .getThreadRecords(threadId, ["runs", "runtimeRequests"])
          .pipe(Effect.mapError(fail("Could not read the thread.")));
        const thread = records.thread;
        if (thread.deletedAt !== null || thread.archivedAt !== null) {
          return yield* fail("This thread is no longer active.")();
        }
        if (
          thread.lineage.workflowStep === true ||
          isProviderNativeSubagentThread(thread) ||
          !isDelegatedAppThread(thread)
        ) {
          return yield* fail("This thread isn't a delegated agent thread.")();
        }
        if (threadHasUnfinishedWork(records)) {
          return yield* fail("This agent is still working. Wait for it or stop it first.")();
        }
        const now = yield* DateTime.now;
        const id = yield* ids.allocate
          .event({ threadId })
          .pipe(Effect.mapError(fail("Could not move the thread to the sidebar.")));
        const { delegatedFrom: _delegatedFrom, ...withoutDelegatedFrom } = thread;
        const wasSettled = thread.settledOverride === "settled" || thread.settledAt !== null;
        yield* eventSink
          .write({
            events: [
              {
                id,
                type: "thread.metadata-updated",
                threadId,
                providerInstanceId: thread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...withoutDelegatedFrom,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: threadId,
                  },
                  ...(wasSettled
                    ? {
                        settledOverride: "active" as const,
                        settledAt: null,
                        unsettledAt: now,
                      }
                    : {}),
                  updatedAt: now,
                },
              },
            ],
          })
          .pipe(Effect.mapError(fail("Could not move the thread to the sidebar.")));
      }),
    );
  });

  return DelegatedThreadPromotion.of({ promote });
});

export const layer = Layer.effect(DelegatedThreadPromotion, make);
