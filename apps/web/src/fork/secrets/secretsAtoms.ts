import { FORK_WS_METHODS } from "@t3tools/contracts/fork/rpc";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../../connection/runtime";

// One request per environment at a time for host-wide mutations.
const perEnvironment = {
  mode: "singleFlight" as const,
  key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
};

const perAccount = {
  mode: "singleFlight" as const,
  key: ({
    environmentId,
    input,
  }: {
    readonly environmentId: string;
    readonly input: { readonly accountId: string };
  }) => `${environmentId}:${input.accountId}`,
};

export const forkSecrets = {
  state: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "fork:secrets:state",
    tag: FORK_WS_METHODS.secretsGetState,
    // Fetched fresh each time the page opens: a kept result would show the vault as it was then,
    // locked after it was unlocked here, or unlocked after another client locked it.
    idleTtlMs: 0,
  }),
  configure: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:configure",
    tag: FORK_WS_METHODS.secretsConfigure,
    concurrency: perEnvironment,
  }),
  addAccount: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:add-account",
    tag: FORK_WS_METHODS.secretsAddAccount,
    concurrency: perEnvironment,
  }),
  updateAccount: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:update-account",
    tag: FORK_WS_METHODS.secretsUpdateAccount,
    concurrency: perAccount,
  }),
  removeAccount: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:remove-account",
    tag: FORK_WS_METHODS.secretsRemoveAccount,
    concurrency: perAccount,
  }),
  unlock: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:unlock",
    tag: FORK_WS_METHODS.secretsUnlock,
    concurrency: perAccount,
  }),
  lock: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:lock",
    tag: FORK_WS_METHODS.secretsLock,
    concurrency: perAccount,
  }),
  logout: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:logout",
    tag: FORK_WS_METHODS.secretsLogout,
    concurrency: perAccount,
  }),
  sync: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:sync",
    tag: FORK_WS_METHODS.secretsSync,
    concurrency: perAccount,
  }),
  syncMatchingAccount: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:sync-matching-account",
    tag: FORK_WS_METHODS.secretsSyncMatchingAccount,
  }),
  setCollections: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:set-collections",
    tag: FORK_WS_METHODS.secretsSetCollections,
    concurrency: perAccount,
  }),
  updateCollection: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:update-collection",
    tag: FORK_WS_METHODS.secretsUpdateCollection,
  }),
  updateItem: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:update-item",
    tag: FORK_WS_METHODS.secretsUpdateItem,
  }),
  setProjectSaveDestination: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:set-project-save-destination",
    tag: FORK_WS_METHODS.secretsSetProjectSaveDestination,
  }),
  installCli: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:install-cli",
    tag: FORK_WS_METHODS.secretsInstallCli,
    concurrency: perEnvironment,
  }),
  installSandbox: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:install-sandbox",
    tag: FORK_WS_METHODS.secretsInstallSandbox,
    concurrency: perEnvironment,
  }),
  pendingSave: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "fork:secrets:pending-save",
    tag: FORK_WS_METHODS.secretsGetPendingSave,
    idleTtlMs: 0,
  }),
  answerSave: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "fork:secrets:answer-save",
    tag: FORK_WS_METHODS.secretsAnswerSave,
  }),
};
