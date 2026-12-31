// T3 keeps an isolated BITWARDENCLI_APPDATA_DIR per account (default in <stateDir>/bitwarden-cli,
// added accounts under bitwarden-cli-accounts/<id>) so logins never collide with each other or the
// user's personal `bw`. Secrets reach `bw` only via env vars or stdin; stderr is discarded.
import {
  ForkSecretsError,
  type ForkSecretKind,
  type ForkSecretsFailureReason,
} from "@t3tools/contracts/fork/secrets";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem timestamps lack nanosecond precision.
import * as NodeFSP from "node:fs/promises";

import * as ServerConfig from "../../config.ts";
import * as ManagedBinary from "../managedBinary.ts";
import { collectBounded } from "./boundedOutput.ts";
import { DEFAULT_ACCOUNT_ID } from "./SecretsState.ts";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_ITEMS = 64;
const MAX_CACHED_ITEM_BYTES = 256 * 1024;
const LOCAL_TIMEOUT = Duration.seconds(30);
// Sign-in and sync talk to the Bitwarden server.
const NETWORK_TIMEOUT = Duration.seconds(90);
const ID_PATTERN = /^[0-9a-fA-F-]{16,128}$/;
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const VERSION_PATTERN = /^\d{4}\.\d{1,2}\.\d+(?:[-+.][0-9A-Za-z.-]+)?$/;
const MAX_TEXT_LENGTH = 1024;
const SYSTEM_DIRECTORIES = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/snap/bin"];

/**
 * The official release T3 installs. Pinned, with GitHub's SHA-256 digests, so
 * a new `bw` reaches hosts only through a reviewed change here.
 */
export const MANAGED_CLI_VERSION = "2026.10.0";

const official = (file: string, bytes: number, sha256: string): ManagedBinary.PinnedRelease => ({
  version: MANAGED_CLI_VERSION,
  url: `https://github.com/bitwarden/clients/releases/download/cli-v${MANAGED_CLI_VERSION}/${file}`,
  bytes,
  sha256,
});

const OFFICIAL_RELEASES: Readonly<Partial<Record<string, ManagedBinary.PinnedRelease>>> = {
  "darwin-arm64": official(
    `bw-macos-arm64-${MANAGED_CLI_VERSION}.zip`,
    41_866_176,
    "062c880508678b8d936ab2522a3a1e92d60f52b5c534e71406e9b47329e95207",
  ),
  "darwin-x64": official(
    `bw-macos-${MANAGED_CLI_VERSION}.zip`,
    44_139_200,
    "39602a597ca63127c22ee3844546f3fe06079e4f67be7b9a7ea4e30ede8721d0",
  ),
  "linux-arm64": official(
    `bw-linux-arm64-${MANAGED_CLI_VERSION}.zip`,
    44_318_274,
    "2fe9d8a18dc4c35ea2f9e3e42a4021f14f129ef47e80b6cea1e3b34176f1583a",
  ),
  "linux-x64": official(
    `bw-linux-${MANAGED_CLI_VERSION}.zip`,
    45_806_876,
    "269b67559caab860d1737f7554b32bdb8be9285d5689fee55193c137a0df9973",
  ),
  "win32-x64": official(
    `bw-windows-${MANAGED_CLI_VERSION}.zip`,
    39_075_364,
    "7b4528962fa1dccc6fdb9ddbec57981004bb6146dedbb5c4c2637756376818e7",
  ),
};

/** Replaces the official release, for tests that install from a local archive. */
export const ManagedCliReleaseOverride = Context.Reference<ManagedBinary.PinnedRelease | null>(
  "t3/fork/secrets/BitwardenCli/ManagedCliReleaseOverride",
  { defaultValue: () => null },
);

export interface BitwardenExecutable {
  readonly path: string;
  readonly version: string;
  /** Whether this is the copy T3 installed. */
  readonly managed: boolean;
}

export type BitwardenCliResolution =
  | { readonly _tag: "Found"; readonly executable: BitwardenExecutable }
  | { readonly _tag: "Missing" }
  /** A `bw-data` folder beside the executable overrides `BITWARDENCLI_APPDATA_DIR`. */
  | { readonly _tag: "Unusable"; readonly path: string };

