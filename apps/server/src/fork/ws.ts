import { CommandId, type ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import { type ForkDelegatedThreadPromoteInput } from "@t3tools/contracts/fork/delegatedThread";
import {
  type ForkHubFinishLoginInput,
  type ForkHubStartLoginInput,
  type ForkHubStatusInput,
} from "@t3tools/contracts/fork/hub";
import { FORK_WS_METHODS } from "@t3tools/contracts/fork/rpc";
import {
  isForkSecretSaveTurnItemId,
  type ForkSecretsAccountIdInput,
  type ForkSecretsAddAccountInput,
  type ForkSecretsAnswerSaveInput,
  type ForkSecretsConfigureInput,
  type ForkSecretsError,
  type ForkSecretsGetPendingSaveInput,
  type ForkSecretsSetCollectionsInput,
  type ForkSecretsSetProjectSaveDestinationInput,
  type ForkSecretsSyncMatchingAccountInput,
  type ForkSecretsUnlockInput,
  type ForkSecretsUpdateAccountInput,
  type ForkSecretsUpdateCollectionInput,
  type ForkSecretsUpdateItemInput,
} from "@t3tools/contracts/fork/secrets";
import { type ForkSideChatPromoteInput } from "@t3tools/contracts/fork/sideChat";
import {
  type ForkSkillsConfigureInput,
  type ForkSkillsDeleteInput,
  type ForkSkillsError,
  type ForkSkillsReadInput,
} from "@t3tools/contracts/fork/skills";
import {
  SecretRequestError,
  type SecretRequestAnswerInput,
} from "@t3tools/contracts/secretRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as DelegatedThreadPromotion from "./delegatedThread/DelegatedThreadPromotion.ts";
import * as HubApi from "./hub/hubApi.ts";
import * as SecretsService from "./secrets/SecretsService.ts";
import * as SideChatPromotion from "./sideChat/SideChatPromotion.ts";
import * as SkillsService from "./skills/SkillsService.ts";
import * as ThreadCompactions from "./ThreadCompactions.ts";

const recordSaveCardOutcome = Effect.fn("ForkWs.recordSaveCardOutcome")(function* (
  threadManagement: Option.Option<ThreadManagementService.ThreadManagementService["Service"]>,
  threadId: ThreadId,
  turnItemId: TurnItemId,
  result: {
    readonly status: "saved" | "declined";
    readonly alias: string | null;
    readonly accountLabel: string | null;
    readonly collectionLabel: string | null;
  },
) {
  if (Option.isNone(threadManagement)) return;
  const threads = threadManagement.value;
  yield* Effect.gen(function* () {
    const records = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["secret_request"],
      messageRoles: [],
    });
    const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
    if (
      item?.type !== "secret_request" ||
      item.secretStatus !== "pending" ||
      item.runId === null ||
      item.nodeId === null
    ) {
      return;
    }
    const reason =
      result.status === "saved" && result.accountLabel !== null && result.collectionLabel !== null
        ? `Saved to Bitwarden (${result.accountLabel} · ${result.collectionLabel})${result.alias ? ` as ${result.alias}` : ""}`
        : item.reason;
    yield* threads.dispatch({
      type: "secret_request.record",
      commandId: CommandId.make(`fork-secret-save:${item.id}:${result.status}`),
      threadId,
      runId: item.runId,
      nodeId: item.nodeId,
      turnItemId: item.id,
      label: item.label,
      reason,
      ...(item.url === undefined ? {} : { url: item.url }),
      ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
      secretStatus: result.status,
    });
  }).pipe(
    Effect.catch(() => Effect.logWarning("Could not update Bitwarden save card status in thread")),
  );
});

const toSecretRequestError = (error: ForkSecretsError): SecretRequestError =>
  new SecretRequestError({
    reason: error.reason === "pending_save_not_found" ? "agent_stopped" : "store_failed",
  });

