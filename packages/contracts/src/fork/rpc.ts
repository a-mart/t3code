import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { NonNegativeInt, ThreadId } from "../baseSchemas.ts";
import { OrchestrationV2GetThreadProjectionError } from "../orchestrationV2.ts";
import {
  ForkHubError,
  ForkHubFinishLoginInput,
  ForkHubLogin,
  ForkHubStartLoginInput,
  ForkHubStatus,
  ForkHubStatusInput,
} from "./hub.ts";
import {
  ForkSecretPendingSave,
  ForkSecretsAccountIdInput,
  ForkSecretsAddAccountInput,
  ForkSecretsAnswerSaveInput,
  ForkSecretsAnswerSaveResult,
  ForkSecretsConfigureInput,
  ForkSecretsError,
  ForkSecretsGetPendingSaveInput,
  ForkSecretsSetCollectionsInput,
  ForkSecretsSetProjectSaveDestinationInput,
  ForkSecretsState,
  ForkSecretsSyncMatchingAccountInput,
  ForkSecretsSyncMatchingAccountResult,
  ForkSecretsUnlockInput,
  ForkSecretsUpdateAccountInput,
  ForkSecretsUpdateCollectionInput,
  ForkSecretsUpdateItemInput,
} from "./secrets.ts";
import {
  ForkSkillsConfigureInput,
  ForkSkillsDeleteInput,
  ForkSkillsError,
  ForkSkillsReadInput,
  ForkSkillsReadResult,
  ForkSkillsState,
} from "./skills.ts";
import { ForkDelegatedThreadError, ForkDelegatedThreadPromoteInput } from "./delegatedThread.ts";
import { ForkSideChatError, ForkSideChatPromoteInput } from "./sideChat.ts";

/** Fork-only WebSocket methods. Upstream clients never call them. */
export const FORK_WS_METHODS = {
  threadCompactionCount: "forkThread.compactionCount",
  secretsGetState: "forkSecrets.getState",
  secretsConfigure: "forkSecrets.configure",
  secretsAddAccount: "forkSecrets.addAccount",
  secretsUpdateAccount: "forkSecrets.updateAccount",
  secretsRemoveAccount: "forkSecrets.removeAccount",
  secretsUnlock: "forkSecrets.unlock",
  secretsLock: "forkSecrets.lock",
  secretsLogout: "forkSecrets.logout",
  secretsSync: "forkSecrets.sync",
  secretsSyncMatchingAccount: "forkSecrets.syncMatchingAccount",
  secretsSetCollections: "forkSecrets.setCollections",
  secretsUpdateCollection: "forkSecrets.updateCollection",
  secretsUpdateItem: "forkSecrets.updateItem",
  secretsSetProjectSaveDestination: "forkSecrets.setProjectSaveDestination",
  secretsInstallCli: "forkSecrets.installCli",
  secretsInstallSandbox: "forkSecrets.installSandbox",
  secretsGetPendingSave: "forkSecrets.getPendingSave",
  secretsAnswerSave: "forkSecrets.answerSave",
  hubGetStatus: "forkHub.getStatus",
  hubStartLogin: "forkHub.startLogin",
  hubFinishLogin: "forkHub.finishLogin",
  skillsGetState: "forkSkills.getState",
  skillsConfigure: "forkSkills.configure",
  skillsSync: "forkSkills.sync",
  skillsRead: "forkSkills.read",
  skillsDelete: "forkSkills.deleteGlobal",
  sideChatPromote: "forkSideChat.promote",
  delegatedThreadPromote: "forkDelegatedThread.promote",
} as const;

const SecretsRpcError = Schema.Union([ForkSecretsError, EnvironmentAuthorizationError]);

const secretsRpc = <const Tag extends string, Payload extends Schema.Top>(
  tag: Tag,
  payload: Payload,
) =>
  Rpc.make(tag, {
    payload,
    success: ForkSecretsState,
    error: SecretsRpcError,
  });

const EmptyInput = Schema.Struct({});
const HubRpcError = Schema.Union([ForkHubError, EnvironmentAuthorizationError]);
const SkillsRpcError = Schema.Union([ForkSkillsError, EnvironmentAuthorizationError]);
const skillsRpc = <const Tag extends string, Payload extends Schema.Top>(
  tag: Tag,
  payload: Payload,
) => Rpc.make(tag, { payload, success: ForkSkillsState, error: SkillsRpcError });

