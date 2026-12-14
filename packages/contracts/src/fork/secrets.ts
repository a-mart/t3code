import * as Schema from "effect/Schema";

import { ProjectId, ThreadId, TurnItemId } from "../baseSchemas.ts";

/**
 * Bitwarden-backed secrets for agents. Item values never cross this contract:
 * snapshots carry metadata only, and the only secret values clients send are
 * master passwords to unlock a vault or a new credential being saved to Bitwarden.
 */

export const FORK_SECRET_SAVE_TURN_ITEM_PREFIX = "turn-item:fork-secret-save:";

export const isForkSecretSaveTurnItemId = (id: string): boolean =>
  id.startsWith(FORK_SECRET_SAVE_TURN_ITEM_PREFIX);

export const ForkSecretsCliStatus = Schema.Literals(["cli_missing", "cli_unusable", "ready"]);
export type ForkSecretsCliStatus = typeof ForkSecretsCliStatus.Type;

export const ForkSecretsAccountStatus = Schema.Literals(["unauthenticated", "locked", "ready"]);
export type ForkSecretsAccountStatus = typeof ForkSecretsAccountStatus.Type;

export const ForkSecretKind = Schema.Literals(["login", "note", "ssh_key"]);
export type ForkSecretKind = typeof ForkSecretKind.Type;

/** Projects whose agents may use a secret or collection: none, a list, or every project. */
export const ForkSecretGrant = Schema.Union([Schema.Literal("all"), Schema.Array(ProjectId)]);
export type ForkSecretGrant = typeof ForkSecretGrant.Type;

export const ForkSecretItem = Schema.Struct({
  itemId: Schema.String,
  name: Schema.String,
  kind: ForkSecretKind,
  username: Schema.NullOr(Schema.String),
  collectionIds: Schema.Array(Schema.String),
  alias: Schema.String,
  grant: ForkSecretGrant,
});
export type ForkSecretItem = typeof ForkSecretItem.Type;

export const ForkSecretsCollectionKind = Schema.Literals(["collection", "folder"]);
export type ForkSecretsCollectionKind = typeof ForkSecretsCollectionKind.Type;

export const ForkSecretsCollection = Schema.Struct({
  id: Schema.String,
  /** `"folder"` for a personal vault folder; omitted or `"collection"` for an organization collection. */
  kind: Schema.optionalKey(ForkSecretsCollectionKind),
  organizationId: Schema.String,
  organizationName: Schema.NullOr(Schema.String),
  name: Schema.String,
  /** Projects automatically granted every secret in this collection or folder. */
  grant: Schema.optionalKey(ForkSecretGrant),
});
export type ForkSecretsCollection = typeof ForkSecretsCollection.Type;

export const ForkSecretsSaveDestination = Schema.Struct({
  accountId: Schema.String,
  collectionId: Schema.String,
});
export type ForkSecretsSaveDestination = typeof ForkSecretsSaveDestination.Type;

export const ForkSecretsCli = Schema.Struct({
  path: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  configuredPath: Schema.NullOr(Schema.String),
  /** Whether `path` is the copy T3 installed. */
  managed: Schema.Boolean,
  /** The version T3 installs on this host's platform; null where it can't install one. */
  installVersion: Schema.NullOr(Schema.String),
});
export type ForkSecretsCli = typeof ForkSecretsCli.Type;

/** Windows hosts run every secret-backed command in a Linux container through Docker Desktop. */
export const ForkSecretsDocker = Schema.Struct({
  status: Schema.Literals(["docker_missing", "engine_unavailable", "runner_missing", "ready"]),
  serverVersion: Schema.NullOr(Schema.String),
});
export type ForkSecretsDocker = typeof ForkSecretsDocker.Type;