/** Routes upstream `secrets.answerRequest` calls on fork save cards through Bitwarden save approval. */
export const makeAnswerSecretRequest = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(SecretsService.SecretsService);
  const threadManagement = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  return (
    input: SecretRequestAnswerInput,
    fallback: Effect.Effect<void, SecretRequestError>,
  ): Effect.Effect<void, SecretRequestError> => {
    if (!isForkSecretSaveTurnItemId(input.turnItemId)) return fallback;
    if (Option.isNone(service)) {
      return Effect.fail(new SecretRequestError({ reason: "not_found" }));
    }
    const secrets = service.value;
    return Effect.gen(function* () {
      const pending = yield* secrets.getPendingSave({
        threadId: input.threadId,
        turnItemId: input.turnItemId,
      });
      if (pending === null) {
        return yield* new SecretRequestError({ reason: "not_found" });
      }
      if (input.answer.type === "decline") {
        const result = yield* secrets
          .answerPendingSave({
            threadId: input.threadId,
            turnItemId: input.turnItemId,
            answer: { type: "decline" },
          })
          .pipe(Effect.mapError(toSecretRequestError));
        yield* recordSaveCardOutcome(threadManagement, input.threadId, input.turnItemId, result);
        return;
      }
      if (input.answer.type !== "save" || !("secret" in input.answer)) {
        return yield* new SecretRequestError({ reason: "fields_mismatch" });
      }
      if (pending.defaultDestination === null) {
        return yield* new SecretRequestError({ reason: "store_failed" });
      }
      const result = yield* secrets
        .answerPendingSave({
          threadId: input.threadId,
          turnItemId: input.turnItemId,
          answer: {
            type: "save",
            accountId: pending.defaultDestination.accountId,
            collectionId: pending.defaultDestination.collectionId,
            ...(pending.mode === "input" ? { secret: input.answer.secret } : {}),
          },
        })
        .pipe(Effect.mapError(toSecretRequestError));
      yield* recordSaveCardOutcome(threadManagement, input.threadId, input.turnItemId, result);
    });
  };
});

