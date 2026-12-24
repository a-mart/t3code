import {
  CommandId,
  TurnItemId,
  type ProjectId,
  type SecretRef,
} from "@t3tools/contracts/baseSchemas";
import { FORK_SECRET_SAVE_TURN_ITEM_PREFIX } from "@t3tools/contracts/fork/secrets";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  assertFullAccess,
  assertLiveCaller,
  isLiveCallerShell,
  loadCaller,
} from "../../../mcp/threadAccess.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as SecretsService from "../SecretsService.ts";
import {
  FORK_SYNC_BITWARDEN_ACCOUNT_TOOL,
  ForkSyncBitwardenAccountResult,
  SECURE_BASH_DEFAULT_TIMEOUT_SECONDS,
  SecretsToolkit,
} from "./tools.ts";

const FULL_ACCESS_REQUIRED =
  "secure_bash and save_secret use the user's secrets, so they need a thread in full-access runtime mode and default (not plan) interaction mode. Ask the user to switch the thread's mode.";
const DEFAULT_SAVE_APPROVAL_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_SAVE_APPROVAL_TIMEOUT_MS = 60 * 60 * 1_000;
const SAVE_APPROVAL_POLL_INTERVAL_MS = 250;
const PEER_SYNC_TIMEOUT = Duration.seconds(120);
const PEER_SYNC_CONCURRENCY = 8;

const failureCode = (
  reason: SecretsService.SecureCommandError["reason"],
): OrchestratorMcpFailure["code"] => {
  switch (reason) {
    case "not_granted":
    case "ambiguous_alias":
      return "capability_denied";
    case "run_stopped":
      return "parent_not_active";
    case "no_secrets":
    case "unknown_secret":
    case "invalid_name":
    case "duplicate_secret":
    case "too_many_secrets":
    case "value_too_large":
    case "value_invalid":
    case "redaction_budget":
    case "invalid_alias":
    case "alias_taken":
    case "value_empty":
    case "value_multiline":
    case "sandbox_dropped_name":
      return "invalid_request";
    case "save_not_configured":
    case "sandbox_unavailable":
    case "sandbox_path_unsupported":
    case "runner_unavailable":
      return "capability_denied";
    default:
      return "orchestration_error";
  }
};

const toMcpFailure = (error: SecretsService.SecureCommandError) =>
  new OrchestratorMcpFailure({ code: failureCode(error.reason), message: error.message });

/** The calling thread, which `readsAsCaller` and `actsAsCaller` guarantee exists. */
const callerThread = Effect.gen(function* () {
  const context = yield* loadCaller();
  if (context.caller === undefined || context.scope.thread === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_credential_required",
      message:
        "Secrets belong to a project, so this tool needs an agent running inside a T3 thread.",
    });
  }
  return { context, caller: context.caller, thread: context.scope.thread };
});

/**
 * What a tool that uses secret values needs from its caller: a full-access
 * thread with a workspace, a liveness check for its run, and a re-check of its
 * authority to run right before anything starts.
 */
const callerExecution = Effect.gen(function* () {
  const { context, caller, thread } = yield* callerThread;
  yield* assertFullAccess(context, FULL_ACCESS_REQUIRED);
  const cwd = yield* threadWorkspaceRoot(caller.id);
  if (cwd === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This thread's workspace no longer exists.",
    });
  }
  // The run admitted now; a later run in the same thread doesn't keep this command alive.
  const admittedRunId = caller.activeRunId;
  const stillLive = context.threads.getThreadShell(caller.id).pipe(
    Effect.map(
      (shell) =>
        isLiveCallerShell(shell, thread.providerInstanceId) &&
        (admittedRunId === null ||
          shell?.activeRunId === null ||
          shell?.activeRunId === admittedRunId),
    ),
    // A failed read isn't proof the run ended; the command's timeout still bounds it.
    Effect.orElseSucceed(() => true),
  );
  const callerServices = yield* Effect.context<
    McpInvocationContext.McpInvocationContext | ThreadManagementService.ThreadManagementService
  >();
  const authorize = loadCaller().pipe(
    Effect.tap(assertLiveCaller),
    Effect.tap((latest) => assertFullAccess(latest, FULL_ACCESS_REQUIRED)),
    Effect.asVoid,
    Effect.provide(callerServices),
  );
  // Subagents share the container of the thread that delegated to them, as Forge's workers did.
  let sessionId: string = caller.id;
  let lineage = caller.lineage;
  for (let depth = 0; depth < 16 && lineage.relationshipToParent === "subagent"; depth += 1) {
    const parentId = lineage.parentThreadId;
    if (parentId === null) break;
    const parent = yield* context.threads
      .getThreadShell(parentId)
      .pipe(Effect.orElseSucceed(() => null));
    if (parent === null) break;
    sessionId = parent.id;
    lineage = parent.lineage;
  }
  return {
    context,
    caller,
    thread,
    projectId: caller.projectId,
    sessionId,
    cwd,
    stillLive,
    authorize,
  };
});

