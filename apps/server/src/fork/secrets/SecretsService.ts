// Unlock sessions live only in memory (unless a given account opts into `keepUnlocked`).
// Command admission and every change that removes access (lock, log out, ungrant, collection
// change, account removal) share one state lock, so a revocation lands before a command is
// admitted or stops it after.
import { type ProjectId, type ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  ForkSecretsError,
  forkSecretAccountDisplayName,
  forkSecretCollectionGrant,
  forkSecretCollectionGrantIncludes,
  forkSecretCollectionLabel,
  forkSecretEffectiveGrantIncludes,
  forkSecretGrantIncludes,
  isValidForkSecretAlias,
  type ForkSecretGrant,
  type ForkSecretItem,
  type ForkSecretKind,
  type ForkSecretPendingSave,
  type ForkSecretSaveDestinationOption,
  type ForkSecretsAccountIdInput,
  type ForkSecretsAccountState,
  type ForkSecretsAccountStatus,
  type ForkSecretsAddAccountInput,
  type ForkSecretsAnswerSaveInput,
  type ForkSecretsAnswerSaveResult,
  type ForkSecretsCliStatus,
  type ForkSecretsCollection,
  type ForkSecretsConfigureInput,
  type ForkSecretsFailureReason,
  type ForkSecretsSaveDestination,
  type ForkSecretsSetCollectionsInput,
  type ForkSecretsSetProjectSaveDestinationInput,
  type ForkSecretsState,
  type ForkSecretsSyncMatchingAccountInput,
  type ForkSecretsSyncMatchingAccountResult,
  type ForkSecretsUnlockInput,
  type ForkSecretsUpdateAccountInput,
  type ForkSecretsUpdateCollectionInput,
  type ForkSecretsUpdateItemInput,
} from "@t3tools/contracts/fork/secrets";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as BitwardenCli from "./BitwardenCli.ts";
import type { BoundedOutput } from "./boundedOutput.ts";
import * as DockerRunner from "./DockerRunner.ts";
import * as Nono from "./Nono.ts";
import { makeRedactor, type Redactor } from "./Redactor.ts";
import * as SecureExec from "./SecureExec.ts";
import {
  DEFAULT_ACCOUNT_ID,
  emptyAccountRecord,
  loadSecretsFile,
  mergeSyncedCollections,
  mergeSyncedItems,
  saveSecretsFile,
  uniqueAlias,
  type SecretsAccountRecord,
  type SecretsFile,
} from "./SecretsState.ts";

const DEFAULT_SERVER_URL = "https://vault.bitwarden.com";
// Written only while an account's "Stay unlocked across restarts" is on.
const LEGACY_PERSISTED_SESSION_NAME = "fork-bitwarden-session";
export const MAX_SECRETS_PER_COMMAND = 16;
// Linux caps one environment string at 128 KiB.
const MAX_SECRET_VALUE_BYTES = 64 * 1024;
const RESOLUTION_BUDGET = Duration.seconds(60);
const MAX_CONCURRENT_COMMANDS = 8;
const WATCH_INTERVAL = Duration.seconds(2);
// `bw status` takes about a second, so the signed-in state is reused briefly.
const ACCOUNT_STATUS_TTL_MS = 5_000;
const DISPLAY_HEAD_CHARS = 4_000;
const DISPLAY_TAIL_CHARS = 12_000;
const MAX_ACCOUNT_LABEL_LENGTH = 80;
const MAX_COMMAND_PREVIEW_CHARS = 1_000;
const RECENT_SYNC_EVENT_LIMIT = 64;

const persistedSessionName = (accountId: string) =>
  accountId === DEFAULT_ACCOUNT_ID
    ? LEGACY_PERSISTED_SESSION_NAME
    : `${LEGACY_PERSISTED_SESSION_NAME}-${accountId}`;

const itemKey = (accountId: string, itemId: string) => `${accountId}:${itemId}`;

const SecureCommandFailureReason = Schema.Literals([
  "not_connected",
  "locked",
  "no_secrets",
  "unknown_secret",
  "ambiguous_alias",
  "invalid_name",
  "duplicate_secret",
  "not_granted",
  "too_many_secrets",
  "item_unavailable",
  "value_too_large",
  "value_invalid",
  "resolution_timeout",
  "redaction_budget",
  "cli_failed",
  "start_failed",
  "ssh_agent_failed",
  "ssh_key_rejected",
  "revoked",
  "stopped_locked",
  "run_stopped",
  "invalid_alias",
  "alias_taken",
  "save_not_configured",
  "value_empty",
  "value_multiline",
  "save_failed",
  "save_interrupted",
  "sandbox_unavailable",
  "sandbox_dropped_name",
  "sandbox_path_unsupported",
  "runner_unavailable",
]);
type SecureCommandFailureReason = typeof SecureCommandFailureReason.Type;

/** Agent-facing: each message says what happened and what to do next. */
export class SecureCommandError extends Schema.TaggedError<SecureCommandError>()(
  "SecureCommandError",
  {
    reason: SecureCommandFailureReason,
    alias: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const alias = this.alias ?? "A secret";
    switch (this.reason) {
      case "not_connected":
        return "Bitwarden isn't connected on this host. Ask the user to connect an account in Settings → Secrets.";
      case "locked":
        return this.detail
          ? `Bitwarden account ${this.detail} is locked. Ask the user to unlock it in Settings → Secrets, then retry.`
          : "Bitwarden is locked. Ask the user to unlock it in Settings → Secrets, then retry.";
      case "no_secrets":
        return "Pass the secrets this command needs in secrets or secretRefs. Run commands that need none in your normal shell.";
      case "unknown_secret":
        return `No secret is named ${alias}. Call list_secrets for the aliases this project can use.`;
      case "ambiguous_alias":
        return `More than one Bitwarden account grants a secret named ${alias} to this project. Ask the user to rename one of them in Settings → Secrets.`;
      case "invalid_name":
        return `${alias} can't be a variable name. Name a secretRef with capital letters, digits, and underscores, starting with a letter; shell names like PATH are reserved.`;
      case "duplicate_secret":
        return `${alias} is listed more than once in secrets.`;
      case "not_granted":
        return `${alias} isn't granted to this project. Ask the user to grant it or associate its collection in Settings → Secrets.`;
      case "too_many_secrets":
        return `Pass at most ${MAX_SECRETS_PER_COMMAND} secrets per command.`;
      case "item_unavailable":
        return `${alias} has no value in Bitwarden anymore. Ask the user to sync or fix the item in Settings → Secrets.`;
      case "value_too_large":
        return `${alias} is larger than 64 KiB, too large to pass in the environment.`;
      case "value_invalid":
        return `${alias} contains a NUL byte, so it can't be passed in the environment.`;
      case "resolution_timeout":
        return "Bitwarden took too long to return the secrets. Retry the command.";
      case "redaction_budget":
        return "These secrets are too large to filter from the output safely. Use fewer or smaller secrets.";
      case "cli_failed":
        return "The Bitwarden CLI failed while fetching the secrets. Retry, or ask the user to check Settings → Secrets.";
      case "start_failed":
        return "The command couldn't start on this host.";
      case "ssh_agent_failed":
        return "ssh-agent couldn't start on this host, so the SSH keys weren't loaded.";
      case "ssh_key_rejected":
        return "ssh-add couldn't load an SSH key. Ask the user to check that the Bitwarden item holds an unencrypted OpenSSH private key.";
      case "revoked":
        return "Access to a secret this command used was revoked while it ran, so it was stopped.";
      case "stopped_locked":
        return "Bitwarden was locked or signed out while the command ran, so it was stopped.";
      case "run_stopped":
        return "The thread's run ended, so the command was stopped.";
      case "invalid_alias":
        return `${alias} can't be an alias. Use capital letters, digits, and underscores, starting with a letter; shell names like PATH are reserved.`;
      case "alias_taken":
        return `A secret in that Bitwarden account already uses the alias ${alias}. Pick another alias, or use that secret.`;
      case "save_not_configured":
        return "Agents can't save secrets to Bitwarden for this project yet. Ask the user to unlock a Bitwarden account with a synced collection or folder (or enable saving for this project) in Settings → Secrets.";
      case "value_empty":
        return "The value is empty, so nothing was saved.";
      case "value_multiline":
        return `${alias} spans more than one line, which a login password can't hold. Save it with type note.`;
      case "save_failed":
        return "Bitwarden didn't save the secret. Ask the user to check that the account can edit items in the chosen collection or folder.";
      case "save_interrupted":
        return "Bitwarden was locked or signed out, or the target collection changed, before the secret was stored, so nothing was saved. Retry once the user has unlocked it.";
      case "sandbox_unavailable":
        return "This host runs secret-backed commands in a sandbox, but nono isn't working here, so the command didn't run. Ask the user to check Settings → Secrets.";
      case "sandbox_dropped_name":
        return `The sandbox removes a variable named ${alias} from every command, so the command didn't run. Give a secretRef another name, or ask the user to rename the alias in Settings → Secrets.`;
      case "sandbox_path_unsupported":
        return "The sandbox can't grant a folder whose path contains a comma, so the command didn't run. Ask the user to rename the folder or turn off the sandbox in Settings → Secrets.";
      case "runner_unavailable":
        return "This host runs secret-backed commands in Docker, but Docker Desktop or T3's secure runner isn't ready, so the command didn't run. Ask the user to check Settings → Secrets.";
    }
  }
}

type StopReason = Extract<SecureCommandFailureReason, "revoked" | "stopped_locked">;

export interface SecureCommandResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  /** Whether any secret value was removed from the output. */
  readonly redacted: boolean;
}

export interface ProjectSecret {
  readonly alias: string;
  readonly kind: ForkSecretKind;
  readonly name: string;
  readonly username: string | null;
}

export interface ProjectSecrets {
  readonly bitwarden: "ready" | "locked" | "not_connected";
  /** Whether secret-backed commands run sandboxed, in nono or a Docker container. */
  readonly sandboxed: boolean;
  /** Whether they run in a Linux container that keeps its state for the session. */
  readonly containerized: boolean;
  /** Display names of locked accounts relevant to this project, when any. */
  readonly lockedAccounts: ReadonlyArray<string>;
  readonly secrets: ReadonlyArray<ProjectSecret>;
}

export interface SecureCommandInput<E> {
  readonly projectId: ProjectId;
  /** Set by `save_secret`, whose command creates a credential. */
  readonly generates?: boolean;
  /** The thread a Docker container belongs to: the caller's, or the one that delegated to it. */
  readonly sessionId: string;
  readonly cwd: string;
  readonly aliases: ReadonlyArray<string>;
  readonly command: string;
  readonly timeout: Duration.Duration;
  /** Re-checks the caller's authority under the admission lock, just before the command starts. */
  readonly authorize: Effect.Effect<void, E>;
  /** False once the caller's run has ended. */
  readonly stillLive: Effect.Effect<boolean>;
  /**
   * Values the user entered for this command alone, such as `request_secret`
   * answers. Consumed after admission, right before the command starts.
   */
  readonly oneOff?: {
    readonly names: ReadonlyArray<string>;
    readonly consume: Effect.Effect<ReadonlyArray<string>, E>;
  };
}

export type SaveSecretSource<E> =
  | { readonly _tag: "Input" }
  | { readonly _tag: "Ref"; readonly consume: Effect.Effect<string, E> }
  | {
      readonly _tag: "Command";
      readonly command: string;
      readonly aliases: ReadonlyArray<string>;
      readonly timeout: Duration.Duration;
    };

export interface SaveSecretInput<E> {
  readonly projectId: ProjectId;
  readonly sessionId: string;
  readonly cwd: string;
  readonly alias: string;
  /** The Bitwarden item's name. */
  readonly name: string;
  readonly kind: "login" | "note";
  readonly username: string | null;
  readonly destination?: ForkSecretsSaveDestination;
  /** A `request_secret` answer, a direct value, or the stdout of a command run like `secure_bash`. */
  readonly source:
    | { readonly _tag: "Value"; readonly value: string }
    | { readonly _tag: "Ref"; readonly consume: Effect.Effect<string, E> }
    | {
        readonly _tag: "Command";
        readonly command: string;
        readonly aliases: ReadonlyArray<string>;
        readonly timeout: Duration.Duration;
      };
  readonly authorize: Effect.Effect<void, E>;
  readonly stillLive: Effect.Effect<boolean>;
}

export interface SaveSecretResult {
  readonly saved: boolean;
  readonly alias: string | null;
  readonly account: string | null;
  readonly accountEmail?: string | null;
  readonly accountServerUrl?: string | null;
  readonly collection: string | null;
  /** From a command source: how it ended and its redacted stderr. */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stderr: string;
}

export type PendingSaveOutcome =
  | { readonly _tag: "Saved"; readonly result: SaveSecretResult }
  | { readonly _tag: "Declined" }
  | { readonly _tag: "Cancelled" };

export interface PrepareSaveApprovalInput<E> {
  readonly turnItemId: TurnItemId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly sessionId: string;
  readonly cwd: string;
  readonly alias: string;
  readonly name: string;
  readonly kind: "login" | "note";
  readonly username: string | null;
  readonly reason: string | null;
  readonly source: SaveSecretSource<E>;
  readonly authorize: Effect.Effect<void, E>;
  readonly stillLive: Effect.Effect<boolean>;
}

export interface PreparedSaveApproval {
  readonly pending: ForkSecretPendingSave;
  /** Reason text written to the wire `secret_request` item so upstream clients show where it saves. */
  readonly fallbackReason: string;
  readonly awaitOutcome: Effect.Effect<PendingSaveOutcome>;
}

