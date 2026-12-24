/**
 * The fork's secrets catalog, persisted as JSON beside the server state
 * instead of in the database, so upstream migrations stay untouched. It holds
 * metadata only: account info, collections with project grants, item names,
 * usernames, aliases, and grants.
 */
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ForkSecretItem,
  ForkSecretsAccount,
  ForkSecretsCollection,
  ForkSecretsError,
  ForkSecretsSaveDestination,
  forkSecretAliasFromName,
  isValidForkSecretAlias,
  FORK_SECRET_ALIAS_MAX_LENGTH,
} from "@t3tools/contracts/fork/secrets";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { BitwardenItem } from "./BitwardenCli.ts";

/** Legacy single-account id, preserving `<stateDir>/bitwarden-cli` and its persisted session. */
export const DEFAULT_ACCOUNT_ID = "default";

export const SecretsAccountRecord = Schema.Struct({
  id: Schema.String,
  label: Schema.NullOr(Schema.String),
  serverUrl: Schema.NullOr(Schema.String),
  keepUnlocked: Schema.Boolean,
  /** The Bitwarden identity last seen for this slot; a different email resets its catalog. */
  account: Schema.NullOr(ForkSecretsAccount),
  collections: Schema.Array(ForkSecretsCollection),
  items: Schema.Array(ForkSecretItem),
  lastSyncedAt: Schema.NullOr(Schema.String),
});
export type SecretsAccountRecord = typeof SecretsAccountRecord.Type;

export const emptyAccountRecord = (input: {
  readonly id: string;
  readonly label?: string | null;
  readonly serverUrl?: string | null;
  readonly keepUnlocked?: boolean;
}): SecretsAccountRecord => ({
  id: input.id,
  label: input.label ?? null,
  serverUrl: input.serverUrl ?? null,
  keepUnlocked: input.keepUnlocked ?? false,
  account: null,
  collections: [],
  items: [],
  lastSyncedAt: null,
});

const SecretsFileV1 = Schema.Struct({
  version: Schema.Literal(1),
  cliPath: Schema.NullOr(Schema.String),
  serverUrl: Schema.NullOr(Schema.String),
  keepUnlocked: Schema.Boolean,
  account: Schema.NullOr(ForkSecretsAccount),
  collections: Schema.Array(ForkSecretsCollection),
  items: Schema.Array(ForkSecretItem),
  lastSyncedAt: Schema.NullOr(Schema.String),
  saveCollectionId: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  sandbox: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});
type SecretsFileV1 = typeof SecretsFileV1.Type;

export const SecretsFile = Schema.Struct({
  version: Schema.Literal(2),
  cliPath: Schema.NullOr(Schema.String),
  /** Whether secret-backed commands run inside nono. A host setting, kept across accounts. */
  sandbox: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  accounts: Schema.Array(SecretsAccountRecord),
  /** Host fallback save target when a project has no explicit override or associated collection. */
  defaultSaveDestination: Schema.NullOr(ForkSecretsSaveDestination).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** Per-project save destination overrides (`null` disables saving for that project). */
  projectSaveDestinations: Schema.Record(ProjectId, Schema.NullOr(ForkSecretsSaveDestination)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});
export type SecretsFile = typeof SecretsFile.Type;

const EMPTY_SECRETS_FILE: SecretsFile = {
  version: 2,
  cliPath: null,
  sandbox: false,
  accounts: [],
  defaultSaveDestination: null,
  projectSaveDestinations: {},
};

const migrateV1 = (v1: SecretsFileV1): SecretsFile => {
  const hasAccountState =
    v1.account !== null ||
    v1.collections.length > 0 ||
    v1.items.length > 0 ||
    v1.serverUrl !== null ||
    v1.keepUnlocked ||
    v1.saveCollectionId !== null;
  const accounts: ReadonlyArray<SecretsAccountRecord> = hasAccountState
    ? [
        {
          id: DEFAULT_ACCOUNT_ID,
          label: null,
          serverUrl: v1.serverUrl,
          keepUnlocked: v1.keepUnlocked,
          account: v1.account,
          collections: v1.collections,
          items: v1.items,
          lastSyncedAt: v1.lastSyncedAt,
        },
      ]
    : [];
  const defaultSaveDestination =
    hasAccountState && v1.saveCollectionId !== null
      ? { accountId: DEFAULT_ACCOUNT_ID, collectionId: v1.saveCollectionId }
      : null;
  return {
    version: 2,
    cliPath: v1.cliPath,
    sandbox: v1.sandbox,
    accounts,
    defaultSaveDestination,
    projectSaveDestinations: {},
  };
};

const SecretsFileAnyJson = Schema.fromJsonString(Schema.Union([SecretsFile, SecretsFileV1]));
const SecretsFileV2Json = Schema.fromJsonString(SecretsFile);
const decodeSecretsFileAny = Schema.decodeUnknownOption(SecretsFileAnyJson);
const encodeSecretsFile = Schema.encodeSync(SecretsFileV2Json);

const withSuffix = (base: string, suffix: number) => {
  const tail = `_${suffix}`;
  return `${base.slice(0, FORK_SECRET_ALIAS_MAX_LENGTH - tail.length).replace(/_+$/, "")}${tail}`;
};

/** A valid alias for `name` that no other secret in `taken` uses. */
export const uniqueAlias = (name: string, taken: ReadonlySet<string>): string => {
  const derived = forkSecretAliasFromName(name);
  const base = isValidForkSecretAlias(derived)
    ? derived
    : isValidForkSecretAlias(`SECRET_${derived}`.slice(0, FORK_SECRET_ALIAS_MAX_LENGTH))
      ? `SECRET_${derived}`.slice(0, FORK_SECRET_ALIAS_MAX_LENGTH).replace(/_+$/, "")
      : "SECRET";
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = withSuffix(base, suffix);
    if (!taken.has(candidate)) return candidate;
  }
};