export const ForkSecretsSandbox = Schema.Struct({
  /** Secret-backed commands run inside nono, and none run without it while this is on. */
  enabled: Schema.Boolean,
  /** The nono T3 would use: its own copy, else one found on this host; null when none works. */
  path: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  /** Whether `path` is the copy T3 installed. */
  managed: Schema.Boolean,
  /** The version T3 installs on this host's platform; null where it can't install one. */
  installVersion: Schema.NullOr(Schema.String),
  /** Present on hosts that sandbox with Docker instead of nono; the fields above are then unused. */
  docker: Schema.optionalKey(Schema.NullOr(ForkSecretsDocker)),
});
export type ForkSecretsSandbox = typeof ForkSecretsSandbox.Type;

export const ForkSecretsAccount = Schema.Struct({
  email: Schema.NullOr(Schema.String),
  serverUrl: Schema.NullOr(Schema.String),
});
export type ForkSecretsAccount = typeof ForkSecretsAccount.Type;

export const ForkSecretsAccountState = Schema.Struct({
  id: Schema.String,
  /** Optional user-chosen nickname, e.g. "Work" or "Personal". */
  label: Schema.NullOr(Schema.String),
  status: ForkSecretsAccountStatus,
  email: Schema.NullOr(Schema.String),
  /** The server `bw` signs in to; null means Bitwarden's US cloud. */
  serverUrl: Schema.NullOr(Schema.String),
  /** Signs T3's own `bw` in for this account when run once in a terminal; null without a CLI. */
  loginCommand: Schema.NullOr(Schema.String),
  /** Collections this account can see; filled only while unlocked. */
  availableCollections: Schema.Array(ForkSecretsCollection),
  selectedCollections: Schema.Array(ForkSecretsCollection),
  items: Schema.Array(ForkSecretItem),
  lastSyncedAt: Schema.NullOr(Schema.String),
  keepUnlocked: Schema.Boolean,
});
export type ForkSecretsAccountState = typeof ForkSecretsAccountState.Type;

export const ForkSecretsState = Schema.Struct({
  cliStatus: ForkSecretsCliStatus,
  cli: ForkSecretsCli,
  accounts: Schema.Array(ForkSecretsAccountState),
  /** Host fallback save target when a project has no explicit override or associated collection. */
  defaultSaveDestination: Schema.NullOr(ForkSecretsSaveDestination),
  /** Per-project save destination overrides (`null` explicitly disables saving for that project). */
  projectSaveDestinations: Schema.Record(ProjectId, Schema.NullOr(ForkSecretsSaveDestination)),
  /** False on hosts from builds that couldn't run `secure_bash` on Windows. */
  secureCommandsSupported: Schema.Boolean,
  sandbox: ForkSecretsSandbox,
});
export type ForkSecretsState = typeof ForkSecretsState.Type;

export const ForkSecretsConfigureInput = Schema.Struct({
  cliPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  defaultSaveDestination: Schema.optionalKey(Schema.NullOr(ForkSecretsSaveDestination)),
  /** Turning it on needs a working nono; see `forkSecrets.installSandbox`. */
  sandbox: Schema.optionalKey(Schema.Boolean),
});
export type ForkSecretsConfigureInput = typeof ForkSecretsConfigureInput.Type;