const consumeRef =
  (secretRequests: SecretRequests.SecretRequests["Service"]) =>
  (ref: SecretRef, projectId: ProjectId) =>
    secretRequests
      .consume({ ref, projectId })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
      );

// Optional, so upstream harnesses that build the MCP tools layer need no fork
// services. `server.ts` always provides it.
const secretsService = Effect.serviceOption(SecretsService.SecretsService).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.die(new Error("The secrets service isn't running on this server.")),
      onSome: Effect.succeed,
    }),
  ),
);

let fallbackRequestSeq = 0;

const nextRequestKey = (clientRequestId: string | undefined) =>
  clientRequestId !== undefined
    ? Effect.succeed(clientRequestId)
    : Effect.serviceOption(SecureRandom.SecureRandom).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) => {
                  fallbackRequestSeq += 1;
                  return `${now}-${fallbackRequestSeq}`;
                }),
              ),
            onSome: (random) => random.uuidV4(),
          }),
        ),
      );

const saveCardDigest = (threadId: string, runId: string, requestKey: string) =>
  Effect.promise(async () => {
    const bytes = await globalThis.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${threadId}\0${runId}\0${requestKey}`),
    );
    return Buffer.from(bytes).toString("hex").slice(0, 32);
  });

const unsavedSaveNote = (status: "declined" | "cancelled" | "timed_out") => {
  switch (status) {
    case "declined":
      return "The user declined to save this secret to Bitwarden. Don't ask for it in chat or try to save it again.";
    case "cancelled":
      return "The Bitwarden save card closed with the run. Ask again only if saving the secret is still needed.";
    case "timed_out":
      return "No answer in time. Don't ask in chat; call save_secret again only if saving the secret is still needed.";
  }
};

export const layer = McpToolAccess.toLayer(
  SecretsToolkit,
  Effect.gen(function* () {
    const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
    const peerMcpClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);

    const notifyLinkedPeersOfSave = Effect.fn("SecretsHandlers.notifyLinkedPeersOfSave")(
      function* (input: {
        readonly email: string | null | undefined;
        readonly serverUrl: string | null | undefined;
        readonly eventId: string;
      }) {
        if (
          Option.isNone(peerLinks) ||
          Option.isNone(peerMcpClient) ||
          input.email === null ||
          input.email === undefined ||
          input.email.trim().length === 0
        ) {
          return;
        }
        const links = peerLinks.value;
        const client = peerMcpClient.value;
        const email = input.email;
        const serverUrl = input.serverUrl ?? null;
        yield* links.names.pipe(
          Effect.flatMap((peers) =>
            Effect.forEach(
              peers,
              (peer) =>
                client
                  .call({
                    environmentId: peer.environmentId,
                    tool: FORK_SYNC_BITWARDEN_ACCOUNT_TOOL,
                    arguments: { email, serverUrl, eventId: input.eventId },
                    limits: { runtimeMode: "full-access", interactionMode: "default" },
                    success: ForkSyncBitwardenAccountResult,
                  })
                  .pipe(
                    Effect.timeout(PEER_SYNC_TIMEOUT),
                    Effect.catch((error) =>
                      Effect.logDebug("Could not refresh Bitwarden account on linked peer", {
                        environmentId: peer.environmentId,
                        label: peer.label,
                        error,
                      }),
                    ),
                  ),
              { concurrency: PEER_SYNC_CONCURRENCY, discard: true },
            ),
          ),
          Effect.catch((error) =>
            Effect.logDebug("Could not list linked peers for Bitwarden refresh", { error }),
          ),
          Effect.forkDetach,
          Effect.asVoid,
        );
      },
    );

    return {
      list_secrets: McpToolAccess.readsAsCaller(() =>
        Effect.gen(function* () {
          const { caller } = yield* callerThread;
          const secrets = yield* secretsService;
          return yield* secrets.listForProject(caller.projectId);
        }),
      ),
      secure_bash: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const { projectId, sessionId, cwd, stillLive, authorize } = yield* callerExecution;
          const secrets = yield* secretsService;
          const consume = consumeRef(yield* SecretRequests.SecretRequests);
          const refs = input.secretRefs ?? [];
          return yield* secrets
            .runSecureCommand({
              projectId,
              sessionId,
              cwd,
              aliases: input.secrets,
              command: input.command,
              timeout: Duration.seconds(
                input.timeoutSeconds ?? SECURE_BASH_DEFAULT_TIMEOUT_SECONDS,
              ),
              authorize,
              stillLive,
              ...(refs.length === 0
                ? {}
                : {
                    oneOff: {
                      names: refs.map((ref) => ref.name),
                      // Refs are one-use and project-bound; the service consumes them only once admitted.
                      consume: Effect.forEach(refs, ({ ref }) => consume(ref, projectId)),
                    },
                  }),
            })
            .pipe(
              Effect.catchTags({ SecureCommandError: (error) => Effect.fail(toMcpFailure(error)) }),
            );
        }),
      ),
      save_secret: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const { context, caller, thread, projectId, sessionId, cwd, stillLive, authorize } =
            yield* callerExecution;
          if (input.secretRef !== undefined && input.command !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "Pass at most one of secretRef or command. Omit both to prompt the user for the value in the Bitwarden save card.",
            });
          }
          const secrets = yield* secretsService;
          const secretRequests = yield* SecretRequests.SecretRequests;
          const consume = consumeRef(secretRequests);

          const records = yield* context.threads
            .getThreadRecords(caller.id, ["runs", "turnItems"], {
              messageRoles: [],
              turnItemTypes: ["secret_request"],
            })
            .pipe(
              Effect.mapError(
                () =>
                  // oxlint-disable-next-line t3code/require-error-cause -- MCP wire error; the message names the step that failed
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Could not load the active run for this thread.",
                  }),
              ),
            );
          const run = ThreadManagementService.latestActiveRun(records);
          if (
            run === undefined ||
            run.rootNodeId === null ||
            run.providerInstanceId !== thread.providerInstanceId
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "parent_not_active",
              message: "Saving a secret requires an active run owned by this MCP provider session.",
            });
          }
          const runId = run.id;
          const nodeId = run.rootNodeId;
          const requestKey = yield* nextRequestKey(input.clientRequestId);
          const digest = yield* saveCardDigest(caller.id, runId, requestKey);
          const turnItemId = TurnItemId.make(`${FORK_SECRET_SAVE_TURN_ITEM_PREFIX}${digest}`);
          if (records.turnItems.some((candidate) => candidate.id === turnItemId)) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "A Bitwarden save request with this clientRequestId already exists. Omit clientRequestId or pass a new one.",
            });
          }

          const saveStillLive = Effect.gen(function* () {
            if (!(yield* stillLive)) return false;
            const latest = yield* context.threads
              .getThreadRecords(caller.id, ["runs"], { messageRoles: [], turnItemTypes: [] })
              .pipe(Effect.option);
            if (Option.isNone(latest)) return true;
            const currentRun = latest.value.runs.find((candidate) => candidate.id === runId);
            return (
              currentRun !== undefined &&
              !ThreadManagementService.isTerminalRunStatus(currentRun.status) &&
              currentRun.rootNodeId === nodeId
            );
          });

          const source: SecretsService.SaveSecretSource<OrchestratorMcpFailure> =
            input.secretRef !== undefined
              ? { _tag: "Ref", consume: consume(input.secretRef, projectId) }
              : input.command !== undefined
                ? {
                    _tag: "Command",
                    command: input.command,
                    aliases: input.secrets ?? [],
                    timeout: Duration.seconds(
                      input.timeoutSeconds ?? SECURE_BASH_DEFAULT_TIMEOUT_SECONDS,
                    ),
                  }
                : { _tag: "Input" };

          const recordCard = (
            label: string,
            secretStatus: "pending" | "saved" | "declined" | "cancelled",
            reasonText: string,
          ) =>
            context.threads
              .dispatch({
                type: "secret_request.record",
                commandId: CommandId.make(`fork-secret-save:${digest}:${secretStatus}`),
                threadId: caller.id,
                runId,
                nodeId,
                turnItemId,
                label,
                reason: reasonText,
                ...(input.url === undefined ? {} : { url: input.url }),
                ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
                secretStatus,
              })
              .pipe(
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line t3code/require-error-cause -- MCP wire error; the message names the step that failed
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "Could not record the Bitwarden save approval card.",
                    }),
                ),
              );

          const outcomeOption = yield* Effect.acquireUseRelease(
            Effect.gen(function* () {
              const prepared = yield* secrets
                .prepareSaveApproval({
                  turnItemId,
                  threadId: caller.id,
                  projectId,
                  sessionId,
                  cwd,
                  alias: input.alias,
                  name: input.name,
                  kind: input.type ?? "login",
                  username: input.username?.trim() || null,
                  reason: input.reason ?? null,
                  source,
                  authorize,
                  stillLive: saveStillLive,
                })
                .pipe(
                  Effect.catchTags({
                    SecureCommandError: (error) => Effect.fail(toMcpFailure(error)),
                  }),
                );
              yield* recordCard(prepared.pending.name, "pending", prepared.fallbackReason).pipe(
                Effect.tapError(() => secrets.cancelPendingSave(turnItemId, "cancelled")),
              );
              return prepared;
            }),
            (prepared) =>
              Effect.gen(function* () {
                const watchCard = Effect.gen(function* () {
                  while (true) {
                    yield* Effect.sleep(Duration.millis(SAVE_APPROVAL_POLL_INTERVAL_MS));
                    const latest = yield* context.threads
                      .getThreadRecords(caller.id, ["runs", "turnItems"], {
                        turnItemTypes: ["secret_request"],
                        messageRoles: [],
                      })
                      .pipe(Effect.option);
                    if (Option.isNone(latest)) continue;
                    const item = latest.value.turnItems.find(
                      (candidate) => candidate.id === turnItemId,
                    );
                    if (item?.type === "secret_request" && item.secretStatus !== "pending") {
                      const direct = yield* prepared.awaitOutcome.pipe(
                        Effect.timeoutOption(Duration.millis(50)),
                      );
                      if (Option.isSome(direct)) return direct.value;
                      if (item.secretStatus === "declined") {
                        yield* secrets.cancelPendingSave(turnItemId, "declined");
                        return yield* prepared.awaitOutcome;
                      }
                      if (item.secretStatus === "cancelled") {
                        yield* secrets.cancelPendingSave(turnItemId, "cancelled");
                        return yield* prepared.awaitOutcome;
                      }
                    }
                    const currentRun = latest.value.runs.find(
                      (candidate) => candidate.id === runId,
                    );
                    if (
                      currentRun === undefined ||
                      ThreadManagementService.isTerminalRunStatus(currentRun.status) ||
                      currentRun.rootNodeId !== nodeId
                    ) {
                      const cancelled = yield* secrets.cancelPendingSave(turnItemId, "cancelled");
                      if (cancelled) {
                        yield* recordCard(
                          prepared.pending.name,
                          "cancelled",
                          prepared.fallbackReason,
                        ).pipe(Effect.ignore);
                      }
                      return yield* prepared.awaitOutcome;
                    }
                  }
                });

                const raced = yield* Effect.raceFirst(prepared.awaitOutcome, watchCard).pipe(
                  Effect.timeoutOption(
                    Duration.millis(
                      Math.min(
                        input.timeoutMs ?? DEFAULT_SAVE_APPROVAL_TIMEOUT_MS,
                        MAX_SAVE_APPROVAL_TIMEOUT_MS,
                      ),
                    ),
                  ),
                );
                if (Option.isSome(raced)) {
                  const outcome = raced.value;
                  if (
                    outcome._tag === "Cancelled" ||
                    (outcome._tag === "Saved" && !outcome.result.saved)
                  ) {
                    yield* recordCard(
                      prepared.pending.name,
                      "cancelled",
                      prepared.fallbackReason,
                    ).pipe(Effect.ignore);
                  }
                  return Option.some(outcome);
                }
                // Only time out if the user has not already started an in-flight Bitwarden save.
                const cancelled = yield* secrets.cancelPendingSave(turnItemId, "cancelled", {
                  onlyIfPending: true,
                });
                if (cancelled) {
                  yield* recordCard(
                    prepared.pending.name,
                    "cancelled",
                    prepared.fallbackReason,
                  ).pipe(Effect.ignore);
                  return Option.none<SecretsService.PendingSaveOutcome>();
                }
                const settled = yield* prepared.awaitOutcome;
                if (
                  settled._tag === "Cancelled" ||
                  (settled._tag === "Saved" && !settled.result.saved)
                ) {
                  yield* recordCard(
                    prepared.pending.name,
                    "cancelled",
                    prepared.fallbackReason,
                  ).pipe(Effect.ignore);
                }
                return Option.some(settled);
              }),
            (prepared, exit) =>
              Exit.isSuccess(exit)
                ? Effect.void
                : secrets
                    .cancelPendingSave(turnItemId, "cancelled")
                    .pipe(
                      Effect.flatMap((cancelled) =>
                        cancelled
                          ? recordCard(
                              prepared.pending.name,
                              "cancelled",
                              prepared.fallbackReason,
                            ).pipe(Effect.ignore)
                          : Effect.void,
                      ),
                    ),
          );

          if (Option.isNone(outcomeOption)) {
            return {
              saved: false,
              status: "timed_out" as const,
              alias: null,
              account: null,
              collection: null,
              exitCode: null,
              timedOut: false,
              stderr: "",
              note: unsavedSaveNote("timed_out"),
            };
          }

          const outcome = outcomeOption.value;
          if (outcome._tag === "Declined") {
            return {
              saved: false,
              status: "declined" as const,
              alias: null,
              account: null,
              collection: null,
              exitCode: null,
              timedOut: false,
              stderr: "",
              note: unsavedSaveNote("declined"),
            };
          }
          if (outcome._tag === "Cancelled") {
            return {
              saved: false,
              status: "cancelled" as const,
              alias: null,
              account: null,
              collection: null,
              exitCode: null,
              timedOut: false,
              stderr: "",
              note: unsavedSaveNote("cancelled"),
            };
          }

          const { result } = outcome;
          if (result.saved) {
            yield* notifyLinkedPeersOfSave({
              email: result.accountEmail,
              serverUrl: result.accountServerUrl,
              eventId: turnItemId,
            });
          }
          return {
            saved: result.saved,
            status: result.saved ? ("saved" as const) : ("failed" as const),
            alias: result.alias,
            account: result.account,
            collection: result.collection,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            stderr: result.stderr,
            note: null,
          };
        }),
      ),
      [FORK_SYNC_BITWARDEN_ACCOUNT_TOOL]: McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          if (scope.client?.linked !== true) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Only a linked T3 Code environment can trigger a Bitwarden refresh.",
            });
          }
          const secrets = yield* secretsService;
          const synced = yield* secrets
            .syncMatchingAccount({
              email: input.email,
              serverUrl: input.serverUrl,
              ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
          return { synced: synced.syncedAccountIds.length > 0 };
        }),
      ),
    };
  }),
);