/**
 * Items keep their alias and grant by Bitwarden id within an account. New items
 * start with no direct grant (though they inherit grants from any associated collection).
 */
export const mergeSyncedItems = (
  current: ReadonlyArray<ForkSecretItem>,
  synced: ReadonlyArray<BitwardenItem>,
): ReadonlyArray<ForkSecretItem> => {
  const existing = new Map(current.map((item) => [item.itemId, item]));
  const taken = new Set(synced.flatMap((item) => existing.get(item.id)?.alias ?? []));
  return synced
    .map((item): ForkSecretItem => {
      const previous = existing.get(item.id);
      const alias = previous?.alias ?? uniqueAlias(item.name, taken);
      taken.add(alias);
      return {
        itemId: item.id,
        name: item.name,
        kind: item.kind,
        username: item.username,
        collectionIds: item.collectionIds,
        alias,
        grant: previous?.grant ?? [],
      };
    })
    .toSorted(
      (left, right) =>
        left.name.localeCompare(right.name) || left.itemId.localeCompare(right.itemId),
    );
};

/** Selected collections keep their project grants across syncs. */
export const mergeSyncedCollections = (
  current: ReadonlyArray<ForkSecretsCollection>,
  available: ReadonlyArray<ForkSecretsCollection>,
  selectedIds: ReadonlyArray<string>,
): ReadonlyArray<ForkSecretsCollection> => {
  const previousGrants = new Map(
    current.map((collection) => [collection.id, collection.grant] as const),
  );
  const availableById = new Map(available.map((collection) => [collection.id, collection]));
  return selectedIds.flatMap((id) => {
    const found = availableById.get(id);
    if (found === undefined) return [];
    const grant = previousGrants.get(id);
    return [grant === undefined ? found : { ...found, grant }];
  });
};

export const loadSecretsFile = Effect.fn("SecretsState.load")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem.readFileString(filePath).pipe(Effect.option);
  if (Option.isNone(text)) return EMPTY_SECRETS_FILE;
  const decoded = decodeSecretsFileAny(text.value);
  if (Option.isSome(decoded)) {
    return decoded.value.version === 1 ? migrateV1(decoded.value) : decoded.value;
  }
  // Keep the unreadable file for inspection instead of overwriting it on the next save.
  const aside = `${filePath}.corrupt-${yield* Clock.currentTimeMillis}`;
  yield* fileSystem.rename(filePath, aside).pipe(Effect.ignore);
  yield* Effect.logWarning("Moved an unreadable secrets catalog aside and started empty");
  return EMPTY_SECRETS_FILE;
});

export const saveSecretsFile = Effect.fn("SecretsState.save")(function* (
  filePath: string,
  file: SecretsFile,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const directory = path.dirname(filePath);
  const temporary = `${filePath}.${yield* random.uuidV4()}.tmp`;
  yield* Effect.gen(function* () {
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    yield* fileSystem.chmod(directory, 0o700);
    yield* fileSystem.writeFileString(temporary, encodeSecretsFile(file), { mode: 0o600 });
    yield* fileSystem.rename(temporary, filePath);
  }).pipe(
    Effect.catch(() =>
      fileSystem.remove(temporary).pipe(
        Effect.ignore,
        // oxlint-disable-next-line t3code/require-error-cause -- ForkSecretsError is a wire error that carries only a reason code
        Effect.andThen(Effect.fail(new ForkSecretsError({ reason: "persist_failed" }))),
      ),
    ),
  );
});