export const ForkWsRpcGroup = RpcGroup.make(
  Rpc.make(FORK_WS_METHODS.threadCompactionCount, {
    payload: Schema.Struct({ threadId: ThreadId }),
    success: NonNegativeInt,
    error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  }),
  secretsRpc(FORK_WS_METHODS.secretsGetState, EmptyInput),
  secretsRpc(FORK_WS_METHODS.secretsConfigure, ForkSecretsConfigureInput),
  secretsRpc(FORK_WS_METHODS.secretsAddAccount, ForkSecretsAddAccountInput),
  secretsRpc(FORK_WS_METHODS.secretsUpdateAccount, ForkSecretsUpdateAccountInput),
  secretsRpc(FORK_WS_METHODS.secretsRemoveAccount, ForkSecretsAccountIdInput),
  secretsRpc(FORK_WS_METHODS.secretsUnlock, ForkSecretsUnlockInput),
  secretsRpc(FORK_WS_METHODS.secretsLock, ForkSecretsAccountIdInput),
  secretsRpc(FORK_WS_METHODS.secretsLogout, ForkSecretsAccountIdInput),
  secretsRpc(FORK_WS_METHODS.secretsSync, ForkSecretsAccountIdInput),
  Rpc.make(FORK_WS_METHODS.secretsSyncMatchingAccount, {
    payload: ForkSecretsSyncMatchingAccountInput,
    success: ForkSecretsSyncMatchingAccountResult,
    error: SecretsRpcError,
  }),
  secretsRpc(FORK_WS_METHODS.secretsSetCollections, ForkSecretsSetCollectionsInput),
  secretsRpc(FORK_WS_METHODS.secretsUpdateCollection, ForkSecretsUpdateCollectionInput),
  secretsRpc(FORK_WS_METHODS.secretsUpdateItem, ForkSecretsUpdateItemInput),
  secretsRpc(
    FORK_WS_METHODS.secretsSetProjectSaveDestination,
    ForkSecretsSetProjectSaveDestinationInput,
  ),
  secretsRpc(FORK_WS_METHODS.secretsInstallCli, EmptyInput),
  secretsRpc(FORK_WS_METHODS.secretsInstallSandbox, EmptyInput),
  Rpc.make(FORK_WS_METHODS.secretsGetPendingSave, {
    payload: ForkSecretsGetPendingSaveInput,
    success: Schema.NullOr(ForkSecretPendingSave),
    error: SecretsRpcError,
  }),
  Rpc.make(FORK_WS_METHODS.secretsAnswerSave, {
    payload: ForkSecretsAnswerSaveInput,
    success: ForkSecretsAnswerSaveResult,
    error: SecretsRpcError,
  }),
  Rpc.make(FORK_WS_METHODS.hubGetStatus, {
    payload: ForkHubStatusInput,
    success: ForkHubStatus,
    error: HubRpcError,
  }),
  Rpc.make(FORK_WS_METHODS.hubStartLogin, {
    payload: ForkHubStartLoginInput,
    success: ForkHubLogin,
    error: HubRpcError,
  }),
  Rpc.make(FORK_WS_METHODS.hubFinishLogin, {
    payload: ForkHubFinishLoginInput,
    success: Schema.Struct({}),
    error: HubRpcError,
  }),
  skillsRpc(FORK_WS_METHODS.skillsGetState, EmptyInput),
  skillsRpc(FORK_WS_METHODS.skillsConfigure, ForkSkillsConfigureInput),
  skillsRpc(FORK_WS_METHODS.skillsSync, EmptyInput),
  skillsRpc(FORK_WS_METHODS.skillsDelete, ForkSkillsDeleteInput),
  Rpc.make(FORK_WS_METHODS.skillsRead, {
    payload: ForkSkillsReadInput,
    success: ForkSkillsReadResult,
    error: SkillsRpcError,
  }),
  Rpc.make(FORK_WS_METHODS.sideChatPromote, {
    payload: ForkSideChatPromoteInput,
    success: Schema.Struct({}),
    error: Schema.Union([ForkSideChatError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(FORK_WS_METHODS.delegatedThreadPromote, {
    payload: ForkDelegatedThreadPromoteInput,
    success: Schema.Struct({}),
    error: Schema.Union([ForkDelegatedThreadError, EnvironmentAuthorizationError]),
  }),
);

/** Mutations, so clients can gate controls on the same scope the server enforces. */
export const FORK_CLIENT_GUARDED_RPC_SCOPES = {
  [FORK_WS_METHODS.secretsConfigure]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsAddAccount]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsUpdateAccount]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsRemoveAccount]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsUnlock]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsLock]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsLogout]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsSync]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsSyncMatchingAccount]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsSetCollections]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsUpdateCollection]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsUpdateItem]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsSetProjectSaveDestination]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsInstallCli]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsInstallSandbox]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsAnswerSave]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.hubStartLogin]: AuthProvidersManageScope,
  [FORK_WS_METHODS.hubFinishLogin]: AuthProvidersManageScope,
  [FORK_WS_METHODS.skillsConfigure]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.skillsSync]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.skillsDelete]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.sideChatPromote]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.delegatedThreadPromote]: AuthOrchestrationOperateScope,
} as const;

/** Reads, kept out of the client-guarded map because query atoms refuse guarded tags. */
export const FORK_RPC_REQUIRED_SCOPES = {
  [FORK_WS_METHODS.threadCompactionCount]: AuthOrchestrationReadScope,
  [FORK_WS_METHODS.secretsGetState]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.secretsGetPendingSave]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.hubGetStatus]: AuthProvidersManageScope,
  [FORK_WS_METHODS.skillsGetState]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.skillsRead]: AuthSettingsWriteScope,
} as const;