export class SecretsService extends Context.Service<
  SecretsService,
  {
    readonly getState: Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly configure: (
      input: ForkSecretsConfigureInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly addAccount: (
      input: ForkSecretsAddAccountInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly updateAccount: (
      input: ForkSecretsUpdateAccountInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly removeAccount: (
      input: ForkSecretsAccountIdInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly unlock: (
      input: ForkSecretsUnlockInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly lock: (
      input: ForkSecretsAccountIdInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly logout: (
      input: ForkSecretsAccountIdInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly sync: (
      input: ForkSecretsAccountIdInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly syncMatchingAccount: (
      input: ForkSecretsSyncMatchingAccountInput,
    ) => Effect.Effect<ForkSecretsSyncMatchingAccountResult, ForkSecretsError>;
    readonly setCollections: (
      input: ForkSecretsSetCollectionsInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly updateCollection: (
      input: ForkSecretsUpdateCollectionInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly updateItem: (
      input: ForkSecretsUpdateItemInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly setProjectSaveDestination: (
      input: ForkSecretsSetProjectSaveDestinationInput,
    ) => Effect.Effect<ForkSecretsState, ForkSecretsError>;
    readonly listForProject: (projectId: ProjectId) => Effect.Effect<ProjectSecrets>;
    readonly runSecureCommand: <E>(
      input: SecureCommandInput<E>,
    ) => Effect.Effect<SecureCommandResult, SecureCommandError | E>;
    readonly installCli: Effect.Effect<ForkSecretsState, ForkSecretsError>;
    /** Installs T3's pinned nono (or Windows Docker runner), which the sandbox setting needs. */
    readonly installSandbox: Effect.Effect<ForkSecretsState, ForkSecretsError>;
    /** Creates a Bitwarden item directly (used by tests & mobile fallback after approval). */
    readonly saveSecret: <E>(
      input: SaveSecretInput<E>,
    ) => Effect.Effect<SaveSecretResult, SecureCommandError | E>;
    /** Registers a pending save approval card for any net-new `save_secret` call. */
    readonly prepareSaveApproval: <E>(
      input: PrepareSaveApprovalInput<E>,
    ) => Effect.Effect<PreparedSaveApproval, SecureCommandError>;
    /** Live metadata & selectable unlocked destinations for a pending save card. */
    readonly getPendingSave: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: TurnItemId;
    }) => Effect.Effect<ForkSecretPendingSave | null>;
    /** Answers a pending save card with an explicit account & collection (web, desktop, or upstream fallback). */
    readonly answerPendingSave: (
      input: ForkSecretsAnswerSaveInput,
    ) => Effect.Effect<ForkSecretsAnswerSaveResult, ForkSecretsError>;
    /**
     * Closes and removes a pending save card when declined, cancelled, or timed out.
     * Returns `true` if this call cancelled it, or `false` if already settled or actively saving
     * when `onlyIfPending` is set.
     */
    readonly cancelPendingSave: (
      turnItemId: TurnItemId,
      outcome: "declined" | "cancelled",
      options?: { readonly onlyIfPending?: boolean },
    ) => Effect.Effect<boolean>;
  }
>()("t3/fork/secrets/SecretsService") {}

interface Session {
  readonly executable: BitwardenCli.BitwardenExecutable;
  readonly key: BitwardenCli.BitwardenSession;
}

interface AccountCheck extends BitwardenCli.BitwardenAccountStatus {
  readonly checkedAt: number;
}

interface AccountRuntime {
  readonly session: Session | null;
  /** Changes whenever the session does, so values resolved under an older session are refused. */
  readonly epoch: number;
  readonly vaultGeneration: number;
  readonly account: AccountCheck | null;
  readonly availableCollections: ReadonlyArray<ForkSecretsCollection>;
}

const EMPTY_RUNTIME: AccountRuntime = {
  session: null,
  epoch: 0,
  vaultGeneration: 0,
  account: null,
  availableCollections: [],
};

interface ServiceState {
  readonly file: SecretsFile;
  readonly runtimes: ReadonlyMap<string, AccountRuntime>;
}

interface ResolvedSecretItem {
  readonly accountId: string;
  readonly item: ForkSecretItem;
  readonly vaultGeneration: number;
  readonly vaultStamp?: string | null;
  readonly liveCollectionIds?: ReadonlyArray<string>;
}

interface ResolvedSecrets {
  readonly selected: ReadonlyArray<ResolvedSecretItem>;
  readonly values: ReadonlyArray<{ readonly entry: ResolvedSecretItem; readonly value: string }>;
  /** Session epoch per account touched by this command; empty when no Bitwarden value is used. */
  readonly epochs: ReadonlyMap<string, number>;
}

/** A finished command's raw output, with the values it held and their redactor. */
interface CommandRun {
  readonly output: SecureExec.SecureExecOutput;
  readonly secrets: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly redactor: Redactor;
}

interface Execution extends DockerRunner.ContainerHolder {
  readonly stop: Deferred.Deferred<StopReason>;
}

interface PendingSaveEntry {
  readonly turnItemId: TurnItemId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly sessionId: string;
  readonly cwd: string;
  readonly alias: string;
  readonly name: string;
  readonly kind: "login" | "note";
  readonly username: string | null;
  readonly reason: string | null;
  readonly source: SaveSecretSource<SecureCommandError>;
  readonly authorize: Effect.Effect<void, SecureCommandError>;
  readonly stillLive: Effect.Effect<boolean>;
  readonly defaultDestination: ForkSecretsSaveDestination | null;
  readonly deferred: Deferred.Deferred<PendingSaveOutcome>;
  readonly lock: Semaphore.Semaphore;
  state: "pending" | "executing" | "settled";
  cancelRequested: boolean;
  /** Cached value if `command` or `ref` succeeded before a transient Bitwarden save failure. */
  cachedGenerated: {
    readonly value: string;
    readonly exitCode: number | null;
    readonly stderr: string;
  } | null;
}

const failure = (reason: ForkSecretsFailureReason) => new ForkSecretsError({ reason });
const commandFailure = (reason: SecureCommandFailureReason, alias?: string, detail?: string) =>
  new SecureCommandError({
    reason,
    ...(alias === undefined ? {} : { alias }),
    ...(detail === undefined ? {} : { detail }),
  });

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Signs T3's own `bw` in for one account directory, then locks it so the session key it prints
 * stops working. Windows gets PowerShell, its default terminal shell.
 */
const loginCommand = (executable: string, dataDirectory: string, platform: NodeJS.Platform) => {
  if (platform === "win32") {
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    return `& { $env:BITWARDENCLI_APPDATA_DIR = ${quote(dataDirectory)}; & ${quote(executable)} login; if ($LASTEXITCODE -eq 0) { & ${quote(executable)} lock }; Remove-Item Env:BITWARDENCLI_APPDATA_DIR }`;
  }
  const prefix = `BITWARDENCLI_APPDATA_DIR=${shellQuote(dataDirectory)}`;
  return `${prefix} ${shellQuote(executable)} login && ${prefix} ${shellQuote(executable)} lock`;
};

const normalizeLabel = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? null : trimmed.slice(0, MAX_ACCOUNT_LABEL_LENGTH);
};

const normalizeGrant = (grant: ForkSecretGrant): ForkSecretGrant =>
  grant === "all" ? "all" : [...new Set(grant)].toSorted();

const sameGrant = (left: ForkSecretGrant, right: ForkSecretGrant) =>
  left === "all" || right === "all"
    ? left === right
    : left.length === right.length && left.every((projectId, index) => right[index] === projectId);

const normalizeServerUrl = (value: string | null | undefined) => {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return Effect.succeed(null);
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" && url.username === "" && url.password === ""
      ? Effect.succeed(`${url.origin}${url.pathname.replace(/\/+$/, "")}`)
      : Effect.fail(failure("invalid_server_url"));
  } catch {
    return Effect.fail(failure("invalid_server_url"));
  }
};

const canonicalEmail = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim().toLowerCase() ?? "";
  return trimmed.length === 0 ? null : trimmed;
};

const canonicalServerUrl = (value: string | null | undefined): string => {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return DEFAULT_SERVER_URL;
  const parsed = URL.parse(trimmed);
  if (parsed === null) return trimmed.replace(/\/+$/, "").toLowerCase();
  return `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
};

const WITHHOLD_ALL: Redactor = {
  redact: () => ({
    text: "[output withheld: the container holds too many secret values to filter it safely]",
    redacted: true,
  }),
};

const UNCHECKED_STDERR =
  "[stderr withheld: the command's stdout couldn't be read, so stderr can't be checked for the new value]";

const decodeUtf8 = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

const truncateForDisplay = (text: string) =>
  text.length <= DISPLAY_HEAD_CHARS + DISPLAY_TAIL_CHARS
    ? text
    : `${text.slice(0, DISPLAY_HEAD_CHARS)}\n[… ${text.length - DISPLAY_HEAD_CHARS - DISPLAY_TAIL_CHARS} characters omitted …]\n${text.slice(-DISPLAY_TAIL_CHARS)}`;

const presentStream = (stream: BoundedOutput, redactor: Redactor) => {
  if (stream.overflow) {
    return {
      text: `[output withheld: more than ${SecureExec.SECURE_EXEC_MAX_STREAM_BYTES / (1024 * 1024)} MiB. Rerun with less output, for example piped through \`tail -n 200\`.]`,
      redacted: false,
    };
  }
  const result = redactor.redact(stream.bytes);
  return { text: truncateForDisplay(result.text), redacted: result.redacted };
};

const runtimeOf = (state: ServiceState, accountId: string): AccountRuntime =>
  state.runtimes.get(accountId) ?? EMPTY_RUNTIME;

const withRuntime = (
  state: ServiceState,
  accountId: string,
  runtime: AccountRuntime,
): ReadonlyMap<string, AccountRuntime> => {
  const next = new Map(state.runtimes);
  next.set(accountId, runtime);
  return next;
};

const accountDisplayName = (record: SecretsAccountRecord, runtime?: AccountRuntime): string =>
  forkSecretAccountDisplayName({
    label: record.label,
    email: runtime?.account?.email ?? record.account?.email ?? null,
  });

const partitionContainers = (
  containers: ReadonlyArray<ForkSecretsCollection>,
): {
  readonly collectionIds: ReadonlyArray<string>;
  readonly folderIds: ReadonlyArray<string>;
} => {
  const collectionIds: Array<string> = [];
  const folderIds: Array<string> = [];
  for (const container of containers) {
    if (container.kind === "folder") folderIds.push(container.id);
    else collectionIds.push(container.id);
  }
  return { collectionIds, folderIds };
};

const findDestinationCollection = (
  file: SecretsFile,
  destination: ForkSecretsSaveDestination | null | undefined,
): {
  readonly account: SecretsAccountRecord;
  readonly collection: ForkSecretsCollection;
} | null => {
  if (destination === null || destination === undefined) return null;
  const account = file.accounts.find((candidate) => candidate.id === destination.accountId);
  if (account === undefined) return null;
  const collection = account.collections.find(
    (candidate) => candidate.id === destination.collectionId,
  );
  if (collection === undefined) return null;
  return { account, collection };
};

/** Drops stale save destinations pointing at removed accounts or unsynced collections. */
const pruneSaveDestinations = (file: SecretsFile): SecretsFile => {
  const valid = (dest: ForkSecretsSaveDestination | null) =>
    dest === null ? null : findDestinationCollection(file, dest) === null ? null : dest;
  const defaultSaveDestination = valid(file.defaultSaveDestination);
  const projectSaveDestinations: Record<ProjectId, ForkSecretsSaveDestination | null> = {};
  for (const [projectId, dest] of Object.entries(file.projectSaveDestinations)) {
    if (dest === null) {
      projectSaveDestinations[projectId as ProjectId] = null;
    } else if (dest !== undefined && findDestinationCollection(file, dest) !== null) {
      projectSaveDestinations[projectId as ProjectId] = dest;
    }
  }
  return { ...file, defaultSaveDestination, projectSaveDestinations };
};

const sameDestination = (
  left: ForkSecretsSaveDestination | null,
  right: ForkSecretsSaveDestination | null,
) =>
  left === null || right === null
    ? left === right
    : left.accountId === right.accountId && left.collectionId === right.collectionId;

const buildSaveOptions = (
  snapshot: ServiceState,
  projectId: ProjectId,
): {
  readonly destinations: ReadonlyArray<ForkSecretSaveDestinationOption>;
  readonly defaultDestination: ForkSecretsSaveDestination | null;
  readonly lockedAccounts: ReadonlyArray<string>;
  readonly explicitlyDisabled: boolean;
} => {
  const explicitlyDisabled =
    Object.hasOwn(snapshot.file.projectSaveDestinations, projectId) &&
    snapshot.file.projectSaveDestinations[projectId] === null;
  const explicitOverride = Object.hasOwn(snapshot.file.projectSaveDestinations, projectId)
    ? (snapshot.file.projectSaveDestinations[projectId] ?? null)
    : null;
  const destinations: Array<ForkSecretSaveDestinationOption> = [];
  const lockedAccounts: Array<string> = [];
  for (const record of snapshot.file.accounts) {
    const runtime = runtimeOf(snapshot, record.id);
    if (runtime.session === null) {
      const signedIn =
        runtime.account !== null
          ? runtime.account.state !== "unauthenticated"
          : record.account !== null;
      if (signedIn) lockedAccounts.push(accountDisplayName(record, runtime));
      continue;
    }
    const label = accountDisplayName(record, runtime);
    const email = runtime.account?.email ?? record.account?.email ?? null;
    for (const collection of record.collections) {
      destinations.push({
        accountId: record.id,
        accountLabel: label,
        accountEmail: email,
        collectionId: collection.id,
        ...(collection.kind === undefined ? {} : { collectionKind: collection.kind }),
        organizationName: collection.organizationName,
        collectionName: collection.name,
        associatedWithProject: forkSecretCollectionGrantIncludes(collection, projectId),
      });
    }
  }
  destinations.sort(
    (left, right) =>
      Number(right.associatedWithProject) - Number(left.associatedWithProject) ||
      left.accountLabel.localeCompare(right.accountLabel) ||
      (left.organizationName ?? "").localeCompare(right.organizationName ?? "") ||
      left.collectionName.localeCompare(right.collectionName),
  );
  const available = (dest: ForkSecretsSaveDestination | null): ForkSecretsSaveDestination | null =>
    dest !== null &&
    destinations.some(
      (option) => option.accountId === dest.accountId && option.collectionId === dest.collectionId,
    )
      ? dest
      : null;

  let defaultDestination: ForkSecretsSaveDestination | null = null;
  if (!explicitlyDisabled) {
    defaultDestination = available(explicitOverride);
    if (defaultDestination === null) {
      // Prefer collections explicitly listing this project over "all".
      const explicitProjectMatches = destinations.filter((option) => {
        const account = snapshot.file.accounts.find((a) => a.id === option.accountId);
        const col = account?.collections.find((c) => c.id === option.collectionId);
        const grant = col === undefined ? [] : forkSecretCollectionGrant(col);
        return grant !== "all" && grant.includes(projectId);
      });
      const associated =
        explicitProjectMatches.length > 0
          ? explicitProjectMatches
          : destinations.filter((option) => option.associatedWithProject);
      const hostDefault = available(snapshot.file.defaultSaveDestination);
      if (associated.length > 0) {
        const hostInAssociated =
          hostDefault !== null &&
          associated.some((option) =>
            sameDestination(hostDefault, {
              accountId: option.accountId,
              collectionId: option.collectionId,
            }),
          );
        defaultDestination = hostInAssociated
          ? hostDefault
          : { accountId: associated[0]!.accountId, collectionId: associated[0]!.collectionId };
      } else {
        defaultDestination = hostDefault;
      }
    }
  }
  return { destinations, defaultDestination, lockedAccounts, explicitlyDisabled };
};

const formatFallbackSaveReason = (input: {
  readonly name: string;
  readonly alias: string;
  readonly reason: string | null;
  readonly mode: "input" | "command" | "ref";
  readonly destination: ForkSecretSaveDestinationOption | null;
}): string => {
  const target =
    input.destination === null
      ? "Bitwarden"
      : `Bitwarden (${input.destination.accountLabel} · ${forkSecretCollectionLabel({
          name: input.destination.collectionName,
          organizationName: input.destination.organizationName,
          kind: input.destination.collectionKind,
        })})`;
  const prefix =
    input.mode === "command"
      ? `Approve generating and saving to ${target} as ${input.alias}.`
      : `Saves to ${target} as ${input.alias}.`;
  return input.reason ? `${prefix} ${input.reason}` : prefix;
};

const make = Effect.gen(function* () {
  const cli = yield* BitwardenCli.BitwardenCli;
  const nono = yield* Nono.Nono;
  const secureExec = yield* SecureExec.SecureExec;
  const docker = yield* DockerRunner.DockerRunner;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const platform = yield* HostProcess.Platform;
  const services = yield* Effect.context<
    Path.Path | SecureRandom.SecureRandom | FileSystem.FileSystem
  >();
  const filePath = path.join(config.stateDir, "fork", "secrets.json");
  // nono can't run on Windows, so Forge's Docker runner sandboxes every command there.
  const containerized = platform === "win32";

  const catalogExisted = yield* fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  let initialFile = yield* loadSecretsFile(filePath);
  // Only adopt a legacy `bitwarden-cli` folder when no catalog file exists yet, so removing the
  // default account in a v2 catalog never resurrects it on restart.
  if (!catalogExisted && initialFile.accounts.length === 0) {
    const legacyDirEntries = yield* fileSystem
      .readDirectory(cli.dataDirectory)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    if (legacyDirEntries.length > 0) {
      initialFile = {
        ...initialFile,
        accounts: [emptyAccountRecord({ id: DEFAULT_ACCOUNT_ID })],
      };
    }
  }

  const state = yield* SynchronizedRef.make<ServiceState>({
    file: initialFile,
    runtimes: new Map(),
  });
  const executions = new Map<string, Execution>();
  const pendingSaves = new Map<TurnItemId, PendingSaveEntry>();
  const recentSyncEvents = new Set<string>();
  const claimSyncEvent = (eventId: string): boolean => {
    if (recentSyncEvents.has(eventId)) return false;
    recentSyncEvents.add(eventId);
    while (recentSyncEvents.size > RECENT_SYNC_EVENT_LIMIT) {
      const oldest = recentSyncEvents.values().next().value;
      if (oldest === undefined) break;
      recentSyncEvents.delete(oldest);
    }
    return true;
  };
  const cancelPendingSave: SecretsService["Service"]["cancelPendingSave"] = Effect.fn(
    "SecretsService.cancelPendingSave",
  )(function* (turnItemId, outcome, options) {
    const entry = pendingSaves.get(turnItemId);
    if (entry === undefined || entry.state === "settled") return false;
    entry.cancelRequested = true;
    if (options?.onlyIfPending && entry.state === "executing") {
      return false;
    }
    return yield* entry.lock.withPermits(1)(
      Effect.gen(function* () {
        if (pendingSaves.get(turnItemId) !== entry || entry.state === "settled") return false;
        entry.state = "settled";
        pendingSaves.delete(turnItemId);
        entry.cachedGenerated = null;
        yield* Deferred.succeed(
          entry.deferred,
          outcome === "declined" ? { _tag: "Declined" } : { _tag: "Cancelled" },
        );
        return true;
      }),
    );
  });
  const commandPermits = yield* Semaphore.make(MAX_CONCURRENT_COMMANDS);
  // Per-account vault operation lock: syncing/unlocking one account doesn't block another.
  const accountPermits = new Map<string, Semaphore.Semaphore>();
  const exclusiveAccount = (accountId: string) => {
    let permit = accountPermits.get(accountId);
    if (permit === undefined) {
      permit = Semaphore.makeUnsafe(1);
      accountPermits.set(accountId, permit);
    }
    return permit.withPermits(1);
  };
  const hostPermit = yield* Semaphore.make(1);
  const exclusiveHost = hostPermit.withPermits(1);

  const save = (file: SecretsFile) =>
    saveSecretsFile(filePath, file).pipe(Effect.provide(services));

  const persistSession = (accountId: string, key: BitwardenCli.BitwardenSession | null) => {
    const name = persistedSessionName(accountId);
    return (
      key === null
        ? secretStore.remove(name)
        : secretStore.set(name, new TextEncoder().encode(Redacted.value(key)))
    ).pipe(Effect.mapError(() => failure("persist_failed")));
  };

  /** Stops matching running commands and retires containers that received a matching secret. */
  const stopExecutions = (
    reason: StopReason,
    matches: (holder: DockerRunner.ContainerHolder) => boolean,
    retireMatches?: (holder: DockerRunner.ContainerHolder) => boolean,
  ) =>
    Effect.forEach(
      [...executions.values()].filter(matches),
      (execution) => Deferred.succeed(execution.stop, reason),
      { discard: true },
    ).pipe(Effect.andThen(docker.retire(retireMatches ?? matches)));

  const resolveCli = Effect.gen(function* () {
    const current = yield* SynchronizedRef.get(state);
    return yield* cli.resolve(current.file.cliPath);
  });

  const requireCli = Effect.gen(function* () {
    const resolution = yield* resolveCli;
    switch (resolution._tag) {
      case "Found":
        return resolution.executable;
      case "Missing":
        return yield* failure("cli_missing");
      case "Unusable":
        return yield* failure("cli_unusable");
    }
  });

  const requireAccountRecord = (current: ServiceState, accountId: string) => {
    const record = current.file.accounts.find((candidate) => candidate.id === accountId);
    return record === undefined
      ? Effect.fail(failure("account_not_found"))
      : Effect.succeed(record);
  };

  const requireSession = Effect.fn("SecretsService.requireSession")(function* (accountId: string) {
    const current = yield* SynchronizedRef.get(state);
    yield* requireAccountRecord(current, accountId);
    const runtime = runtimeOf(current, accountId);
    if (runtime.session === null) {
      return yield* failure(
        runtime.account?.state === "unauthenticated" ? "unauthenticated" : "locked",
      );
    }
    return runtime.session;
  });

  const loadCollections = Effect.fn("SecretsService.loadCollections")(function* (
    session: Session,
    dataDirectory: string,
  ) {
    const [organizations, collections, folders] = yield* Effect.all([
      cli.listOrganizations(session.executable, session.key, dataDirectory),
      cli.listCollections(session.executable, session.key, dataDirectory),
      cli.listFolders(session.executable, session.key, dataDirectory),
    ]);
    const names = new Map(
      organizations.map((organization) => [organization.id, organization.name]),
    );
    const personalFolders: ReadonlyArray<ForkSecretsCollection> = folders.map((folder) => ({
      id: folder.id,
      kind: "folder",
      organizationId: "",
      organizationName: null,
      name: folder.name,
    }));
    const orgCollections: ReadonlyArray<ForkSecretsCollection> = collections.map((collection) => ({
      id: collection.id,
      kind: "collection",
      organizationId: collection.organizationId,
      organizationName: names.get(collection.organizationId) ?? null,
      name: collection.name,
    }));
    return [...personalFolders, ...orgCollections];
  });

  const listSelectedItems = (
    session: Session,
    available: ReadonlyArray<ForkSecretsCollection>,
    selectedIds: ReadonlyArray<string>,
    dataDirectory: string,
  ) => {
    const byId = new Map(available.map((collection) => [collection.id, collection]));
    const targets = partitionContainers(
      selectedIds.flatMap((id) => {
        const found = byId.get(id);
        return found === undefined ? [] : [found];
      }),
    );
    return targets.collectionIds.length === 0 && targets.folderIds.length === 0
      ? Effect.succeed([] as ReadonlyArray<BitwardenCli.BitwardenItem>)
      : cli.listItems(session.executable, session.key, targets, dataDirectory);
  };

  /**
   * Applies a refreshed view of one account's vault: collection names (preserving collection
   * grants), synced items merged by id, and stops any command using items that disappeared.
   */
  const applyAccountVault = Effect.fn("SecretsService.applyAccountVault")(function* (
    current: ServiceState,
    accountId: string,
    vault: {
      readonly account?: { readonly email: string | null; readonly serverUrl: string | null };
      readonly resetCatalog?: boolean;
      readonly available: ReadonlyArray<ForkSecretsCollection>;
      readonly selectedIds: ReadonlyArray<string>;
      readonly items: ReadonlyArray<BitwardenCli.BitwardenItem>;
      readonly syncedAt: string | null;
    },
  ) {
    const existing = yield* requireAccountRecord(current, accountId);
    const baseRecord: SecretsAccountRecord =
      vault.resetCatalog === true
        ? {
            ...existing,
            account: vault.account ?? existing.account,
            collections: [],
            items: [],
            lastSyncedAt: null,
          }
        : {
            ...existing,
            account: vault.account ?? existing.account,
          };
    const collections = mergeSyncedCollections(
      baseRecord.collections,
      vault.available,
      vault.selectedIds,
    );
    const selected = new Set(collections.map((collection) => collection.id));
    const items = mergeSyncedItems(
      baseRecord.items,
      vault.items.filter((item) => item.collectionIds.some((id) => selected.has(id))),
    );
    const remainingKeys = new Set(items.map((item) => itemKey(accountId, item.itemId)));
    const updatedAccount: SecretsAccountRecord = {
      ...baseRecord,
      collections,
      items,
      lastSyncedAt: vault.syncedAt ?? baseRecord.lastSyncedAt,
    };
    const file = pruneSaveDestinations({
      ...current.file,
      accounts: current.file.accounts.map((record) =>
        record.id === accountId ? updatedAccount : record,
      ),
    });
    yield* save(file);
    const keyPrefix = `${accountId}:`;
    yield* stopExecutions("revoked", (holder) =>
      [...holder.itemIds].some((key) => {
        if (!key.startsWith(keyPrefix)) return false;
        if (!remainingKeys.has(key)) return true;
        const rawItemId = key.slice(keyPrefix.length);
        const item = items.find((candidate) => candidate.itemId === rawItemId);
        return (
          item === undefined ||
          !forkSecretEffectiveGrantIncludes(item, collections, holder.projectId)
        );
      }),
    );
    const prevRuntime = runtimeOf(current, accountId);
    return {
      file,
      runtimes: withRuntime(current, accountId, {
        ...prevRuntime,
        vaultGeneration: prevRuntime.vaultGeneration + 1,
        availableCollections: vault.available,
      }),
    };
  });

  const accountStatus = Effect.fn("SecretsService.accountStatus")(function* (
    executable: BitwardenCli.BitwardenExecutable,
    accountId: string,
    force: boolean,
  ) {
    const current = yield* SynchronizedRef.get(state);
    const runtime = runtimeOf(current, accountId);
    const now = yield* Clock.currentTimeMillis;
    if (
      !force &&
      runtime.account !== null &&
      now - runtime.account.checkedAt < ACCOUNT_STATUS_TTL_MS
    ) {
      return runtime.account.state;
    }
    const dataDirectory = cli.dataDirectoryForAccount(accountId);
    const status = yield* cli.status(executable, null, dataDirectory);
    yield* SynchronizedRef.update(state, (latest) => ({
      ...latest,
      runtimes: withRuntime(latest, accountId, {
        ...runtimeOf(latest, accountId),
        account: { ...status, checkedAt: now },
      }),
    }));
    return status.state;
  });

  const getState: SecretsService["Service"]["getState"] = Effect.gen(function* () {
    const resolution = yield* resolveCli;
    const executable = resolution._tag === "Found" ? resolution.executable : null;
    const cliStatus: ForkSecretsCliStatus =
      resolution._tag === "Missing"
        ? "cli_missing"
        : resolution._tag === "Unusable"
          ? "cli_unusable"
          : "ready";

    const current = yield* SynchronizedRef.get(state);
    const accountStatuses = new Map<string, ForkSecretsAccountStatus>();
    if (executable !== null) {
      for (const record of current.file.accounts) {
        const runtime = runtimeOf(current, record.id);
        if (runtime.session !== null) {
          accountStatuses.set(record.id, "ready");
        } else {
          const bwState = yield* accountStatus(executable, record.id, false).pipe(
            Effect.catch(() =>
              Effect.logWarning("Could not inspect Bitwarden account status").pipe(
                Effect.as(
                  record.account === null ? ("unauthenticated" as const) : ("locked" as const),
                ),
              ),
            ),
          );
          accountStatuses.set(
            record.id,
            bwState === "unauthenticated" ? "unauthenticated" : "locked",
          );
        }
      }
    }

    const sandbox = containerized ? null : yield* nono.find;
    const runner = containerized ? yield* docker.status(false) : null;
    const latest = yield* SynchronizedRef.get(state);
    const accounts: ReadonlyArray<ForkSecretsAccountState> = latest.file.accounts.map((record) => {
      const runtime = runtimeOf(latest, record.id);
      const status: ForkSecretsAccountStatus =
        runtime.session !== null
          ? "ready"
          : (accountStatuses.get(record.id) ??
            (record.account === null ? "unauthenticated" : "locked"));
      const dataDirectory = cli.dataDirectoryForAccount(record.id);
      const email =
        status === "ready" || status === "locked"
          ? (runtime.account?.email ?? record.account?.email ?? null)
          : null;
      const serverUrl =
        status === "ready" || status === "locked"
          ? (runtime.account?.serverUrl ?? record.account?.serverUrl ?? record.serverUrl)
          : record.serverUrl;
      return {
        id: record.id,
        label: record.label,
        status,
        email,
        serverUrl,
        loginCommand:
          executable === null ? null : loginCommand(executable.path, dataDirectory, platform),
        availableCollections: runtime.session === null ? [] : runtime.availableCollections,
        selectedCollections: record.collections,
        items: record.items,
        lastSyncedAt: record.lastSyncedAt,
        keepUnlocked: record.keepUnlocked,
      };
    });

    return {
      cliStatus,
      cli: {
        path: executable?.path ?? (resolution._tag === "Unusable" ? resolution.path : null),
        version: executable?.version ?? null,
        configuredPath: latest.file.cliPath,
        managed: executable?.managed ?? false,
        installVersion: cli.installVersion,
      },
      accounts,
      defaultSaveDestination: latest.file.defaultSaveDestination,
      projectSaveDestinations: latest.file.projectSaveDestinations,
      secureCommandsSupported: true,
      sandbox: {
        enabled: containerized || latest.file.sandbox,
        path: sandbox?.path ?? null,
        version: sandbox?.version ?? null,
        managed: sandbox?.managed ?? false,
        installVersion: containerized ? null : nono.installVersion,
        ...(runner === null
          ? {}
          : {
              docker: {
                status: runner.state,
                serverVersion: "serverVersion" in runner ? runner.serverVersion : null,
              },
            }),
      },
    } satisfies ForkSecretsState;
  }).pipe(Effect.withSpan("SecretsService.getState"));

  const adoptAccountSession = Effect.fn("SecretsService.adoptAccountSession")(function* (
    accountId: string,
    session: Session,
    startEpoch: number,
    options?: { readonly requireKeepUnlocked?: boolean },
  ) {
    const dataDirectory = cli.dataDirectoryForAccount(accountId);
    const { executable, key } = session;
    const status = yield* cli.status(executable, key, dataDirectory);
    if (status.state !== "unlocked") return yield* failure("unlock_failed");
    // Offline unlock still works from the CLI's local cache.
    const synced = yield* cli.sync(executable, key, dataDirectory).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const available = yield* loadCollections(session, dataDirectory);
    const before = yield* SynchronizedRef.get(state);
    const record = yield* requireAccountRecord(before, accountId);
    const account = { email: status.email, serverUrl: status.serverUrl };
    const sameIdentity =
      record.account === null ||
      (record.account.email === account.email && record.account.serverUrl === account.serverUrl);
    const selectedIds = sameIdentity ? record.collections.map((collection) => collection.id) : [];
    const items = yield* listSelectedItems(session, available, selectedIds, dataDirectory);
    const now = DateTime.formatIso(yield* DateTime.now);
    const keepUnlocked = yield* SynchronizedRef.modifyEffect(state, (current) =>
      Effect.gen(function* () {
        const currentRecord = yield* requireAccountRecord(current, accountId);
        const runtime = runtimeOf(current, accountId);
        if (runtime.epoch !== startEpoch) return yield* failure("locked");
        if (options?.requireKeepUnlocked && !currentRecord.keepUnlocked) {
          return yield* failure("locked");
        }
        const next = yield* applyAccountVault(current, accountId, {
          account,
          resetCatalog: !sameIdentity,
          available,
          selectedIds,
          items,
          syncedAt: synced ? now : null,
        });
        const checkedAt = yield* Clock.currentTimeMillis;
        return [
          currentRecord.keepUnlocked,
          {
            ...next,
            runtimes: withRuntime(next, accountId, {
              ...runtimeOf(next, accountId),
              session,
              epoch: runtime.epoch + 1,
              account: { ...status, checkedAt },
            }),
          },
        ] as const;
      }),
    );
    yield* persistSession(accountId, keepUnlocked ? key : null).pipe(
      Effect.catch(() => Effect.logWarning("Could not update the persisted Bitwarden session")),
    );
    // If lock/logout raced with persisting the session key, ensure the persisted copy is removed.
    if (keepUnlocked) {
      const after = yield* SynchronizedRef.get(state);
      const afterRecord = after.file.accounts.find((candidate) => candidate.id === accountId);
      if (
        afterRecord === undefined ||
        !afterRecord.keepUnlocked ||
        runtimeOf(after, accountId).session !== session
      ) {
        yield* persistSession(accountId, null).pipe(Effect.ignore);
      }
    }
  });

  const endAccountSession = Effect.fn("SecretsService.endAccountSession")(function* (
    accountId: string,
    accountState: "locked" | "unauthenticated",
  ) {
    const now = yield* Clock.currentTimeMillis;
    const previous = yield* SynchronizedRef.modifyEffect(state, (current) =>
      Effect.gen(function* () {
        yield* requireAccountRecord(current, accountId);
        const runtime = runtimeOf(current, accountId);
        const anyOtherUnlocked = current.file.accounts.some(
          (record) => record.id !== accountId && runtimeOf(current, record.id).session !== null,
        );
        yield* stopExecutions(
          "stopped_locked",
          (holder) => holder.accountIds?.has(accountId) ?? false,
          // Locking an account retires every container that used it, and when no other account
          // remains unlocked, also retires containers holding one-use values.
          (holder) =>
            (holder.accountIds?.has(accountId) ?? false) ||
            (!anyOtherUnlocked && !holder.usesVault),
        );
        return [
          runtime.session,
          {
            ...current,
            runtimes: withRuntime(current, accountId, {
              session: null,
              epoch: runtime.epoch + 1,
              vaultGeneration: runtime.vaultGeneration,
              account:
                accountState === "locked" && runtime.account !== null
                  ? { ...runtime.account, state: "locked", checkedAt: now }
                  : { state: accountState, email: null, serverUrl: null, checkedAt: now },
              availableCollections: [],
            }),
          },
        ] as const;
      }),
    );
    yield* persistSession(accountId, null).pipe(
      Effect.catch(() => Effect.logWarning("Could not remove the persisted Bitwarden session")),
    );
    return previous;
  });

  const endAllSessions = Effect.fn("SecretsService.endAllSessions")(function* (
    current: ServiceState,
  ) {
    const ended: Array<{ readonly accountId: string; readonly session: Session }> = [];
    const nextRuntimes = new Map(current.runtimes);
    for (const record of current.file.accounts) {
      const runtime = runtimeOf(current, record.id);
      if (runtime.session !== null) {
        ended.push({ accountId: record.id, session: runtime.session });
        nextRuntimes.set(record.id, {
          session: null,
          epoch: runtime.epoch + 1,
          vaultGeneration: runtime.vaultGeneration,
          account: null,
          availableCollections: [],
        });
      }
    }
    if (ended.length > 0) {
      yield* stopExecutions(
        "stopped_locked",
        (holder) => holder.usesVault,
        (holder) => holder.usesVault,
      );
    }
    return { ended, runtimes: nextRuntimes } as const;
  });

  const configure: SecretsService["Service"]["configure"] = Effect.fn("SecretsService.configure")(
    function* (input) {
      const current = yield* SynchronizedRef.get(state);
      const patch: {
        cliPath?: string | null;
        defaultSaveDestination?: ForkSecretsSaveDestination | null;
        sandbox?: boolean;
      } = {};
      if (input.cliPath !== undefined) {
        const trimmed = input.cliPath?.trim() ?? "";
        const cliPath = trimmed === "" ? null : trimmed;
        if (cliPath !== null) {
          const resolution = yield* cli.resolve(cliPath);
          if (resolution._tag === "Missing") return yield* failure("invalid_cli_path");
          if (resolution._tag === "Unusable") return yield* failure("cli_unusable");
        }
        if (cliPath !== current.file.cliPath) patch.cliPath = cliPath;
      }
      if (input.defaultSaveDestination !== undefined) {
        if (
          input.defaultSaveDestination !== null &&
          findDestinationCollection(current.file, input.defaultSaveDestination) === null
        ) {
          return yield* failure("collection_not_found");
        }
        patch.defaultSaveDestination = input.defaultSaveDestination;
      }
      if (input.sandbox !== undefined && !containerized) {
        if (input.sandbox && (yield* nono.find) === null) {
          return yield* failure("sandbox_unavailable");
        }
        patch.sandbox = input.sandbox;
      }
      const ended = yield* SynchronizedRef.modifyEffect(state, (latest) =>
        Effect.gen(function* () {
          const file: SecretsFile = { ...latest.file, ...patch };
          yield* save(file);
          if (patch.cliPath === undefined) {
            return [
              [] as ReadonlyArray<{ readonly accountId: string; readonly session: Session }>,
              { ...latest, file },
            ] as const;
          }
          const closed = yield* endAllSessions({ ...latest, file });
          return [closed.ended, { file, runtimes: closed.runtimes }] as const;
        }),
      );
      for (const { accountId, session } of ended) {
        yield* cli
          .lock(session.executable, session.key, cli.dataDirectoryForAccount(accountId))
          .pipe(Effect.ignore);
        yield* persistSession(accountId, null).pipe(
          Effect.catch(() => Effect.logWarning("Could not remove the persisted Bitwarden session")),
        );
      }
      return yield* getState;
    },
    exclusiveHost,
  );

  const addAccount: SecretsService["Service"]["addAccount"] = Effect.fn(
    "SecretsService.addAccount",
  )(function* (input) {
    const label = normalizeLabel(input.label);
    const serverUrl =
      input.serverUrl === undefined ? null : yield* normalizeServerUrl(input.serverUrl);
    const current = yield* SynchronizedRef.get(state);
    const hasDefault = current.file.accounts.some((record) => record.id === DEFAULT_ACCOUNT_ID);
    const accountId =
      current.file.accounts.length === 0 && !hasDefault
        ? DEFAULT_ACCOUNT_ID
        : yield* random.uuidV4();
    if (serverUrl !== null) {
      const executable = yield* requireCli;
      yield* cli.configServer(executable, serverUrl, cli.dataDirectoryForAccount(accountId));
    }
    yield* SynchronizedRef.updateEffect(state, (latest) =>
      Effect.gen(function* () {
        const record = emptyAccountRecord({ id: accountId, label, serverUrl });
        const file: SecretsFile = { ...latest.file, accounts: [...latest.file.accounts, record] };
        yield* save(file);
        return { ...latest, file };
      }),
    );
    return yield* getState;
  }, exclusiveHost);

  const updateAccount: SecretsService["Service"]["updateAccount"] = Effect.fn(
    "SecretsService.updateAccount",
  )(function* (input) {
    return yield* exclusiveAccount(input.accountId)(
      Effect.gen(function* () {
        const current = yield* SynchronizedRef.get(state);
        const existing = yield* requireAccountRecord(current, input.accountId);
        const patch: {
          label?: string | null;
          serverUrl?: string | null;
          keepUnlocked?: boolean;
        } = {};
        if (input.label !== undefined) patch.label = normalizeLabel(input.label);
        if (input.serverUrl !== undefined) {
          const serverUrl = yield* normalizeServerUrl(input.serverUrl);
          if (serverUrl !== existing.serverUrl) {
            const executable = yield* requireCli;
            if ((yield* accountStatus(executable, input.accountId, true)) !== "unauthenticated") {
              return yield* failure("already_authenticated");
            }
            yield* cli.configServer(
              executable,
              serverUrl ?? DEFAULT_SERVER_URL,
              cli.dataDirectoryForAccount(input.accountId),
            );
            patch.serverUrl = serverUrl;
          }
        }
        if (input.keepUnlocked !== undefined) patch.keepUnlocked = input.keepUnlocked;
        const sessionToPersist = yield* SynchronizedRef.modifyEffect(state, (latest) =>
          Effect.gen(function* () {
            const record = yield* requireAccountRecord(latest, input.accountId);
            const updated: SecretsAccountRecord = { ...record, ...patch };
            const file: SecretsFile = {
              ...latest.file,
              accounts: latest.file.accounts.map((candidate) =>
                candidate.id === input.accountId ? updated : candidate,
              ),
            };
            yield* save(file);
            const runtime = runtimeOf(latest, input.accountId);
            return [
              updated.keepUnlocked && runtime.session !== null ? runtime.session.key : null,
              { ...latest, file },
            ] as const;
          }),
        );
        if (patch.keepUnlocked !== undefined) {
          yield* persistSession(input.accountId, sessionToPersist);
        }
        return yield* getState;
      }),
    );
  });

  const removeAccount: SecretsService["Service"]["removeAccount"] = Effect.fn(
    "SecretsService.removeAccount",
  )(function* (input) {
    const previous = yield* endAccountSession(input.accountId, "unauthenticated");
    const resolution = yield* resolveCli;
    const dataDirectory = cli.dataDirectoryForAccount(input.accountId);
    if (resolution._tag === "Found") {
      if (previous !== null) {
        yield* cli.lock(previous.executable, previous.key, dataDirectory).pipe(Effect.ignore);
      }
      yield* cli.logout(resolution.executable, dataDirectory).pipe(Effect.ignore);
    }
    yield* cli.removeAccountDataDirectory(input.accountId);
    yield* SynchronizedRef.updateEffect(state, (current) =>
      Effect.gen(function* () {
        yield* requireAccountRecord(current, input.accountId);
        const file = pruneSaveDestinations({
          ...current.file,
          accounts: current.file.accounts.filter((record) => record.id !== input.accountId),
        });
        yield* save(file);
        const nextRuntimes = new Map(current.runtimes);
        nextRuntimes.delete(input.accountId);
        return { file, runtimes: nextRuntimes };
      }),
    );
    accountPermits.delete(input.accountId);
    return yield* getState;
  });

  const unlock: SecretsService["Service"]["unlock"] = Effect.fn("SecretsService.unlock")(
    function* (input) {
      const before = yield* SynchronizedRef.get(state);
      yield* requireAccountRecord(before, input.accountId);
      const startEpoch = runtimeOf(before, input.accountId).epoch;
      return yield* exclusiveAccount(input.accountId)(
        Effect.gen(function* () {
          const current = yield* SynchronizedRef.get(state);
          yield* requireAccountRecord(current, input.accountId);
          const runtime = runtimeOf(current, input.accountId);
          if (runtime.session !== null) return yield* getState;
          if (runtime.epoch !== startEpoch) return yield* failure("locked");
          const executable = yield* requireCli;
          if ((yield* accountStatus(executable, input.accountId, true)) === "unauthenticated") {
            return yield* failure("unauthenticated");
          }
          const dataDirectory = cli.dataDirectoryForAccount(input.accountId);
          const key = yield* cli.unlock(executable, Redacted.make(input.password), dataDirectory);
          yield* adoptAccountSession(input.accountId, { executable, key }, startEpoch).pipe(
            Effect.onError(() => cli.lock(executable, key, dataDirectory).pipe(Effect.ignore)),
          );
          return yield* getState;
        }),
      );
    },
  );

  const lock: SecretsService["Service"]["lock"] = Effect.fn("SecretsService.lock")(
    function* (input) {
      const previous = yield* endAccountSession(input.accountId, "locked");
      if (previous !== null) {
        yield* cli
          .lock(previous.executable, previous.key, cli.dataDirectoryForAccount(input.accountId))
          .pipe(Effect.ignore);
      }
      return yield* getState;
    },
  );

  const logout: SecretsService["Service"]["logout"] = Effect.fn("SecretsService.logout")(
    function* (input) {
      yield* endAccountSession(input.accountId, "unauthenticated");
      const executable = yield* requireCli;
      const dataDirectory = cli.dataDirectoryForAccount(input.accountId);
      yield* cli.logout(executable, dataDirectory).pipe(
        Effect.catchTags({
          ForkSecretsError: (error) =>
            cli
              .status(executable, null, dataDirectory)
              .pipe(
                Effect.flatMap((status) =>
                  status.state === "unauthenticated" ? Effect.void : Effect.fail(error),
                ),
              ),
        }),
      );
      return yield* getState;
    },
  );

  const sync: SecretsService["Service"]["sync"] = Effect.fn("SecretsService.sync")(
    function* (input) {
      return yield* exclusiveAccount(input.accountId)(
        Effect.gen(function* () {
          const session = yield* requireSession(input.accountId);
          const dataDirectory = cli.dataDirectoryForAccount(input.accountId);
          yield* cli.sync(session.executable, session.key, dataDirectory);
          const available = yield* loadCollections(session, dataDirectory);
          const before = yield* SynchronizedRef.get(state);
          const record = yield* requireAccountRecord(before, input.accountId);
          const selectedIds = record.collections.map((collection) => collection.id);
          const items = yield* listSelectedItems(session, available, selectedIds, dataDirectory);
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* SynchronizedRef.updateEffect(state, (current) =>
            runtimeOf(current, input.accountId).session === session
              ? applyAccountVault(current, input.accountId, {
                  available,
                  selectedIds,
                  items,
                  syncedAt: now,
                })
              : Effect.fail(failure("locked")),
          );
          return yield* getState;
        }),
      );
    },
  );

  const syncMatchingAccount: SecretsService["Service"]["syncMatchingAccount"] = Effect.fn(
    "SecretsService.syncMatchingAccount",
  )(function* (input) {
    const targetEmail = canonicalEmail(input.email);
    if (targetEmail === null) return { syncedAccountIds: [] };
    const eventId = input.eventId?.trim();
    if (eventId !== undefined && eventId.length > 0 && !claimSyncEvent(eventId)) {
      return { syncedAccountIds: [] };
    }
    const targetServer = canonicalServerUrl(input.serverUrl);
    const current = yield* SynchronizedRef.get(state);
    const matchingAccountIds = current.file.accounts
      .filter((record) => {
        const runtime = runtimeOf(current, record.id);
        if (runtime.session === null) return false;
        const accountEmail = canonicalEmail(runtime.account?.email ?? record.account?.email);
        if (accountEmail !== targetEmail) return false;
        const accountServer = canonicalServerUrl(
          runtime.account?.serverUrl ?? record.account?.serverUrl ?? record.serverUrl,
        );
        return accountServer === targetServer;
      })
      .map((record) => record.id);
    if (matchingAccountIds.length === 0) return { syncedAccountIds: [] };
    const syncedAccountIds: Array<string> = [];
    for (const accountId of matchingAccountIds) {
      const synced = yield* sync({ accountId }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          error.reason === "locked" || error.reason === "unauthenticated"
            ? Effect.succeed(false)
            : Effect.logWarning("Could not sync Bitwarden account after remote save", {
                accountId,
                reason: error.reason,
              }).pipe(Effect.as(false)),
        ),
      );
      if (synced) syncedAccountIds.push(accountId);
    }
    return { syncedAccountIds };
  });

  const setCollections: SecretsService["Service"]["setCollections"] = Effect.fn(
    "SecretsService.setCollections",
  )(function* (input) {
    return yield* exclusiveAccount(input.accountId)(
      Effect.gen(function* () {
        const session = yield* requireSession(input.accountId);
        const dataDirectory = cli.dataDirectoryForAccount(input.accountId);
        const before = yield* SynchronizedRef.get(state);
        const runtime = runtimeOf(before, input.accountId);
        const available =
          runtime.availableCollections.length > 0
            ? runtime.availableCollections
            : yield* loadCollections(session, dataDirectory);
        const availableIds = new Set(available.map((collection) => collection.id));
        const selectedIds = [...new Set(input.collectionIds)];
        if (selectedIds.some((id) => !availableIds.has(id))) {
          return yield* failure("collection_not_found");
        }
        const items = yield* listSelectedItems(session, available, selectedIds, dataDirectory);
        yield* SynchronizedRef.updateEffect(state, (current) =>
          runtimeOf(current, input.accountId).session === session
            ? applyAccountVault(current, input.accountId, {
                available,
                selectedIds,
                items,
                syncedAt: null,
              })
            : Effect.fail(failure("locked")),
        );
        return yield* getState;
      }),
    );
  });

  const updateCollection: SecretsService["Service"]["updateCollection"] = Effect.fn(
    "SecretsService.updateCollection",
  )(function* (input) {
    yield* SynchronizedRef.updateEffect(state, (current) =>
      Effect.gen(function* () {
        const record = yield* requireAccountRecord(current, input.accountId);
        const existing = record.collections.find(
          (candidate) => candidate.id === input.collectionId,
        );
        if (existing === undefined) return yield* failure("collection_not_found");
        const prevGrant = forkSecretCollectionGrant(existing);
        let nextGrant: ForkSecretGrant;
        if (input.projectToggle !== undefined) {
          const { projectId, granted, allProjectIds } = input.projectToggle;
          if (granted) {
            nextGrant = prevGrant === "all" ? "all" : normalizeGrant([...prevGrant, projectId]);
          } else if (prevGrant === "all") {
            nextGrant = normalizeGrant((allProjectIds ?? []).filter((id) => id !== projectId));
          } else {
            nextGrant = normalizeGrant(prevGrant.filter((id) => id !== projectId));
          }
        } else if (input.grant !== undefined) {
          nextGrant = normalizeGrant(input.grant);
        } else {
          nextGrant = prevGrant;
        }
        const collections = record.collections.map((candidate) =>
          candidate.id === input.collectionId ? { ...candidate, grant: nextGrant } : candidate,
        );
        const updatedRecord: SecretsAccountRecord = { ...record, collections };
        const file: SecretsFile = {
          ...current.file,
          accounts: current.file.accounts.map((candidate) =>
            candidate.id === input.accountId ? updatedRecord : candidate,
          ),
        };
        yield* save(file);
        if (!sameGrant(prevGrant, nextGrant)) {
          const keyPrefix = `${input.accountId}:`;
          yield* stopExecutions("revoked", (holder) =>
            [...holder.itemIds].some((key) => {
              if (!key.startsWith(keyPrefix)) return false;
              const rawId = key.slice(keyPrefix.length);
              const item = record.items.find((candidate) => candidate.itemId === rawId);
              return (
                item === undefined ||
                !forkSecretEffectiveGrantIncludes(item, collections, holder.projectId)
              );
            }),
          );
        }
        return { ...current, file };
      }),
    );
    return yield* getState;
  });

  const updateItem: SecretsService["Service"]["updateItem"] = Effect.fn(
    "SecretsService.updateItem",
  )(function* (input) {
    yield* SynchronizedRef.updateEffect(state, (current) =>
      Effect.gen(function* () {
        const record = yield* requireAccountRecord(current, input.accountId);
        const item = record.items.find((candidate) => candidate.itemId === input.itemId);
        if (item === undefined) return yield* failure("item_not_found");
        const alias = input.alias?.trim() ?? item.alias;
        if (!isValidForkSecretAlias(alias)) return yield* failure("invalid_alias");
        if (record.items.some((other) => other.itemId !== item.itemId && other.alias === alias)) {
          return yield* failure("alias_taken");
        }
        const grant = input.grant === undefined ? item.grant : normalizeGrant(input.grant);
        const updated: ForkSecretItem = { ...item, alias, grant };
        const items = record.items.map((candidate) =>
          candidate.itemId === item.itemId ? updated : candidate,
        );
        const file: SecretsFile = {
          ...current.file,
          accounts: current.file.accounts.map((candidate) =>
            candidate.id === input.accountId ? { ...candidate, items } : candidate,
          ),
        };
        yield* save(file);
        if (!sameGrant(item.grant, grant)) {
          const targetKey = itemKey(input.accountId, item.itemId);
          yield* stopExecutions(
            "revoked",
            (holder) =>
              holder.itemIds.has(targetKey) &&
              !forkSecretEffectiveGrantIncludes(updated, record.collections, holder.projectId),
          );
        }
        return { ...current, file };
      }),
    );
    return yield* getState;
  });

  const setProjectSaveDestination: SecretsService["Service"]["setProjectSaveDestination"] =
    Effect.fn("SecretsService.setProjectSaveDestination")(function* (input) {
      yield* SynchronizedRef.updateEffect(state, (current) =>
        Effect.gen(function* () {
          if (
            input.destination !== "auto" &&
            input.destination !== null &&
            findDestinationCollection(current.file, input.destination) === null
          ) {
            return yield* failure("collection_not_found");
          }
          const nextMap = { ...current.file.projectSaveDestinations };
          if (input.destination === "auto") {
            delete nextMap[input.projectId];
          } else {
            nextMap[input.projectId] = input.destination;
          }
          const file: SecretsFile = { ...current.file, projectSaveDestinations: nextMap };
          yield* save(file);
          return { ...current, file };
        }),
      );
      if (input.destination === null) {
        const toCancel = [...pendingSaves.values()].filter(
          (entry) => entry.projectId === input.projectId,
        );
        for (const entry of toCancel) {
          yield* cancelPendingSave(entry.turnItemId, "cancelled");
        }
      }
      return yield* getState;
    });

  const listForProject: SecretsService["Service"]["listForProject"] = Effect.fn(
    "SecretsService.listForProject",
  )(function* (projectId) {
    const current = yield* SynchronizedRef.get(state);
    const secrets: Array<ProjectSecret> = [];
    const relevantAccounts: Array<SecretsAccountRecord> = [];
    for (const record of current.file.accounts) {
      const grantedItems = record.items.filter((item) =>
        forkSecretEffectiveGrantIncludes(item, record.collections, projectId),
      );
      const hasCollection = record.collections.some((collection) =>
        forkSecretCollectionGrantIncludes(collection, projectId),
      );
      if (grantedItems.length > 0 || hasCollection) {
        relevantAccounts.push(record);
      }
      for (const item of grantedItems) {
        secrets.push({
          alias: item.alias,
          kind: item.kind,
          name: item.name,
          username: item.username,
        });
      }
    }
    const relevantIds = new Set(relevantAccounts.map((record) => record.id));
    const inspected = relevantAccounts.length > 0 ? relevantAccounts : current.file.accounts;
    const lockedAccounts: Array<string> = [];
    let anyReady = false;
    let anySignedIn = false;
    for (const record of inspected) {
      const runtime = runtimeOf(current, record.id);
      if (runtime.session !== null) {
        anyReady = true;
        anySignedIn = true;
      } else if (
        runtime.account !== null
          ? runtime.account.state !== "unauthenticated"
          : record.account !== null
      ) {
        anySignedIn = true;
        // Only reveal account labels/emails for accounts that have grants for this project.
        if (relevantIds.has(record.id)) {
          lockedAccounts.push(accountDisplayName(record, runtime));
        }
      }
    }
    const bitwarden: ProjectSecrets["bitwarden"] = anyReady
      ? "ready"
      : anySignedIn
        ? "locked"
        : "not_connected";
    return {
      bitwarden,
      sandboxed: containerized || current.file.sandbox,
      containerized,
      lockedAccounts,
      secrets,
    } satisfies ProjectSecrets;
  });

  const dropStaleSession = (accountId: string, epoch: number) =>
    SynchronizedRef.updateEffect(state, (current) => {
      const runtime = runtimeOf(current, accountId);
      if (runtime.epoch !== epoch) return Effect.succeed(current);
      const anyOtherUnlocked = current.file.accounts.some(
        (record) => record.id !== accountId && runtimeOf(current, record.id).session !== null,
      );
      return stopExecutions(
        "stopped_locked",
        (holder) => holder.accountIds?.has(accountId) ?? false,
        (holder) =>
          (holder.accountIds?.has(accountId) ?? false) || (!anyOtherUnlocked && !holder.usesVault),
      ).pipe(
        Effect.as({
          ...current,
          runtimes: withRuntime(current, accountId, {
            session: null,
            epoch: runtime.epoch + 1,
            vaultGeneration: runtime.vaultGeneration,
            account: null,
            availableCollections: [],
          }),
        }),
      );
    });

  /** Count and name checks shared by `secure_bash` and `save_secret` commands. */
  const checkNames = Effect.fn("SecretsService.checkNames")(function* (
    aliases: ReadonlyArray<string>,
    oneOffNames: ReadonlyArray<string>,
  ) {
    if (aliases.length + oneOffNames.length > MAX_SECRETS_PER_COMMAND) {
      return yield* commandFailure("too_many_secrets");
    }
    const seen = new Set<string>();
    for (const name of [...aliases, ...oneOffNames]) {
      if (seen.has(name)) return yield* commandFailure("duplicate_secret", name);
      seen.add(name);
    }
    for (const name of oneOffNames) {
      if (!isValidForkSecretAlias(name)) return yield* commandFailure("invalid_name", name);
    }
  });

  const validateValues = Effect.fn("SecretsService.validateValues")(function* (
    values: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  ) {
    for (const { name, value } of values) {
      if (Buffer.byteLength(value, "utf8") > MAX_SECRET_VALUE_BYTES) {
        return yield* commandFailure("value_too_large", name);
      }
      if (value.includes("\0")) return yield* commandFailure("value_invalid", name);
    }
    return values;
  });

  /** Fetches the values behind `aliases`, each granted to `projectId` from its owning account. */
  const resolveAliases = Effect.fn("SecretsService.resolveAliases")(function* (
    projectId: ProjectId,
    aliases: ReadonlyArray<string>,
  ): Effect.fn.Return<ResolvedSecrets, SecureCommandError> {
    if (aliases.length === 0) return { selected: [], values: [], epochs: new Map() };
    const snapshot = yield* SynchronizedRef.get(state);
    if (snapshot.file.accounts.length === 0) return yield* commandFailure("not_connected");

    const selected: Array<{
      readonly account: SecretsAccountRecord;
      readonly runtime: AccountRuntime;
      readonly item: ForkSecretItem;
    }> = [];
    for (const alias of aliases) {
      const grantedMatches: Array<{
        readonly account: SecretsAccountRecord;
        readonly runtime: AccountRuntime;
        readonly item: ForkSecretItem;
      }> = [];
      let existsSomewhere = false;
      for (const account of snapshot.file.accounts) {
        const item = account.items.find((candidate) => candidate.alias === alias);
        if (item === undefined) continue;
        existsSomewhere = true;
        if (forkSecretEffectiveGrantIncludes(item, account.collections, projectId)) {
          grantedMatches.push({ account, runtime: runtimeOf(snapshot, account.id), item });
        }
      }
      if (grantedMatches.length > 1) {
        return yield* commandFailure("ambiguous_alias", alias);
      }
      if (grantedMatches.length === 0) {
        if (existsSomewhere) return yield* commandFailure("not_granted", alias);
        const anyReady = snapshot.file.accounts.some(
          (account) => runtimeOf(snapshot, account.id).session !== null,
        );
        if (!anyReady) {
          const anySignedIn = snapshot.file.accounts.some((account) => {
            const rt = runtimeOf(snapshot, account.id);
            return rt.account !== null
              ? rt.account.state !== "unauthenticated"
              : account.account !== null;
          });
          return yield* commandFailure(anySignedIn ? "locked" : "not_connected");
        }
        return yield* commandFailure("unknown_secret", alias);
      }
      const match = grantedMatches[0]!;
      if (match.runtime.session === null) {
        const signedIn =
          match.runtime.account !== null
            ? match.runtime.account.state !== "unauthenticated"
            : match.account.account !== null;
        return yield* commandFailure(
          signedIn ? "locked" : "not_connected",
          alias,
          accountDisplayName(match.account, match.runtime),
        );
      }
      selected.push(match);
    }

    const epochs = new Map<string, number>();
    for (const match of selected) {
      epochs.set(match.account.id, match.runtime.epoch);
    }

    const values = yield* Effect.forEach(selected, (match) => {
      const session = match.runtime.session!;
      const directlyGranted = forkSecretGrantIncludes(match.item.grant, projectId);
      const allowedContainers = directlyGranted
        ? match.account.collections
        : match.account.collections.filter((collection) =>
            forkSecretCollectionGrantIncludes(collection, projectId),
          );
      const { collectionIds: allowedCollectionIds, folderIds: allowedFolderIds } =
        partitionContainers(allowedContainers);
      return cli
        .getSecret(session.executable, session.key, {
          itemId: match.item.itemId,
          allowedCollectionIds,
          allowedFolderIds,
          dataDirectory: cli.dataDirectoryForAccount(match.account.id),
        })
        .pipe(
          Effect.map((secret) => ({
            entry: {
              accountId: match.account.id,
              item: match.item,
              vaultGeneration: match.runtime.vaultGeneration,
              ...(secret.vaultStamp === undefined ? {} : { vaultStamp: secret.vaultStamp }),
              ...(secret.collectionIds === undefined
                ? {}
                : { liveCollectionIds: secret.collectionIds }),
            } satisfies ResolvedSecretItem,
            value: Redacted.value(secret.value),
          })),
          Effect.catchTags({
            ForkSecretsError: (error) =>
              error.reason === "locked"
                ? dropStaleSession(match.account.id, match.runtime.epoch).pipe(
                    Effect.andThen(
                      Effect.fail(
                        commandFailure(
                          "locked",
                          match.item.alias,
                          accountDisplayName(match.account, match.runtime),
                        ),
                      ),
                    ),
                  )
                : Effect.fail(
                    error.reason === "item_not_found" || error.reason === "item_empty"
                      ? commandFailure("item_unavailable", match.item.alias)
                      : error.reason === "timeout"
                        ? commandFailure("resolution_timeout")
                        : commandFailure("cli_failed"),
                  ),
          }),
        );
    }).pipe(
      Effect.timeoutOption(RESOLUTION_BUDGET),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(commandFailure("resolution_timeout")),
          onSome: Effect.succeed,
        }),
      ),
    );
    const checked = yield* validateValues(
      values.map(({ entry, value }) => ({ name: entry.item.alias, value })),
    );
    if (makeRedactor(checked.map(({ name, value }) => ({ label: name, value }))) === null) {
      return yield* commandFailure("redaction_budget");
    }
    return {
      selected: values.map(({ entry }) => entry),
      values,
      epochs,
    };
  });

  const admitAndRun = Effect.fn("SecretsService.admitAndRun")(function* <E>(
    input: SecureCommandInput<E>,
    initialResolved: ResolvedSecrets,
    reresolve?: Effect.Effect<ResolvedSecrets, SecureCommandError>,
  ): Effect.fn.Return<CommandRun, SecureCommandError | E> {
    return yield* commandPermits.withPermits(1)(
      Effect.gen(function* () {
        let resolved = initialResolved;
        const executionId = yield* random.uuidV4();
        const stop = yield* Deferred.make<StopReason>();
        for (let attempt = 0; attempt < 2; attempt += 1) {
          // Track the latest observed stamp per account (sequential fetches can update data.json).
          const observedStamps = new Map<string, string>();
          for (const entry of resolved.selected) {
            if (typeof entry.vaultStamp === "string") {
              observedStamps.set(entry.accountId, entry.vaultStamp);
            }
          }
          let stampChanged = false;
          for (const [accountId, expectedStamp] of observedStamps) {
            const latestStamp = yield* cli.vaultStamp(cli.dataDirectoryForAccount(accountId));
            if (latestStamp !== expectedStamp) {
              stampChanged = true;
              break;
            }
          }
          if (stampChanged) {
            if (attempt === 0 && reresolve !== undefined) {
              resolved = yield* reresolve;
              continue;
            }
            return yield* commandFailure("cli_failed");
          }
          const touchedAccountIds = new Set(resolved.epochs.keys());
          const admitted = yield* SynchronizedRef.modifyEffect(state, (current) =>
            Effect.gen(function* () {
              for (const [accountId, expectedEpoch] of resolved.epochs) {
                const runtime = runtimeOf(current, accountId);
                if (runtime.session === null || runtime.epoch !== expectedEpoch) {
                  return yield* commandFailure("locked");
                }
              }
              for (const {
                accountId,
                item,
                liveCollectionIds,
                vaultGeneration,
              } of resolved.selected) {
                if (runtimeOf(current, accountId).vaultGeneration !== vaultGeneration) {
                  if (attempt === 0 && reresolve !== undefined) {
                    return ["stale" as const, current] as const;
                  }
                  return yield* commandFailure("not_granted", item.alias);
                }
                const account = current.file.accounts.find(
                  (candidate) => candidate.id === accountId,
                );
                const latest = account?.items.find((candidate) => candidate.itemId === item.itemId);
                const checkedItem =
                  latest === undefined || liveCollectionIds === undefined
                    ? latest
                    : { ...latest, collectionIds: liveCollectionIds };
                if (
                  account === undefined ||
                  checkedItem === undefined ||
                  !forkSecretEffectiveGrantIncludes(
                    checkedItem,
                    account.collections,
                    input.projectId,
                  )
                ) {
                  return yield* commandFailure("not_granted", item.alias);
                }
              }
              yield* input.authorize;
              executions.set(executionId, {
                projectId: input.projectId,
                itemIds: new Set(
                  resolved.selected.map(({ accountId, item }) => itemKey(accountId, item.itemId)),
                ),
                accountIds: touchedAccountIds,
                usesVault: touchedAccountIds.size > 0,
                stop,
              });
              return ["admitted" as const, current] as const;
            }),
          );
          if (admitted === "stale" && reresolve !== undefined) {
            resolved = yield* reresolve;
            continue;
          }
          break;
        }
        const touchedAccountIds = new Set(resolved.epochs.keys());
        const execution = Effect.gen(function* () {
          const sandboxed = !containerized && (yield* SynchronizedRef.get(state)).file.sandbox;
          const sandbox = sandboxed ? yield* nono.find : null;
          if (sandboxed && sandbox === null) return yield* commandFailure("sandbox_unavailable");
          // Check readiness before consuming a one-use reference. Other commands can try a warm exec directly.
          if (containerized && input.oneOff && (yield* docker.status(false)).state !== "ready") {
            return yield* commandFailure("runner_unavailable");
          }
          const dropped =
            sandbox === null
              ? undefined
              : [
                  ...resolved.selected.map(({ item }) => item.alias),
                  ...(input.oneOff?.names ?? []),
                ].find(Nono.nonoDropsVariable);
          if (dropped !== undefined) return yield* commandFailure("sandbox_dropped_name", dropped);
          const oneOffValues = input.oneOff === undefined ? [] : yield* input.oneOff.consume;
          const given = [
            ...resolved.values.map(({ entry, value }) => ({ name: entry.item.alias, value })),
            ...(input.oneOff?.names ?? []).map((name, index) => ({
              name,
              value: oneOffValues[index] ?? "",
            })),
          ];
          const secrets = yield* validateValues(
            given.map(({ name, value }) => ({
              name,
              value: SecureExec.normalizeSshPrivateKey(value),
            })),
          );
          const redactor = makeRedactor(
            [...secrets, ...given].map(({ name, value }) => ({ label: name, value })),
          );
          if (redactor === null) return yield* commandFailure("redaction_budget");
          const command = {
            command: input.command,
            cwd: input.cwd,
            deliveries: Object.fromEntries(secrets.map(({ name, value }) => [name, value])),
            sshKeys: resolved.values
              .filter(({ entry }) => entry.item.kind === "ssh_key")
              .map(({ value }) => value),
            timeout: input.timeout,
          };
          const { output, delivered } = yield* (
            containerized
              ? docker.run({
                  ...command,
                  sessionId: input.sessionId,
                  projectId: input.projectId,
                  itemIds: new Set(
                    resolved.selected.map(({ accountId, item }) => itemKey(accountId, item.itemId)),
                  ),
                  accountIds: touchedAccountIds,
                  usesVault: touchedAccountIds.size > 0,
                  ...(input.generates === true ? { generates: true } : {}),
                })
              : secureExec
                  .run({ ...command, nono: sandbox?.path ?? null })
                  .pipe(Effect.map((ran) => ({ ...ran, delivered: [] })))
          ).pipe(
            Effect.map((ran) => ({ output: ran, delivered: ran.delivered })),
            Effect.mapError((error) =>
              commandFailure(
                error.stage === "ssh_key"
                  ? "ssh_key_rejected"
                  : error.stage === "ssh_agent"
                    ? "ssh_agent_failed"
                    : error.stage === "sandbox_path"
                      ? "sandbox_path_unsupported"
                      : error.stage === "runner"
                        ? "runner_unavailable"
                        : "start_failed",
              ),
            ),
          );
          const seen = new Set(secrets.map(({ value }) => value));
          const earlier = delivered.filter(({ value }) => !seen.has(value));
          if (earlier.length === 0) return { output, secrets, redactor } satisfies CommandRun;
          const held = [...secrets, ...earlier];
          return {
            output,
            secrets: held,
            redactor:
              makeRedactor(held.map(({ name, value }) => ({ label: name, value }))) ?? WITHHOLD_ALL,
          } satisfies CommandRun;
        });
        const stopped = Deferred.await(stop).pipe(
          Effect.flatMap((reason) => Effect.fail(commandFailure(reason))),
        );
        const runEnded = input.stillLive.pipe(
          Effect.repeat({ until: (live) => !live, schedule: Schedule.spaced(WATCH_INTERVAL) }),
          Effect.andThen(Effect.fail(commandFailure("run_stopped"))),
        );
        return yield* Effect.raceFirst(Effect.raceFirst(execution, stopped), runEnded).pipe(
          Effect.ensuring(Effect.sync(() => executions.delete(executionId))),
        );
      }),
    );
  });

  const runSecureCommand = Effect.fn("SecretsService.runSecureCommand")(function* <E>(
    input: SecureCommandInput<E>,
  ): Effect.fn.Return<SecureCommandResult, SecureCommandError | E> {
    const oneOffNames = input.oneOff?.names ?? [];
    if (input.aliases.length + oneOffNames.length === 0) return yield* commandFailure("no_secrets");
    yield* checkNames(input.aliases, oneOffNames);
    const resolve = resolveAliases(input.projectId, input.aliases);
    const resolved = yield* resolve;
    const { output, redactor } = yield* admitAndRun(input, resolved, resolve);
    const stdout = presentStream(output.stdout, redactor);
    const stderr = presentStream(output.stderr, redactor);
    return {
      exitCode: output.exitCode,
      timedOut: output.timedOut,
      stdout: stdout.text,
      stderr: stderr.text,
      redacted: stdout.redacted || stderr.redacted,
    } satisfies SecureCommandResult;
  });

  const checkSavedValue = Effect.fn("SecretsService.checkSavedValue")(function* (
    alias: string,
    kind: "login" | "note",
    value: string,
  ) {
    if (value.length === 0) return yield* commandFailure("value_empty", alias);
    yield* validateValues([{ name: alias, value }]);
    if (kind === "login" && /[\r\n]/.test(value)) {
      return yield* commandFailure("value_multiline", alias);
    }
  });

  /** Runs a `command` save source and extracts its normalized value (or failure result). */
  const runSaveCommand = Effect.fn("SecretsService.runSaveCommand")(function* <E>(input: {
    readonly projectId: ProjectId;
    readonly sessionId: string;
    readonly cwd: string;
    readonly alias: string;
    readonly kind: "login" | "note";
    readonly destinationAccountId: string;
    readonly destinationEpoch: number;
    readonly command: string;
    readonly aliases: ReadonlyArray<string>;
    readonly timeout: Duration.Duration;
    readonly authorize: Effect.Effect<void, E>;
    readonly stillLive: Effect.Effect<boolean>;
  }) {
    yield* checkNames(input.aliases, []);
    const resolveWithDestination = resolveAliases(input.projectId, input.aliases).pipe(
      Effect.flatMap((resolved) => {
        const epochs = new Map(resolved.epochs);
        const existingEpoch = epochs.get(input.destinationAccountId);
        if (existingEpoch !== undefined && existingEpoch !== input.destinationEpoch) {
          return Effect.fail(commandFailure("save_interrupted"));
        }
        epochs.set(input.destinationAccountId, input.destinationEpoch);
        return Effect.succeed({ ...resolved, epochs } satisfies ResolvedSecrets);
      }),
    );
    const resolved = yield* resolveWithDestination;
    const run = yield* admitAndRun(
      {
        projectId: input.projectId,
        sessionId: input.sessionId,
        cwd: input.cwd,
        aliases: input.aliases,
        command: input.command,
        timeout: input.timeout,
        generates: true,
        authorize: input.authorize,
        stillLive: input.stillLive,
      },
      resolved,
      resolveWithDestination,
    );
    const stdout = run.output.stdout.overflow ? null : decodeUtf8(run.output.stdout.bytes);
    const value = stdout?.replace(/\r?\n$/, "") ?? null;
    const redactor =
      value === null
        ? null
        : makeRedactor([
            ...run.secrets.map((secret) => ({ label: secret.name, value: secret.value })),
            ...(value === "" ? [] : [{ label: input.alias, value }]),
          ]);
    const stderr =
      redactor === null ? UNCHECKED_STDERR : presentStream(run.output.stderr, redactor).text;
    if (run.output.timedOut || run.output.exitCode !== 0) {
      return {
        ok: false as const,
        result: {
          saved: false,
          alias: null,
          account: null,
          collection: null,
          exitCode: run.output.exitCode,
          timedOut: run.output.timedOut,
          stderr,
        } satisfies SaveSecretResult,
      };
    }
    if (value === null) return yield* commandFailure("value_invalid", input.alias);
    const normalized = SecureExec.normalizeSshPrivateKey(value);
    yield* checkSavedValue(input.alias, input.kind, normalized);
    return { ok: true as const, value: normalized, exitCode: 0, stderr };
  });

  /** Stores a prepared or lazily consumed value into a Bitwarden account & collection. */
  const storeValueInBitwarden = Effect.fn("SecretsService.storeValueInBitwarden")(function* <
    E,
  >(input: {
    readonly projectId: ProjectId;
    readonly alias: string;
    readonly name: string;
    readonly kind: "login" | "note";
    readonly username: string | null;
    readonly destination: ForkSecretsSaveDestination;
    readonly expectedEpoch: number;
    readonly resolveValue: Effect.Effect<string, SecureCommandError | E>;
    readonly authorize: Effect.Effect<void, E>;
    readonly stillLive: Effect.Effect<boolean>;
  }) {
    const name = input.name.trim() === "" ? input.alias : input.name.trim();
    const username = input.kind === "login" ? input.username : null;
    return yield* exclusiveAccount(input.destination.accountId)(
      Effect.gen(function* () {
        yield* input.authorize;
        if (!(yield* input.stillLive)) return yield* commandFailure("run_stopped");
        const current = yield* SynchronizedRef.get(state);
        if (
          Object.hasOwn(current.file.projectSaveDestinations, input.projectId) &&
          current.file.projectSaveDestinations[input.projectId] === null
        ) {
          return yield* commandFailure("save_not_configured");
        }
        const target = findDestinationCollection(current.file, input.destination);
        const runtime = runtimeOf(current, input.destination.accountId);
        if (target === null || runtime.session === null || runtime.epoch !== input.expectedEpoch) {
          return yield* commandFailure("save_interrupted");
        }
        const value = yield* input.resolveValue;
        const itemId = yield* cli
          .createItem(runtime.session.executable, runtime.session.key, {
            kind: input.kind,
            name,
            username,
            value: Redacted.make(value),
            destination:
              target.collection.kind === "folder"
                ? { kind: "folder", folderId: target.collection.id }
                : {
                    kind: "collection",
                    organizationId: target.collection.organizationId,
                    collectionId: target.collection.id,
                  },
            dataDirectory: cli.dataDirectoryForAccount(target.account.id),
          })
          .pipe(
            Effect.mapError((error) =>
              commandFailure(error.reason === "locked" ? "locked" : "save_failed"),
            ),
          );
        return yield* SynchronizedRef.modifyEffect(state, (latest) =>
          Effect.gen(function* () {
            const latestAccount = latest.file.accounts.find(
              (candidate) => candidate.id === target.account.id,
            );
            const latestCollection = latestAccount?.collections.find(
              (candidate) => candidate.id === target.collection.id,
            );
            const taken = new Set((latestAccount?.items ?? []).map((item) => item.alias));
            const alias = taken.has(input.alias) ? uniqueAlias(input.alias, taken) : input.alias;
            const collectionAlreadyGrants =
              latestCollection !== undefined &&
              forkSecretCollectionGrantIncludes(latestCollection, input.projectId);
            const item: ForkSecretItem = {
              itemId,
              name,
              kind: input.kind,
              username,
              collectionIds: [target.collection.id],
              alias,
              // Inherit cleanly when the target collection is already associated with this project;
              // otherwise grant directly so the agent can use it right away.
              grant: collectionAlreadyGrants ? [] : [input.projectId],
            };
            const file: SecretsFile = {
              ...latest.file,
              accounts: latest.file.accounts.map((account) =>
                account.id !== target.account.id
                  ? account
                  : {
                      ...account,
                      items: [
                        ...account.items.filter((other) => other.itemId !== itemId),
                        item,
                      ].toSorted(
                        (left, right) =>
                          left.name.localeCompare(right.name) ||
                          left.itemId.localeCompare(right.itemId),
                      ),
                    },
              ),
            };
            yield* save(file).pipe(
              Effect.catch(() => Effect.logWarning("Could not record a saved secret on disk")),
            );
            const latestRuntime = runtimeOf(latest, target.account.id);
            const resolvedAccount = latestAccount ?? target.account;
            return [
              {
                alias,
                account: accountDisplayName(resolvedAccount, latestRuntime),
                accountEmail:
                  latestRuntime.account?.email ?? resolvedAccount.account?.email ?? null,
                accountServerUrl:
                  latestRuntime.account?.serverUrl ??
                  resolvedAccount.account?.serverUrl ??
                  resolvedAccount.serverUrl,
                collection: forkSecretCollectionLabel(target.collection),
              },
              { ...latest, file },
            ] as const;
          }),
        );
      }),
    );
  });

  const saveSecret = Effect.fn("SecretsService.saveSecret")(function* <E>(
    input: SaveSecretInput<E>,
  ): Effect.fn.Return<SaveSecretResult, SecureCommandError | E> {
    if (!isValidForkSecretAlias(input.alias)) {
      return yield* commandFailure("invalid_alias", input.alias);
    }
    const snapshot = yield* SynchronizedRef.get(state);
    const options = buildSaveOptions(snapshot, input.projectId);
    if (options.explicitlyDisabled) return yield* commandFailure("save_not_configured");
    const destination = input.destination ?? options.defaultDestination;
    if (destination === null) {
      if (options.lockedAccounts.length > 0) {
        return yield* commandFailure("locked", undefined, options.lockedAccounts.join(", "));
      }
      if (snapshot.file.accounts.length === 0) return yield* commandFailure("not_connected");
      const anySignedIn = snapshot.file.accounts.some((account) => {
        const rt = runtimeOf(snapshot, account.id);
        return rt.account !== null
          ? rt.account.state !== "unauthenticated"
          : account.account !== null;
      });
      return yield* commandFailure(anySignedIn ? "save_not_configured" : "not_connected");
    }
    const target = findDestinationCollection(snapshot.file, destination);
    if (target === null) return yield* commandFailure("save_not_configured");
    const runtime = runtimeOf(snapshot, target.account.id);
    if (runtime.session === null) {
      return yield* commandFailure(
        "locked",
        undefined,
        accountDisplayName(target.account, runtime),
      );
    }
    if (target.account.items.some((item) => item.alias === input.alias)) {
      return yield* commandFailure("alias_taken", input.alias);
    }

    let generated: {
      readonly value: string;
      readonly exitCode: number;
      readonly stderr: string;
    } | null = null;
    if (input.source._tag === "Command") {
      const ran = yield* runSaveCommand({
        projectId: input.projectId,
        sessionId: input.sessionId,
        cwd: input.cwd,
        alias: input.alias,
        kind: input.kind,
        destinationAccountId: target.account.id,
        destinationEpoch: runtime.epoch,
        command: input.source.command,
        aliases: input.source.aliases,
        timeout: input.source.timeout,
        authorize: input.authorize,
        stillLive: input.stillLive,
      });
      if (!ran.ok) return ran.result;
      generated = { value: ran.value, exitCode: ran.exitCode, stderr: ran.stderr };
    }

    const resolveValue: Effect.Effect<string, SecureCommandError | E> =
      generated !== null
        ? Effect.succeed(generated.value)
        : input.source._tag === "Ref"
          ? input.source.consume.pipe(
              Effect.map(SecureExec.normalizeSshPrivateKey),
              Effect.tap((val) => checkSavedValue(input.alias, input.kind, val)),
            )
          : input.source._tag === "Value"
            ? Effect.succeed(SecureExec.normalizeSshPrivateKey(input.source.value)).pipe(
                Effect.tap((val) => checkSavedValue(input.alias, input.kind, val)),
              )
            : Effect.fail(commandFailure("value_invalid", input.alias));

    const saved = yield* storeValueInBitwarden({
      projectId: input.projectId,
      alias: input.alias,
      name: input.name,
      kind: input.kind,
      username: input.username,
      destination,
      expectedEpoch: runtime.epoch,
      resolveValue,
      authorize: input.authorize,
      stillLive: input.stillLive,
    });
    return {
      saved: true,
      alias: saved.alias,
      account: saved.account,
      accountEmail: saved.accountEmail,
      accountServerUrl: saved.accountServerUrl,
      collection: saved.collection,
      exitCode: generated?.exitCode ?? null,
      timedOut: false,
      stderr: generated?.stderr ?? "",
    };
  });

  const buildPendingSaveView = (
    snapshot: ServiceState,
    entry: PendingSaveEntry,
  ): ForkSecretPendingSave => {
    const options = buildSaveOptions(snapshot, entry.projectId);
    const defaultDestination =
      entry.defaultDestination !== null &&
      options.destinations.some((d) =>
        sameDestination(entry.defaultDestination, {
          accountId: d.accountId,
          collectionId: d.collectionId,
        }),
      )
        ? entry.defaultDestination
        : options.defaultDestination;
    const mode =
      entry.source._tag === "Command" ? "command" : entry.source._tag === "Ref" ? "ref" : "input";
    const commandPreview =
      entry.source._tag === "Command"
        ? entry.source.command.length <= MAX_COMMAND_PREVIEW_CHARS
          ? entry.source.command
          : `${entry.source.command.slice(0, MAX_COMMAND_PREVIEW_CHARS)}…`
        : null;
    return {
      turnItemId: entry.turnItemId,
      threadId: entry.threadId,
      projectId: entry.projectId,
      mode,
      alias: entry.alias,
      name: entry.name,
      kind: entry.kind,
      username: entry.username,
      reason: entry.reason,
      commandPreview,
      defaultDestination,
      destinations: options.destinations,
      lockedAccounts: options.lockedAccounts,
    };
  };

  const prepareSaveApproval = Effect.fn("SecretsService.prepareSaveApproval")(function* <E>(
    input: PrepareSaveApprovalInput<E>,
  ): Effect.fn.Return<PreparedSaveApproval, SecureCommandError> {
    if (!isValidForkSecretAlias(input.alias)) {
      return yield* commandFailure("invalid_alias", input.alias);
    }
    if (input.source._tag === "Command") {
      yield* checkNames(input.source.aliases, []);
    }
    const snapshot = yield* SynchronizedRef.get(state);
    const options = buildSaveOptions(snapshot, input.projectId);
    if (options.explicitlyDisabled) {
      return yield* commandFailure("save_not_configured");
    }
    if (options.destinations.length === 0) {
      if (options.lockedAccounts.length > 0) {
        return yield* commandFailure("locked", undefined, options.lockedAccounts.join(", "));
      }
      if (snapshot.file.accounts.length === 0) return yield* commandFailure("not_connected");
      const anySignedIn = snapshot.file.accounts.some((account) => {
        const rt = runtimeOf(snapshot, account.id);
        return rt.account !== null
          ? rt.account.state !== "unauthenticated"
          : account.account !== null;
      });
      return yield* commandFailure(anySignedIn ? "save_not_configured" : "not_connected");
    }

    if (pendingSaves.has(input.turnItemId)) {
      return yield* commandFailure("save_interrupted");
    }
    const deferred = yield* Deferred.make<PendingSaveOutcome>();
    const normalizedSource: SaveSecretSource<SecureCommandError> =
      input.source._tag === "Ref"
        ? {
            _tag: "Ref",
            consume: input.source.consume.pipe(
              Effect.mapError(() => commandFailure("value_invalid", input.alias)),
            ),
          }
        : input.source;
    const normalizedAuthorize = input.authorize.pipe(
      Effect.mapError(() => commandFailure("run_stopped")),
    );
    const entry: PendingSaveEntry = {
      turnItemId: input.turnItemId,
      threadId: input.threadId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      cwd: input.cwd,
      alias: input.alias,
      name: input.name.trim() === "" ? input.alias : input.name.trim(),
      kind: input.kind,
      username: input.kind === "login" ? input.username : null,
      reason: input.reason,
      source: normalizedSource,
      authorize: normalizedAuthorize,
      stillLive: input.stillLive,
      defaultDestination: options.defaultDestination,
      deferred,
      lock: Semaphore.makeUnsafe(1),
      state: "pending",
      cancelRequested: false,
      cachedGenerated: null,
    };
    pendingSaves.set(input.turnItemId, entry);
    const pending = buildPendingSaveView(snapshot, entry);
    const defaultOption =
      pending.defaultDestination === null
        ? null
        : (pending.destinations.find((option) =>
            sameDestination(pending.defaultDestination, {
              accountId: option.accountId,
              collectionId: option.collectionId,
            }),
          ) ?? null);
    const fallbackReason = formatFallbackSaveReason({
      name: pending.name,
      alias: pending.alias,
      reason: pending.reason,
      mode: pending.mode,
      destination: defaultOption,
    });
    return {
      pending,
      fallbackReason,
      awaitOutcome: Deferred.await(deferred),
    };
  });

  const getPendingSave: SecretsService["Service"]["getPendingSave"] = Effect.fn(
    "SecretsService.getPendingSave",
  )(function* (input) {
    const entry = pendingSaves.get(input.turnItemId);
    if (entry === undefined || entry.threadId !== input.threadId) return null;
    const snapshot = yield* SynchronizedRef.get(state);
    return buildPendingSaveView(snapshot, entry);
  });

  const mapCommandErrorToForkError = (error: SecureCommandError): ForkSecretsError => {
    switch (error.reason) {
      case "locked":
      case "stopped_locked":
      case "save_interrupted":
        return failure("locked");
      case "invalid_alias":
        return failure("invalid_alias");
      case "alias_taken":
        return failure("alias_taken");
      case "save_not_configured":
        return failure("save_disabled");
      case "value_empty":
        return failure("value_empty");
      case "value_multiline":
        return failure("value_multiline");
      case "value_too_large":
        return failure("value_too_large");
      case "value_invalid":
        return failure("value_invalid");
      case "run_stopped":
        return failure("pending_save_not_found");
      case "save_failed":
        return failure("save_failed");
      default:
        return failure("save_command_failed");
    }
  };

  const answerPendingSave: SecretsService["Service"]["answerPendingSave"] = Effect.fn(
    "SecretsService.answerPendingSave",
  )(function* (input) {
    const entry = pendingSaves.get(input.turnItemId);
    if (entry === undefined || entry.threadId !== input.threadId) {
      return yield* failure("pending_save_not_found");
    }
    return yield* entry.lock.withPermits(1)(
      Effect.gen(function* () {
        if (pendingSaves.get(input.turnItemId) !== entry || entry.state !== "pending") {
          return yield* failure("pending_save_not_found");
        }
        if (input.answer.type === "decline") {
          entry.state = "settled";
          pendingSaves.delete(input.turnItemId);
          entry.cachedGenerated = null;
          yield* Deferred.succeed(entry.deferred, { _tag: "Declined" });
          return {
            status: "declined",
            alias: null,
            accountLabel: null,
            collectionLabel: null,
          } satisfies ForkSecretsAnswerSaveResult;
        }
        const destination: ForkSecretsSaveDestination = {
          accountId: input.answer.accountId,
          collectionId: input.answer.collectionId,
        };
        const snapshot = yield* SynchronizedRef.get(state);
        if (buildSaveOptions(snapshot, entry.projectId).explicitlyDisabled) {
          entry.state = "settled";
          pendingSaves.delete(input.turnItemId);
          entry.cachedGenerated = null;
          yield* Deferred.succeed(entry.deferred, { _tag: "Cancelled" });
          return yield* failure("save_disabled");
        }
        const target = findDestinationCollection(snapshot.file, destination);
        if (target === null) return yield* failure("collection_not_found");
        const runtime = runtimeOf(snapshot, target.account.id);
        if (runtime.session === null) return yield* failure("locked");
        if (target.account.items.some((item) => item.alias === entry.alias)) {
          return yield* failure("alias_taken");
        }
        if (!(yield* entry.stillLive)) {
          entry.state = "settled";
          pendingSaves.delete(input.turnItemId);
          entry.cachedGenerated = null;
          yield* Deferred.succeed(entry.deferred, { _tag: "Cancelled" });
          return yield* failure("pending_save_not_found");
        }
        yield* entry.authorize.pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              entry.state = "settled";
              pendingSaves.delete(input.turnItemId);
              entry.cachedGenerated = null;
            }).pipe(
              Effect.andThen(Deferred.succeed(entry.deferred, { _tag: "Cancelled" })),
              Effect.andThen(Effect.fail(failure("pending_save_not_found"))),
            ),
          ),
        );

        entry.state = "executing";
        const answerInput = input.answer;
        return yield* Effect.gen(function* () {
          let value: string;
          let exitCode: number | null = null;
          let stderr = "";
          if (entry.source._tag === "Input") {
            const raw = answerInput.secret ?? "";
            value = SecureExec.normalizeSshPrivateKey(raw);
            yield* checkSavedValue(entry.alias, entry.kind, value).pipe(
              Effect.mapError(mapCommandErrorToForkError),
            );
          } else if (entry.cachedGenerated !== null) {
            value = entry.cachedGenerated.value;
            exitCode = entry.cachedGenerated.exitCode;
            stderr = entry.cachedGenerated.stderr;
          } else if (entry.source._tag === "Command") {
            const ran = yield* runSaveCommand({
              projectId: entry.projectId,
              sessionId: entry.sessionId,
              cwd: entry.cwd,
              alias: entry.alias,
              kind: entry.kind,
              destinationAccountId: target.account.id,
              destinationEpoch: runtime.epoch,
              command: entry.source.command,
              aliases: entry.source.aliases,
              timeout: entry.source.timeout,
              authorize: entry.authorize,
              stillLive: entry.stillLive,
            }).pipe(Effect.mapError(mapCommandErrorToForkError));
            if (!ran.ok) {
              // The generating command failed: settle the tool call with the redacted stderr so the
              // agent sees what went wrong, and report failure to the card.
              entry.state = "settled";
              pendingSaves.delete(input.turnItemId);
              yield* Deferred.succeed(entry.deferred, { _tag: "Saved", result: ran.result });
              return yield* failure("save_command_failed");
            }
            value = ran.value;
            exitCode = ran.exitCode;
            stderr = ran.stderr;
            // Cache in memory in case `createItem` fails (e.g. read-only collection) so the user can
            // pick another collection without re-running the generating command.
            entry.cachedGenerated = { value, exitCode, stderr };
          } else {
            const consumed = yield* entry.source.consume.pipe(
              Effect.mapError(mapCommandErrorToForkError),
            );
            value = SecureExec.normalizeSshPrivateKey(consumed);
            yield* checkSavedValue(entry.alias, entry.kind, value).pipe(
              Effect.mapError(mapCommandErrorToForkError),
            );
            entry.cachedGenerated = { value, exitCode: null, stderr: "" };
          }

          const saved = yield* storeValueInBitwarden({
            projectId: entry.projectId,
            alias: entry.alias,
            name: entry.name,
            kind: entry.kind,
            username: entry.username,
            destination,
            expectedEpoch: runtime.epoch,
            resolveValue: Effect.succeed(value),
            authorize: entry.authorize,
            stillLive: entry.stillLive,
          }).pipe(Effect.mapError(mapCommandErrorToForkError));

          entry.state = "settled";
          pendingSaves.delete(input.turnItemId);
          entry.cachedGenerated = null;
          yield* Deferred.succeed(entry.deferred, {
            _tag: "Saved",
            result: {
              saved: true,
              alias: saved.alias,
              account: saved.account,
              accountEmail: saved.accountEmail,
              accountServerUrl: saved.accountServerUrl,
              collection: saved.collection,
              exitCode,
              timedOut: false,
              stderr,
            },
          });
          return {
            status: "saved",
            alias: saved.alias,
            accountLabel: saved.account,
            collectionLabel: saved.collection,
            accountEmail: saved.accountEmail,
            accountServerUrl: saved.accountServerUrl,
          } satisfies ForkSecretsAnswerSaveResult;
        }).pipe(
          Effect.onError(() =>
            Effect.gen(function* () {
              if (entry.state !== "executing") return;
              if (entry.cancelRequested) {
                entry.state = "settled";
                pendingSaves.delete(input.turnItemId);
                entry.cachedGenerated = null;
                yield* Deferred.succeed(entry.deferred, { _tag: "Cancelled" });
              } else {
                entry.state = "pending";
              }
            }),
          ),
        );
      }),
    );
  });

  const installCli: SecretsService["Service"]["installCli"] = Effect.gen(function* () {
    const installed = yield* cli.install;
    const ended = yield* SynchronizedRef.modifyEffect(state, (current) =>
      Effect.gen(function* () {
        const file: SecretsFile =
          current.file.cliPath === null ? current.file : { ...current.file, cliPath: null };
        if (file !== current.file) yield* save(file);
        const anyDifferentPath = current.file.accounts.some((record) => {
          const runtime = runtimeOf(current, record.id);
          return runtime.session !== null && runtime.session.executable.path !== installed.path;
        });
        if (!anyDifferentPath) {
          return [
            [] as ReadonlyArray<{ readonly accountId: string; readonly session: Session }>,
            { ...current, file },
          ] as const;
        }
        const closed = yield* endAllSessions({ ...current, file });
        return [closed.ended, { file, runtimes: closed.runtimes }] as const;
      }),
    );
    for (const { accountId, session } of ended) {
      yield* cli
        .lock(session.executable, session.key, cli.dataDirectoryForAccount(accountId))
        .pipe(Effect.ignore);
      yield* persistSession(accountId, null).pipe(
        Effect.catch(() => Effect.logWarning("Could not remove the persisted Bitwarden session")),
      );
    }
    return yield* getState;
  }).pipe(exclusiveHost, Effect.withSpan("SecretsService.installCli"));

  const installSandbox: SecretsService["Service"]["installSandbox"] = (
    containerized
      ? docker.installRunner.pipe(
          Effect.mapError((error) =>
            failure(
              error.reason === "build_failed" ? "runner_install_failed" : "docker_unavailable",
            ),
          ),
          Effect.asVoid,
        )
      : nono.install.pipe(Effect.asVoid)
  ).pipe(Effect.andThen(getState), Effect.withSpan("SecretsService.installSandbox"));

  // Restores every account session marked `keepUnlocked`. Runs in the background so startup stays fast.
  const restoreSessions = Effect.gen(function* () {
    const current = yield* SynchronizedRef.get(state);
    const resolution = yield* cli.resolve(current.file.cliPath);
    for (const record of current.file.accounts) {
      if (!record.keepUnlocked) {
        yield* persistSession(record.id, null).pipe(Effect.ignore);
        continue;
      }
      if (resolution._tag !== "Found") continue;
      yield* exclusiveAccount(record.id)(
        Effect.gen(function* () {
          const beforeRestore = yield* SynchronizedRef.get(state);
          const latestRecord = beforeRestore.file.accounts.find(
            (candidate) => candidate.id === record.id,
          );
          const beforeRuntime = runtimeOf(beforeRestore, record.id);
          if (
            latestRecord === undefined ||
            !latestRecord.keepUnlocked ||
            beforeRuntime.session !== null
          ) {
            return;
          }
          const startEpoch = beforeRuntime.epoch;
          const stored = yield* secretStore.get(persistedSessionName(record.id));
          if (Option.isNone(stored)) return;
          const dataDirectory = cli.dataDirectoryForAccount(record.id);
          const key = Redacted.make(new TextDecoder().decode(stored.value));
          const status = yield* cli.status(resolution.executable, key, dataDirectory);
          if (status.state !== "unlocked") return yield* persistSession(record.id, null);
          yield* adoptAccountSession(
            record.id,
            { executable: resolution.executable, key },
            startEpoch,
            { requireKeepUnlocked: true },
          ).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                const latestEpoch = runtimeOf(yield* SynchronizedRef.get(state), record.id).epoch;
                if (latestEpoch === startEpoch) return;
                yield* cli.lock(resolution.executable, key, dataDirectory).pipe(Effect.ignore);
              }),
            ),
          );
        }),
      ).pipe(Effect.catch(() => Effect.logWarning("Could not restore a kept Bitwarden session")));
    }
  }).pipe(Effect.withSpan("SecretsService.restoreSessions"));
  yield* restoreSessions.pipe(Effect.forkScoped);

  // Clean shutdown locks every unlocked account that doesn't opt into staying unlocked.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const current = yield* SynchronizedRef.get(state);
      for (const record of current.file.accounts) {
        const runtime = runtimeOf(current, record.id);
        if (runtime.session === null || record.keepUnlocked) continue;
        yield* cli
          .lock(
            runtime.session.executable,
            runtime.session.key,
            cli.dataDirectoryForAccount(record.id),
          )
          .pipe(Effect.timeout(Duration.seconds(5)), Effect.ignore);
      }
    }),
  );

  return SecretsService.of({
    getState,
    configure,
    addAccount,
    updateAccount,
    removeAccount,
    unlock,
    lock,
    logout,
    sync,
    syncMatchingAccount,
    setCollections,
    updateCollection,
    updateItem,
    setProjectSaveDestination,
    listForProject,
    runSecureCommand,
    installCli,
    installSandbox,
    saveSecret,
    prepareSaveApproval,
    getPendingSave,
    answerPendingSave,
    cancelPendingSave,
  });
});

export const layer = Layer.effect(SecretsService, make);
