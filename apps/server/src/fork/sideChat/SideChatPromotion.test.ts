// oxlint-disable t3code/no-mock-soup-in-tests -- fakes the upstream projection, event sink and thread services at the seam
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  isListedThreadLineage,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SideChatPromotion from "./SideChatPromotion.ts";

const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const parentId = ThreadId.make("thread:parent");
const sideChatId = ThreadId.make("thread:side-chat");

const sideChat = (overrides: Partial<OrchestrationV2AppThread> = {}): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: sideChatId,
  projectId: ProjectId.make("project:side-chat"),
  title: "What does this function do?",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: "/repo/worktree",
  activeProviderThreadId: null,
  lineage: {
    parentThreadId: parentId,
    relationshipToParent: "fork",
    rootThreadId: parentId,
    sideChat: true,
  },
  forkedFrom: { type: "run", threadId: parentId, runId: RunId.make("run:parent-1") },
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const harness = (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly runStatus?: string;
}) => {
  const written: Array<OrchestrationV2DomainEvent> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const layer = SideChatPromotion.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStoreV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: input.thread,
              runs: input.runStatus === undefined ? [] : [{ status: input.runStatus }],
              runtimeRequests: [],
            } as never),
        }),
        Layer.mock(EventSinkV2)({
          write: ({ events }) => {
            written.push(...events);
            return Effect.succeed([]);
          },
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (command) => {
            dispatched.push(command);
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        }),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(NodeCrypto.layer)),
    ),
  );
  const promote = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const service = yield* SideChatPromotion.SideChatPromotion;
      return yield* service.promote(threadId);
    }).pipe(Effect.provide(layer));
  return { written, dispatched, promote };
};

describe("SideChatPromotion", () => {
  it.effect("makes a side chat a listed top-level thread and regenerates its title", () =>
    Effect.gen(function* () {
      const { written, dispatched, promote } = harness({ thread: sideChat() });
      yield* promote(sideChatId);

      expect(written).toHaveLength(1);
      const event = written[0]!;
      expect(event.type).toBe("thread.metadata-updated");
      const thread = event.payload as OrchestrationV2AppThread;
      expect(thread.lineage).toEqual({
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: sideChatId,
      });
      expect(thread.forkedFrom).toBeNull();
      expect(isListedThreadLineage(thread.lineage)).toBe(true);
      expect(thread.worktreePath).toBe("/repo/worktree");
      expect(dispatched).toEqual([
        expect.objectContaining({
          type: "thread.metadata.update",
          threadId: sideChatId,
          regenerateTitle: true,
        }),
      ]);
    }),
  );

  it.effect("keeps a title the user renamed", () =>
    Effect.gen(function* () {
      const { written, dispatched, promote } = harness({
        thread: sideChat({ titleRenamed: true }),
      });
      yield* promote(sideChatId);
      expect(written).toHaveLength(1);
      expect(dispatched).toEqual([]);
    }),
  );

  it.effect("refuses a thread that isn't a side chat", () =>
    Effect.gen(function* () {
      const { written, promote } = harness({
        thread: sideChat({
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: sideChatId },
        }),
      });
      const error = yield* promote(sideChatId).pipe(Effect.flip);
      expect(error.reason).toBe("This thread isn't a side chat.");
      expect(written).toEqual([]);
    }),
  );

  it.effect("refuses a side chat that is still working", () =>
    Effect.gen(function* () {
      const { written, promote } = harness({ thread: sideChat(), runStatus: "running" });
      const error = yield* promote(sideChatId).pipe(Effect.flip);
      expect(error.reason).toContain("still working");
      expect(written).toEqual([]);
    }),
  );
});
