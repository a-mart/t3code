import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ForkSideChatError } from "@t3tools/contracts/fork/sideChat";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { threadHasUnfinishedWork } from "../../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

export class SideChatPromotion extends Context.Service<
  SideChatPromotion,
  {
    /**
     * Turns a side chat into an ordinary top-level thread: no parent, no fork origin, so it lists
     * in the sidebar and outlives its old parent. Its own conversation and provider session stay.
     */
    readonly promote: (threadId: ThreadId) => Effect.Effect<void, ForkSideChatError>;
  }
>()("t3/fork/sideChat/SideChatPromotion") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStoreV2;
  const eventSink = yield* EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;

  const fail = (reason: string) => () => new ForkSideChatError({ reason });

  // Under the thread lock, so no orchestrator command writes the old row back over this one.
  const detach = (threadId: ThreadId) =>
    threadCommands.withLock(
      threadId,
      Effect.gen(function* () {
        const records = yield* projections
          .getThreadRecords(threadId, ["runs", "runtimeRequests"])
          .pipe(Effect.mapError(fail("Could not read the side chat.")));
        const thread = records.thread;
        if (thread.deletedAt !== null || thread.lineage.sideChat !== true) {
          return yield* fail("This thread isn't a side chat.")();
        }
        if (threadHasUnfinishedWork(records)) {
          return yield* fail("The side chat is still working. Wait for it or stop it first.")();
        }
        const now = yield* DateTime.now;
        const id = yield* ids.allocate
          .event({ threadId })
          .pipe(Effect.mapError(fail("Could not promote the side chat.")));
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
                  ...thread,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: threadId,
                  },
                  forkedFrom: null,
                  updatedAt: now,
                },
              },
            ],
          })
          .pipe(Effect.mapError(fail("Could not promote the side chat.")));
        return thread;
      }),
    );

  const promote = Effect.fn("SideChatPromotion.promote")(function* (threadId: ThreadId) {
    const thread = yield* detach(threadId);
    // Its title was named for a side question; keep one the user typed.
    if (thread.titleRenamed === true) return;
    yield* threads
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`fork-side-chat-promote:${yield* random.uuidV4()}`),
        threadId,
        regenerateTitle: true,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Side chat promoted, but its title wasn't regenerated.", cause),
        ),
      );
  });

  return SideChatPromotion.of({ promote });
});

export const layer = Layer.effect(SideChatPromotion, make);
