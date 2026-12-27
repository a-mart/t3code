import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationRuntime from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";

import * as DelegatedThreadPromotion from "./delegatedThread/DelegatedThreadPromotion.ts";
import * as BitwardenCli from "./secrets/BitwardenCli.ts";
import * as DockerRunner from "./secrets/DockerRunner.ts";
import * as Nono from "./secrets/Nono.ts";
import * as SecretsService from "./secrets/SecretsService.ts";
import * as SecureExec from "./secrets/SecureExec.ts";
import * as SideChatPromotion from "./sideChat/SideChatPromotion.ts";
import * as SkillsService from "./skills/SkillsService.ts";
import * as ThreadCompactions from "./ThreadCompactions.ts";

/**
 * Fork services. `server.ts` provides this once with the runtime services, not
 * on the routes: each WebSocket connection builds its handlers from the request
 * context, which only sees runtime services. One instance means an unlock in
 * Settings and an agent's `secure_bash` share one session.
 */
export const layer = SecretsService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(BitwardenCli.layer, DockerRunner.layer, Nono.layer, SecureExec.layer),
  ),
);

/**
 * Fork services that need the provider registry, settings, or orchestration,
 * which sit above `layer` in `server.ts`. Provided with the runtime core services
 * instead. Layers memoize by reference, so these share the orchestrator's thread
 * locks and event sink.
 */
const promotionDeps = Layer.mergeAll(
  ProjectionStore.layer,
  OrchestrationRuntime.layerEventSink,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
);

export const runtimeLayer = Layer.mergeAll(
  ThreadCompactions.layer.pipe(Layer.provide(ProjectionStore.layer)),
  SkillsService.layer,
  SideChatPromotion.layer.pipe(Layer.provide(promotionDeps)),
  DelegatedThreadPromotion.layer.pipe(Layer.provide(promotionDeps)),
);
