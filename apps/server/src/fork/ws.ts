import {
  FORK_WS_METHODS,
  type ForkHubFinishLoginInput,
  type ForkHubStartLoginInput,
  type ForkHubStatusInput,
  type ForkSecretsConfigureInput,
  type ForkSecretsError,
  type ForkSecretsSetCollectionsInput,
  type ForkSecretsUnlockInput,
  type ForkSecretsUpdateItemInput,
  type ForkSideChatPromoteInput,
  type ForkSkillsConfigureInput,
  type ForkSkillsDeleteInput,
  type ForkSkillsError,
  type ForkSkillsReadInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as HubApi from "./hub/hubApi.ts";
import * as SecretsService from "./secrets/SecretsService.ts";
import * as SideChatPromotion from "./sideChat/SideChatPromotion.ts";
import * as SkillsService from "./skills/SkillsService.ts";

/** Fork WebSocket handlers, spread into the handler object in `ws.ts`. */
export const handlers = Effect.gen(function* () {
  // Optional, so upstream harnesses that build the WebSocket layer need no fork
  // services. `server.ts` always provides it.
  const service = yield* Effect.serviceOption(SecretsService.SecretsService);
  const skillsService = yield* Effect.serviceOption(SkillsService.SkillsService);
  const usageLimitSources = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const sideChatPromotion = yield* Effect.serviceOption(SideChatPromotion.SideChatPromotion);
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
    [FORK_WS_METHODS.sideChatPromote]: (input: ForkSideChatPromoteInput) =>
      Option.match(sideChatPromotion, {
        onNone: () => Effect.die(new Error("Side chat promotion isn't running on this server.")),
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
    [FORK_WS_METHODS.secretsUnlock]: (input: ForkSecretsUnlockInput) =>
      secrets((s) => s.unlock(input)),
    [FORK_WS_METHODS.secretsLock]: () => secrets((s) => s.lock),
    [FORK_WS_METHODS.secretsLogout]: () => secrets((s) => s.logout),
    [FORK_WS_METHODS.secretsSync]: () => secrets((s) => s.sync),
    [FORK_WS_METHODS.secretsSetCollections]: (input: ForkSecretsSetCollectionsInput) =>
      secrets((s) => s.setCollections(input)),
    [FORK_WS_METHODS.secretsUpdateItem]: (input: ForkSecretsUpdateItemInput) =>
      secrets((s) => s.updateItem(input)),
    [FORK_WS_METHODS.secretsInstallCli]: () => secrets((s) => s.installCli),
    [FORK_WS_METHODS.secretsInstallSandbox]: () => secrets((s) => s.installSandbox),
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
