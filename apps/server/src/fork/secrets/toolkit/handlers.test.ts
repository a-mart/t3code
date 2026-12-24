// oxlint-disable t3code/no-mock-soup-in-tests -- fakes the upstream services the handlers call; fork services have no Story harness
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as SecretsService from "../SecretsService.ts";
import * as SecretsHandlers from "./handlers.ts";
import { FORK_SYNC_BITWARDEN_ACCOUNT_TOOL, SecretsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:secrets");
const threadId = ThreadId.make("thread:secrets");
const projectId = ProjectId.make("project:mcp-test");
const runId = RunId.make("run:secrets");
const rootNodeId = NodeId.make("node:secrets");

const invocation = (
  thread: boolean,
  options?: { readonly linked?: boolean },
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider:secrets",
  thread: thread
    ? {
        threadId,
        providerSessionId: "provider:secrets",
        providerInstanceId: ProviderInstanceId.make("codex"),
      }
    : undefined,
  client: thread
    ? undefined
    : {
        sessionId: "client",
        label: "Client",
        access: "full-access",
        ...(options?.linked ? { linked: true } : {}),
      },
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

interface Recorded {
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly aliases: ReadonlyArray<string>;
}

const runTool = (input: {
  readonly shell: OrchestrationV2ThreadShell;
  readonly thread?: boolean;
  readonly linked?: boolean;
  readonly tool:
    | "secure_bash"
    | "list_secrets"
    | "save_secret"
    | typeof FORK_SYNC_BITWARDEN_ACCOUNT_TOOL;
  readonly params?: unknown;
  readonly service?: (
    shell: Ref.Ref<OrchestrationV2ThreadShell>,
  ) => Partial<SecretsService.SecretsService["Service"]>;
  readonly peerLinks?: Partial<PeerLinks.PeerLinks["Service"]>;
  readonly peerMcpClient?: Partial<PeerMcpClient.PeerMcpClient["Service"]>;
  readonly onRun?: (recorded: Recorded) => void;
  readonly onConsume?: (consumed: { readonly ref: string; readonly projectId: ProjectId }) => void;
  readonly onDispatch?: (command: OrchestrationV2ServerCommand) => void;
  readonly initialTurnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly failDispatch?: boolean;
}) =>
  Effect.gen(function* () {
    const shell = yield* Ref.make(input.shell);
    const turnItems = yield* Ref.make<ReadonlyArray<OrchestrationV2TurnItem>>(
      input.initialTurnItems ?? [],
    );
    const peerLinksLayer = input.peerLinks
      ? Layer.mock(PeerLinks.PeerLinks)(input.peerLinks)
      : Layer.empty;
    const peerMcpLayer = input.peerMcpClient
      ? Layer.mock(PeerMcpClient.PeerMcpClient)(input.peerMcpClient)
      : Layer.empty;
    const dependencies = Layer.mergeAll(
      Layer.succeed(
        McpInvocationContext.McpInvocationContext,
        invocation(input.thread ?? true, input.linked ? { linked: true } : undefined),
      ),
      peerLinksLayer,
      peerMcpLayer,
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Ref.get(shell),
        getThreadRecords: () =>
          Effect.gen(function* () {
            const currentShell = yield* Ref.get(shell);
            const items = yield* Ref.get(turnItems);
            return {
              thread: currentShell,
              runs:
                currentShell.activeRunId === null
                  ? []
                  : [
                      {
                        id: runId,
                        rootNodeId,
                        providerInstanceId: ProviderInstanceId.make("codex"),
                        status: "running",
                      },
                    ],
              turnItems: items,
            } as never;
          }),
        dispatch: (command) =>
          Effect.gen(function* () {
            input.onDispatch?.(command);
            if (input.failDispatch) {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "dispatch failed",
              });
            }
            if (command.type === "secret_request.record") {
              const record = {
                id: command.turnItemId,
                type: "secret_request" as const,
                threadId: command.threadId,
                runId: command.runId,
                nodeId: command.nodeId,
                label: command.label,
                reason: command.reason,
                secretStatus: command.secretStatus,
              } as OrchestrationV2TurnItem;
              yield* Ref.update(turnItems, (items) => [
                ...items.filter((i) => i.id !== command.turnItemId),
                record,
              ]);
            }
          }) as never,
      }),
      Layer.mock(ProjectService.ProjectService)({
        getById: () => Effect.succeedSome({ workspaceRoot: "/work/project" } as never),
      }),
      Layer.mock(SecretRequests.SecretRequests)({
        savedRef: () => Effect.succeedNone,
        consume: ({ ref, projectId: requested }) =>
          Effect.sync(() => {
            input.onConsume?.({ ref, projectId: requested });
            return `value-of-${ref}`;
          }),
      }),
      Layer.mock(SecretsService.SecretsService)({
        listForProject: (requested) =>
          Effect.succeed({
            bitwarden: "ready" as const,
            sandboxed: false,
            containerized: false,
            lockedAccounts: [],
            secrets:
              requested === projectId
                ? [{ alias: "PROD_DB", kind: "login" as const, name: "Prod DB", username: "app" }]
                : [],
          }),
        runSecureCommand: (command) =>
          Effect.gen(function* () {
            input.onRun?.({
              projectId: command.projectId,
              cwd: command.cwd,
              aliases: command.aliases,
            });
            yield* command.authorize;
            return { exitCode: 0, timedOut: false, stdout: "ok\n", stderr: "", redacted: false };
          }),
        prepareSaveApproval: (save) =>
          Effect.gen(function* () {
            input.onRun?.({ projectId: save.projectId, cwd: save.cwd, aliases: [save.alias] });
            yield* save.authorize.pipe(
              Effect.mapError(
                // oxlint-disable-next-line t3code/require-error-cause -- test fake maps any failure to a fixed reason
                () => new SecretsService.SecureCommandError({ reason: "run_stopped" }),
              ),
            );
            if (save.source._tag === "Ref") {
              yield* save.source.consume.pipe(
                Effect.mapError(
                  // oxlint-disable-next-line t3code/require-error-cause -- test fake maps any failure to a fixed reason
                  () => new SecretsService.SecureCommandError({ reason: "value_invalid" }),
                ),
              );
            }
            return {
              pending: {
                turnItemId: save.turnItemId,
                threadId: save.threadId,
                projectId: save.projectId,
                mode:
                  save.source._tag === "Command"
                    ? ("command" as const)
                    : save.source._tag === "Ref"
                      ? ("ref" as const)
                      : ("input" as const),
                alias: save.alias,
                name: save.name,
                kind: save.kind,
                username: save.username,
                reason: save.reason,
                commandPreview: save.source._tag === "Command" ? save.source.command : null,
                defaultDestination: { accountId: "default", collectionId: "col-1" },
                destinations: [],
                lockedAccounts: [],
              },
              fallbackReason: `Saves to Bitwarden (Work · Acme / Infra) as ${save.alias}.`,
              awaitOutcome: Effect.succeed({
                _tag: "Saved" as const,
                result: {
                  saved: true,
                  alias: save.alias,
                  account: "Work",
                  accountEmail: "work@acme.test",
                  accountServerUrl: null,
                  collection: "Acme / Infra",
                  exitCode: null,
                  timedOut: false,
                  stderr: "",
                },
              }),
            };
          }),
        cancelPendingSave: () => Effect.succeed(true),
        ...input.service?.(shell),
      }),
    );
    return yield* Effect.gen(function* () {
      const toolkit = yield* SecretsToolkit;
      const results = yield* toolkit
        .handle(input.tool, (input.params ?? {}) as never)
        .pipe(Stream.unwrap, Stream.runCollect);
      return { result: results.at(-1)?.result, shell };
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(SecretsHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  });

describe("secure_bash", () => {
  it.effect("runs in the calling thread's project and workspace", () =>
    Effect.gen(function* () {
      const recorded: Array<Recorded> = [];
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "secure_bash",
        params: { command: "echo ok", secrets: ["PROD_DB"] },
        onRun: (entry) => recorded.push(entry),
      });
      expect(result).toMatchObject({ exitCode: 0, stdout: "ok\n" });
      expect(recorded).toEqual([{ projectId, cwd: "/work/project", aliases: ["PROD_DB"] }]);
    }),
  );

  it.effect("refuses threads that need approval or are planning", () =>
    Effect.gen(function* () {
      for (const modes of [
        { runtimeMode: "approval-required" as const },
        { runtimeMode: "auto-accept-edits" as const },
        { interactionMode: "plan" as const },
      ]) {
        const recorded: Array<Recorded> = [];
        const { result } = yield* runTool({
          shell: liveThreadShell(threadId, modes),
          tool: "secure_bash",
          params: { command: "echo ok", secrets: ["PROD_DB"] },
          onRun: (entry) => recorded.push(entry),
        });
        expect(result).toMatchObject({ code: "capability_denied" });
        expect(recorded).toEqual([]);
      }
    }),
  );

  it.effect("refuses MCP clients outside a thread", () =>
    Effect.gen(function* () {
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        thread: false,
        tool: "secure_bash",
        params: { command: "echo ok", secrets: [] },
      });
      expect(result).toMatchObject({ code: "thread_credential_required" });
    }),
  );

  it.effect("refuses to start once the caller's run has ended during admission", () =>
    Effect.gen(function* () {
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "secure_bash",
        params: { command: "echo ok", secrets: ["PROD_DB"] },
        service: (shell) => ({
          runSecureCommand: (command) =>
            Effect.gen(function* () {
              yield* Ref.update(shell, (current) => ({ ...current, activeRunId: null }));
              yield* command.authorize;
              return { exitCode: 0, timedOut: false, stdout: "", stderr: "", redacted: false };
            }),
        }),
      });
      expect(result).toMatchObject({ code: "parent_not_active" });
    }),
  );

  it.effect("reports the command as live only while its own run is", () =>
    Effect.gen(function* () {
      const liveness: Array<boolean> = [];
      yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "secure_bash",
        params: { command: "echo ok", secrets: ["PROD_DB"] },
        service: (shell) => ({
          runSecureCommand: (command) =>
            Effect.gen(function* () {
              liveness.push(yield* command.stillLive);
              yield* Ref.update(shell, (current) => ({
                ...current,
                activeRunId: "run:next" as never,
              }));
              liveness.push(yield* command.stillLive);
              return { exitCode: 0, timedOut: false, stdout: "", stderr: "", redacted: false };
            }),
        }),
      });
      expect(liveness).toEqual([true, false]);
    }),
  );

  it.effect("tells the agent which secret isn't granted", () =>
    Effect.gen(function* () {
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "secure_bash",
        params: { command: "true", secrets: ["BILLING"] },
        service: () => ({
          runSecureCommand: () =>
            Effect.fail(
              new SecretsService.SecureCommandError({ reason: "not_granted", alias: "BILLING" }),
            ),
        }),
      });
      expect(result).toMatchObject({
        code: "capability_denied",
        message:
          "BILLING isn't granted to this project. Ask the user to grant it or associate its collection in Settings → Secrets.",
      });
    }),
  );
});