export const ForkSecretsAddAccountInput = Schema.Struct({
  label: Schema.optionalKey(Schema.NullOr(Schema.String)),
  serverUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type ForkSecretsAddAccountInput = typeof ForkSecretsAddAccountInput.Type;

export const ForkSecretsUpdateAccountInput = Schema.Struct({
  accountId: Schema.String,
  label: Schema.optionalKey(Schema.NullOr(Schema.String)),
  serverUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  keepUnlocked: Schema.optionalKey(Schema.Boolean),
});
export type ForkSecretsUpdateAccountInput = typeof ForkSecretsUpdateAccountInput.Type;

export const ForkSecretsAccountIdInput = Schema.Struct({
  accountId: Schema.String,
});
export type ForkSecretsAccountIdInput = typeof ForkSecretsAccountIdInput.Type;

// A plain string: a refinement that fails would echo the value in its decode error.
export const ForkSecretsUnlockInput = Schema.Struct({
  accountId: Schema.String,
  password: Schema.String,
});
export type ForkSecretsUnlockInput = typeof ForkSecretsUnlockInput.Type;

export const ForkSecretsSetCollectionsInput = Schema.Struct({
  accountId: Schema.String,
  collectionIds: Schema.Array(Schema.String),
});
export type ForkSecretsSetCollectionsInput = typeof ForkSecretsSetCollectionsInput.Type;

export const ForkSecretsCollectionProjectToggle = Schema.Struct({
  projectId: ProjectId,
  granted: Schema.Boolean,
  /** Used when expanding an `"all"` collection grant to remove a single project. */
  allProjectIds: Schema.optionalKey(Schema.Array(ProjectId)),
});
export type ForkSecretsCollectionProjectToggle = typeof ForkSecretsCollectionProjectToggle.Type;

export const ForkSecretsUpdateCollectionInput = Schema.Struct({
  accountId: Schema.String,
  collectionId: Schema.String,
  grant: Schema.optionalKey(ForkSecretGrant),
  projectToggle: Schema.optionalKey(ForkSecretsCollectionProjectToggle),
});
export type ForkSecretsUpdateCollectionInput = typeof ForkSecretsUpdateCollectionInput.Type;

export const ForkSecretsUpdateItemInput = Schema.Struct({
  accountId: Schema.String,
  itemId: Schema.String,
  alias: Schema.optionalKey(Schema.String),
  grant: Schema.optionalKey(ForkSecretGrant),
});
export type ForkSecretsUpdateItemInput = typeof ForkSecretsUpdateItemInput.Type;

export const ForkSecretsSetProjectSaveDestinationInput = Schema.Struct({
  projectId: ProjectId,
  /** `auto` clears any explicit override so the project resolves from its collections / host default. */
  destination: Schema.Union([Schema.Literal("auto"), Schema.Null, ForkSecretsSaveDestination]),
});
export type ForkSecretsSetProjectSaveDestinationInput =
  typeof ForkSecretsSetProjectSaveDestinationInput.Type;

export const ForkSecretSaveMode = Schema.Literals(["input", "command", "ref"]);
export type ForkSecretSaveMode = typeof ForkSecretSaveMode.Type;

export const ForkSecretSaveDestinationOption = Schema.Struct({
  accountId: Schema.String,
  accountLabel: Schema.String,
  accountEmail: Schema.NullOr(Schema.String),
  collectionId: Schema.String,
  collectionKind: Schema.optionalKey(ForkSecretsCollectionKind),
  organizationName: Schema.NullOr(Schema.String),
  collectionName: Schema.String,
  associatedWithProject: Schema.Boolean,
});
export type ForkSecretSaveDestinationOption = typeof ForkSecretSaveDestinationOption.Type;

export const ForkSecretPendingSave = Schema.Struct({
  turnItemId: TurnItemId,
  threadId: ThreadId,
  projectId: ProjectId,
  mode: ForkSecretSaveMode,
  alias: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["login", "note"]),
  username: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  commandPreview: Schema.NullOr(Schema.String),
  defaultDestination: Schema.NullOr(ForkSecretsSaveDestination),
  destinations: Schema.Array(ForkSecretSaveDestinationOption),
  lockedAccounts: Schema.Array(Schema.String),
});
export type ForkSecretPendingSave = typeof ForkSecretPendingSave.Type;

export const ForkSecretsGetPendingSaveInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
});
export type ForkSecretsGetPendingSaveInput = typeof ForkSecretsGetPendingSaveInput.Type;

export const ForkSecretsAnswerSaveInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("save"),
      accountId: Schema.String,
      collectionId: Schema.String,
      // Plain string: a refinement that fails would echo the value in its decode error.
      secret: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ type: Schema.Literal("decline") }),
  ]),
});
export type ForkSecretsAnswerSaveInput = typeof ForkSecretsAnswerSaveInput.Type;