export interface BitwardenAccountStatus {
  readonly state: "unauthenticated" | "locked" | "unlocked";
  readonly email: string | null;
  readonly serverUrl: string | null;
}

export interface BitwardenOrganization {
  readonly id: string;
  readonly name: string;
}

export interface BitwardenCollection {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
}

export interface BitwardenFolder {
  readonly id: string;
  readonly name: string;
}

export interface BitwardenItem {
  readonly id: string;
  readonly name: string;
  readonly kind: ForkSecretKind;
  readonly username: string | null;
  readonly collectionIds: ReadonlyArray<string>;
}

export interface BitwardenSecret {
  readonly kind: ForkSecretKind;
  readonly value: Redacted.Redacted<string>;
  /** Live collection ids from `bw get item`, used to verify inherited grants against fresh membership. */
  readonly collectionIds?: ReadonlyArray<string>;
  /** Observed `data.json` stamp when this secret was fetched or read from cache. */
  readonly vaultStamp?: string | null;
}

export type BitwardenSession = Redacted.Redacted<string>;

export class BitwardenCli extends Context.Service<
  BitwardenCli,
  {
    /** Legacy default data directory (`<stateDir>/bitwarden-cli`). */
    readonly dataDirectory: string;
    /** Isolated `BITWARDENCLI_APPDATA_DIR` for a configured account id. */
    readonly dataDirectoryForAccount: (accountId: string) => string;
    /** Deletes an account's fork-owned data directory; refuses paths outside T3's Bitwarden folders. */
    readonly removeAccountDataDirectory: (
      accountId: string,
    ) => Effect.Effect<void, ForkSecretsError>;
    /** The version `install` provides on this host; null where T3 can't install one. */
    readonly installVersion: string | null;
    readonly resolve: (configuredPath: string | null) => Effect.Effect<BitwardenCliResolution>;
    /** Downloads, verifies, and installs the pinned official `bw`, replacing an older copy. */
    readonly install: Effect.Effect<BitwardenExecutable, ForkSecretsError>;
    readonly status: (
      cli: BitwardenExecutable,
      session: BitwardenSession | null,
      dataDirectory: string,
    ) => Effect.Effect<BitwardenAccountStatus, ForkSecretsError>;
    readonly configServer: (
      cli: BitwardenExecutable,
      serverUrl: string,
      dataDirectory: string,
    ) => Effect.Effect<void, ForkSecretsError>;
    readonly unlock: (
      cli: BitwardenExecutable,
      password: Redacted.Redacted<string>,
      dataDirectory: string,
    ) => Effect.Effect<BitwardenSession, ForkSecretsError>;
    readonly lock: (
      cli: BitwardenExecutable,
      session: BitwardenSession,
      dataDirectory: string,
    ) => Effect.Effect<void, ForkSecretsError>;
    readonly logout: (
      cli: BitwardenExecutable,
      dataDirectory: string,
    ) => Effect.Effect<void, ForkSecretsError>;
    readonly sync: (
      cli: BitwardenExecutable,
      session: BitwardenSession,
      dataDirectory: string,
    ) => Effect.Effect<void, ForkSecretsError>;
    readonly listOrganizations: (
      cli: BitwardenExecutable,
      session: BitwardenSession,
      dataDirectory: string,
    ) => Effect.Effect<ReadonlyArray<BitwardenOrganization>, ForkSecretsError>;
    readonly listCollections: (
      cli: BitwardenExecutable,
      session: BitwardenSession,
      dataDirectory: string,
    ) => Effect.Effect<ReadonlyArray<BitwardenCollection>, ForkSecretsError>;
    readonly listFolders: (
      cli: BitwardenExecutable,
      session: BitwardenSession,
      dataDirectory: string,
    ) => Effect.Effect<ReadonlyArray<BitwardenFolder>, ForkSecretsError>;
    readonly listItems: (
      cli: BitwardenExecutable,
      session: BitwardenSession,
      targets: {
        readonly collectionIds: ReadonlyArray<string>;
        readonly folderIds: ReadonlyArray<string>;
      },
      dataDirectory: string,
    ) => Effect.Effect<ReadonlyArray<BitwardenItem>, ForkSecretsError>;
    /** Current file stamp for an account's `data.json`, used to detect external lock or sync. */
    readonly vaultStamp: (dataDirectory: string) => Effect.Effect<string | null>;
    readonly getSecret: (
      cli: BitwardenExecutable,
      session: BitwardenSession,
      input: {
        readonly itemId: string;
        readonly allowedCollectionIds: ReadonlyArray<string>;
        readonly allowedFolderIds: ReadonlyArray<string>;
        readonly dataDirectory: string;
      },
    ) => Effect.Effect<BitwardenSecret, ForkSecretsError>;
    /** Creates a login or secure note in an organization collection or personal folder and returns its id. */
    readonly createItem: (
      cli: BitwardenExecutable,
      session: BitwardenSession,
      input: {
        readonly kind: "login" | "note";
        readonly name: string;
        readonly username: string | null;
        readonly value: Redacted.Redacted<string>;
        readonly destination:
          | {
              readonly kind: "collection";
              readonly organizationId: string;
              readonly collectionId: string;
            }
          | {
              readonly kind: "folder";
              readonly folderId: string;
            };
        readonly dataDirectory: string;
      },
    ) => Effect.Effect<string, ForkSecretsError>;
  }