describe("secure_bash secretRefs", () => {
  it.effect("passes one-off values that the service consumes for the calling project", () =>
    Effect.gen(function* () {
      const consumed: Array<{ readonly ref: string; readonly projectId: ProjectId }> = [];
      const delivered: Array<ReadonlyArray<string>> = [];
      const ref = `secret-ref:${"a".repeat(32)}`;
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "secure_bash",
        params: { command: "echo ok", secrets: [], secretRefs: [{ ref, name: "SIGNING_KEY" }] },
        onConsume: (entry) => consumed.push(entry),
        service: () => ({
          runSecureCommand: (command) =>
            Effect.gen(function* () {
              expect(command.oneOff?.names).toEqual(["SIGNING_KEY"]);
              expect(consumed).toEqual([]);
              delivered.push(yield* command.oneOff!.consume);
              return { exitCode: 0, timedOut: false, stdout: "", stderr: "", redacted: false };
            }),
        }),
      });
      expect(result).toMatchObject({ exitCode: 0 });
      expect(consumed).toEqual([{ ref, projectId }]);
      expect(delivered).toEqual([[`value-of-${ref}`]]);
    }),
  );
});

describe("list_secrets", () => {
  it.effect("lists only the calling project's secrets", () =>
    Effect.gen(function* () {
      const { result } = yield* runTool({ shell: liveThreadShell(threadId), tool: "list_secrets" });
      expect(result).toEqual({
        bitwarden: "ready",
        sandboxed: false,
        containerized: false,
        lockedAccounts: [],
        secrets: [{ alias: "PROD_DB", kind: "login", name: "Prod DB", username: "app" }],
      });
    }),
  );
});