export const ForkSecretsAnswerSaveResult = Schema.Struct({
  status: Schema.Literals(["saved", "declined"]),
  alias: Schema.NullOr(Schema.String),
  accountLabel: Schema.NullOr(Schema.String),
  collectionLabel: Schema.NullOr(Schema.String),
  accountEmail: Schema.optionalKey(Schema.NullOr(Schema.String)),
  accountServerUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type ForkSecretsAnswerSaveResult = typeof ForkSecretsAnswerSaveResult.Type;

export const ForkSecretsSyncMatchingAccountInput = Schema.Struct({
  email: Schema.String,
  serverUrl: Schema.NullOr(Schema.String),
  eventId: Schema.optionalKey(Schema.String),
});
export type ForkSecretsSyncMatchingAccountInput = typeof ForkSecretsSyncMatchingAccountInput.Type;

export const ForkSecretsSyncMatchingAccountResult = Schema.Struct({
  syncedAccountIds: Schema.Array(Schema.String),
});
export type ForkSecretsSyncMatchingAccountResult = typeof ForkSecretsSyncMatchingAccountResult.Type;

const FORK_SECRETS_FAILURE_MESSAGES = {
  cli_missing: "The Bitwarden CLI (bw) isn't installed on this host.",
  cli_unusable:
    "This Bitwarden CLI keeps its data in a bw-data folder beside the executable, so T3 can't keep a separate login. Install bw another way or choose a different executable.",
  cli_failed: "The Bitwarden CLI failed. Check that bw runs on this host.",
  install_failed:
    "T3 couldn't install the Bitwarden CLI. Check that this host can reach github.com, then try again.",
  install_unsupported:
    "T3 can't install the Bitwarden CLI on this platform. Install bw yourself, then check again.",
  invalid_cli_path: "Enter the full path to the bw executable.",
  timeout: "The Bitwarden CLI took too long to respond.",
  bad_response: "The Bitwarden CLI returned output T3 couldn't read.",
  account_not_found: "That Bitwarden account isn't configured on this host.",
  unauthenticated: "Bitwarden isn't signed in for this account.",
  already_authenticated: "Log out of this Bitwarden account before changing its server.",
  locked: "This Bitwarden account is locked. Unlock it in Settings → Secrets.",
  unlock_failed: "Bitwarden didn't unlock. Check the master password.",
  invalid_server_url: "Enter a server URL that starts with https://.",
  invalid_alias:
    "Use capital letters, digits, and underscores, starting with a letter. Reserved shell names aren't allowed.",
  alias_taken: "Another secret in this account already uses that alias.",
  item_not_found: "That secret is no longer in the synced collections or folders.",
  item_empty: "That Bitwarden item has no password, note, or private key to use.",
  collection_not_found: "That collection or folder isn't available to this Bitwarden account.",
  save_failed:
    "Bitwarden didn't save the item. Check that the account can edit items in that collection or folder.",
  save_disabled: "Saving new secrets to Bitwarden is turned off for this project.",
  pending_save_not_found: "This save request is no longer waiting for an answer.",
  value_empty: "Enter a value to save to Bitwarden.",
  value_multiline: "A login password must be a single line.",
  value_too_large: "That value is larger than 64 KiB, too large to pass in the environment.",
  value_invalid: "That value couldn't be saved.",
  save_command_failed: "The command that generates the secret failed, so nothing was saved.",
  sandbox_unavailable:
    "nono can't sandbox commands on this host. Install it from this page, or check that it runs here.",
  sandbox_install_failed:
    "T3 couldn't install nono. Check that this host can reach github.com, then try again.",
  sandbox_install_unsupported:
    "T3 can't install nono on this platform. Install nono yourself, then try again.",
  docker_unavailable: "Docker Desktop isn't running on this host. Start it, then check again.",
  runner_install_failed:
    "T3 couldn't build its secure runner. Check that Docker Desktop is running and can reach Docker Hub, then try again.",
  persist_failed: "T3 couldn't save the secrets settings on this host.",
} as const;

export const ForkSecretsFailureReason = Schema.Literals(
  Object.keys(FORK_SECRETS_FAILURE_MESSAGES) as Array<keyof typeof FORK_SECRETS_FAILURE_MESSAGES>,
);
export type ForkSecretsFailureReason = typeof ForkSecretsFailureReason.Type;

/** No cause: CLI failures can carry item contents, so only the reason crosses the wire. */
export class ForkSecretsError extends Schema.TaggedError<ForkSecretsError>()("ForkSecretsError", {
  reason: ForkSecretsFailureReason,
}) {
  override get message(): string {
    return FORK_SECRETS_FAILURE_MESSAGES[this.reason];
  }
}

export const FORK_SECRET_ALIAS_MAX_LENGTH = 64;
const ALIAS_PATTERN = /^[A-Z][A-Z0-9_]*$/;

// Names the shell, the runner, or `secure_bash` itself already gives meaning to.
const RESERVED_ALIASES: ReadonlySet<string> = new Set([
  "BASH_ENV",
  "BASHOPTS",
  "DISPLAY",
  "ENV",
  "HOME",
  "IFS",
  "LANG",
  "LOGNAME",
  "NODE_OPTIONS",
  "OLDPWD",
  "PATH",
  "PROMPT_COMMAND",
  "PS4",
  "PWD",
  "SHELL",
  "SHELLOPTS",
  "SSH_ASKPASS",
  "SSH_ASKPASS_REQUIRE",
  "SSH_AUTH_SOCK",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "USER",
]);
// `NONO_` variables configure the sandbox and `XDG_` ones move its config and state, so a secret
// named like either could widen it.
const RESERVED_ALIAS_PREFIXES = [
  "BASH_FUNC_",
  "BITWARDENCLI_",
  "BW_",
  "DYLD_",
  "LD_",
  "NONO_",
  "T3_",
  "XDG_",
];

export const isValidForkSecretAlias = (alias: string): boolean =>
  alias.length <= FORK_SECRET_ALIAS_MAX_LENGTH &&
  ALIAS_PATTERN.test(alias) &&
  !RESERVED_ALIASES.has(alias) &&
  !RESERVED_ALIAS_PREFIXES.some((prefix) => alias.startsWith(prefix));

/** `Prod DB (read-only)` becomes `PROD_DB_READ_ONLY`; the result may still be reserved. */
export const forkSecretAliasFromName = (name: string): string => {
  const words = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const alias = /^[A-Z]/.test(words) ? words : `SECRET_${words}`.replace(/_+$/, "");
  return alias.slice(0, FORK_SECRET_ALIAS_MAX_LENGTH).replace(/_+$/, "");
};

export const forkSecretGrantIncludes = (grant: ForkSecretGrant, projectId: ProjectId): boolean =>
  grant === "all" || grant.includes(projectId);

export const forkSecretCollectionGrant = (collection: ForkSecretsCollection): ForkSecretGrant =>
  collection.grant ?? [];

export const forkSecretCollectionGrantIncludes = (
  collection: ForkSecretsCollection,
  projectId: ProjectId,
): boolean => forkSecretGrantIncludes(forkSecretCollectionGrant(collection), projectId);

/** An item is granted to `projectId` if directly granted OR in an associated synced collection. */
export const forkSecretEffectiveGrantIncludes = (
  item: ForkSecretItem,
  collections: ReadonlyArray<ForkSecretsCollection>,
  projectId: ProjectId,
): boolean =>
  forkSecretGrantIncludes(item.grant, projectId) ||
  collections.some(
    (collection) =>
      item.collectionIds.includes(collection.id) &&
      forkSecretCollectionGrantIncludes(collection, projectId),
  );

export const forkSecretCollectionLabel = (
  collection: Pick<ForkSecretsCollection, "name" | "organizationName"> & {
    readonly kind?: ForkSecretsCollectionKind | undefined;
  },
): string =>
  collection.kind === "folder"
    ? `My vault / ${collection.name}`
    : collection.organizationName === null
      ? collection.name
      : `${collection.organizationName} / ${collection.name}`;

export const forkSecretAccountDisplayName = (account: {
  readonly label: string | null;
  readonly email: string | null;
}): string => {
  const trimmed = account.label?.trim() ?? "";
  if (trimmed.length > 0) return trimmed;
  if (account.email !== null && account.email.trim().length > 0) return account.email.trim();
  return "Bitwarden account";
};