>()("t3/fork/secrets/BitwardenCli") {}

const failure = (reason: ForkSecretsFailureReason) => new ForkSecretsError({ reason });

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Decode errors quote their input, and `bw` output can hold item values, so both are dropped.
const parseJson = (bytes: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => failure("bad_response"),
  }).pipe(
    Effect.flatMap((text) => decodeJson(text)),
    Effect.mapError(() => failure("bad_response")),
  );

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const optionalText = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 && !value.includes("\0")
    ? value.slice(0, MAX_TEXT_LENGTH)
    : null;

const providerId = (value: unknown): Effect.Effect<string, ForkSecretsError> =>
  typeof value === "string" && ID_PATTERN.test(value)
    ? Effect.succeed(value)
    : Effect.fail(failure("bad_response"));

const optionalProviderId = (value: unknown): Effect.Effect<string | null, ForkSecretsError> =>
  value === null || value === undefined || value === "" ? Effect.succeed(null) : providerId(value);

const providerIds = (value: unknown): Effect.Effect<ReadonlyArray<string>, ForkSecretsError> =>
  value === null || value === undefined
    ? Effect.succeed([])
    : Array.isArray(value)
      ? Effect.forEach(value, providerId).pipe(Effect.map((ids) => [...new Set(ids)].toSorted()))
      : Effect.fail(failure("bad_response"));

const parseArray = (bytes: Uint8Array): Effect.Effect<ReadonlyArray<unknown>, ForkSecretsError> =>
  parseJson(bytes).pipe(Effect.filterOrFail(Array.isArray, () => failure("bad_response")));

const parseRecord = (bytes: Uint8Array): Effect.Effect<Record<string, unknown>, ForkSecretsError> =>
  parseJson(bytes).pipe(
    Effect.flatMap((value) => {
      const record = asRecord(value);
      return record ? Effect.succeed(record) : Effect.fail(failure("bad_response"));
    }),
  );