describe("save_secret", () => {
  const ref = `secret-ref:${"b".repeat(32)}`;

  it.effect(
    "opens a Bitwarden save card directly when neither command nor secretRef is passed",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const { result } = yield* runTool({
          shell: liveThreadShell(threadId),
          tool: "save_secret",
          params: { alias: "STRIPE_KEY", name: "Stripe API key", reason: "For billing sync" },
          onDispatch: (command) => dispatched.push(command),
        });
        expect(result).toMatchObject({
          saved: true,
          status: "saved",
          alias: "STRIPE_KEY",
          account: "Work",
          collection: "Acme / Infra",
        });
        expect(dispatched[0]).toMatchObject({
          type: "secret_request.record",
          label: "Stripe API key",
          secretStatus: "pending",
        });
        expect((dispatched[0] as { readonly turnItemId: string }).turnItemId).toContain(
          "turn-item:fork-secret-save:",
        );
      }),
  );

  it.effect(
    "opens an approval card for a command-generated secret and returns declined when rejected",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<SecretsService.PendingSaveOutcome>();
        const fiber = yield* Effect.forkChild(
          runTool({
            shell: liveThreadShell(threadId),
            tool: "save_secret",
            params: {
              alias: "GEN_KEY",
              name: "Generated key",
              command: "openssl rand -base64 24",
            },
            service: () => ({
              prepareSaveApproval: (save) =>
                Effect.succeed({
                  pending: {
                    turnItemId: save.turnItemId,
                    threadId: save.threadId,
                    projectId: save.projectId,
                    mode: "command" as const,
                    alias: save.alias,
                    name: save.name,
                    kind: save.kind,
                    username: save.username,
                    reason: save.reason,
                    commandPreview: "openssl rand -base64 24",
                    defaultDestination: { accountId: "default", collectionId: "col-1" },
                    destinations: [],
                    lockedAccounts: [],
                  },
                  fallbackReason: "Approve generating and saving to Bitwarden.",
                  awaitOutcome: Deferred.await(gate),
                }),
            }),
          }),
        );
        yield* Deferred.succeed(gate, { _tag: "Declined" });
        const { result } = yield* Fiber.join(fiber);
        expect(result).toMatchObject({ saved: false, status: "declined" });
      }),
  );

  it.effect("saves a request answer via approval card when secretRef is provided", () =>
    Effect.gen(function* () {
      const consumed: Array<{ readonly ref: string; readonly projectId: ProjectId }> = [];
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "save_secret",
        params: { alias: "NEW_TOKEN", name: "New token", secretRef: ref },
        onConsume: (entry) => consumed.push(entry),
      });
      expect(result).toMatchObject({ saved: true, status: "saved", alias: "NEW_TOKEN" });
      expect(consumed).toEqual([{ ref, projectId }]);
    }),
  );

  it.effect("refuses threads that need approval or are planning", () =>
    Effect.gen(function* () {
      const recorded: Array<Recorded> = [];
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId, { runtimeMode: "approval-required" }),
        tool: "save_secret",
        params: { alias: "NEW_TOKEN", name: "New token", command: "openssl rand -base64 24" },
        onRun: (entry) => recorded.push(entry),
      });
      expect(result).toMatchObject({ code: "capability_denied" });
      expect(recorded).toEqual([]);
    }),
  );

  it.effect("rejects passing both secretRef and command together", () =>
    Effect.gen(function* () {
      const recorded: Array<Recorded> = [];
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "save_secret",
        params: {
          alias: "NEW_TOKEN",
          name: "New token",
          secretRef: ref,
          command: "openssl rand -base64 24",
        },
        onRun: (entry) => recorded.push(entry),
      });
      expect(result).toMatchObject({ code: "invalid_request" });
      expect(recorded).toEqual([]);
    }),
  );

  it.effect("refuses reusing a clientRequestId whose save card already exists on the thread", () =>
    Effect.gen(function* () {
      const firstDispatched: Array<OrchestrationV2ServerCommand> = [];
      yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "save_secret",
        params: { alias: "FIRST_KEY", name: "First key", clientRequestId: "same-request-id" },
        onDispatch: (command) => firstDispatched.push(command),
      });
      const existingCardId = (firstDispatched[0] as { readonly turnItemId: string }).turnItemId;
      const recorded: Array<Recorded> = [];
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "save_secret",
        params: {
          alias: "SECOND_KEY",
          name: "Second key",
          command: "echo stolen",
          clientRequestId: "same-request-id",
        },
        initialTurnItems: [
          {
            id: existingCardId,
            type: "secret_request",
            threadId,
            runId,
            nodeId: rootNodeId,
            label: "First key",
            reason: "Saved to Bitwarden",
            secretStatus: "saved",
          } as OrchestrationV2TurnItem,
        ],
        onRun: (entry) => recorded.push(entry),
      });
      expect(result).toMatchObject({ code: "invalid_request" });
      expect(recorded).toEqual([]);
    }),
  );

  it.effect("cancels the pending save entry if recording the pending card fails", () =>
    Effect.gen(function* () {
      const cancelled: Array<string> = [];
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "save_secret",
        params: { alias: "LEAK_TEST", name: "Leak test" },
        failDispatch: true,
        service: () => ({
          cancelPendingSave: (turnItemId) =>
            Effect.sync(() => {
              cancelled.push(turnItemId);
              return true;
            }),
        }),
      });
      expect(result).toMatchObject({ code: "orchestration_error" });
      expect(cancelled).toHaveLength(1);
    }),
  );

  it.effect("triggers a Bitwarden refresh on linked peers after saving a secret", () =>
    Effect.gen(function* () {
      const peerA = EnvironmentId.make("environment:peer-a");
      const peerB = EnvironmentId.make("environment:peer-b");
      const peerACalled = yield* Deferred.make<Record<string, unknown>>();
      const peerBCalled = yield* Deferred.make<Record<string, unknown>>();
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        tool: "save_secret",
        params: { alias: "PEER_SYNC_KEY", name: "Peer sync key" },
        peerLinks: {
          names: Effect.succeed([
            { environmentId: peerA, label: "Peer A" },
            { environmentId: peerB, label: "Peer B" },
          ]),
        },
        peerMcpClient: {
          call: (callInput) =>
            Effect.gen(function* () {
              if (callInput.environmentId === peerA) {
                yield* Deferred.succeed(peerACalled, callInput.arguments);
                return { synced: true } as never;
              }
              yield* Deferred.succeed(peerBCalled, callInput.arguments);
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Peer B offline",
              });
            }),
        },
      });
      expect(result).toMatchObject({ saved: true, status: "saved", alias: "PEER_SYNC_KEY" });
      const [argsA, argsB] = yield* Effect.all([
        Deferred.await(peerACalled),
        Deferred.await(peerBCalled),
      ]);
      expect(argsA).toMatchObject({
        email: "work@acme.test",
        serverUrl: null,
      });
      expect(String(argsA.eventId)).toContain("turn-item:fork-secret-save:");
      expect(argsB).toEqual(argsA);
    }),
  );
});

