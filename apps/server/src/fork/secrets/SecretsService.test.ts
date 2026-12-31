// oxlint-disable effecttsgo/node-builtin-import -- pinning test archives needs a synchronous digest, and
// signing in runs the shown command in a shell.
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type ForkSecretsAccountState,
  type ForkSecretsState,
} from "@t3tools/contracts/fork/secrets";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ManagedBinary from "../managedBinary.ts";
import * as BitwardenCli from "./BitwardenCli.ts";
import * as DockerRunner from "./DockerRunner.ts";
import { installFakeDocker, readFakeDocker } from "./fakeDocker.testkit.ts";
import {
  BILLING_COLLECTION_ID,
  DEPLOY_TOKEN,
  FAKE_BW_SCRIPT,
  makeZip,
  readFakeVault,
  INFRA_COLLECTION_ID,
  PROD_DB_ITEM_ID,
  PROD_DB_PASSWORD,
  defaultVault,
  installFakeBitwarden,
  readInvocations,
  writeFakeVault,
  type FakeVault,
} from "./fakeBitwardenCli.testkit.ts";
import * as Nono from "./Nono.ts";
import { FAKE_NONO_SCRIPT, makeTarGz, readFakeNonoRun, writeFakeNono } from "./fakeNono.testkit.ts";
import * as SecretsService from "./SecretsService.ts";
import { DEFAULT_ACCOUNT_ID, loadSecretsFile } from "./SecretsState.ts";
import * as SecureExec from "./SecureExec.ts";

const projectA = ProjectId.make("project-a");
const isSecureCommandError = Schema.is(SecretsService.SecureCommandError);
const projectB = ProjectId.make("project-b");

const httpServing = (files: ReadonlyMap<string, Uint8Array>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const body = files.get(request.url);
        return HttpClientResponse.fromWeb(
          request,
          body === undefined
            ? new Response(null, { status: 404 })
            : new Response(Buffer.from(body)),
        );
      }),
    ),
  );

const noDownloads = httpServing(new Map());

// Node, for the fake `bw`, and system tools only: no nono a developer installed is found.
const hermeticPath = [
  NodePath.dirname(process.execPath),
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
].join(":");
const hermeticHost = Layer.succeed(HostProcess.Environment, { ...process.env, PATH: hermeticPath });

const memorySecretStore = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const stored = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromNullishOr(stored.get(name))),
    set: (name, value) => Effect.sync(() => void stored.set(name, value)),
    create: (name, value) => Effect.sync(() => void stored.set(name, value)),
    getOrCreateRandom: (name) => Effect.sync(() => stored.get(name) ?? new Uint8Array(32)),
    remove: (name) => Effect.sync(() => void stored.delete(name)),
  });
});

const layerWith = (exec: Layer.Layer<SecureExec.SecureExec, never, never>) =>
  SecretsService.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(BitwardenCli.layer, DockerRunner.layer, Nono.layer, exec)),
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-secrets-" }),
        memorySecretStore,
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer, noDownloads, hermeticHost),
    ),
  );

const layerReal = SecretsService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(BitwardenCli.layer, DockerRunner.layer, Nono.layer, SecureExec.layer),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-secrets-" }),
      memorySecretStore,
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer, noDownloads, hermeticHost),
  ),
);

type PausableOperation = "getSecret" | "status" | "configServer" | "listCollections" | "listItems";

/** Holds the next call to one `bw` operation until the test releases it. */
class CliPause extends Context.Service<
  CliPause,
  {
    readonly arm: (operation: PausableOperation) => Effect.Effect<void>;
    readonly reached: Effect.Effect<void>;
    readonly release: Effect.Effect<void>;
  }
>()("t3/fork/secrets/SecretsService.test/CliPause") {}

const layerPausableCli = Layer.effectContext(
  Effect.gen(function* () {
    const real = yield* BitwardenCli.BitwardenCli;
    const armed = yield* Ref.make<PausableOperation | null>(null);
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const pausable = <A, E>(operation: PausableOperation, run: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const hit = yield* Ref.modify(armed, (current) =>
          current === operation ? [true, null] : [false, current],
        );
        if (hit) {
          yield* Deferred.succeed(reached, undefined);
          yield* Deferred.await(release);
        }
        return yield* run;
      });
    return Context.make(
      BitwardenCli.BitwardenCli,
      BitwardenCli.BitwardenCli.of({
        ...real,
        getSecret: (...args) =>
          real.getSecret(...args).pipe(Effect.tap(() => pausable("getSecret", Effect.void))),
        status: (cli, session, dir) => pausable("status", real.status(cli, session, dir)),
        configServer: (cli, serverUrl, dir) =>
          pausable("configServer", real.configServer(cli, serverUrl, dir)),
        listCollections: (cli, session, dir) =>
          pausable("listCollections", real.listCollections(cli, session, dir)),
        listItems: (cli, session, targets, dir) =>
          pausable("listItems", real.listItems(cli, session, targets, dir)),
      }),
    ).pipe(
      Context.add(
        CliPause,
        CliPause.of({
          arm: (operation) => Ref.set(armed, operation),
          reached: Deferred.await(reached),
          release: Deferred.succeed(release, undefined).pipe(Effect.asVoid),
        }),
      ),
    );
  }),
).pipe(Layer.provide(BitwardenCli.layer));

const layerPausable = SecretsService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(layerPausableCli, DockerRunner.layer, Nono.layer, SecureExec.layer),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-secrets-" }),
      memorySecretStore,
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer, noDownloads, hermeticHost),
  ),
);

const secretStoreFailingRemove = Layer.effect(
  ServerSecretStore.ServerSecretStore,
  Effect.gen(function* () {
    const memory = yield* ServerSecretStore.ServerSecretStore;
    return ServerSecretStore.ServerSecretStore.of({
      ...memory,
      remove: (name) =>
        Effect.fail(new ServerSecretStore.SecretStoreRemoveError({ resource: name, cause: null })),
    });
  }),
).pipe(Layer.provide(memorySecretStore));

const layerFailingRemove = SecretsService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(BitwardenCli.layer, DockerRunner.layer, Nono.layer, SecureExec.layer),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-secrets-" }),
      secretStoreFailingRemove,
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer, noDownloads, hermeticHost),
  ),
);

const RELEASE_URL = "https://downloads.example.test/bw-test.zip";

/** Installs come from `archive`, pinned like the official release unless `release` overrides it. */
const layerInstalling = (archive: Uint8Array, release: Partial<ManagedBinary.PinnedRelease> = {}) =>
  SecretsService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(BitwardenCli.layer, DockerRunner.layer, Nono.layer, SecureExec.layer),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-secrets-" }),
        memorySecretStore,
        Layer.succeed(BitwardenCli.ManagedCliReleaseOverride, {
          version: BitwardenCli.MANAGED_CLI_VERSION,
          url: RELEASE_URL,
          bytes: archive.byteLength,
          sha256: NodeCrypto.createHash("sha256").update(archive).digest("hex"),
          ...release,
        }),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        EffectNodeCrypto.layer,
        hermeticHost,
        httpServing(new Map([[RELEASE_URL, archive]])),
      ),
    ),
  );

const fakeCliArchive = makeZip([{ name: "bw", data: new TextEncoder().encode(FAKE_BW_SCRIPT) }]);

const NONO_RELEASE_URL = "https://downloads.example.test/nono-test.tar.gz";

/** Installs nono from `archive`, pinned like the official release unless `release` overrides it. */
const layerInstallingNono = (
  archive: Uint8Array,
  release: Partial<ManagedBinary.PinnedRelease> = {},
) =>
  SecretsService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(BitwardenCli.layer, DockerRunner.layer, Nono.layer, SecureExec.layer),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-secrets-" }),
        memorySecretStore,
        Layer.succeed(Nono.ManagedNonoReleaseOverride, {
          version: Nono.MANAGED_NONO_VERSION,
          url: NONO_RELEASE_URL,
          bytes: archive.byteLength,
          sha256: NodeCrypto.createHash("sha256").update(archive).digest("hex"),
          ...release,
        }),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        EffectNodeCrypto.layer,
        httpServing(new Map([[NONO_RELEASE_URL, archive]])),
        hermeticHost,
      ),
    ),
  );

const fakeNonoArchive = makeTarGz([
  { name: "nono", data: new TextEncoder().encode(FAKE_NONO_SCRIPT) },
]);

// Ambient Bitwarden variables must never reach `bw` or a secure command.
const hostEnvironment = {
  ...process.env,
  PATH: hermeticPath,
  BW_SESSION: "ambient-session",
  BW_PASSWORD: "ambient-password",
  BITWARDENCLI_APPDATA_DIR: "/nonexistent/ambient-bitwarden",
};

const accountOf = (
  state: ForkSecretsState,
  accountId: string = DEFAULT_ACCOUNT_ID,
): ForkSecretsAccountState => {
  const found = state.accounts.find((candidate) => candidate.id === accountId);
  assert(found !== undefined);
  return found;
};

const setup = Effect.fn("setup")(function* (vault: FakeVault = defaultVault()) {
  const secrets = yield* SecretsService.SecretsService;
  const cli = yield* BitwardenCli.BitwardenCli;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const cliPath = yield* installFakeBitwarden({
    binDirectory: path.join(config.baseDir, "fake-bin"),
    dataDirectory: cli.dataDirectory,
    vault,
  });
  yield* secrets.configure({ cliPath });
  const current = yield* secrets.getState;
  if (current.accounts.length === 0) {
    yield* secrets.addAccount({});
  }
  return {
    secrets,
    dataDirectory: cli.dataDirectory,
    cliPath,
    vault,
    accountId: DEFAULT_ACCOUNT_ID,
  };
});

/** Runs the sign-in command Settings shows, as a person would in a terminal on the host. */
const signInFromTerminal = Effect.fn("signInFromTerminal")(function* (
  secrets: SecretsService.SecretsService["Service"],
  accountId: string = DEFAULT_ACCOUNT_ID,
) {
  const { loginCommand } = accountOf(yield* secrets.getState, accountId);
  assert(loginCommand !== null);
  yield* Effect.sync(() =>
    NodeChildProcess.execFileSync("/bin/sh", ["-c", loginCommand], {
      env: hostEnvironment,
      stdio: "ignore",
    }),
  );
});

const signIn = Effect.fn("signIn")(function* (vault: FakeVault = defaultVault()) {
  const harness = yield* setup(vault);
  yield* signInFromTerminal(harness.secrets, harness.accountId);
  const state = yield* harness.secrets.unlock({
    accountId: harness.accountId,
    password: vault.password,
  });
  return { ...harness, state, account: accountOf(state, harness.accountId) };
});

const grantProdDb = Effect.fn("grantProdDb")(function* (
  secrets: SecretsService.SecretsService["Service"],
  accountId: string = DEFAULT_ACCOUNT_ID,
) {
  yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
  return yield* secrets.updateItem({
    accountId,
    itemId: PROD_DB_ITEM_ID,
    grant: [projectA],
  });
});

const runAs = (
  secrets: SecretsService.SecretsService["Service"],
  input: {
    readonly aliases: ReadonlyArray<string>;
    readonly command: string;
    readonly projectId?: ProjectId;
    readonly sessionId?: string;
    readonly cwd?: string;
    readonly authorize?: Effect.Effect<void, OrchestratorMcpFailure>;
    readonly stillLive?: Effect.Effect<boolean>;
    readonly timeout?: Duration.Duration;
    readonly oneOff?: {
      readonly names: ReadonlyArray<string>;
      readonly consume: Effect.Effect<ReadonlyArray<string>, OrchestratorMcpFailure>;
    };
  },
) =>
  secrets.runSecureCommand({
    projectId: input.projectId ?? projectA,
    sessionId: input.sessionId ?? "thread-a",
    cwd: input.cwd ?? process.cwd(),
    aliases: input.aliases,
    command: input.command,
    timeout: input.timeout ?? Duration.seconds(30),
    authorize: input.authorize ?? Effect.void,
    stillLive: input.stillLive ?? Effect.succeed(true),
    ...(input.oneOff === undefined ? {} : { oneOff: input.oneOff }),
  });