const itemKind = (type: unknown): ForkSecretKind | undefined =>
  type === 1 ? "login" : type === 2 ? "note" : type === 5 ? "ssh_key" : undefined;

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const installServices = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
  >();
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  // npm's `bw.cmd` needs a shell to start, so Windows looks for `bw.exe` only.
  const executableName = windows ? "bw.exe" : "bw";
  const dataDirectory = path.join(config.stateDir, "bitwarden-cli");
  const accountsBaseDirectory = path.join(config.stateDir, "bitwarden-cli-accounts");
  const managedPath = path.join(config.stateDir, "fork", "bin", executableName);
  const release =
    (yield* ManagedCliReleaseOverride) ??
    OFFICIAL_RELEASES[`${platform}-${yield* HostProcess.Architecture}`] ??
    null;
  // One `bw` at a time per data directory: concurrent runs race on that account's data.json.
  const directoryLocks = new Map<string, Semaphore.Semaphore>();
  type CachedItem = {
    readonly kind: ForkSecretKind;
    readonly value: Redacted.Redacted<string>;
    readonly collectionIds: ReadonlyArray<string>;
    readonly folderId: string | null;
  };
  const caches = new Map<
    string,
    {
      readonly stamp: string;
      readonly sessions: WeakMap<BitwardenSession, Map<string, CachedItem>>;
    }
  >();
  const vaultStamp = (directory: string) =>
    Effect.tryPromise({
      try: async () => {
        const file = path.join(directory, "data.json");
        await NodeFSP.access(file, NodeFSP.constants.R_OK);
        const info = await NodeFSP.stat(file, { bigint: true });
        return info.isFile()
          ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":")
          : null;
      },
      catch: () => failure("cli_failed"),
    }).pipe(Effect.orElseSucceed(() => null));

  const probeLock = yield* Semaphore.make(1);
  const versions = yield* Ref.make(
    new Map<string, { readonly identity: string; readonly version: string }>(),
  );

  const lockForDirectory = (dir: string) => {
    let lock = directoryLocks.get(dir);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      directoryLocks.set(dir, lock);
    }
    return lock;
  };

  const dataDirectoryForAccount = (accountId: string): string => {
    if (accountId === DEFAULT_ACCOUNT_ID) return dataDirectory;
    if (!ACCOUNT_ID_PATTERN.test(accountId)) {
      throw new Error(`Invalid Bitwarden account id: ${accountId}`);
    }
    return path.join(accountsBaseDirectory, accountId);
  };

  const removeAccountDataDirectory = (accountId: string) => {
    const dir =
      accountId === DEFAULT_ACCOUNT_ID
        ? dataDirectory
        : ACCOUNT_ID_PATTERN.test(accountId)
          ? path.join(accountsBaseDirectory, accountId)
          : null;
    if (dir === null) return Effect.void;
    return lockForDirectory(dir).withPermits(1)(
      Effect.sync(() => caches.delete(dir)).pipe(
        Effect.andThen(fileSystem.remove(dir, { recursive: true, force: true })),
        Effect.mapError(() => failure("persist_failed")),
      ),
    );
  };

  const environment = Effect.fn("BitwardenCli.environment")(function* (
    dir: string,
    extra: Readonly<Record<string, string>>,
  ) {
    const host = yield* HostProcess.Environment;
    const base: Record<string, string> = {};
    for (const [name, value] of Object.entries(host)) {
      if (value === undefined || name.startsWith("BW_") || name.startsWith("BITWARDENCLI_")) {
        continue;
      }
      base[name] = value;
    }
    return { ...base, BITWARDENCLI_APPDATA_DIR: dir, ...extra };
  });

  const ensureDataDirectory = (dir: string) =>
    fileSystem.makeDirectory(dir, { recursive: true }).pipe(
      Effect.andThen(fileSystem.chmod(dir, 0o700)),
      Effect.mapError(() => failure("persist_failed")),
    );

  const spawnCollect = (
    executable: string,
    args: ReadonlyArray<string>,
    env: Record<string, string>,
    timeout: Duration.Duration,
    stdin?: Uint8Array,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(executable, args, {
            env,
            extendEnv: false,
            stdin: stdin === undefined ? "ignore" : Stream.make(stdin),
            forceKillAfter: Duration.seconds(2),
          }),
        );
        const [stdout] = yield* Effect.all(
          [collectBounded(handle.stdout, MAX_OUTPUT_BYTES), Stream.runDrain(handle.stderr)],
          { concurrency: "unbounded" },
        );
        const exitCode = yield* handle.exitCode;
        return { stdout, exitCode };
      }),
    ).pipe(
      Effect.timeoutOption(timeout),
      // Spawn failures and signal exits carry no secret but say nothing actionable either.
      Effect.catchDefect(() => Effect.fail(failure("cli_failed"))),
      Effect.mapError(() => failure("cli_failed")),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(failure("timeout")),
          onSome: Effect.succeed,
        }),
      ),
    );

  const invokeLocked = Effect.fn("BitwardenCli.invokeLocked")(function* (
    cli: BitwardenExecutable,
    args: ReadonlyArray<string>,
    options: {
      readonly dataDirectory: string;
      readonly onFailure: ForkSecretsFailureReason;
      readonly session?: BitwardenSession | null;
      readonly env?: Readonly<Record<string, string>>;
      readonly stdin?: Uint8Array;
      readonly timeout?: Duration.Duration;
    },
  ) {
    if (args[0] !== "get" && args[0] !== "status" && args[0] !== "list") {
      caches.delete(options.dataDirectory);
    }
    yield* ensureDataDirectory(options.dataDirectory);
    const env = yield* environment(options.dataDirectory, {
      ...(options.session ? { BW_SESSION: Redacted.value(options.session) } : {}),
      ...options.env,
    });
    const result = yield* spawnCollect(
      cli.path,
      ["--nointeraction", ...args],
      env,
      options.timeout ?? LOCAL_TIMEOUT,
      options.stdin,
    );
    if (result.stdout.overflow) return yield* failure("bad_response");
    if (result.exitCode !== 0) {
      if (options.onFailure === "locked") caches.delete(options.dataDirectory);
      return yield* failure(options.onFailure);
    }
    return result.stdout.bytes;
  });

  const invoke = (...args: Parameters<typeof invokeLocked>) =>
    lockForDirectory(args[2].dataDirectory).withPermits(1)(invokeLocked(...args));

  const probeVersion = Effect.fn("BitwardenCli.probeVersion")(
    function* (executable: string) {
      const env = yield* environment(dataDirectory, {});
      const result = yield* spawnCollect(executable, ["--version"], env, Duration.seconds(15)).pipe(
        Effect.option,
      );
      if (Option.isNone(result) || result.value.exitCode !== 0) return null;
      const version = new TextDecoder().decode(result.value.stdout.bytes).trim();
      return VERSION_PATTERN.test(version) ? version : null;
    },
    (effect) => probeLock.withPermits(1)(effect),
  );

  const inspect = Effect.fn("BitwardenCli.inspect")(function* (candidate: string) {
    if (!path.isAbsolute(candidate)) return null;
    const info = yield* fileSystem.stat(candidate).pipe(Effect.option);
    // Windows has no execute bit; there only `.exe` files run.
    const runnable = windows
      ? candidate.toLowerCase().endsWith(".exe")
      : Option.isSome(info) && (info.value.mode & 0o111) !== 0;
    if (Option.isNone(info) || info.value.type !== "File" || !runnable) return null;
    const realPath = yield* fileSystem
      .realPath(candidate)
      .pipe(Effect.orElseSucceed(() => candidate));
    const portable = yield* fileSystem
      .exists(path.join(path.dirname(realPath), "bw-data"))
      .pipe(Effect.orElseSucceed(() => false));
    if (portable) return { _tag: "Unusable", path: realPath } satisfies BitwardenCliResolution;
    const identity = `${info.value.size}:${Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0}`;
    const cached = (yield* Ref.get(versions)).get(realPath);
    const version = cached?.identity === identity ? cached.version : yield* probeVersion(realPath);
    if (version === null) return null;
    yield* Ref.update(versions, (current) => new Map(current).set(realPath, { identity, version }));
    return {
      _tag: "Found",
      executable: { path: realPath, version, managed: false },
    } satisfies BitwardenCliResolution;
  });

  const resolve = Effect.fn("BitwardenCli.resolve")(function* (configuredPath: string | null) {
    if (configuredPath !== null) {
      return (yield* inspect(configuredPath)) ?? ({ _tag: "Missing" } as const);
    }
    const managed = yield* inspect(managedPath);
    if (managed?._tag === "Found") {
      return { ...managed, executable: { ...managed.executable, managed: true } };
    }
    const host = yield* HostProcess.Environment;
    // Windows variable names are case-insensitive; `Path` is common there.
    const pathVariable = windows
      ? Object.entries(host).find(([name]) => name.toUpperCase() === "PATH")?.[1]
      : host.PATH;
    const directories = [
      ...(pathVariable ?? "").split(windows ? ";" : ":").filter((entry) => entry.length > 0),
      ...(windows ? [] : SYSTEM_DIRECTORIES),
    ];
    let unusable: BitwardenCliResolution | undefined;
    for (const directory of new Set(directories)) {
      const resolution = yield* inspect(path.join(directory, executableName));
      if (resolution?._tag === "Found") return resolution;
      unusable ??= resolution ?? undefined;
    }
    return unusable ?? ({ _tag: "Missing" } as const);
  });

  const status: BitwardenCli["Service"]["status"] = Effect.fn("BitwardenCli.status")(
    function* (cli, session, dir) {
      const record = yield* parseRecord(
        yield* invoke(cli, ["status"], {
          dataDirectory: dir,
          onFailure: "cli_failed",
          session,
        }),
      );
      const state =
        record.status === "unauthenticated" ||
        record.status === "locked" ||
        record.status === "unlocked"
          ? record.status
          : undefined;
      if (state === undefined) return yield* failure("bad_response");
      return {
        state,
        email: optionalText(record.userEmail),
        serverUrl: optionalText(record.serverUrl),
      };
    },
  );

  const unlock: BitwardenCli["Service"]["unlock"] = Effect.fn("BitwardenCli.unlock")(
    function* (cli, password, dir) {
      if (Redacted.value(password).length === 0) return yield* failure("unlock_failed");
      const variable = `T3_BW_PASSWORD_${(yield* random.uuidV4())
        .replaceAll("-", "")
        .toUpperCase()}`;
      const output = yield* invoke(cli, ["unlock", "--raw", "--passwordenv", variable], {
        dataDirectory: dir,
        onFailure: "unlock_failed",
        env: { [variable]: Redacted.value(password) },
      });
      const session = new TextDecoder().decode(output).trim();
      if (session.length < 16 || session.length > 4096 || /\s/.test(session)) {
        return yield* failure("bad_response");
      }
      return Redacted.make(session);
    },
  );

  const listItems: BitwardenCli["Service"]["listItems"] = Effect.fn("BitwardenCli.listItems")(
    function* (cli, session, targets, dir) {
      const wantedCollections = new Set(targets.collectionIds);
      const wantedFolders = new Set(targets.folderIds);
      const queries = [
        ...[...wantedCollections].map((id) => ({
          flag: "--collectionid" as const,
          id,
          source: "collection" as const,
        })),
        ...[...wantedFolders].map((id) => ({
          flag: "--folderid" as const,
          id,
          source: "folder" as const,
        })),
      ];
      const items = new Map<string, BitwardenItem>();
      for (const query of queries) {
        const entries = yield* parseArray(
          yield* invoke(cli, ["list", "items", query.flag, query.id], {
            dataDirectory: dir,
            onFailure: "locked",
            session,
          }),
        );
        for (const entry of entries) {
          const record = asRecord(entry);
          if (record === undefined) return yield* failure("bad_response");
          const kind = itemKind(record.type);
          if (kind === undefined) continue;
          const id = yield* providerId(record.id);
          const itemCollections = yield* providerIds(record.collectionIds);
          const itemFolder = yield* optionalProviderId(record.folderId);
          const matched =
            query.source === "collection"
              ? itemCollections.some((candidate) => wantedCollections.has(candidate))
              : itemFolder !== null && wantedFolders.has(itemFolder);
          if (!matched) continue;
          const containerIds = [
            ...new Set([
              ...itemCollections,
              ...(itemFolder !== null && wantedFolders.has(itemFolder) ? [itemFolder] : []),
            ]),
          ].toSorted();
          const existing = items.get(id);
          items.set(id, {
            id,
            name: optionalText(record.name) ?? "Untitled item",
            kind,
            username: kind === "login" ? optionalText(asRecord(record.login)?.username) : null,
            collectionIds:
              existing === undefined
                ? containerIds
                : [...new Set([...existing.collectionIds, ...containerIds])].toSorted(),
          });
        }
      }
      return [...items.values()].toSorted(
        (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
      );
    },
  );

  const getSecret: BitwardenCli["Service"]["getSecret"] = Effect.fn("BitwardenCli.getSecret")(
    function* (cli, session, input) {
      if (!ID_PATTERN.test(input.itemId)) return yield* failure("item_not_found");
      const { dataDirectory: dir, itemId } = input;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const before = yield* vaultStamp(dir);
        if (caches.get(dir)?.stamp !== before) caches.delete(dir);
        const cached = caches.get(dir)?.sessions.get(session)?.get(itemId);
        const bytes = cached
          ? null
          : yield* invokeLocked(cli, ["get", "item", itemId], {
              dataDirectory: dir,
              onFailure: "locked",
              session,
            });
        const record = bytes && (yield* parseRecord(bytes));
        const collectionIds = cached?.collectionIds ?? (yield* providerIds(record?.collectionIds));
        const folderId = cached ? cached.folderId : yield* optionalProviderId(record?.folderId);
        const matchedCollection = collectionIds.some((id) =>
          input.allowedCollectionIds.includes(id),
        );
        const matchedFolder = folderId !== null && input.allowedFolderIds.includes(folderId);
        if (!matchedCollection && !matchedFolder) {
          return yield* failure("item_not_found");
        }
        let resolvedItem: CachedItem;
        let observedStamp = before;
        if (cached) {
          resolvedItem = cached;
        } else {
          const kind = itemKind(record?.type);
          if (kind === undefined) return yield* failure("item_not_found");
          const raw =
            kind === "login"
              ? asRecord(record?.login)?.password
              : kind === "note"
                ? record?.notes
                : asRecord(record?.sshKey)?.privateKey;
          if (typeof raw !== "string" || raw.length === 0) return yield* failure("item_empty");
          resolvedItem = { kind, value: Redacted.make(raw), collectionIds, folderId };
          // A write during the fetch could be an external lock or sync. Discard and retry once
          // so a stale pre-lock result is never returned or bound to the new file stamp.
          const after = yield* vaultStamp(dir);
          if (after === null || before !== after) {
            caches.delete(dir);
            if (attempt === 0) continue;
            return yield* failure("cli_failed");
          }
          observedStamp = after;
          if (bytes && bytes.byteLength <= MAX_CACHED_ITEM_BYTES) {
            const cache = caches.get(dir) ?? {
              stamp: after,
              sessions: new WeakMap<BitwardenSession, Map<string, CachedItem>>(),
            };
            const items = cache.sessions.get(session) ?? new Map<string, CachedItem>();
            if (items.size >= MAX_CACHED_ITEMS) items.delete(items.keys().next().value!);
            items.set(itemId, resolvedItem);
            cache.sessions.set(session, items);
            caches.set(dir, cache);
          }
        }
        const liveContainerIds = [
          ...new Set([...collectionIds, ...(matchedFolder ? [folderId] : [])]),
        ].toSorted();
        return {
          kind: resolvedItem.kind,
          value: resolvedItem.value,
          collectionIds: liveContainerIds,
          vaultStamp: observedStamp,
        };
      }
      return yield* failure("cli_failed");
    },
    (effect, _cli, _session, input) => lockForDirectory(input.dataDirectory).withPermits(1)(effect),
  );

  const install: BitwardenCli["Service"]["install"] = Effect.gen(function* () {
    if (release === null) return yield* failure("install_unsupported");
    // The release zips hold one regular file, `bw` or `bw.exe`.
    yield* ManagedBinary.installPinnedRelease({
      release,
      target: managedPath,
      extract: ManagedBinary.singleFileZip(executableName),
      probeVersion,
    }).pipe(
      Effect.provide(installServices),
      Effect.mapError(() => failure("install_failed")),
    );
    const installed = yield* inspect(managedPath);
    if (installed?._tag !== "Found") return yield* failure("install_failed");
    return { ...installed.executable, managed: true };
  }).pipe(Effect.withSpan("BitwardenCli.install"));

  return BitwardenCli.of({
    dataDirectory,
    dataDirectoryForAccount,
    removeAccountDataDirectory,
    installVersion: release?.version ?? null,
    resolve,
    install,
    status,
    configServer: Effect.fn("BitwardenCli.configServer")(function* (cli, serverUrl, dir) {
      yield* invoke(cli, ["config", "server", serverUrl], {
        dataDirectory: dir,
        onFailure: "cli_failed",
      });
    }),
    unlock,
    lock: Effect.fn("BitwardenCli.lock")(function* (cli, session, dir) {
      yield* invoke(cli, ["lock"], { dataDirectory: dir, onFailure: "cli_failed", session });
    }),
    logout: Effect.fn("BitwardenCli.logout")(function* (cli, dir) {
      yield* invoke(cli, ["logout"], { dataDirectory: dir, onFailure: "cli_failed" });
    }),
    sync: Effect.fn("BitwardenCli.sync")(function* (cli, session, dir) {
      yield* invoke(cli, ["sync"], {
        dataDirectory: dir,
        onFailure: "cli_failed",
        session,
        timeout: NETWORK_TIMEOUT,
      });
    }),
    listOrganizations: Effect.fn("BitwardenCli.listOrganizations")(function* (cli, session, dir) {
      const entries = yield* parseArray(
        yield* invoke(cli, ["list", "organizations"], {
          dataDirectory: dir,
          onFailure: "locked",
          session,
        }),
      );
      return yield* Effect.forEach(entries, (entry) => {
        const record = asRecord(entry);
        return record === undefined
          ? Effect.fail(failure("bad_response"))
          : providerId(record.id).pipe(
              Effect.map((id) => ({ id, name: optionalText(record.name) ?? "Organization" })),
            );
      });
    }),
    listCollections: Effect.fn("BitwardenCli.listCollections")(function* (cli, session, dir) {
      const entries = yield* parseArray(
        yield* invoke(cli, ["list", "collections"], {
          dataDirectory: dir,
          onFailure: "locked",
          session,
        }),
      );
      const collections = yield* Effect.forEach(entries, (entry) => {
        const record = asRecord(entry);
        return record === undefined
          ? Effect.fail(failure("bad_response"))
          : Effect.all({
              id: providerId(record.id),
              organizationId: providerId(record.organizationId),
              name: Effect.succeed(optionalText(record.name) ?? "Untitled collection"),
            });
      });
      return collections.toSorted(
        (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
      );
    }),
    listFolders: Effect.fn("BitwardenCli.listFolders")(function* (cli, session, dir) {
      const entries = yield* parseArray(
        yield* invoke(cli, ["list", "folders"], {
          dataDirectory: dir,
          onFailure: "locked",
          session,
        }),
      );
      const folders: Array<BitwardenFolder> = [];
      for (const entry of entries) {
        const record = asRecord(entry);
        if (record === undefined) return yield* failure("bad_response");
        // Bitwarden includes a synthetic "No Folder" entry with id `""` (or `null` in older CLIs).
        const id = yield* optionalProviderId(record.id);
        if (id === null) continue;
        folders.push({ id, name: optionalText(record.name) ?? "Untitled folder" });
      }
      return folders.toSorted(
        (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
      );
    }),
    listItems,
    vaultStamp,
    getSecret,
    createItem: Effect.fn("BitwardenCli.createItem")(function* (cli, session, input) {
      const value = Redacted.value(input.value);
      const item = {
        type: input.kind === "login" ? 1 : 2,
        name: input.name,
        favorite: false,
        ...(input.destination.kind === "folder"
          ? {
              organizationId: null,
              folderId: input.destination.folderId,
              collectionIds: null,
            }
          : {
              organizationId: input.destination.organizationId,
              collectionIds: [input.destination.collectionId],
            }),
        ...(input.kind === "login"
          ? { notes: null, login: { username: input.username, password: value, uris: [] } }
          : { notes: value, secureNote: { type: 0 } }),
      };
      // `bw create item` reads the encoded item from stdin, keeping the value out of arguments.
      const encoded = Buffer.from(encodeJson(item), "utf8").toString("base64");
      const record = yield* parseRecord(
        yield* invoke(cli, ["create", "item"], {
          dataDirectory: input.dataDirectory,
          onFailure: "save_failed",
          session,
          stdin: new TextEncoder().encode(encoded),
          timeout: NETWORK_TIMEOUT,
        }),
      );
      return yield* providerId(record.id);
    }),
  });
});

export const layer = Layer.effect(BitwardenCli, make);
