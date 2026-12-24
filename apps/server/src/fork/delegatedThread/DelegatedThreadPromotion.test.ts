// oxlint-disable t3code/no-mock-soup-in-tests -- fakes the upstream projection and event sink services at the seam
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  isDelegatedAppThread,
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
import * as DelegatedThreadPromotion from "./DelegatedThreadPromotion.ts";

const now = DateTime.makeUnsafe("2026-12-16T00:00:00.000Z");
const parentId = ThreadId.make("thread:parent");
const childId = ThreadId.make("thread:delegated");

const remoteDelegated = (
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  createdBy: "agent",
  creationSource: "mcp",
  id: childId,
  projectId: ProjectId.make("project:it-ops"),
  title: "Real Clinical DICOM Corpus Collection & De-ID",
  providerInstanceId: ProviderInstanceId.make("antigravity"),
  modelSelection: { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: "main",
  worktreePath: "/repo/it-ops",
  activeProviderThreadId: null,
  linkOrigin: { sessionId: "link:mac", label: "Adam's MacBook Pro (2)" },
  delegatedFrom: {
    environmentId: EnvironmentId.make("env:mac"),
    threadId: parentId,
    title: "DICOM Router Design Orchestration",
  },
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: childId,
  },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: "settled",
  settledAt: now,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const localSubagent = (
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  ...remoteDelegated(),
  linkOrigin: undefined,
  delegatedFrom: undefined,
  lineage: {
    parentThreadId: parentId,
    relationshipToParent: "subagent",
    rootThreadId: parentId,
  },
  settledOverride: null,
  settledAt: null,
  ...overrides,
});

const harness = (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly runStatus?: string;
}) => {
  const written: Array<OrchestrationV2DomainEvent> = [];
  const layer = DelegatedThreadPromotion.layer.pipe(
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
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(NodeCrypto.layer)),
    ),
  );
  const promote = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const service = yield* DelegatedThreadPromotion.DelegatedThreadPromotion;
      return yield* service.promote(threadId);
    }).pipe(Effect.provide(layer));
  return { written, promote };
};

describe("DelegatedThreadPromotion", () => {
  it.effect(
    "clears delegatedFrom, unsettles a settled remote delegate, and keeps its title and linkOrigin",
    () =>
      Effect.gen(function* () {
        const { written, promote } = harness({ thread: remoteDelegated() });
        yield* promote(childId);

        expect(written).toHaveLength(1);
        const event = written[0]!;
        expect(event.type).toBe("thread.metadata-updated");
        const thread = event.payload as OrchestrationV2AppThread;
        expect(thread.delegatedFrom).toBeUndefined();
        expect("delegatedFrom" in thread).toBe(false);
        expect(isDelegatedAppThread(thread)).toBe(false);
        expect(isListedThreadLineage(thread.lineage)).toBe(true);
        expect(thread.title).toBe("Real Clinical DICOM Corpus Collection & De-ID");
        expect(thread.linkOrigin).toEqual({
          sessionId: "link:mac",
          label: "Adam's MacBook Pro (2)",
        });
        expect(thread.settledOverride).toBe("active");
        expect(thread.settledAt).toBeNull();
        expect(thread.unsettledAt).not.toBeNull();
      }),
  );

  it.effect("promotes a local delegate_task subagent into a listed top-level thread", () =>
    Effect.gen(function* () {
      const { written, promote } = harness({ thread: localSubagent() });
      yield* promote(childId);

      expect(written).toHaveLength(1);
      const thread = written[0]!.payload as OrchestrationV2AppThread;
      expect(thread.lineage).toEqual({
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: childId,
      });
      expect(isDelegatedAppThread(thread)).toBe(false);
      expect(isListedThreadLineage(thread.lineage)).toBe(true);
      expect(thread.settledOverride).toBeNull();
      expect(thread.settledAt).toBeNull();
    }),
  );

  it.effect("refuses a provider-native subagent", () =>
    Effect.gen(function* () {
      const { written, promote } = harness({
        thread: localSubagent({ creationSource: "provider" }),
      });
      const error = yield* promote(childId).pipe(Effect.flip);
      expect(error.reason).toBe("This thread isn't a delegated agent thread.");
      expect(written).toEqual([]);
    }),
  );

  it.effect("refuses an ordinary top-level thread", () =>
    Effect.gen(function* () {
      const { written, promote } = harness({
        thread: localSubagent({
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: childId },
        }),
      });
      const error = yield* promote(childId).pipe(Effect.flip);
      expect(error.reason).toBe("This thread isn't a delegated agent thread.");
      expect(written).toEqual([]);
    }),
  );

  it.effect("refuses a delegated thread that is still working", () =>
    Effect.gen(function* () {
      const { written, promote } = harness({
        thread: remoteDelegated(),
        runStatus: "running",
      });
      const error = yield* promote(childId).pipe(Effect.flip);
      expect(error.reason).toContain("still working");
      expect(written).toEqual([]);
    }),
  );
});