describe("Bitwarden connection", () => {
  it.live(
    "only caches authorized gets for one session and rechecks raw folder and collection membership",
    () =>
      Effect.gen(function* () {
        const vault = defaultVault();
        const folder = BILLING_COLLECTION_ID;
        const { secrets, cliPath, dataDirectory } = yield* setup({
          ...vault,
          items: vault.items.map((item) => ({ ...item, folderId: folder })),
        });
        yield* signInFromTerminal(secrets);
        const cli = yield* BitwardenCli.BitwardenCli;
        const resolved = yield* cli.resolve(cliPath);
        assert(resolved._tag === "Found");
        const executable = resolved.executable;
        const key = yield* cli.unlock(executable, Redacted.make(vault.password), dataDirectory);
        const gets = readInvocations(dataDirectory).pipe(
          Effect.map((calls) => calls.filter(({ args }) => args.includes("get")).length),
        );
        const get = (allowedCollectionIds: string[], allowedFolderIds: string[], session = key) =>
          cli.getSecret(executable, session, {
            dataDirectory,
            itemId: PROD_DB_ITEM_ID,
            allowedCollectionIds,
            allowedFolderIds,
          });
        yield* cli.listItems(
          executable,
          key,
          { collectionIds: [INFRA_COLLECTION_ID], folderIds: [] },
          dataDirectory,
        );
        expect((yield* get([], []).pipe(Effect.flip)).reason).toBe("item_not_found");
        expect((yield* get([], [folder])).collectionIds).toEqual([INFRA_COLLECTION_ID, folder]);
        expect((yield* get([INFRA_COLLECTION_ID], [])).collectionIds).toEqual([
          INFRA_COLLECTION_ID,
        ]);
        expect((yield* get([folder], [INFRA_COLLECTION_ID]).pipe(Effect.flip)).reason).toBe(
          "item_not_found",
        );
        expect(yield* gets).toBe(2);
        yield* get([], [folder], Redacted.make(Redacted.value(key)));
        expect(yield* gets).toBe(3);
        yield* writeFakeVault(dataDirectory, vault);
        expect((yield* get([], [folder]).pipe(Effect.flip)).reason).toBe("item_not_found");
        expect(yield* gets).toBe(4);
        yield* get([INFRA_COLLECTION_ID], []);
        yield* cli.lock(executable, key, dataDirectory);
        expect((yield* get([INFRA_COLLECTION_ID], []).pipe(Effect.flip)).reason).toBe("locked");
        const next = yield* cli.unlock(executable, Redacted.make(vault.password), dataDirectory);
        yield* get([INFRA_COLLECTION_ID], [], next);
        yield* (yield* FileSystem.FileSystem).remove(NodePath.join(dataDirectory, "data.json"));
        expect((yield* get([INFRA_COLLECTION_ID], [], next).pipe(Effect.flip)).reason).toBe(
          "locked",
        );
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live(
    "caches multi-secret fetches when bw get item rewrites data.json and still invalidates on external change",
    () =>
      Effect.gen(function* () {
        const { secrets, accountId, dataDirectory } = yield* signIn({
          ...defaultVault(),
          touchDataOnGet: true,
        });
        yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
        yield* secrets.updateCollection({
          accountId,
          collectionId: INFRA_COLLECTION_ID,
          grant: [projectA],
        });
        const gets = readInvocations(dataDirectory).pipe(
          Effect.map((calls) => calls.filter(({ args }) => args.includes("get")).length),
        );
        // Cold multi-secret command: both `bw get item` calls rewrite data.json.
        const first = yield* runAs(secrets, {
          aliases: ["PROD_DB", "DEPLOY_TOKEN"],
          command: 'printf "%s:%s" "${#PROD_DB}" "${#DEPLOY_TOKEN}"',
        });
        expect(first.exitCode).toBe(0);
        expect(first.stdout).toBe(`${PROD_DB_PASSWORD.length}:${DEPLOY_TOKEN.length}`);
        expect(yield* gets).toBe(2);
        // Warm multi-secret command: both hit cache with zero extra `bw get item` spawns.
        const second = yield* runAs(secrets, {
          aliases: ["PROD_DB", "DEPLOY_TOKEN"],
          command: 'printf "%s:%s" "${#PROD_DB}" "${#DEPLOY_TOKEN}"',
        });
        expect(second.exitCode).toBe(0);
        expect(second.stdout).toBe(`${PROD_DB_PASSWORD.length}:${DEPLOY_TOKEN.length}`);
        expect(yield* gets).toBe(2);
        // External rewrite (e.g. external `bw lock`) still invalidates immediately.
        const fileSystem = yield* FileSystem.FileSystem;
        const dataPath = NodePath.join(dataDirectory, "data.json");
        const raw = yield* fileSystem.readFileString(dataPath);
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        yield* fileSystem.writeFileString(dataPath, JSON.stringify({ ...parsed, session: null }));
        const afterExternalLock = yield* runAs(secrets, {
          aliases: ["PROD_DB"],
          command: "true",
        }).pipe(Effect.flip);
        expect(afterExternalLock).toMatchObject({ reason: "locked" });
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live(
    "refuses membership resolved before a sync moved the item out of a granted collection",
    () =>
      Effect.gen(function* () {
        const { secrets, accountId, dataDirectory, vault } = yield* signIn();
        yield* secrets.setCollections({
          accountId,
          collectionIds: [INFRA_COLLECTION_ID, BILLING_COLLECTION_ID],
        });
        yield* secrets.updateCollection({
          accountId,
          collectionId: INFRA_COLLECTION_ID,
          grant: [projectA],
        });
        const pause = yield* CliPause;
        yield* pause.arm("getSecret");
        const running = yield* runAs(secrets, { aliases: ["PROD_DB"], command: "true" }).pipe(
          Effect.flip,
          Effect.forkChild,
        );
        yield* pause.reached;
        yield* writeFakeVault(dataDirectory, {
          ...vault,
          items: vault.items.map((item) =>
            item.id === PROD_DB_ITEM_ID
              ? { ...item, collectionIds: [BILLING_COLLECTION_ID] }
              : item,
          ),
        });
        yield* secrets.sync({ accountId });
        yield* pause.release;
        expect(yield* Fiber.join(running)).toMatchObject({ reason: "not_granted" });
      }).pipe(
        Effect.provide(layerPausable),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live("signs in with the shown command and keeps the password out of arguments", () =>
    Effect.gen(function* () {
      const { account, dataDirectory, vault } = yield* signIn();
      expect(account.status).toBe("ready");
      expect({ email: account.email, serverUrl: account.serverUrl }).toEqual({
        email: "agent@example.com",
        serverUrl: "https://vault.bitwarden.com",
      });
      expect(account.availableCollections.map((collection) => collection.name)).toEqual([
        "Billing",
        "Infra",
      ]);
      expect(account.availableCollections[0]?.organizationName).toBe("Acme");

      const invocations = yield* readInvocations(dataDirectory);
      const fromTerminal = invocations.filter(
        (invocation) => invocation.args[0] !== "--nointeraction",
      );
      expect(fromTerminal.map((invocation) => invocation.args)).toEqual([["login"], ["lock"]]);
      const fromT3 = invocations.filter((invocation) => invocation.args[0] === "--nointeraction");
      expect(fromT3.some((invocation) => invocation.args.includes("unlock"))).toBe(true);
      for (const invocation of fromT3) {
        expect(invocation.args).not.toContain("login");
        expect(invocation.args.join(" ")).not.toContain(vault.password);
        expect(invocation.bwVariables).not.toContain("BW_PASSWORD");
        expect(invocation.session).not.toBe("other");
      }
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("stays locked after a wrong master password, and unlocks after the right one", () =>
    Effect.gen(function* () {
      const vault = defaultVault();
      const { secrets, accountId } = yield* setup(vault);
      yield* signInFromTerminal(secrets, accountId);
      const wrong = yield* secrets.unlock({ accountId, password: "nope" }).pipe(Effect.flip);
      expect(wrong.reason).toBe("unlock_failed");
      expect(accountOf(yield* secrets.getState, accountId).status).toBe("locked");
      const unlocked = yield* secrets.unlock({ accountId, password: vault.password });
      expect(accountOf(unlocked, accountId).status).toBe("ready");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("names who is signed in while the vault is locked", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory, vault, accountId } = yield* signIn();
      expect(accountOf(yield* secrets.lock({ accountId }), accountId).email).toBe(vault.email);
      yield* secrets.logout({ accountId });
      yield* writeFakeVault(dataDirectory, { ...vault, email: "someone-else@example.com" });
      yield* signInFromTerminal(secrets, accountId);
      yield* secrets.unlock({ accountId, password: "nope" }).pipe(Effect.flip);
      const account = accountOf(yield* secrets.getState, accountId);
      expect(account.status).toBe("locked");
      expect(account.email).toBe("someone-else@example.com");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("lets a lock win over an unlock that was still finishing", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory, vault, accountId } = yield* signIn();
      yield* secrets.lock({ accountId });
      const pause = yield* CliPause;
      yield* pause.arm("listCollections");
      const unlocking = yield* secrets
        .unlock({ accountId, password: vault.password })
        .pipe(Effect.flip, Effect.forkChild);
      yield* pause.reached;
      expect(accountOf(yield* secrets.lock({ accountId }), accountId).status).toBe("locked");
      yield* pause.release;
      expect((yield* Fiber.join(unlocking)).reason).toBe("locked");
      expect(accountOf(yield* secrets.getState, accountId).status).toBe("locked");
      const invocations = yield* readInvocations(dataDirectory);
      expect(invocations.at(-1)).toMatchObject({
        args: ["--nointeraction", "lock"],
        session: "valid",
      });
    }).pipe(
      Effect.provide(layerPausable),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("lets a lock win over an unlock that was still checking the account", () =>
    Effect.gen(function* () {
      const { secrets, vault, accountId } = yield* signIn();
      yield* secrets.lock({ accountId });
      const pause = yield* CliPause;
      yield* pause.arm("status");
      const unlocking = yield* secrets
        .unlock({ accountId, password: vault.password })
        .pipe(Effect.flip, Effect.forkChild);
      yield* pause.reached;
      expect(accountOf(yield* secrets.lock({ accountId }), accountId).status).toBe("locked");
      yield* pause.release;
      expect((yield* Fiber.join(unlocking)).reason).toBe("locked");
      expect(accountOf(yield* secrets.getState, accountId).status).toBe("locked");
    }).pipe(
      Effect.provide(layerPausable),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("keeps the first unlock's session when a second unlock waited behind it", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory, vault, accountId } = yield* signIn();
      yield* grantProdDb(secrets, accountId);
      yield* secrets.lock({ accountId });
      const unlocksBefore = (yield* readInvocations(dataDirectory)).filter((invocation) =>
        invocation.args.includes("unlock"),
      ).length;
      const pause = yield* CliPause;
      yield* pause.arm("listCollections");
      const first = yield* secrets
        .unlock({ accountId, password: vault.password })
        .pipe(Effect.forkChild);
      yield* pause.reached;
      const second = yield* secrets
        .unlock({ accountId, password: vault.password })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* pause.release;
      expect(accountOf(yield* Fiber.join(first), accountId).status).toBe("ready");
      expect(accountOf(yield* Fiber.join(second), accountId).status).toBe("ready");
      const unlocksAfter = (yield* readInvocations(dataDirectory)).filter((invocation) =>
        invocation.args.includes("unlock"),
      ).length;
      expect(unlocksAfter - unlocksBefore).toBe(1);
      const result = yield* runAs(secrets, { aliases: ["PROD_DB"], command: "echo ok" });
      expect(result.stdout).toBe("ok\n");
    }).pipe(
      Effect.provide(layerPausable),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("applies a collection change made during a sync after the sync", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      yield* secrets.setCollections({
        accountId,
        collectionIds: [INFRA_COLLECTION_ID, BILLING_COLLECTION_ID],
      });
      const pause = yield* CliPause;
      yield* pause.arm("listItems");
      const syncing = yield* secrets.sync({ accountId }).pipe(Effect.forkChild);
      yield* pause.reached;
      const choosing = yield* secrets
        .setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* pause.release;
      yield* Fiber.join(syncing);
      yield* Fiber.join(choosing);
      const account = accountOf(yield* secrets.getState, accountId);
      expect(account.selectedCollections.map((collection) => collection.id)).toEqual([
        INFRA_COLLECTION_ID,
      ]);
      expect(account.items.every((item) => item.collectionIds.includes(INFRA_COLLECTION_ID))).toBe(
        true,
      );
    }).pipe(
      Effect.provide(layerPausable),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("reports a kept session it couldn't remove when stay-unlocked turns off", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      yield* secrets.updateAccount({ accountId, keepUnlocked: true });
      const error = yield* secrets
        .updateAccount({ accountId, keepUnlocked: false })
        .pipe(Effect.flip);
      expect(error.reason).toBe("persist_failed");
    }).pipe(
      Effect.provide(layerFailingRemove),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("locks and logs out, and refuses to change servers while signed in", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      const changing = yield* secrets
        .updateAccount({ accountId, serverUrl: "https://vault.example.com" })
        .pipe(Effect.flip);
      expect(changing.reason).toBe("already_authenticated");
      expect(accountOf(yield* secrets.lock({ accountId }), accountId).status).toBe("locked");
      expect(accountOf(yield* secrets.logout({ accountId }), accountId).status).toBe(
        "unauthenticated",
      );
      const moved = yield* secrets.updateAccount({
        accountId,
        serverUrl: "https://vault.example.com/",
      });
      expect(accountOf(moved, accountId).serverUrl).toBe("https://vault.example.com");
      const nested = yield* secrets.updateAccount({
        accountId,
        serverUrl: "https://example.com/bitwarden/",
      });
      expect(accountOf(nested, accountId).serverUrl).toBe("https://example.com/bitwarden");
      const insecure = yield* secrets
        .updateAccount({ accountId, serverUrl: "http://vault.example.com" })
        .pipe(Effect.flip);
      expect(insecure.reason).toBe("invalid_server_url");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("refuses a bw that keeps a portable bw-data folder beside it", () =>
    Effect.gen(function* () {
      const { secrets, cliPath } = yield* setup();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const portable = path.join(path.dirname(cliPath), "bw-data");
      yield* fileSystem.makeDirectory(portable);
      yield* fileSystem.writeFileString(path.join(portable, "sentinel"), "personal");
      // The version cache is keyed by the executable, so re-inspection still happens.
      const error = yield* secrets.configure({ cliPath }).pipe(Effect.flip);
      expect(error.reason).toBe("cli_unusable");
      expect(yield* fileSystem.readFileString(path.join(portable, "sentinel"))).toBe("personal");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );
});

describe("catalog", () => {
  it.live("keeps aliases and grants by item id across syncs and starts new items ungranted", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory, vault, accountId } = yield* signIn();
      const selected = accountOf(
        yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] }),
        accountId,
      );
      expect(selected.items.map((item) => [item.alias, item.grant])).toEqual([
        ["DEPLOY_TOKEN", []],
        ["PROD_DB", []],
      ]);
      yield* secrets.updateItem({
        accountId,
        itemId: PROD_DB_ITEM_ID,
        alias: "DATABASE_PASSWORD",
        grant: [projectA],
      });

      yield* writeFakeVault(dataDirectory, {
        ...vault,
        items: [
          ...vault.items.map((item) =>
            item.id === PROD_DB_ITEM_ID ? { ...item, name: "Production database" } : item,
          ),
          {
            id: "6b7c8d9e-0f1a-4b2c-93d4-e5f6a7b8c9d0",
            type: 1,
            name: "Prod DB",
            login: { username: "replica", password: "rEpl1ca-Pa55-Zx9" },
            collectionIds: [INFRA_COLLECTION_ID],
          },
        ],
      });
      const synced = accountOf(yield* secrets.sync({ accountId }), accountId);
      const byId = new Map(synced.items.map((item) => [item.itemId, item]));
      expect(byId.get(PROD_DB_ITEM_ID)).toMatchObject({
        name: "Production database",
        alias: "DATABASE_PASSWORD",
        grant: [projectA],
      });
      expect(byId.get("6b7c8d9e-0f1a-4b2c-93d4-e5f6a7b8c9d0")).toMatchObject({
        alias: "PROD_DB",
        grant: [],
      });
      expect(synced.lastSyncedAt).not.toBeNull();
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("rejects invalid and duplicate aliases", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
      const reserved = yield* secrets
        .updateItem({ accountId, itemId: PROD_DB_ITEM_ID, alias: "PATH" })
        .pipe(Effect.flip);
      expect(reserved.reason).toBe("invalid_alias");
      const lower = yield* secrets
        .updateItem({ accountId, itemId: PROD_DB_ITEM_ID, alias: "prod" })
        .pipe(Effect.flip);
      expect(lower.reason).toBe("invalid_alias");
      const taken = yield* secrets
        .updateItem({ accountId, itemId: PROD_DB_ITEM_ID, alias: "DEPLOY_TOKEN" })
        .pipe(Effect.flip);
      expect(taken.reason).toBe("alias_taken");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("starts a fresh catalog when a different account signs in", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory, vault, accountId } = yield* signIn();
      yield* grantProdDb(secrets, accountId);
      yield* secrets.logout({ accountId });
      yield* writeFakeVault(dataDirectory, { ...vault, email: "someone-else@example.com" });
      yield* signInFromTerminal(secrets, accountId);
      const account = accountOf(
        yield* secrets.unlock({ accountId, password: vault.password }),
        accountId,
      );
      expect(account.email).toBe("someone-else@example.com");
      expect(account.selectedCollections).toEqual([]);
      expect(account.items).toEqual([]);
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("rejects a collection the account can't see", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      const error = yield* secrets
        .setCollections({ accountId, collectionIds: ["9f9f9f9f-0000-4000-8000-000000000000"] })
        .pipe(Effect.flip);
      expect(error.reason).toBe("collection_not_found");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );
});

describe("secure commands", () => {
  it.live("delivers granted values and redacts them from both streams", () =>
    Effect.gen(function* () {
      const { secrets } = yield* signIn();
      yield* grantProdDb(secrets);
      const result = yield* runAs(secrets, {
        aliases: ["PROD_DB"],
        command: [
          `test "$PROD_DB" = '${PROD_DB_PASSWORD}' && echo "matches"`,
          `echo "raw: $PROD_DB"`,
          `printf '%s' "$PROD_DB" | base64`,
          `printf 'err: %s\\n' "$PROD_DB" >&2`,
        ].join("\n"),
      });
      expect(result.exitCode).toBe(0);
      expect(result.redacted).toBe(true);
      expect(result.stdout).toContain("matches");
      expect(result.stdout).toContain("raw: [redacted:PROD_DB]");
      expect(result.stdout).not.toContain(PROD_DB_PASSWORD);
      expect(result.stdout).not.toContain(Buffer.from(PROD_DB_PASSWORD).toString("base64"));
      expect(result.stderr).toBe("err: [redacted:PROD_DB]\n");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("refuses secrets the project wasn't granted, and names it", () =>
    Effect.gen(function* () {
      const { secrets } = yield* signIn();
      yield* grantProdDb(secrets);
      const other = yield* runAs(secrets, {
        aliases: ["PROD_DB"],
        command: "true",
        projectId: projectB,
      }).pipe(Effect.flip);
      expect(other).toMatchObject({
        _tag: "SecureCommandError",
        reason: "not_granted",
        alias: "PROD_DB",
      });
      const ungranted = yield* runAs(secrets, { aliases: ["DEPLOY_TOKEN"], command: "true" }).pipe(
        Effect.flip,
      );
      expect(ungranted).toMatchObject({ reason: "not_granted", alias: "DEPLOY_TOKEN" });
      const unknown = yield* runAs(secrets, { aliases: ["NOPE"], command: "true" }).pipe(
        Effect.flip,
      );
      expect(unknown).toMatchObject({ reason: "unknown_secret", alias: "NOPE" });
      const duplicate = yield* runAs(secrets, {
        aliases: ["PROD_DB", "PROD_DB"],
        command: "true",
      }).pipe(Effect.flip);
      expect(duplicate).toMatchObject({ reason: "duplicate_secret" });
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("grants to all projects reach every project, and locking refuses new commands", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
      const state = yield* secrets.updateItem({
        accountId,
        itemId: PROD_DB_ITEM_ID,
        grant: "all",
      });
      expect(
        accountOf(state, accountId).items.find((item) => item.itemId === PROD_DB_ITEM_ID)?.grant,
      ).toBe("all");
      const result = yield* runAs(secrets, {
        aliases: ["PROD_DB"],
        command: "echo ok",
        projectId: projectB,
      });
      expect(result.stdout).toBe("ok\n");
      expect(
        (yield* secrets.listForProject(projectB)).secrets.map((secret) => secret.alias),
      ).toEqual(["PROD_DB"]);
      yield* secrets.lock({ accountId });
      const locked = yield* runAs(secrets, { aliases: ["PROD_DB"], command: "true" }).pipe(
        Effect.flip,
      );
      expect(locked).toMatchObject({ reason: "locked" });
      expect((yield* secrets.listForProject(projectA)).bitwarden).toBe("locked");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("drops grants when a collection is deselected", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      yield* grantProdDb(secrets, accountId);
      yield* secrets.setCollections({ accountId, collectionIds: [BILLING_COLLECTION_ID] });
      const error = yield* runAs(secrets, { aliases: ["PROD_DB"], command: "true" }).pipe(
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "unknown_secret" });
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("passes the caller's authorization failure through and starts nothing", () =>
    Effect.gen(function* () {
      const { secrets } = yield* signIn();
      yield* grantProdDb(secrets);
      const refusal = new OrchestratorMcpFailure({ code: "parent_not_active", message: "ended" });
      const error = yield* runAs(secrets, {
        aliases: ["PROD_DB"],
        command: "echo should-not-run",
        authorize: Effect.fail(refusal),
      }).pipe(Effect.flip);
      expect(error).toBe(refusal);
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );
});

describe("stopping secure commands", () => {
  /** A command that never finishes, reporting when it starts and when it is interrupted. */
  const blockingExec = Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Ref.make(false);
    const layer = Layer.succeed(
      SecureExec.SecureExec,
      SecureExec.SecureExec.of({
        run: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Ref.set(interrupted, true)),
          ),
      }),
    );
    return { started, interrupted, layer };
  });

  it.live("stops a running command when its secret is ungranted", () =>
    Effect.gen(function* () {
      const exec = yield* blockingExec;
      yield* Effect.gen(function* () {
        const { secrets, accountId } = yield* signIn();
        yield* grantProdDb(secrets, accountId);
        const running = yield* runAs(secrets, { aliases: ["PROD_DB"], command: "sleep 60" }).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(exec.started);
        yield* secrets.updateItem({ accountId, itemId: PROD_DB_ITEM_ID, grant: [] });
        const exit = yield* Fiber.await(running);
        assert(Exit.isFailure(exit));
        expect(Exit.findErrorOption(exit).pipe(Option.getOrUndefined)).toMatchObject({
          reason: "revoked",
        });
        expect(yield* Ref.get(exec.interrupted)).toBe(true);
      }).pipe(Effect.provide(layerWith(exec.layer)));
    }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment)),
  );

  it.live("stops a running command when Bitwarden locks", () =>
    Effect.gen(function* () {
      const exec = yield* blockingExec;
      yield* Effect.gen(function* () {
        const { secrets, accountId } = yield* signIn();
        yield* grantProdDb(secrets, accountId);
        const running = yield* runAs(secrets, { aliases: ["PROD_DB"], command: "sleep 60" }).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(exec.started);
        yield* secrets.lock({ accountId });
        const exit = yield* Fiber.await(running);
        expect(Exit.findErrorOption(exit).pipe(Option.getOrUndefined)).toMatchObject({
          reason: "stopped_locked",
        });
        expect(yield* Ref.get(exec.interrupted)).toBe(true);
      }).pipe(Effect.provide(layerWith(exec.layer)));
    }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment)),
  );

  it.live("leaves no process when access is revoked after admission but before start", () =>
    Effect.gen(function* () {
      const admitted = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const processes = yield* Ref.make(0);
      const exec = Layer.succeed(
        SecureExec.SecureExec,
        SecureExec.SecureExec.of({
          run: () =>
            Deferred.succeed(admitted, undefined).pipe(
              Effect.andThen(Deferred.await(proceed)),
              Effect.andThen(Ref.update(processes, (count) => count + 1)),
              Effect.andThen(Effect.never),
            ),
        }),
      );
      yield* Effect.gen(function* () {
        const { secrets, accountId } = yield* signIn();
        yield* grantProdDb(secrets, accountId);
        const running = yield* runAs(secrets, { aliases: ["PROD_DB"], command: "true" }).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(admitted);
        yield* secrets.updateItem({ accountId, itemId: PROD_DB_ITEM_ID, grant: [projectB] });
        yield* Deferred.succeed(proceed, undefined);
        const exit = yield* Fiber.await(running);
        expect(Exit.findErrorOption(exit).pipe(Option.getOrUndefined)).toMatchObject({
          reason: "revoked",
        });
        expect(yield* Ref.get(processes)).toBe(0);
      }).pipe(Effect.provide(layerWith(exec)));
    }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment)),
  );

  it.live("stops a command once the caller's run ends", () =>
    Effect.gen(function* () {
      const exec = yield* blockingExec;
      yield* Effect.gen(function* () {
        const { secrets } = yield* signIn();
        yield* grantProdDb(secrets);
        const error = yield* runAs(secrets, {
          aliases: ["PROD_DB"],
          command: "sleep 60",
          stillLive: Effect.succeed(false),
        }).pipe(Effect.flip);
        expect(error).toMatchObject({ reason: "run_stopped" });
        expect(yield* Ref.get(exec.interrupted)).toBe(true);
      }).pipe(Effect.provide(layerWith(exec.layer)));
    }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment)),
  );

  it.live("delivers the value to the real process", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
      yield* secrets.updateItem({ accountId, itemId: PROD_DB_ITEM_ID, grant: [projectA] });
      const account = accountOf(yield* secrets.getState, accountId);
      const token = account.items.find((item) => item.alias === "DEPLOY_TOKEN");
      assert(token !== undefined);
      yield* secrets.updateItem({ accountId, itemId: token.itemId, grant: [projectA] });
      const result = yield* runAs(secrets, {
        aliases: ["DEPLOY_TOKEN"],
        command: `node -e 'process.stdout.write(JSON.stringify({ token: process.env.DEPLOY_TOKEN }))'`,
      });
      expect(result.stdout).toBe('{"token":"[redacted:DEPLOY_TOKEN]"}');
      expect(result.stdout).not.toContain(DEPLOY_TOKEN);
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );
});

describe("one-off values and SSH keys", () => {
  const SSH_ITEM_ID = "7c8d9e0f-1a2b-4c3d-94e5-f6a7b8c9d0e1";
  const SSH_KEY =
    "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA-fake-key-material-9Qx\n-----END OPENSSH PRIVATE KEY-----\n";

  /** Records what reaches the runner without starting a process. */
  const recordingExec = Effect.gen(function* () {
    const runs = yield* Ref.make<ReadonlyArray<SecureExec.SecureExecInput>>([]);
    const layer = Layer.succeed(
      SecureExec.SecureExec,
      SecureExec.SecureExec.of({
        run: (input) =>
          Ref.update(runs, (all) => [...all, input]).pipe(
            Effect.as({
              exitCode: 0,
              timedOut: false,
              stdout: {
                bytes: new TextEncoder().encode(
                  `echo ${Object.values(input.deliveries).join(" ")}`,
                ),
                overflow: false,
              },
              stderr: { bytes: new Uint8Array(), overflow: false },
            }),
          ),
      }),
    );
    return { runs, layer };
  });

  it.live("runs a one-off value without any Bitwarden session and redacts it", () =>
    Effect.gen(function* () {
      const result = yield* Effect.gen(function* () {
        const secrets = yield* SecretsService.SecretsService;
        return yield* runAs(secrets, {
          aliases: [],
          command: 'echo "$SIGNING_KEY"',
          oneOff: { names: ["SIGNING_KEY"], consume: Effect.succeed(["s1gn-ing-K3y-Vx9Qp2"]) },
        });
      }).pipe(Effect.provide(layerReal));
      expect(result.stdout).toBe("[redacted:SIGNING_KEY]\n");
      expect(result.redacted).toBe(true);
    }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment)),
  );

  it.live("validates one-off names and refuses empty requests", () =>
    Effect.gen(function* () {
      const { secrets } = yield* signIn();
      yield* grantProdDb(secrets);
      const consume = Effect.succeed(["value"]);
      expect(
        yield* runAs(secrets, {
          aliases: [],
          command: "true",
          oneOff: { names: ["path"], consume },
        }).pipe(Effect.flip),
      ).toMatchObject({ reason: "invalid_name", alias: "path" });
      // nono reads these as its own options and locations, so one named like them could widen it.
      for (const name of ["NONO_ALLOW", "XDG_CONFIG_HOME"]) {
        expect(
          yield* runAs(secrets, {
            aliases: [],
            command: "true",
            oneOff: { names: [name], consume },
          }).pipe(Effect.flip),
        ).toMatchObject({ reason: "invalid_name", alias: name });
      }
      expect(
        yield* runAs(secrets, {
          aliases: ["PROD_DB"],
          command: "true",
          oneOff: { names: ["PROD_DB"], consume },
        }).pipe(Effect.flip),
      ).toMatchObject({ reason: "duplicate_secret", alias: "PROD_DB" });
      expect(
        yield* runAs(secrets, { aliases: [], command: "true" }).pipe(Effect.flip),
      ).toMatchObject({
        reason: "no_secrets",
      });
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("consumes one-off values only after the caller is authorized", () =>
    Effect.gen(function* () {
      const consumed = yield* Ref.make(0);
      const refusal = new OrchestratorMcpFailure({ code: "parent_not_active", message: "ended" });
      const error = yield* Effect.gen(function* () {
        const secrets = yield* SecretsService.SecretsService;
        return yield* runAs(secrets, {
          aliases: [],
          command: "true",
          authorize: Effect.fail(refusal),
          oneOff: {
            names: ["TOKEN"],
            consume: Ref.update(consumed, (count) => count + 1).pipe(Effect.as(["value-123456"])),
          },
        }).pipe(Effect.flip);
      }).pipe(Effect.provide(layerReal));
      expect(error).toBe(refusal);
      expect(yield* Ref.get(consumed)).toBe(0);
    }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment)),
  );

  it.live("keeps a one-off-only command running when Bitwarden locks", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const exec = Layer.succeed(
        SecureExec.SecureExec,
        SecureExec.SecureExec.of({
          run: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({
                exitCode: 0,
                timedOut: false,
                stdout: { bytes: new TextEncoder().encode("done"), overflow: false },
                stderr: { bytes: new Uint8Array(), overflow: false },
              }),
            ),
        }),
      );
      yield* Effect.gen(function* () {
        const { secrets, accountId } = yield* signIn();
        const running = yield* runAs(secrets, {
          aliases: [],
          command: "long",
          oneOff: { names: ["TOKEN"], consume: Effect.succeed(["value-123456"]) },
        }).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* secrets.lock({ accountId });
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(running)).stdout).toBe("done");
      }).pipe(Effect.provide(layerWith(exec)));
    }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment)),
  );

  it.live("hands SSH key items to the command's ssh-agent as well as its environment", () =>
    Effect.gen(function* () {
      const exec = yield* recordingExec;
      const base = defaultVault();
      const vault: FakeVault = {
        ...base,
        items: [
          ...base.items,
          {
            id: SSH_ITEM_ID,
            type: 5,
            name: "Deploy key",
            sshKey: { privateKey: SSH_KEY },
            collectionIds: [INFRA_COLLECTION_ID],
          },
        ],
      };
      yield* Effect.gen(function* () {
        const { secrets, accountId } = yield* signIn(vault);
        yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
        const state = yield* secrets.updateItem({
          accountId,
          itemId: SSH_ITEM_ID,
          grant: [projectA],
        });
        expect(
          accountOf(state, accountId).items.find((item) => item.itemId === SSH_ITEM_ID),
        ).toMatchObject({
          alias: "DEPLOY_KEY",
          kind: "ssh_key",
        });
        yield* runAs(secrets, { aliases: ["DEPLOY_KEY"], command: "ssh host true" });
        const [run] = yield* Ref.get(exec.runs);
        expect(run?.sshKeys).toEqual([SSH_KEY]);
        expect(run?.deliveries).toEqual({ DEPLOY_KEY: SSH_KEY });
      }).pipe(Effect.provide(layerWith(exec.layer)));
    }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment)),
  );
});

describe("managed Bitwarden CLI", () => {
  const managedPath = Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return path.join(config.stateDir, "fork", "bin", "bw");
  });

  it.live("installs the pinned CLI from a verified archive and signs in with it", () =>
    Effect.gen(function* () {
      const secrets = yield* SecretsService.SecretsService;
      const cli = yield* BitwardenCli.BitwardenCli;
      const fileSystem = yield* FileSystem.FileSystem;
      const vault = defaultVault();
      yield* fileSystem.makeDirectory(cli.dataDirectory, { recursive: true });
      yield* writeFakeVault(cli.dataDirectory, vault);
      const state = yield* secrets.installCli;
      expect(state.cli).toMatchObject({
        managed: true,
        version: BitwardenCli.MANAGED_CLI_VERSION,
        installVersion: BitwardenCli.MANAGED_CLI_VERSION,
      });
      const added = yield* secrets.addAccount({});
      const accountId = added.accounts[0]!.id;
      expect(accountOf(added, accountId).status).toBe("unauthenticated");
      yield* signInFromTerminal(secrets, accountId);
      expect(
        accountOf(yield* secrets.unlock({ accountId, password: vault.password }), accountId).status,
      ).toBe("ready");
    }).pipe(
      Effect.provide(layerInstalling(fakeCliArchive)),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("replaces a configured path with the installed copy", () =>
    Effect.gen(function* () {
      const { secrets } = yield* setup();
      expect((yield* secrets.getState).cli.configuredPath).not.toBeNull();
      const state = yield* secrets.installCli;
      expect(state.cli.configuredPath).toBeNull();
      expect(state.cli.managed).toBe(true);
    }).pipe(
      Effect.provide(layerInstalling(fakeCliArchive)),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("locks a session opened through another executable when it installs", () =>
    Effect.gen(function* () {
      const { secrets, vault, accountId } = yield* signIn();
      const state = yield* secrets.installCli;
      expect(state.cli.managed).toBe(true);
      expect(accountOf(state, accountId).status).toBe("locked");
      const unlocked = yield* secrets.unlock({ accountId, password: vault.password });
      expect(accountOf(unlocked, accountId).status).toBe("ready");
    }).pipe(
      Effect.provide(layerInstalling(fakeCliArchive)),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("installs nothing from an archive that fails its checksum", () =>
    Effect.gen(function* () {
      const secrets = yield* SecretsService.SecretsService;
      const fileSystem = yield* FileSystem.FileSystem;
      expect((yield* secrets.installCli.pipe(Effect.flip)).reason).toBe("install_failed");
      expect(yield* fileSystem.exists(yield* managedPath)).toBe(false);
    }).pipe(
      Effect.provide(layerInstalling(fakeCliArchive, { sha256: "0".repeat(64) })),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("installs nothing from an archive holding more than bw", () =>
    Effect.gen(function* () {
      const secrets = yield* SecretsService.SecretsService;
      const fileSystem = yield* FileSystem.FileSystem;
      expect((yield* secrets.installCli.pipe(Effect.flip)).reason).toBe("install_failed");
      expect(yield* fileSystem.exists(yield* managedPath)).toBe(false);
    }).pipe(
      Effect.provide(
        layerInstalling(
          makeZip([
            { name: "bw", data: new TextEncoder().encode(FAKE_BW_SCRIPT) },
            { name: "postinstall.sh", data: new TextEncoder().encode("#!/bin/sh\n") },
          ]),
        ),
      ),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("installs nothing when the binary isn't the pinned version", () =>
    Effect.gen(function* () {
      const secrets = yield* SecretsService.SecretsService;
      const fileSystem = yield* FileSystem.FileSystem;
      expect((yield* secrets.installCli.pipe(Effect.flip)).reason).toBe("install_failed");
      expect(yield* fileSystem.exists(yield* managedPath)).toBe(false);
    }).pipe(
      Effect.provide(layerInstalling(fakeCliArchive, { version: "2099.1.0" })),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );
});

describe("sandbox", () => {
  const managedNono = Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return path.join(config.stateDir, "fork", "bin", "nono");
  });

  it.live("turns on only once nono works here, then runs secret commands through it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { secrets } = yield* signIn();
      yield* grantProdDb(secrets);
      expect(yield* secrets.configure({ sandbox: true }).pipe(Effect.flip)).toMatchObject({
        reason: "sandbox_unavailable",
      });
      expect((yield* secrets.getState).sandbox.enabled).toBe(false);
      const nono = yield* writeFakeNono(yield* managedNono);
      const state = yield* secrets.configure({ sandbox: true });
      expect(state.sandbox).toMatchObject({
        enabled: true,
        path: yield* fileSystem.realPath(nono),
        managed: true,
        version: "0.80.0",
      });
      expect((yield* secrets.listForProject(projectA)).sandboxed).toBe(true);
      const result = yield* runAs(secrets, {
        aliases: ["PROD_DB"],
        command: 'case "$HOME" in "$TMPDIR"/*) echo "private home";; esac',
      });
      expect(result.stdout).toBe("private home\n");
      expect((yield* readFakeNonoRun(nono)).env.PROD_DB).toBe(PROD_DB_PASSWORD);
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("runs nothing while on and nono stops working, and spends no secretRef", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { secrets } = yield* signIn();
      yield* grantProdDb(secrets);
      const nono = yield* writeFakeNono(yield* managedNono);
      yield* secrets.configure({ sandbox: true });
      yield* fileSystem.remove(nono);
      const consumed = yield* Ref.make(false);
      const error = yield* runAs(secrets, {
        aliases: ["PROD_DB"],
        command: "echo ran",
        oneOff: { names: ["EXTRA"], consume: Ref.set(consumed, true).pipe(Effect.as(["value"])) },
      }).pipe(Effect.flip);
      expect(error).toMatchObject({ reason: "sandbox_unavailable" });
      expect(yield* Ref.get(consumed)).toBe(false);
      yield* secrets.configure({ sandbox: false });
      expect((yield* runAs(secrets, { aliases: ["PROD_DB"], command: "echo ran" })).stdout).toBe(
        "ran\n",
      );
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("refuses names the sandbox would drop, before spending a secretRef", () =>
    Effect.gen(function* () {
      const { secrets } = yield* signIn();
      yield* grantProdDb(secrets);
      yield* writeFakeNono(yield* managedNono);
      yield* secrets.configure({ sandbox: true });
      const consumed = yield* Ref.make(0);
      const consume = Ref.update(consumed, (count) => count + 1).pipe(Effect.as(["py-path"]));
      // nono removes these from the environment, so the command would run without them.
      expect(
        yield* runAs(secrets, {
          aliases: ["PROD_DB"],
          command: "true",
          oneOff: { names: ["PYTHONPATH"], consume },
        }).pipe(Effect.flip),
      ).toMatchObject({ reason: "sandbox_dropped_name", alias: "PYTHONPATH" });
      expect(yield* Ref.get(consumed)).toBe(0);
      yield* secrets.updateItem({
        accountId: DEFAULT_ACCOUNT_ID,
        itemId: PROD_DB_ITEM_ID,
        alias: "OP_SERVICE_ACCOUNT_TOKEN",
      });
      expect(
        yield* runAs(secrets, { aliases: ["OP_SERVICE_ACCOUNT_TOKEN"], command: "true" }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ reason: "sandbox_dropped_name", alias: "OP_SERVICE_ACCOUNT_TOKEN" });
      // Outside the sandbox the same names reach the command.
      yield* secrets.configure({ sandbox: false });
      const result = yield* runAs(secrets, {
        aliases: ["OP_SERVICE_ACCOUNT_TOKEN"],
        command: 'test -n "$OP_SERVICE_ACCOUNT_TOKEN" && test -n "$PYTHONPATH" && echo both',
        oneOff: { names: ["PYTHONPATH"], consume },
      });
      expect(result.stdout).toBe("both\n");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("installs the pinned nono from a verified archive", () =>
    Effect.gen(function* () {
      const secrets = yield* SecretsService.SecretsService;
      expect((yield* secrets.getState).sandbox).toMatchObject({
        path: null,
        installVersion: Nono.MANAGED_NONO_VERSION,
      });
      const state = yield* secrets.installSandbox;
      expect(state.sandbox).toMatchObject({
        enabled: false,
        managed: true,
        version: Nono.MANAGED_NONO_VERSION,
      });
      expect((yield* secrets.configure({ sandbox: true })).sandbox.enabled).toBe(true);
    }).pipe(
      Effect.provide(layerInstallingNono(fakeNonoArchive)),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("installs nothing from an archive that fails its checksum", () =>
    Effect.gen(function* () {
      const secrets = yield* SecretsService.SecretsService;
      const fileSystem = yield* FileSystem.FileSystem;
      expect(yield* secrets.installSandbox.pipe(Effect.flip)).toMatchObject({
        reason: "sandbox_install_failed",
      });
      expect(yield* fileSystem.exists(yield* managedNono)).toBe(false);
    }).pipe(
      Effect.provide(layerInstallingNono(fakeNonoArchive, { sha256: "0".repeat(64) })),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("installs nothing from an archive holding more than nono", () =>
    Effect.gen(function* () {
      const secrets = yield* SecretsService.SecretsService;
      const fileSystem = yield* FileSystem.FileSystem;
      expect(yield* secrets.installSandbox.pipe(Effect.flip)).toMatchObject({
        reason: "sandbox_install_failed",
      });
      expect(yield* fileSystem.exists(yield* managedNono)).toBe(false);
    }).pipe(
      Effect.provide(
        layerInstallingNono(
          makeTarGz([
            { name: "nono", data: new TextEncoder().encode(FAKE_NONO_SCRIPT) },
            { name: "install.sh", data: new TextEncoder().encode("#!/bin/sh\n") },
          ]),
        ),
      ),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("installs nothing when the binary isn't the pinned version", () =>
    Effect.gen(function* () {
      const secrets = yield* SecretsService.SecretsService;
      const fileSystem = yield* FileSystem.FileSystem;
      expect(yield* secrets.installSandbox.pipe(Effect.flip)).toMatchObject({
        reason: "sandbox_install_failed",
      });
      expect(yield* fileSystem.exists(yield* managedNono)).toBe(false);
    }).pipe(
      Effect.provide(layerInstallingNono(fakeNonoArchive, { version: "9.9.9" })),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );
});

describe("saving secrets", () => {
  const fromRef = (value: string) => ({ _tag: "Ref" as const, consume: Effect.succeed(value) });
  const fromCommand = (command: string, aliases: ReadonlyArray<string> = []) => ({
    _tag: "Command" as const,
    command,
    aliases,
    timeout: Duration.seconds(30),
  });

  const saveAs = (
    secrets: SecretsService.SecretsService["Service"],
    input: Partial<SecretsService.SaveSecretInput<OrchestratorMcpFailure>> &
      Pick<SecretsService.SaveSecretInput<OrchestratorMcpFailure>, "source">,
  ) =>
    secrets.saveSecret({
      projectId: projectA,
      sessionId: "thread-a",
      cwd: process.cwd(),
      alias: "NEW_TOKEN",
      name: "New token",
      kind: "login",
      username: null,
      authorize: Effect.void,
      stillLive: Effect.succeed(true),
      ...input,
    });

  const allowSaving = Effect.fn("allowSaving")(function* (
    secrets: SecretsService.SecretsService["Service"],
    accountId: string = DEFAULT_ACCOUNT_ID,
  ) {
    yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
    return yield* secrets.configure({
      defaultSaveDestination: { accountId, collectionId: INFRA_COLLECTION_ID },
    });
  });

  it.live("saves a private key pasted without its line breaks in its usual layout", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory } = yield* signIn();
      yield* allowSaving(secrets);
      const body = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW".repeat(
        3,
      );
      const lines = body.match(/.{1,70}/g) ?? [];
      const key = `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
      const result = yield* saveAs(secrets, {
        alias: "DEPLOY_KEY",
        kind: "note",
        source: fromRef(key.replaceAll("\n", "")),
      });
      expect(result.saved).toBe(true);
      const stored = (yield* readFakeVault(dataDirectory)).items.find(
        (item) => item.name === "New token",
      );
      expect(stored?.notes).toBe(key);
      const run = yield* runAs(secrets, {
        aliases: ["DEPLOY_KEY"],
        command: 'printf "%s" "$DEPLOY_KEY" | wc -l | tr -d " "',
      });
      expect(run.stdout).toBe(`${lines.length + 2}\n`);
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("saves a requested value as a login granted to the project", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory, accountId } = yield* signIn();
      expect((yield* allowSaving(secrets, accountId)).defaultSaveDestination).toEqual({
        accountId,
        collectionId: INFRA_COLLECTION_ID,
      });
      const value = "nT0k3n-Zx9-Qw8-Er7";
      const result = yield* saveAs(secrets, { username: "svc", source: fromRef(value) });
      expect(result).toEqual({
        saved: true,
        alias: "NEW_TOKEN",
        account: "agent@example.com",
        accountEmail: "agent@example.com",
        accountServerUrl: "https://vault.bitwarden.com",
        collection: "Acme / Infra",
        exitCode: null,
        timedOut: false,
        stderr: "",
      });
      const saved = accountOf(yield* secrets.getState, accountId).items.find(
        (item) => item.alias === "NEW_TOKEN",
      );
      expect(saved).toMatchObject({ name: "New token", kind: "login", username: "svc" });
      expect(saved?.grant).toEqual([projectA]);
      const stored = (yield* readFakeVault(dataDirectory)).items.find(
        (item) => item.name === "New token",
      );
      expect(stored?.login?.password).toBe(value);
      const run = yield* runAs(secrets, {
        aliases: ["NEW_TOKEN"],
        command: `test "$NEW_TOKEN" = '${value}' && echo match`,
      });
      expect(run.stdout).toBe("match\n");
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("saves a command's output as a note without returning it", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory } = yield* signIn();
      yield* allowSaving(secrets);
      const value = "gEn-Val-Zx8Cv7Bn6Mq5";
      const result = yield* saveAs(secrets, {
        alias: "GENERATED",
        name: "Generated key",
        kind: "note",
        source: fromCommand(`printf '%s\\n' '${value}'; echo "made ${value}" >&2`),
      });
      expect(result).toMatchObject({ saved: true, alias: "GENERATED", exitCode: 0 });
      expect(result.stderr).toBe("made [redacted:GENERATED]\n");
      const stored = (yield* readFakeVault(dataDirectory)).items.find(
        (item) => item.name === "Generated key",
      );
      expect(stored?.notes).toBe(value);
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("saves nothing when the command fails, and shows why", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory } = yield* signIn();
      yield* allowSaving(secrets);
      const itemsBefore = (yield* readFakeVault(dataDirectory)).items.length;
      const result = yield* saveAs(secrets, {
        source: fromCommand("echo partial; echo oops >&2; exit 3"),
      });
      expect(result).toEqual({
        saved: false,
        alias: null,
        account: null,
        collection: null,
        exitCode: 3,
        timedOut: false,
        stderr: "oops\n",
      });
      expect((yield* readFakeVault(dataDirectory)).items.length).toBe(itemsBefore);
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("filters a minted value from stderr when the command fails afterwards", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory } = yield* signIn();
      yield* allowSaving(secrets);
      const itemsBefore = (yield* readFakeVault(dataDirectory)).items.length;
      const result = yield* saveAs(secrets, {
        source: fromCommand(
          `v='gEn-Val-Zx8Cv7Bn6Mq5'; echo "$v"; echo "minted $v, then failed" >&2; exit 1`,
        ),
      });
      expect(result).toMatchObject({ saved: false, exitCode: 1 });
      expect(result.stderr).toBe("minted [redacted:NEW_TOKEN], then failed\n");
      expect((yield* readFakeVault(dataDirectory)).items.length).toBe(itemsBefore);
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("saves nothing into a vault that was logged out while the value was made", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory, vault } = yield* signIn();
      yield* allowSaving(secrets);
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gate = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-save-gate-" });
      const go = path.join(gate, "go");
      // Admitted at once, and it can't finish before the test creates the file.
      const saving = yield* saveAs(secrets, {
        source: fromCommand(
          `while [ ! -e '${go}' ]; do sleep 0.05; done; echo 'gEn-Val-Zx8Cv7Bn6Mq5'`,
        ),
      }).pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
      yield* secrets.logout({ accountId: DEFAULT_ACCOUNT_ID });
      yield* signInFromTerminal(secrets, DEFAULT_ACCOUNT_ID);
      yield* secrets.unlock({ accountId: DEFAULT_ACCOUNT_ID, password: vault.password });
      yield* secrets.setCollections({
        accountId: DEFAULT_ACCOUNT_ID,
        collectionIds: [BILLING_COLLECTION_ID],
      });
      yield* secrets.configure({
        defaultSaveDestination: {
          accountId: DEFAULT_ACCOUNT_ID,
          collectionId: BILLING_COLLECTION_ID,
        },
      });
      const itemsBefore = (yield* readFakeVault(dataDirectory)).items.length;
      yield* fileSystem.writeFileString(go, "");
      const outcome = yield* Fiber.join(saving);
      assert(outcome._tag === "Failure");
      expect((yield* readFakeVault(dataDirectory)).items.length).toBe(itemsBefore);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("rechecks the caller after waiting on other vault work, before using its answer", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory } = yield* signIn();
      yield* allowSaving(secrets);
      const pause = yield* CliPause;
      const stopped = yield* Ref.make(false);
      const consumed = yield* Ref.make(0);
      yield* pause.arm("listItems");
      const syncing = yield* secrets.sync({ accountId: DEFAULT_ACCOUNT_ID }).pipe(Effect.forkChild);
      yield* pause.reached;
      const saving = yield* saveAs(secrets, {
        source: {
          _tag: "Ref",
          consume: Ref.update(consumed, (count) => count + 1).pipe(Effect.as("nT0k3n-Zx9-Qw8-Er7")),
        },
        authorize: Effect.flatMap(Ref.get(stopped), (isStopped) =>
          isStopped
            ? Effect.fail(
                new OrchestratorMcpFailure({ code: "parent_not_active", message: "run ended" }),
              )
            : Effect.void,
        ),
      }).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      // The caller's run ends while its save waits behind the sync.
      yield* Ref.set(stopped, true);
      yield* pause.release;
      yield* Fiber.join(syncing);
      expect(yield* Fiber.join(saving)).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(consumed)).toBe(0);
      expect(
        (yield* readFakeVault(dataDirectory)).items.some((item) => item.name === "New token"),
      ).toBe(false);
    }).pipe(
      Effect.provide(layerPausable),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("won't save for a run that ended while it waited, though a newer run is live", () =>
    Effect.gen(function* () {
      const { secrets, dataDirectory } = yield* signIn();
      yield* allowSaving(secrets);
      const pause = yield* CliPause;
      const runEnded = yield* Ref.make(false);
      const consumed = yield* Ref.make(0);
      yield* pause.arm("listItems");
      const syncing = yield* secrets.sync({ accountId: DEFAULT_ACCOUNT_ID }).pipe(Effect.forkChild);
      yield* pause.reached;
      const saving = yield* saveAs(secrets, {
        source: {
          _tag: "Ref",
          consume: Ref.update(consumed, (count) => count + 1).pipe(Effect.as("nT0k3n-Zx9-Qw8-Er7")),
        },
        // A newer run keeps the thread live, so authorize passes; only the asking run ended.
        stillLive: Effect.map(Ref.get(runEnded), (ended) => !ended),
      }).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Ref.set(runEnded, true);
      yield* pause.release;
      yield* Fiber.join(syncing);
      expect(yield* Fiber.join(saving)).toMatchObject({ reason: "run_stopped" });
      expect(yield* Ref.get(consumed)).toBe(0);
      expect(
        (yield* readFakeVault(dataDirectory)).items.some((item) => item.name === "New token"),
      ).toBe(false);
    }).pipe(
      Effect.provide(layerPausable),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("refuses until the user chooses where secrets are saved", () =>
    Effect.gen(function* () {
      const { secrets } = yield* signIn();
      const error = yield* saveAs(secrets, { source: fromRef("nT0k3n-Zx9-Qw8-Er7") }).pipe(
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "save_not_configured" });
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("refuses an alias another secret uses, and a multi-line login", () =>
    Effect.gen(function* () {
      const { secrets } = yield* signIn();
      yield* allowSaving(secrets);
      const taken = yield* saveAs(secrets, {
        alias: "PROD_DB",
        source: fromRef("nT0k3n-Zx9-Qw8-Er7"),
      }).pipe(Effect.flip);
      expect(taken).toMatchObject({ reason: "alias_taken" });
      const multiline = yield* saveAs(secrets, { source: fromRef("line one\nline two") }).pipe(
        Effect.flip,
      );
      expect(multiline).toMatchObject({ reason: "value_multiline" });
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("stops saving when its collection is no longer synced", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      yield* allowSaving(secrets, accountId);
      const state = yield* secrets.setCollections({
        accountId,
        collectionIds: [BILLING_COLLECTION_ID],
      });
      expect(state.defaultSaveDestination).toBeNull();
      const error = yield* saveAs(secrets, { source: fromRef("nT0k3n-Zx9-Qw8-Er7") }).pipe(
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "save_not_configured" });
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live("reports a collection Bitwarden won't let the account add to", () =>
    Effect.gen(function* () {
      const vault = defaultVault();
      const { secrets } = yield* signIn({
        ...vault,
        collections: vault.collections.map((collection) =>
          collection.id === INFRA_COLLECTION_ID ? { ...collection, readOnly: true } : collection,
        ),
      });
      yield* allowSaving(secrets);
      const error = yield* saveAs(secrets, { source: fromRef("nT0k3n-Zx9-Qw8-Er7") }).pipe(
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "save_failed" });
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );
});

describe("Windows hosts", () => {
  /**
   * A Windows host: `bw.exe`, Docker Desktop's pipe, and a fake Docker that
   * runs each container's commands on this machine.
   */
  const windowsHost = Effect.fn("windowsHost")(function* (built = true) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-secrets-windows-" });
    const bin = path.join(root, "bin");
    const engine = path.join(root, "engine");
    yield* installFakeDocker({
      binDirectory: bin,
      stateDirectory: engine,
      name: "docker.exe",
      state: { endpoint: "npipe:////./pipe/dockerDesktopLinuxEngine", built },
    });
    const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-windows-project-" });
    const guest = path.join(root, "guest");
    const layer = SecretsService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(BitwardenCli.layer, DockerRunner.layer, Nono.layer, SecureExec.layer),
      ),
      Layer.provideMerge(
        Layer.mergeAll(ServerConfig.layerTest(root, path.join(root, "t3")), memorySecretStore),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          EffectNodeCrypto.layer,
          noDownloads,
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Environment, { PATH: bin, DOCKER_CONFIG: engine }),
          Layer.succeed(HostProcess.HomeDirectory, root),
          Layer.succeed(DockerRunner.TestPipe, () => path.join(engine, "engine.sock")),
          Layer.succeed(DockerRunner.GuestLayoutOverride, {
            executions: path.join(guest, "executions"),
            temp: path.join(guest, "tmp"),
            home: path.join(guest, "home"),
            askpass: path.join(guest, "askpass"),
            path: hermeticPath,
            env: {},
          }),
        ),
      ),
    );
    return { bin, engine, workspace, layer };
  });

  /** Signs in and unlocks with `bw.exe`, as the PowerShell command Settings shows would. */
  const signInOnWindows = Effect.fn("signInOnWindows")(function* (bin: string) {
    const secrets = yield* SecretsService.SecretsService;
    const cli = yield* BitwardenCli.BitwardenCli;
    const vault = defaultVault();
    const cliPath = yield* installFakeBitwarden({
      binDirectory: bin,
      dataDirectory: cli.dataDirectory,
      vault,
      name: "bw.exe",
    });
    yield* secrets.configure({ cliPath });
    yield* secrets.addAccount({});
    const { cli: found } = yield* secrets.getState;
    const { loginCommand } = accountOf(yield* secrets.getState, DEFAULT_ACCOUNT_ID);
    const bw = found.path ?? "";
    expect(bw.endsWith("bw.exe")).toBe(true);
    expect(loginCommand).toBe(
      `& { $env:BITWARDENCLI_APPDATA_DIR = '${cli.dataDirectory}'; & '${bw}' login; if ($LASTEXITCODE -eq 0) { & '${bw}' lock }; Remove-Item Env:BITWARDENCLI_APPDATA_DIR }`,
    );
    yield* Effect.sync(() =>
      NodeChildProcess.execFileSync(cliPath, ["login"], {
        env: { BITWARDENCLI_APPDATA_DIR: cli.dataDirectory },
        stdio: "ignore",
      }),
    );
    yield* secrets.unlock({ accountId: DEFAULT_ACCOUNT_ID, password: vault.password });
    yield* grantProdDb(secrets, DEFAULT_ACCOUNT_ID);
    return secrets;
  });

  it.live("runs commands in the session's container, and destroys it when Bitwarden locks", () =>
    Effect.gen(function* () {
      const { bin, engine, workspace, layer } = yield* windowsHost();
      yield* Effect.gen(function* () {
        const secrets = yield* signInOnWindows(bin);
        const state = yield* secrets.getState;
        expect(state.sandbox.enabled).toBe(true);
        expect(state.sandbox.docker).toEqual({ status: "ready", serverVersion: "29.0.0" });
        expect(yield* secrets.listForProject(projectA)).toMatchObject({
          sandboxed: true,
          containerized: true,
        });
        const result = yield* runAs(secrets, {
          aliases: ["PROD_DB"],
          command: 'echo "${#PROD_DB} $PROD_DB"',
          cwd: workspace,
        });
        expect(result.stdout).toBe(`${PROD_DB_PASSWORD.length} [redacted:PROD_DB]\n`);
        expect(Object.keys((yield* readFakeDocker(engine)).containers)).toHaveLength(1);
        yield* secrets.lock({ accountId: DEFAULT_ACCOUNT_ID });
        expect((yield* readFakeDocker(engine)).containers).toEqual({});
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("filters a value an earlier command left in the container from later output", () =>
    Effect.gen(function* () {
      const { bin, workspace, layer } = yield* windowsHost();
      yield* Effect.gen(function* () {
        const secrets = yield* signInOnWindows(bin);
        yield* runAs(secrets, {
          aliases: ["PROD_DB"],
          command: 'printf "%s" "$PROD_DB" > "$HOME/cache"',
          cwd: workspace,
        });
        const later = yield* runAs(secrets, {
          aliases: [],
          command: 'cat "$HOME/cache"',
          cwd: workspace,
          oneOff: { names: ["OTHER"], consume: Effect.succeed(["unrelated-Zx8Cv7Bn6Mq5"]) },
        });
        expect(later.stdout).toBe("[redacted:PROD_DB]");
        expect(later.redacted).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("destroys every container when Bitwarden locks, even one given only one-use values", () =>
    Effect.gen(function* () {
      const { bin, engine, workspace, layer } = yield* windowsHost();
      yield* Effect.gen(function* () {
        const secrets = yield* signInOnWindows(bin);
        yield* runAs(secrets, {
          aliases: [],
          command: "true",
          cwd: workspace,
          oneOff: { names: ["TYPED"], consume: Effect.succeed(["typed-Zx8Cv7Bn6Mq5"]) },
        });
        expect(Object.keys((yield* readFakeDocker(engine)).containers)).toHaveLength(1);
        yield* secrets.lock({ accountId: DEFAULT_ACCOUNT_ID });
        expect((yield* readFakeDocker(engine)).containers).toEqual({});
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("destroys containers when Bitwarden turns out to be locked outside T3", () =>
    Effect.gen(function* () {
      const { bin, engine, workspace, layer } = yield* windowsHost();
      yield* Effect.gen(function* () {
        const secrets = yield* signInOnWindows(bin);
        const cli = yield* BitwardenCli.BitwardenCli;
        yield* runAs(secrets, { aliases: ["PROD_DB"], command: "true", cwd: workspace });
        expect(Object.keys((yield* readFakeDocker(engine)).containers)).toHaveLength(1);
        // `bw lock` in a terminal ends the session T3 holds.
        yield* Effect.sync(() =>
          NodeChildProcess.execFileSync(NodePath.join(bin, "bw.exe"), ["lock"], {
            env: { BITWARDENCLI_APPDATA_DIR: cli.dataDirectory },
            stdio: "ignore",
          }),
        );
        const error = yield* runAs(secrets, {
          aliases: ["PROD_DB"],
          command: "true",
          cwd: workspace,
        }).pipe(Effect.flip);
        assert(isSecureCommandError(error));
        expect(error.reason).toBe("locked");
        expect((yield* readFakeDocker(engine)).containers).toEqual({});
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const saveGenerated = (
    secrets: SecretsService.SecretsService["Service"],
    workspace: string,
    command: string,
  ) =>
    Effect.gen(function* () {
      yield* secrets.setCollections({
        accountId: DEFAULT_ACCOUNT_ID,
        collectionIds: [INFRA_COLLECTION_ID],
      });
      yield* secrets.configure({
        defaultSaveDestination: {
          accountId: DEFAULT_ACCOUNT_ID,
          collectionId: INFRA_COLLECTION_ID,
        },
      });
      return yield* secrets.saveSecret({
        projectId: projectA,
        sessionId: "thread-a",
        cwd: workspace,
        alias: "MINTED",
        name: "Minted",
        kind: "login",
        username: null,
        source: { _tag: "Command", command, aliases: [], timeout: Duration.seconds(30) },
        authorize: Effect.void,
        stillLive: Effect.succeed(true),
      });
    });

  it.live("destroys the container a secret was saved from", () =>
    Effect.gen(function* () {
      const { bin, engine, workspace, layer } = yield* windowsHost();
      yield* Effect.gen(function* () {
        const secrets = yield* signInOnWindows(bin);
        const saved = yield* saveGenerated(
          secrets,
          workspace,
          'v=gen-Zx8Cv7Bn6Mq5Wl4; printf "%s" "$v" > "$HOME/minted"; echo "$v"',
        );
        expect(saved.saved).toBe(true);
        expect((yield* readFakeDocker(engine)).containers).toEqual({});
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("destroys the container when a save's command printed too much to read", () =>
    Effect.gen(function* () {
      const { bin, engine, workspace, layer } = yield* windowsHost();
      yield* Effect.gen(function* () {
        const secrets = yield* signInOnWindows(bin);
        const error = yield* saveGenerated(
          secrets,
          workspace,
          'echo gen-Zx8Cv7Bn6Mq5Wl4 > "$HOME/minted"; head -c 2000000 /dev/zero',
        ).pipe(Effect.flip);
        assert(isSecureCommandError(error));
        expect(error.reason).toBe("value_invalid");
        expect((yield* readFakeDocker(engine)).containers).toEqual({});
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("destroys the container when a value it received is revoked", () =>
    Effect.gen(function* () {
      const { bin, engine, workspace, layer } = yield* windowsHost();
      yield* Effect.gen(function* () {
        const secrets = yield* signInOnWindows(bin);
        yield* runAs(secrets, { aliases: ["PROD_DB"], command: "true", cwd: workspace });
        expect(Object.keys((yield* readFakeDocker(engine)).containers)).toHaveLength(1);
        yield* secrets.updateItem({
          accountId: DEFAULT_ACCOUNT_ID,
          itemId: PROD_DB_ITEM_ID,
          grant: [],
        });
        expect((yield* readFakeDocker(engine)).containers).toEqual({});
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "runs nothing until the secure runner is installed, without spending one-use values",
    () =>
      Effect.gen(function* () {
        const { bin, workspace, layer } = yield* windowsHost(false);
        yield* Effect.gen(function* () {
          const secrets = yield* signInOnWindows(bin);
          expect((yield* secrets.getState).sandbox.docker?.status).toBe("runner_missing");
          const spent = yield* Ref.make(false);
          const error = yield* runAs(secrets, {
            aliases: ["PROD_DB"],
            command: "true",
            cwd: workspace,
            oneOff: { names: ["ONE_OFF"], consume: Ref.set(spent, true).pipe(Effect.as(["x"])) },
          }).pipe(Effect.flip);
          assert(isSecureCommandError(error));
          expect(error.reason).toBe("runner_unavailable");
          expect(yield* Ref.get(spent)).toBe(false);
          const installed = yield* secrets.installSandbox;
          expect(installed.sandbox.docker?.status).toBe("ready");
          const result = yield* runAs(secrets, {
            aliases: ["PROD_DB"],
            command: "echo ran",
            cwd: workspace,
          });
          expect(result.stdout).toBe("ran\n");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("multi-account Bitwarden, collection grants, and save approval", () => {
  const ORG_B_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  const ORG_B_PROD_COL_ID = "8b7c6d5e-4f3a-4b2c-9d1e-0f9a8b7c6d5e";
  const ORG_B_RO_COL_ID = "7c6d5e4f-3a2b-4c1d-8e0f-9a8b7c6d5e4f";
  const ORG_B_DB_ITEM_ID = "6d5e4f3a-2b1c-4d0e-9f8a-7b6c5d4e3f2a";
  const ORG_B_DB_PASSWORD = "oRgB-Pr0d-Pa55w0rd!9Kp";

  const secondVault = (): FakeVault => ({
    email: "adam@org-b.example.com",
    password: "second org passphrase",
    organizations: [{ id: ORG_B_ID, name: "Org B" }],
    collections: [
      { id: ORG_B_PROD_COL_ID, organizationId: ORG_B_ID, name: "Prod" },
      { id: ORG_B_RO_COL_ID, organizationId: ORG_B_ID, name: "ReadOnly", readOnly: true },
    ],
    items: [
      {
        id: ORG_B_DB_ITEM_ID,
        type: 1,
        name: "Prod DB",
        login: { username: "orgb-app", password: ORG_B_DB_PASSWORD },
        collectionIds: [ORG_B_PROD_COL_ID],
      },
    ],
  });

  const signInSecondAccount = Effect.fn("signInSecondAccount")(function* (
    secrets: SecretsService.SecretsService["Service"],
    vault: FakeVault = secondVault(),
  ) {
    const cli = yield* BitwardenCli.BitwardenCli;
    const fileSystem = yield* FileSystem.FileSystem;
    const added = yield* secrets.addAccount({ label: "Org B" });
    const account = added.accounts.find((candidate) => candidate.label === "Org B");
    assert(account !== undefined);
    const dataDirectory = cli.dataDirectoryForAccount(account.id);
    yield* fileSystem.makeDirectory(dataDirectory, { recursive: true });
    yield* writeFakeVault(dataDirectory, vault);
    yield* signInFromTerminal(secrets, account.id);
    const state = yield* secrets.unlock({ accountId: account.id, password: vault.password });
    return { accountId: account.id, dataDirectory, vault, state };
  });

  it.live("migrates a v1 secrets.json file seamlessly into v2 with default account", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-secrets-v1-" });
      const file = path.join(root, "secrets.json");
      const v1 = {
        version: 1,
        cliPath: "/usr/local/bin/bw",
        serverUrl: "https://vault.bitwarden.eu",
        keepUnlocked: true,
        account: { email: "legacy@example.com", serverUrl: "https://vault.bitwarden.eu" },
        collections: [
          {
            id: INFRA_COLLECTION_ID,
            organizationId: "0f6a2b54-6f0e-4d9c-9f5a-6b2f3c1d7e01",
            organizationName: "Acme",
            name: "Infra",
          },
        ],
        items: [
          {
            itemId: PROD_DB_ITEM_ID,
            name: "Prod DB",
            kind: "login",
            username: "app",
            collectionIds: [INFRA_COLLECTION_ID],
            alias: "PROD_DB",
            grant: [projectA],
          },
        ],
        lastSyncedAt: "2026-11-01T00:00:00.000Z",
        saveCollectionId: INFRA_COLLECTION_ID,
        sandbox: true,
      };
      yield* fileSystem.writeFileString(file, JSON.stringify(v1));
      const migrated = yield* loadSecretsFile(file);
      expect(migrated.version).toBe(2);
      expect(migrated.cliPath).toBe("/usr/local/bin/bw");
      expect(migrated.sandbox).toBe(true);
      expect(migrated.defaultSaveDestination).toEqual({
        accountId: DEFAULT_ACCOUNT_ID,
        collectionId: INFRA_COLLECTION_ID,
      });
      expect(migrated.accounts).toHaveLength(1);
      expect(migrated.accounts[0]).toMatchObject({
        id: DEFAULT_ACCOUNT_ID,
        keepUnlocked: true,
        serverUrl: "https://vault.bitwarden.eu",
        account: { email: "legacy@example.com", serverUrl: "https://vault.bitwarden.eu" },
      });
      expect(migrated.accounts[0]?.items[0]?.grant).toEqual([projectA]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "associates collections from separate Bitwarden accounts with separate projects and isolates locking",
    () =>
      Effect.gen(function* () {
        const { secrets, accountId: accA } = yield* signIn();
        yield* secrets.updateAccount({ accountId: accA, label: "Org A" });
        yield* secrets.setCollections({ accountId: accA, collectionIds: [INFRA_COLLECTION_ID] });
        yield* secrets.updateCollection({
          accountId: accA,
          collectionId: INFRA_COLLECTION_ID,
          grant: [projectA],
        });

        const { accountId: accB } = yield* signInSecondAccount(secrets);
        yield* secrets.setCollections({ accountId: accB, collectionIds: [ORG_B_PROD_COL_ID] });
        yield* secrets.updateCollection({
          accountId: accB,
          collectionId: ORG_B_PROD_COL_ID,
          grant: [projectB],
        });

        // Both accounts have a secret aliased PROD_DB, and each project resolves its own organization's value.
        const resA = yield* runAs(secrets, {
          projectId: projectA,
          aliases: ["PROD_DB"],
          command: `test "$PROD_DB" = '${PROD_DB_PASSWORD}' && echo org-a`,
        });
        expect(resA.stdout).toBe("org-a\n");

        const resB = yield* runAs(secrets, {
          projectId: projectB,
          aliases: ["PROD_DB"],
          command: `test "$PROD_DB" = '${ORG_B_DB_PASSWORD}' && echo org-b`,
        });
        expect(resB.stdout).toBe("org-b\n");

        // Locking Org A leaves Org B ready and usable for project B.
        yield* secrets.lock({ accountId: accA });
        expect((yield* secrets.listForProject(projectA)).bitwarden).toBe("locked");
        expect((yield* secrets.listForProject(projectA)).lockedAccounts).toEqual(["Org A"]);
        expect((yield* secrets.listForProject(projectB)).bitwarden).toBe("ready");
        const resBAfterLock = yield* runAs(secrets, {
          projectId: projectB,
          aliases: ["PROD_DB"],
          command: "echo still-works",
        });
        expect(resBAfterLock.stdout).toBe("still-works\n");
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live(
    "fails safely with ambiguous_alias when two accounts expose the same alias to one project",
    () =>
      Effect.gen(function* () {
        const { secrets, accountId: accA } = yield* signIn();
        yield* secrets.setCollections({ accountId: accA, collectionIds: [INFRA_COLLECTION_ID] });
        yield* secrets.updateCollection({
          accountId: accA,
          collectionId: INFRA_COLLECTION_ID,
          grant: [projectA],
        });
        const { accountId: accB } = yield* signInSecondAccount(secrets);
        yield* secrets.setCollections({ accountId: accB, collectionIds: [ORG_B_PROD_COL_ID] });
        yield* secrets.updateCollection({
          accountId: accB,
          collectionId: ORG_B_PROD_COL_ID,
          grant: [projectA],
        });

        const error = yield* runAs(secrets, {
          projectId: projectA,
          aliases: ["PROD_DB"],
          command: "true",
        }).pipe(Effect.flip);
        expect(error).toMatchObject({ reason: "ambiguous_alias", alias: "PROD_DB" });
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live(
    "approval flow preselects project collection, allows switching account/collection, and retries after read-only failure",
    () =>
      Effect.gen(function* () {
        const { secrets, accountId: accA } = yield* signIn();
        yield* secrets.updateAccount({ accountId: accA, label: "Org A" });
        yield* secrets.setCollections({ accountId: accA, collectionIds: [INFRA_COLLECTION_ID] });
        yield* secrets.updateCollection({
          accountId: accA,
          collectionId: INFRA_COLLECTION_ID,
          grant: [projectA],
        });

        const { accountId: accB, dataDirectory: dirB } = yield* signInSecondAccount(secrets);
        yield* secrets.setCollections({
          accountId: accB,
          collectionIds: [ORG_B_PROD_COL_ID, ORG_B_RO_COL_ID],
        });

        const threadId = ThreadId.make("thread-save");
        const turnItemId = TurnItemId.make("turn-item:fork-secret-save:test-1");
        const prepared = yield* secrets.prepareSaveApproval({
          turnItemId,
          threadId,
          projectId: projectA,
          sessionId: "thread-save",
          cwd: process.cwd(),
          alias: "STRIPE_KEY",
          name: "Stripe API Key",
          kind: "login",
          username: "stripe",
          reason: "Needed for billing sync",
          source: { _tag: "Input" },
          authorize: Effect.void,
          stillLive: Effect.succeed(true),
        });

        // Default preselects Project A's associated collection on Org A.
        expect(prepared.pending.defaultDestination).toEqual({
          accountId: accA,
          collectionId: INFRA_COLLECTION_ID,
        });
        expect(prepared.pending.destinations.length).toBe(3);

        // Picking Org B's read-only collection fails cleanly and keeps the pending save open for retry.
        const roError = yield* secrets
          .answerPendingSave({
            threadId,
            turnItemId,
            answer: {
              type: "save",
              accountId: accB,
              collectionId: ORG_B_RO_COL_ID,
              secret: "sk_live_secret_value_1234",
            },
          })
          .pipe(Effect.flip);
        expect(roError.reason).toBe("save_failed");
        expect(yield* secrets.getPendingSave({ threadId, turnItemId })).not.toBeNull();

        // Switching to Org B's writable Prod collection succeeds, grants to project A directly, and resolves outcome.
        const answered = yield* secrets.answerPendingSave({
          threadId,
          turnItemId,
          answer: {
            type: "save",
            accountId: accB,
            collectionId: ORG_B_PROD_COL_ID,
            secret: "sk_live_secret_value_1234",
          },
        });
        expect(answered).toEqual({
          status: "saved",
          alias: "STRIPE_KEY",
          accountLabel: "Org B",
          accountEmail: "adam@org-b.example.com",
          accountServerUrl: "https://vault.bitwarden.com",
          collectionLabel: "Org B / Prod",
        });
        const outcome = yield* prepared.awaitOutcome;
        expect(outcome).toMatchObject({
          _tag: "Saved",
          result: {
            saved: true,
            alias: "STRIPE_KEY",
            account: "Org B",
            collection: "Org B / Prod",
          },
        });
        const stored = (yield* readFakeVault(dirB)).items.find(
          (item) => item.name === "Stripe API Key",
        );
        expect(stored?.login?.password).toBe("sk_live_secret_value_1234");
        // Immediately usable in project A even though saved to Org B's collection.
        const run = yield* runAs(secrets, {
          projectId: projectA,
          aliases: ["STRIPE_KEY"],
          command: `test "$STRIPE_KEY" = 'sk_live_secret_value_1234' && echo ok`,
        });
        expect(run.stdout).toBe("ok\n");
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live("command-generated save approval does not execute the command when declined", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-cmd-decline-" });
      const marker = path.join(tempDir, "ran");

      const threadId = ThreadId.make("thread-cmd");
      const turnItemId = TurnItemId.make("turn-item:fork-secret-save:cmd-1");
      const prepared = yield* secrets.prepareSaveApproval({
        turnItemId,
        threadId,
        projectId: projectA,
        sessionId: "thread-cmd",
        cwd: tempDir,
        alias: "GEN_TOKEN",
        name: "Generated token",
        kind: "login",
        username: null,
        reason: null,
        source: {
          _tag: "Command",
          command: `touch '${marker}' && echo 'generated-token-123456'`,
          aliases: [],
          timeout: Duration.seconds(30),
        },
        authorize: Effect.void,
        stillLive: Effect.succeed(true),
      });

      const declined = yield* secrets.answerPendingSave({
        threadId,
        turnItemId,
        answer: { type: "decline" },
      });
      expect(declined.status).toBe("declined");
      expect(yield* prepared.awaitOutcome).toEqual({ _tag: "Declined" });
      expect(yield* fileSystem.exists(marker)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live(
    "refuses collection-inherited secret when moved in Bitwarden to an ungranted synced collection before resync",
    () =>
      Effect.gen(function* () {
        const { secrets, accountId } = yield* signIn();
        const cli = yield* BitwardenCli.BitwardenCli;
        // Sync both Infra and Billing, but only grant Infra to projectA.
        yield* secrets.setCollections({
          accountId,
          collectionIds: [INFRA_COLLECTION_ID, BILLING_COLLECTION_ID],
        });
        yield* secrets.updateCollection({
          accountId,
          collectionId: INFRA_COLLECTION_ID,
          grant: [projectA],
        });

        // Move PROD_DB in the live Bitwarden vault from Infra to Billing without resyncing T3.
        const dir = cli.dataDirectoryForAccount(accountId);
        const vault = yield* readFakeVault(dir);
        const updatedItems = vault.items.map((item) =>
          item.name === "Prod DB" ? { ...item, collectionIds: [BILLING_COLLECTION_ID] } : item,
        );
        yield* writeFakeVault(dir, { ...vault, items: updatedItems });

        const err = yield* runAs(secrets, {
          projectId: projectA,
          aliases: ["PROD_DB"],
          command: "echo should-not-run",
        }).pipe(Effect.flip);
        expect(err).toMatchObject({ reason: "item_unavailable" });
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live(
    "projectToggle updates one project on a collection without clobbering concurrent grants",
    () =>
      Effect.gen(function* () {
        const { secrets, accountId } = yield* signIn();
        yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
        yield* secrets.updateCollection({
          accountId,
          collectionId: INFRA_COLLECTION_ID,
          projectToggle: { projectId: projectA, granted: true },
        });
        yield* secrets.updateCollection({
          accountId,
          collectionId: INFRA_COLLECTION_ID,
          projectToggle: { projectId: projectB, granted: true },
        });
        // Removing projectA preserves projectB.
        const after = yield* secrets.updateCollection({
          accountId,
          collectionId: INFRA_COLLECTION_ID,
          projectToggle: { projectId: projectA, granted: false },
        });
        const col = after.accounts[0]?.selectedCollections.find(
          (c) => c.id === INFRA_COLLECTION_ID,
        );
        expect(col?.grant).toEqual([projectB]);
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live(
    "disabling saving for a project revokes outstanding save cards and refuses late answers",
    () =>
      Effect.gen(function* () {
        const { secrets, accountId } = yield* signIn();
        yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
        const threadId = ThreadId.make("thread-disable");
        const turnItemId = TurnItemId.make("turn-item:fork-secret-save:disable-1");
        const prepared = yield* secrets.prepareSaveApproval({
          turnItemId,
          threadId,
          projectId: projectA,
          sessionId: "thread-disable",
          cwd: "/tmp",
          alias: "LATE_KEY",
          name: "Late key",
          kind: "login",
          username: null,
          reason: null,
          source: { _tag: "Input" },
          authorize: Effect.void,
          stillLive: Effect.succeed(true),
        });

        // Admin turns off saving for projectA while card is pending.
        yield* secrets.setProjectSaveDestination({ projectId: projectA, destination: null });
        expect(yield* prepared.awaitOutcome).toEqual({ _tag: "Cancelled" });
        expect(yield* secrets.getPendingSave({ threadId, turnItemId })).toBeNull();

        const lateErr = yield* secrets
          .answerPendingSave({
            threadId,
            turnItemId,
            answer: {
              type: "save",
              accountId,
              collectionId: INFRA_COLLECTION_ID,
              secret: "should-not-save",
            },
          })
          .pipe(Effect.flip);
        expect(lateErr.reason).toBe("pending_save_not_found");
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live("does not leak unrelated locked account labels to a project with no grants", () =>
    Effect.gen(function* () {
      const { secrets, accountId } = yield* signIn();
      yield* secrets.updateAccount({ accountId, label: "Personal Vault" });
      yield* secrets.setCollections({ accountId, collectionIds: [INFRA_COLLECTION_ID] });
      yield* secrets.updateCollection({
        accountId,
        collectionId: INFRA_COLLECTION_ID,
        grant: [projectA],
      });
      yield* secrets.lock({ accountId });

      // projectA has a collection in this account, so it sees the locked account label.
      const listA = yield* secrets.listForProject(projectA);
      expect(listA.bitwarden).toBe("locked");
      expect(listA.lockedAccounts).toEqual(["Personal Vault"]);

      // projectB has no grants in this account, so it sees generic locked status without account labels.
      const listB = yield* secrets.listForProject(projectB);
      expect(listB.bitwarden).toBe("locked");
      expect(listB.lockedAccounts).toEqual([]);
    }).pipe(
      Effect.provide(layerReal),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    ),
  );

  it.live(
    "discovers, syncs, resolves, enforces live membership, and saves items in personal vault folders",
    () =>
      Effect.gen(function* () {
        const folderId = "6b7c8d9e-0f1a-4b2c-8d3e-4f5a6b7c8d9e";
        const otherFolderId = "7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f";
        const personalItemId = "8d9e0f1a-2b3c-4d4e-af5a-6b7c8d9e0f1a";
        const personalSecret = "pEr50n4l-T0k3n!9zQ2";
        const base = defaultVault();
        const vault = {
          ...base,
          folders: [
            { id: folderId, name: "Ortho-Agent-Access" },
            { id: otherFolderId, name: "Other Personal" },
          ],
          items: [
            ...base.items,
            {
              id: personalItemId,
              type: 1 as const,
              name: "test1",
              login: { username: "testuser", password: personalSecret },
              collectionIds: [],
              folderId,
            },
          ],
        };
        const { secrets, accountId, account, dataDirectory } = yield* signIn(vault);

        // Lists personal folders alongside org collections and excludes Bitwarden's synthetic "No Folder".
        expect(
          account.availableCollections.map((c) => ({
            id: c.id,
            kind: c.kind,
            name: c.name,
            org: c.organizationName,
          })),
        ).toEqual([
          { id: folderId, kind: "folder", name: "Ortho-Agent-Access", org: null },
          { id: otherFolderId, kind: "folder", name: "Other Personal", org: null },
          { id: BILLING_COLLECTION_ID, kind: "collection", name: "Billing", org: "Acme" },
          { id: INFRA_COLLECTION_ID, kind: "collection", name: "Infra", org: "Acme" },
        ]);

        // Syncing the personal folder imports its items and inherits project grants.
        const synced = yield* secrets.setCollections({ accountId, collectionIds: [folderId] });
        expect(synced.accounts[0]?.items.map((item) => item.alias)).toEqual(["TEST1"]);
        yield* secrets.updateCollection({
          accountId,
          collectionId: folderId,
          grant: [projectA],
        });

        const listed = yield* secrets.listForProject(projectA);
        expect(listed.secrets).toEqual([
          { alias: "TEST1", kind: "login", name: "test1", username: "testuser" },
        ]);

        const runResult = yield* runAs(secrets, {
          projectId: projectA,
          aliases: ["TEST1"],
          command: `test "$TEST1" = '${personalSecret}' && printf '%s' "$TEST1"`,
        });
        expect(runResult.exitCode).toBe(0);
        expect(runResult.stdout).toBe("[redacted:TEST1]");

        // Saving a new secret to the personal folder writes a personal item with folderId.
        const saved = yield* secrets.saveSecret({
          projectId: projectA,
          sessionId: "thread-folder-save",
          cwd: "/tmp",
          alias: "NEW_PERSONAL_KEY",
          name: "New personal key",
          kind: "login",
          username: "bot",
          destination: { accountId, collectionId: folderId },
          source: { _tag: "Value", value: "s3cr3t-Valu3-Personal!" },
          authorize: Effect.void,
          stillLive: Effect.succeed(true),
        });
        expect(saved.saved).toBe(true);
        expect(saved.collection).toBe("My vault / Ortho-Agent-Access");
        const diskVault = yield* readFakeVault(dataDirectory);
        const created = diskVault.items.find((item) => item.name === "New personal key");
        expect(created?.folderId).toBe(folderId);
        expect(created?.collectionIds).toEqual([]);

        // Moving test1 out of the synced folder immediately blocks execution before re-sync.
        yield* writeFakeVault(dataDirectory, {
          ...diskVault,
          items: diskVault.items.map((item) =>
            item.id === personalItemId ? { ...item, folderId: null } : item,
          ),
        });
        const movedError = yield* runAs(secrets, {
          projectId: projectA,
          aliases: ["TEST1"],
          command: "true",
        }).pipe(Effect.flip);
        expect(movedError).toMatchObject({
          _tag: "SecureCommandError",
          reason: "item_unavailable",
        });
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );

  it.live(
    "syncMatchingAccount refreshes only matching unlocked accounts and deduplicates by eventId",
    () =>
      Effect.gen(function* () {
        const { secrets, accountId: primaryId, dataDirectory: primaryDir } = yield* signIn();
        yield* secrets.setCollections({
          accountId: primaryId,
          collectionIds: [INFRA_COLLECTION_ID],
        });

        const cli = yield* BitwardenCli.BitwardenCli;
        const fileSystem = yield* FileSystem.FileSystem;

        // Add a second account on a different Bitwarden server with the same email, and a third
        // account with a different email on US cloud. Neither should match primary's US cloud email.
        const euAdded = yield* secrets.addAccount({
          label: "EU",
          serverUrl: "https://vault.bitwarden.eu",
        });
        const euId = euAdded.accounts.find((a) => a.label === "EU")!.id;
        const euDir = cli.dataDirectoryForAccount(euId);
        const euVault = {
          ...defaultVault(),
          serverUrl: "https://vault.bitwarden.eu",
        };
        yield* fileSystem.makeDirectory(euDir, { recursive: true });
        yield* writeFakeVault(euDir, euVault);
        yield* signInFromTerminal(secrets, euId);
        yield* secrets.unlock({ accountId: euId, password: euVault.password });
        yield* secrets.setCollections({ accountId: euId, collectionIds: [INFRA_COLLECTION_ID] });

        const { accountId: otherId } = yield* signInSecondAccount(secrets);
        yield* secrets.setCollections({ accountId: otherId, collectionIds: [ORG_B_PROD_COL_ID] });

        // Simulate a secret saved from another machine into primary's vault.
        const newItemId = "9e0f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
        const currentVault = yield* readFakeVault(primaryDir);
        yield* writeFakeVault(primaryDir, {
          ...currentVault,
          items: [
            ...currentVault.items,
            {
              id: newItemId,
              type: 1 as const,
              name: "Remote Saved Key",
              login: { username: "ci", password: "remote-saved-password" },
              collectionIds: [INFRA_COLLECTION_ID],
            },
          ],
        });

        // Case-insensitive email and explicit US cloud URL match primary.
        const first = yield* secrets.syncMatchingAccount({
          email: "AGENT@EXAMPLE.COM",
          serverUrl: "https://vault.bitwarden.com/",
          eventId: "turn-item:fork-secret-save:evt-1",
        });
        expect(first.syncedAccountIds).toEqual([primaryId]);

        const afterFirst = yield* secrets.getState;
        const primaryAfter = afterFirst.accounts.find((a) => a.id === primaryId)!;
        expect(primaryAfter.items.some((item) => item.itemId === newItemId)).toBe(true);

        // A duplicate notification with the same eventId is ignored (no second sync).
        const secondItemId = "af011223-3c4d-4e5f-8a6b-7c8d9e0f1a2c";
        const vault2 = yield* readFakeVault(primaryDir);
        yield* writeFakeVault(primaryDir, {
          ...vault2,
          items: [
            ...vault2.items,
            {
              id: secondItemId,
              type: 1 as const,
              name: "Second Remote Key",
              login: { username: "ci", password: "second-remote-password" },
              collectionIds: [INFRA_COLLECTION_ID],
            },
          ],
        });
        const duplicate = yield* secrets.syncMatchingAccount({
          email: "agent@example.com",
          serverUrl: null,
          eventId: "turn-item:fork-secret-save:evt-1",
        });
        expect(duplicate.syncedAccountIds).toEqual([]);
        const afterDuplicate = yield* secrets.getState;
        expect(
          afterDuplicate.accounts
            .find((a) => a.id === primaryId)!
            .items.some((item) => item.itemId === secondItemId),
        ).toBe(false);

        // A new eventId syncs normally and picks up the second item.
        const fresh = yield* secrets.syncMatchingAccount({
          email: "agent@example.com",
          serverUrl: null,
          eventId: "turn-item:fork-secret-save:evt-2",
        });
        expect(fresh.syncedAccountIds).toEqual([primaryId]);
        const afterFresh = yield* secrets.getState;
        expect(
          afterFresh.accounts
            .find((a) => a.id === primaryId)!
            .items.some((item) => item.itemId === secondItemId),
        ).toBe(true);

        // Locked matching account is skipped cleanly.
        yield* secrets.lock({ accountId: primaryId });
        const whileLocked = yield* secrets.syncMatchingAccount({
          email: "agent@example.com",
          serverUrl: null,
          eventId: "turn-item:fork-secret-save:evt-3",
        });
        expect(whileLocked.syncedAccountIds).toEqual([]);
      }).pipe(
        Effect.provide(layerReal),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      ),
  );
});
