import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { FORK_WS_METHODS } from "@t3tools/contracts/fork/rpc";
import { type ForkSecretsState } from "@t3tools/contracts/fork/secrets";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";

const state: ForkSecretsState = {
  cliStatus: "ready",
  cli: {
    path: "/usr/local/bin/bw",
    version: "2026.10.0",
    configuredPath: null,
    managed: false,
    installVersion: "2026.10.0",
  },
  accounts: [],
  defaultSaveDestination: null,
  projectSaveDestinations: {},
  secureCommandsSupported: true,
  sandbox: { enabled: false, path: null, version: null, managed: false, installVersion: "0.80.0" },
};

const OPERATE_SCOPED_SECRETS_METHODS = new Set<string>([
  FORK_WS_METHODS.secretsGetPendingSave,
  FORK_WS_METHODS.secretsAnswerSave,
]);

describe("fork RPC authorization", () => {
  it("requires thread read access for compaction counts", () => {
    expect(RpcAuthorization.RPC_REQUIRED_SCOPES[FORK_WS_METHODS.threadCompactionCount]).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("requires settings permission for admin secrets methods and operate permission for save card prompts", () => {
    for (const method of Object.values(FORK_WS_METHODS).filter((m) =>
      m.startsWith("forkSecrets."),
    )) {
      const expected = OPERATE_SCOPED_SECRETS_METHODS.has(method)
        ? AuthOrchestrationOperateScope
        : AuthSettingsWriteScope;
      expect(RpcAuthorization.RPC_REQUIRED_SCOPES[method]).toBe(expected);
    }
  });

  it("requires provider permission for hub status and logins", () => {
    expect(RpcAuthorization.RPC_REQUIRED_SCOPES[FORK_WS_METHODS.hubGetStatus]).toBe(
      AuthProvidersManageScope,
    );
    expect(RpcAuthorization.RPC_REQUIRED_SCOPES[FORK_WS_METHODS.hubStartLogin]).toBe(
      AuthProvidersManageScope,
    );
    expect(RpcAuthorization.RPC_REQUIRED_SCOPES[FORK_WS_METHODS.hubFinishLogin]).toBe(
      AuthProvidersManageScope,
    );
  });

  it.effect("refuses an unlock without settings permission before it reaches the service", () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
            typeof FORK_WS_METHODS.secretsUnlock
          > => tag !== FORK_WS_METHODS.secretsUnlock,
        ),
      );
      const unlocks: Array<string> = [];
      const handler = group.toLayerHandler(FORK_WS_METHODS.secretsUnlock, ({ password }) =>
        Effect.sync(() => {
          unlocks.push(password);
          return state;
        }),
      );
      const operator = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
        ),
      );
      expect(
        yield* operator[FORK_WS_METHODS.secretsUnlock]({
          accountId: "default",
          password: "master",
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(unlocks).toEqual([]);

      const admin = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthSettingsWriteScope]))),
      );
      yield* admin[FORK_WS_METHODS.secretsUnlock]({ accountId: "default", password: "master" });
      expect(unlocks).toEqual(["master"]);
    }).pipe(Effect.scoped),
  );
});