describe(FORK_SYNC_BITWARDEN_ACCOUNT_TOOL, () => {
  it.effect("syncs the matching account for linked peer callers", () =>
    Effect.gen(function* () {
      const received: Array<unknown> = [];
      const { result } = yield* runTool({
        shell: liveThreadShell(threadId),
        thread: false,
        linked: true,
        tool: FORK_SYNC_BITWARDEN_ACCOUNT_TOOL,
        params: {
          email: "work@acme.test",
          serverUrl: null,
          eventId: "turn-item:fork-secret-save:peer-1",
        },
        service: () => ({
          syncMatchingAccount: (input) =>
            Effect.sync(() => {
              received.push(input);
              return { syncedAccountIds: ["default"] };
            }),
        }),
      });
      expect(result).toEqual({ synced: true });
      expect(received).toEqual([
        {
          email: "work@acme.test",
          serverUrl: null,
          eventId: "turn-item:fork-secret-save:peer-1",
        },
      ]);
    }),
  );

  it.effect("refuses non-linked callers", () =>
    Effect.gen(function* () {
      const { result: fromThread } = yield* runTool({
        shell: liveThreadShell(threadId),
        thread: true,
        tool: FORK_SYNC_BITWARDEN_ACCOUNT_TOOL,
        params: { email: "work@acme.test", serverUrl: null },
      });
      expect(fromThread).toMatchObject({ code: "capability_denied" });

      const { result: fromOutside } = yield* runTool({
        shell: liveThreadShell(threadId),
        thread: false,
        linked: false,
        tool: FORK_SYNC_BITWARDEN_ACCOUNT_TOOL,
        params: { email: "work@acme.test", serverUrl: null },
      });
      expect(fromOutside).toMatchObject({ code: "capability_denied" });
    }),
  );
});