/** Fork WebSocket handlers, spread into the handler object in `ws.ts`. */
export const handlers = Effect.gen(function* () {
  // Optional, so upstream harnesses that build the WebSocket layer need no fork
  // services. `server.ts` always provides it.
  const service = yield* Effect.serviceOption(SecretsService.SecretsService);
  const skillsService = yield* Effect.serviceOption(SkillsService.SkillsService);
  const compactions = yield* Effect.serviceOption(ThreadCompactions.ThreadCompactions);
  const threadManagement = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const usageLimitSources = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const sideChatPromotion = yield* Effect.serviceOption(SideChatPromotion.SideChatPromotion);
  const delegatedThreadPromotion = yield* Effect.serviceOption(
    DelegatedThreadPromotion.DelegatedThreadPromotion,
  );
  const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const hub = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Option.match(httpClient, {
      onNone: () => effect.pipe(Effect.provide(FetchHttpClient.layer)),
      onSome: (client) => effect.pipe(Effect.provideService(HttpClient.HttpClient, client)),
    });
  const secrets = <A>(
    run: (secrets: SecretsService.SecretsService["Service"]) => Effect.Effect<A, ForkSecretsError>,
  ) =>
    Option.match(service, {
      onNone: () => Effect.die(new Error("The secrets service isn't running on this server.")),
      onSome: run,
    });
  const skills = <A>(
    run: (skills: SkillsService.SkillsService["Service"]) => Effect.Effect<A, ForkSkillsError>,
  ) =>
    Option.match(skillsService, {
      onNone: () => Effect.die(new Error("The skills service isn't running on this server.")),
      onSome: run,
    });

  return {
    [FORK_WS_METHODS.threadCompactionCount]: ({ threadId }: { readonly threadId: ThreadId }) =>
      Option.match(compactions, {
        onNone: () => Effect.die(new Error("Thread compaction counts are unavailable.")),
        onSome: (service) => service.count(threadId),
      }),
    [FORK_WS_METHODS.sideChatPromote]: (input: ForkSideChatPromoteInput) =>
      Option.match(sideChatPromotion, {
        onNone: () => Effect.die(new Error("Side chat promotion isn't running on this server.")),
        onSome: (promotion) => promotion.promote(input.threadId).pipe(Effect.as({})),
      }),
    [FORK_WS_METHODS.delegatedThreadPromote]: (input: ForkDelegatedThreadPromoteInput) =>
      Option.match(delegatedThreadPromotion, {
        onNone: () =>
          Effect.die(new Error("Delegated thread promotion isn't running on this server.")),
        onSome: (promotion) => promotion.promote(input.threadId).pipe(Effect.as({})),
      }),
    [FORK_WS_METHODS.skillsGetState]: () => skills((s) => s.getState),
    [FORK_WS_METHODS.skillsConfigure]: (input: ForkSkillsConfigureInput) =>
      skills((s) => s.configure(input)),
    [FORK_WS_METHODS.skillsSync]: () => skills((s) => s.sync),
    [FORK_WS_METHODS.skillsRead]: (input: ForkSkillsReadInput) => skills((s) => s.read(input.path)),
    [FORK_WS_METHODS.skillsDelete]: (input: ForkSkillsDeleteInput) =>
      skills((s) => s.deleteGlobal(input.name)),
    [FORK_WS_METHODS.secretsGetState]: () => secrets((s) => s.getState),
    [FORK_WS_METHODS.secretsConfigure]: (input: ForkSecretsConfigureInput) =>
      secrets((s) => s.configure(input)),
    [FORK_WS_METHODS.secretsAddAccount]: (input: ForkSecretsAddAccountInput) =>
      secrets((s) => s.addAccount(input)),
    [FORK_WS_METHODS.secretsUpdateAccount]: (input: ForkSecretsUpdateAccountInput) =>
      secrets((s) => s.updateAccount(input)),
    [FORK_WS_METHODS.secretsRemoveAccount]: (input: ForkSecretsAccountIdInput) =>
      secrets((s) => s.removeAccount(input)),
    [FORK_WS_METHODS.secretsUnlock]: (input: ForkSecretsUnlockInput) =>
      secrets((s) => s.unlock(input)),
    [FORK_WS_METHODS.secretsLock]: (input: ForkSecretsAccountIdInput) =>
      secrets((s) => s.lock(input)),
    [FORK_WS_METHODS.secretsLogout]: (input: ForkSecretsAccountIdInput) =>
      secrets((s) => s.logout(input)),
    [FORK_WS_METHODS.secretsSync]: (input: ForkSecretsAccountIdInput) =>
      secrets((s) => s.sync(input)),
    [FORK_WS_METHODS.secretsSyncMatchingAccount]: (input: ForkSecretsSyncMatchingAccountInput) =>
      secrets((s) => s.syncMatchingAccount(input)),
    [FORK_WS_METHODS.secretsSetCollections]: (input: ForkSecretsSetCollectionsInput) =>
      secrets((s) => s.setCollections(input)),
    [FORK_WS_METHODS.secretsUpdateCollection]: (input: ForkSecretsUpdateCollectionInput) =>
      secrets((s) => s.updateCollection(input)),
    [FORK_WS_METHODS.secretsUpdateItem]: (input: ForkSecretsUpdateItemInput) =>
      secrets((s) => s.updateItem(input)),
    [FORK_WS_METHODS.secretsSetProjectSaveDestination]: (
      input: ForkSecretsSetProjectSaveDestinationInput,
    ) => secrets((s) => s.setProjectSaveDestination(input)),
    [FORK_WS_METHODS.secretsInstallCli]: () => secrets((s) => s.installCli),
    [FORK_WS_METHODS.secretsInstallSandbox]: () => secrets((s) => s.installSandbox),
    [FORK_WS_METHODS.secretsGetPendingSave]: (input: ForkSecretsGetPendingSaveInput) =>
      secrets((s) => s.getPendingSave(input)),
    [FORK_WS_METHODS.secretsAnswerSave]: (input: ForkSecretsAnswerSaveInput) =>
      secrets((s) =>
        s
          .answerPendingSave(input)
          .pipe(
            Effect.tap((result) =>
              recordSaveCardOutcome(threadManagement, input.threadId, input.turnItemId, result),
            ),
          ),
      ),
    [FORK_WS_METHODS.hubGetStatus]: (input: ForkHubStatusInput) =>
      hub(HubApi.getStatus(input.sourceId)),
    [FORK_WS_METHODS.hubStartLogin]: (input: ForkHubStartLoginInput) =>
      hub(HubApi.startLogin(input)),
    // A fresh login brings the account's limits back, so refresh them instead of waiting for the poll.
    [FORK_WS_METHODS.hubFinishLogin]: (input: ForkHubFinishLoginInput) =>
      hub(HubApi.finishLogin(input)).pipe(
        Effect.tap(() =>
          Option.match(usageLimitSources, {
            onNone: () => Effect.void,
            onSome: (sources) => Effect.forkDetach(sources.refresh),
          }),
        ),
      ),
  };
});
