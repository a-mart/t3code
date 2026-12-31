// oxlint-disable effecttsgo/node-builtin-import -- tests hash the state folder and run the guest programs directly.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import * as ServerConfig from "../../config.ts";
import { multiplexed } from "./dockerEngine.ts";
import { GUEST_EXECUTOR_SOURCE, GUEST_TERMINATOR_SOURCE } from "./dockerGuest.ts";
import * as DockerRunner from "./DockerRunner.ts";
import {
  awaitFakeDockerUpgrade,
  installFakeDocker,
  readDockerFrames,
  readDockerInvocations,
  readFakeDocker,
  releaseFakeDockerUpgrade,
  writeFakeDocker,
} from "./fakeDocker.testkit.ts";

const projectA = ProjectId.make("project-a");
const TOKEN = "tOk-3n_Zx8Cv7Bn6Mq5Wl4";
const toolPath = [NodePath.dirname(process.execPath), "/usr/bin", "/bin"].join(":");

/**
 * The runner with a fake Docker CLI first on PATH and the executor's folders
 * on the host, so commands run here instead of in a container.
 */
const harness = Effect.fn("harness")(function* (
  options: { readonly platform?: NodeJS.Platform; readonly withDocker?: boolean } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-docker-runner-" });
  const bin = path.join(root, "bin");
  const engine = path.join(root, "engine");
  yield* fileSystem.makeDirectory(bin, { recursive: true });
  if (options.withDocker !== false) {
    yield* installFakeDocker({
      binDirectory: bin,
      stateDirectory: engine,
      name: options.platform === "win32" ? "docker.exe" : "docker",
    });
  }
  const askpass = path.join(root, "askpass");
  yield* fileSystem.writeFileString(askpass, '#!/bin/sh\nexec printenv "$T3_ASKPASS_VAR"\n', {
    mode: 0o755,
  });
  const layout: DockerRunner.GuestLayout = {
    executions: path.join(root, "guest", "executions"),
    temp: path.join(root, "guest", "tmp"),
    home: path.join(root, "guest", "home"),
    askpass,
    path: toolPath,
    env: {},
  };
  const workspace = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-docker-workspace-" }),
  );
  const config = ServerConfig.layerTest(root, path.join(root, "t3"));
  const stateDir = yield* Effect.gen(function* () {
    return (yield* ServerConfig.ServerConfig).stateDir;
  }).pipe(Effect.provide(config));
  const layer = DockerRunner.layer.pipe(
    Layer.provideMerge(config),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(DockerRunner.GuestLayoutOverride, layout),
        Layer.succeed(DockerRunner.TestPipe, (pipe) => {
          expect(["\\\\.\\pipe\\dockerDesktopLinuxEngine", "\\\\.\\pipe\\docker_engine"]).toContain(
            pipe,
          );
          return path.join(engine, "engine.sock");
        }),
        Layer.succeed(HostProcess.Platform, options.platform ?? "darwin"),
        Layer.succeed(HostProcess.Environment, { PATH: bin, DOCKER_CONFIG: engine }),
        Layer.succeed(HostProcess.HomeDirectory, root),
      ),
    ),
  );
  return { root, engine, layout, workspace, layer, stateDir };
});

const command = (
  workspace: string,
  input: Partial<DockerRunner.DockerRunInput> & Pick<DockerRunner.DockerRunInput, "command">,
): DockerRunner.DockerRunInput => ({
  sessionId: "thread-a",
  projectId: projectA,
  itemIds: new Set(["item-1"]),
  usesVault: true,
  cwd: workspace,
  deliveries: {},
  sshKeys: [],
  timeout: Duration.seconds(30),
  ...input,
});

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("DockerRunner", () => {
  it("accepts byte-split frames and refuses truncation, unknown streams and invalid done codes", () => {
    const done = "t3-secure-done:nonce";
    const frame = (type: number, text: string) => {
      const header = Buffer.alloc(8);
      header[0] = type;
      header.writeUInt32BE(Buffer.byteLength(text), 4);
      return Buffer.concat([header, Buffer.from(text)]);
    };
    const bytes = Buffer.concat([
      frame(2, "error"),
      frame(1, "🗝"),
      frame(2, done.slice(0, 7)),
      frame(1, "out"),
      frame(2, done.slice(7) + ":255:7\n"),
    ]);
    const parser = multiplexed(done);
    for (const byte of bytes) expect(parser.read(Buffer.of(byte))).toBe(true);
    expect(parser.ready()).toBe(true);
    const result = parser.finish();
    assert(result);
    expect(result.exitCode).toBe(255);
    expect(text(result.stdout.bytes)).toBe("🗝out");
    expect(text(result.stderr.bytes)).toBe("error");
    for (const suffix of [":256:0\n", ":-1:0\n", ":0:0", ":00:0\n", ":0:0\nextra", ":0:1\n"]) {
      const malformed = multiplexed(done);
      malformed.read(frame(2, done + suffix));
      expect(malformed.finish()).toBeNull();
    }
    expect(multiplexed(done).read(frame(3, "error"))).toBe(false);
    for (const length of [1, 9]) {
      const truncated = multiplexed(done);
      truncated.read(bytes);
      truncated.read(frame(1, "extra").subarray(0, length));
      expect(truncated.finish()).toBeNull();
    }
  });

  it.live("reports a host without Docker, then a missing runner until it is built", () =>
    Effect.gen(function* () {
      // Windows, so the fallback folders this machine may have Docker in don't apply.
      const without = yield* harness({ platform: "win32", withDocker: false });
      const missing = yield* Effect.gen(function* () {
        return yield* (yield* DockerRunner.DockerRunner).status(true);
      }).pipe(Effect.provide(without.layer));
      expect(missing.state).toBe("docker_missing");

      const { engine, layer } = yield* harness();
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        expect((yield* runner.status(true)).state).toBe("runner_missing");
        expect(yield* runner.installRunner).toEqual({ state: "ready", serverVersion: "29.0.0" });
        const fileSystem = yield* FileSystem.FileSystem;
        const dockerfile = yield* fileSystem.readFileString(NodePath.join(engine, "Dockerfile"));
        expect(dockerfile).toContain("FROM node:22.19.0-bookworm-slim@sha256:");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses an engine that isn't on this machine", () =>
    Effect.gen(function* () {
      const { engine, layer } = yield* harness();
      yield* writeFakeDocker(engine, { endpoint: "tcp://10.0.0.5:2375", built: true });
      const status = yield* Effect.gen(function* () {
        return yield* (yield* DockerRunner.DockerRunner).status(true);
      }).pipe(Effect.provide(layer));
      expect(status.state).toBe("engine_unavailable");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps one hardened container per session, with values only in a command's stdin", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        const first = yield* runner.run(
          command(workspace, {
            command: 'echo "${#DEPLOY_TOKEN}"; echo kept > "$HOME/state"; pwd',
            deliveries: { DEPLOY_TOKEN: TOKEN },
          }),
        );
        expect(first.exitCode).toBe(0);
        expect(text(first.stdout.bytes)).toBe(`${TOKEN.length}\n${workspace}\n`);
        const second = yield* runner.run(
          command(workspace, { command: 'cat "$HOME/state"; echo "${DEPLOY_TOKEN:-unset}"' }),
        );
        expect(text(second.stdout.bytes)).toBe("kept\nunset\n");
        const other = yield* runner.run(
          command(workspace, {
            sessionId: "thread-b",
            command: 'cat "$HOME/state" 2>/dev/null || echo none',
          }),
        );
        // The fake runs every container on this host, so only the container count tells them apart.
        expect(other.exitCode).toBe(0);
        yield* assertHardened(engine, workspace);
      }).pipe(Effect.provide(layer));
      // Stopping T3 removes its containers.
      expect((yield* readFakeDocker(engine)).containers).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const assertHardened = Effect.fn("assertHardened")(function* (engine: string, workspace: string) {
    const docker = yield* readFakeDocker(engine);
    const containers = Object.values(docker.containers);
    expect(containers).toHaveLength(2);
    const config = containers[0]?.config;
    expect(config).toMatchObject({
      Image: DockerRunner.RUNNER_IMAGE,
      User: "65532:65532",
      WorkingDir: workspace,
      HostConfig: {
        Init: true,
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges=true"],
        RestartPolicy: { Name: "no" },
        PidsLimit: 256,
        Tmpfs: {
          "/tmp": "rw,exec,nosuid,nodev,size=1073741824,mode=1777",
          "/run/t3-secure": "rw,noexec,nosuid,nodev,size=17825792,mode=0700,uid=65532,gid=65532",
        },
        Mounts: [
          { Type: "bind", ReadOnly: true, Target: "/run/t3-secure-heartbeat" },
          { Type: "bind", Source: workspace, Target: workspace },
        ],
      },
    });
    expect(config?.HostConfig).not.toHaveProperty("Privileged");
    const invocations = yield* readDockerInvocations(engine);
    expect(invocations.some((call) => call.join(" ").includes(TOKEN))).toBe(false);
    expect(invocations.filter((call) => call.includes("/containers/create"))).toHaveLength(2);
  });

  it.live(
    "uses only exec on warm containers and recovers from stopped and missing ids without replay",
    () =>
      Effect.gen(function* () {
        const { engine, layer, workspace } = yield* harness();
        yield* writeFakeDocker(engine, { built: true });
        yield* Effect.gen(function* () {
          const runner = yield* DockerRunner.DockerRunner;
          const run = runner.run(
            command(workspace, { command: "printf out; printf err >&2; exit 42" }),
          );
          yield* run;
          const before = (yield* readDockerInvocations(engine)).length;
          const result = yield* run;
          expect(text(result.stdout.bytes)).toBe("out");
          expect(text(result.stderr.bytes)).toBe("err");
          expect(result.exitCode).toBe(42);
          const calls = yield* readDockerInvocations(engine);
          expect(calls.slice(before).map((call) => call[1])).toEqual([
            "/containers/id-1/exec",
            "/exec/exec-3/start",
          ]);
          const [name, container] = Object.entries((yield* readFakeDocker(engine)).containers)[0]!;
          yield* writeFakeDocker(engine, {
            containers: { [name]: { ...container, running: false } },
          });
          expect((yield* run).exitCode).toBe(42);
          expect((yield* readFakeDocker(engine)).containers[name]?.id).toBe(container.id);
          yield* writeFakeDocker(engine, { containers: {} });
          expect((yield* run).exitCode).toBe(42);
          expect((yield* readFakeDocker(engine)).containers[name]?.id).not.toBe(container.id);
          expect(yield* readDockerFrames(engine)).toHaveLength(4);
          const after = yield* readDockerInvocations(engine);
          expect(after.filter((call) => call[1] === "/version")).toHaveLength(3);
          expect(after.filter((call) => call[0] === "context")).toHaveLength(1);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("confirms overflowed output and discards a malformed completion without retrying", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        const output = yield* runner.run(
          command(workspace, {
            command: "head -c 1100000 /dev/zero; head -c 1100000 /dev/zero >&2; exit 9",
          }),
        );
        expect(output.exitCode).toBe(9);
        for (const stream of [output.stdout, output.stderr]) {
          expect(stream.overflow).toBe(true);
          expect(stream.bytes.length).toBe(1024 * 1024);
        }
        yield* writeFakeDocker(engine, { badDone: true });
        const error = yield* runner.run(command(workspace, { command: "true" })).pipe(Effect.flip);
        expect(error.stage).toBe("runner");
        expect((yield* readFakeDocker(engine)).containers).toEqual({});
        expect(yield* readDockerFrames(engine)).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("exits without firing the pipe fallback and consumes only one input line", () =>
    Effect.gen(function* () {
      const { workspace, layout } = yield* harness();
      const frame = {
        version: 1,
        executionId: "b".repeat(24),
        layout,
        cwd: workspace,
        command: "exit 23",
        env: {},
        sshFiles: {},
        sshKeys: [],
        done: "t3-secure-done:test",
      };
      // Record an expired fallback without relying on process startup speed on CI.
      const instrument = `
        const originalTimer = global.setTimeout;
        global.setTimeout = (fn, ms) => originalTimer(() => {
          if (ms === 200) process.stderr.write("expired");
          fn();
        }, ms);
      `;
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        ["-e", instrument + GUEST_EXECUTOR_SOURCE],
        {
          input: JSON.stringify(frame) + "\nignored",
          encoding: "utf8",
        },
      );
      expect(result.status).toBe(23);
      expect(result.stderr).toBe("t3-secure-done:test:23:0\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("destroys the containers that received a revoked value", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        yield* runner.run(command(workspace, { command: "true", itemIds: new Set(["kept"]) }));
        yield* runner.run(
          command(workspace, {
            sessionId: "thread-b",
            command: "true",
            itemIds: new Set(["revoked"]),
          }),
        );
        expect(Object.keys((yield* readFakeDocker(engine)).containers)).toHaveLength(2);
        yield* runner.retire((holder) => holder.itemIds.has("revoked"));
        const left = Object.values((yield* readFakeDocker(engine)).containers);
        expect(left).toHaveLength(1);
        expect(left[0]?.labels["dev.t3.secure.session"]).toBe(
          NodeCrypto.createHash("sha256").update("thread-a").digest("hex"),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends what a command left running in the background once it exits", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      const fileSystem = yield* FileSystem.FileSystem;
      const pidFile = NodePath.join(workspace, "background.pid");
      const output = yield* Effect.gen(function* () {
        return yield* (yield* DockerRunner.DockerRunner).run(
          command(workspace, { command: `sleep 60 > /dev/null 2>&1 & echo $! > '${pidFile}'` }),
        );
      }).pipe(Effect.provide(layer));
      expect(output.exitCode).toBe(0);
      const pid = Number((yield* fileSystem.readFileString(pidFile)).trim());
      assert(Number.isSafeInteger(pid) && pid > 1);
      expect(() => process.kill(pid, 0)).toThrow();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("never starts a command whose stop arrived before the executor did", () =>
    Effect.gen(function* () {
      const { layout, workspace } = yield* harness();
      const fileSystem = yield* FileSystem.FileSystem;
      const executionId = "a".repeat(24);
      const marker = NodePath.join(workspace, "ran");
      yield* Effect.sync(() =>
        NodeChildProcess.execFileSync(
          process.execPath,
          ["-e", GUEST_TERMINATOR_SOURCE, layout.executions, executionId],
          { stdio: "ignore" },
        ),
      );
      const frame = {
        version: 1,
        executionId,
        layout,
        command: `touch '${marker}'`,
        cwd: workspace,
        env: {},
        sshKeys: [],
        sshFiles: {},
        git: null,
        done: "t3-secure-done:test",
      };
      const result = yield* Effect.sync(() =>
        NodeChildProcess.spawnSync(process.execPath, ["-e", GUEST_EXECUTOR_SOURCE], {
          input: JSON.stringify(frame),
          encoding: "utf8",
        }),
      );
      expect(result.status).toBe(125);
      expect(result.stderr).toContain("t3-secure-done:test:125:0\n");
      expect(result.stderr).toContain("t3-secure-executor:cancelled");
      expect(yield* fileSystem.exists(marker)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fails a command whose Docker client lost the executor, and destroys its container", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        yield* runner.run(command(workspace, { command: "true" }));
        expect(Object.keys((yield* readFakeDocker(engine)).containers)).toHaveLength(1);
        yield* writeFakeDocker(engine, { dropExec: true });
        const error = yield* runner.run(command(workspace, { command: "true" })).pipe(Effect.flip);
        expect(error.stage).toBe("runner");
        expect((yield* readFakeDocker(engine)).containers).toEqual({});
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("destroys the container when a command making a value is stopped", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      const fileSystem = yield* FileSystem.FileSystem;
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        yield* runner.run(command(workspace, { command: "true" }));
        const started = yield* fileSystem.watch(workspace).pipe(
          Stream.filter((event) => event.path.endsWith("started")),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const making = yield* runner
          .run(
            command(workspace, {
              generates: true,
              command: 'echo minted > "$HOME/minted"; touch started; sleep 60',
            }),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.join(started);
        yield* Fiber.interrupt(making);
        expect((yield* readFakeDocker(engine)).containers).toEqual({});
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("destroys the container after every command that creates a credential", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        for (const run of [
          { command: 'echo minted > "$HOME/minted"; echo minted', timeout: Duration.seconds(30) },
          { command: 'echo minted > "$HOME/minted"; exit 1', timeout: Duration.seconds(30) },
          { command: 'echo minted > "$HOME/minted"; sleep 60', timeout: Duration.seconds(1) },
        ]) {
          yield* runner.run(command(workspace, { command: "true" }));
          expect(Object.keys((yield* readFakeDocker(engine)).containers)).toHaveLength(1);
          yield* runner.run(command(workspace, { ...run, generates: true }));
          expect((yield* readFakeDocker(engine)).containers).toEqual({});
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs nothing under a container's name until a failed removal succeeds", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        yield* runner.run(command(workspace, { command: "true" }));
        yield* writeFakeDocker(engine, { failRm: true });
        yield* runner.retire(() => true);
        expect(Object.keys((yield* readFakeDocker(engine)).containers)).toHaveLength(1);
        const blocked = yield* runner
          .run(command(workspace, { command: "true" }))
          .pipe(Effect.flip);
        expect(blocked.stage).toBe("runner");
        yield* writeFakeDocker(engine, { failRm: false });
        const later = yield* runner.run(command(workspace, { command: "echo fresh" }));
        expect(text(later.stdout.bytes)).toBe("fresh\n");
        const invocations = yield* readDockerInvocations(engine);
        expect(invocations.filter((call) => call.includes("/containers/create"))).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("replaces, never adopts, a container under its name that it didn't make", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        yield* runner.run(command(workspace, { command: "true" }));
        const entry = Object.entries((yield* readFakeDocker(engine)).containers)[0];
        assert(entry !== undefined);
        const [name, container] = entry;
        yield* writeFakeDocker(engine, {
          containers: { [name]: { ...container, id: "someone-else" } },
        });
        yield* runner.run(command(workspace, { command: "true" }));
        const replaced = (yield* readFakeDocker(engine)).containers[name];
        expect(replaced?.id).not.toBe("someone-else");
        const invocations = yield* readDockerInvocations(engine);
        expect(invocations.filter((call) => call.includes("/containers/create"))).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("lets a container left by a crashed T3 lapse when it can't be removed", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace, stateDir } = yield* harness();
      const fileSystem = yield* FileSystem.FileSystem;
      const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
      const scope = sha256(stateDir).slice(0, 16);
      const name = `t3-secure-${scope.slice(0, 10)}-${sha256(`${sha256("thread-a")}\0${sha256(workspace)}`).slice(0, 20)}`;
      const heartbeat = NodePath.join(stateDir, "fork", "secure-runner", "heartbeats", name);
      yield* fileSystem.makeDirectory(NodePath.dirname(heartbeat), { recursive: true });
      yield* fileSystem.writeFileString(heartbeat, "");
      yield* writeFakeDocker(engine, {
        built: true,
        failRm: true,
        containers: {
          [name]: {
            id: "left-by-a-crash",
            image: DockerRunner.RUNNER_IMAGE,
            labels: {},
            running: true,
          },
        },
      });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        const error = yield* runner.run(command(workspace, { command: "true" })).pipe(Effect.flip);
        expect(error.stage).toBe("runner");
        // Its keepalive exits once the heartbeat file is gone.
        expect(yield* fileSystem.exists(heartbeat)).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends a timed-out command with everything it started", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      const fileSystem = yield* FileSystem.FileSystem;
      const pidFile = NodePath.join(workspace, "background.pid");
      const output = yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        return yield* runner.run(
          command(workspace, {
            command: `sleep 60 & echo $! > '${pidFile}'; echo started; sleep 60`,
            timeout: Duration.seconds(2),
          }),
        );
      }).pipe(Effect.provide(layer));
      expect(output.timedOut).toBe(true);
      expect(text(output.stdout.bytes)).toBe("started\n");
      const pid = Number((yield* fileSystem.readFileString(pidFile)).trim());
      assert(Number.isSafeInteger(pid) && pid > 1);
      expect(() => process.kill(pid, 0)).toThrow();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("mounts the workspace at /workspace on Windows and copies SSH host files in", () =>
    Effect.gen(function* () {
      const { engine, layer, root, workspace } = yield* harness({ platform: "win32" });
      yield* writeFakeDocker(engine, {
        endpoint: "npipe:////./pipe/dockerDesktopLinuxEngine",
        built: true,
      });
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(NodePath.join(root, ".ssh"), { recursive: true });
      yield* fileSystem.writeFileString(NodePath.join(root, ".ssh", "known_hosts"), "host key\n");
      yield* fileSystem.writeFileString(NodePath.join(root, ".ssh", "id_ed25519"), "private\n");
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        const output = yield* runner.run(
          command(workspace, { command: 'cat "$HOME/.ssh/known_hosts"; ls "$HOME/.ssh"' }),
        );
        expect(text(output.stdout.bytes)).toBe("host key\nknown_hosts\n");
        // The executor's completion code isn't the command's output.
        expect(text(output.stderr.bytes)).toBe("");
        const [container] = Object.values((yield* readFakeDocker(engine)).containers);
        expect(container?.config?.HostConfig.Mounts).toContainEqual({
          Type: "bind",
          Source: workspace,
          Target: "/workspace",
        });
      }).pipe(Effect.provide(layer));
      const [frame] = yield* readDockerFrames(engine);
      expect(frame?.cwd).toBe("/workspace");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("removes containers an earlier T3 left behind, once it starts on Windows", () =>
    Effect.gen(function* () {
      const { engine, layer, stateDir } = yield* harness({ platform: "win32" });
      const scope = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 16);
      const leftover = {
        image: DockerRunner.RUNNER_IMAGE,
        labels: { "dev.t3.secure.managed": "true", "dev.t3.secure.scope": scope },
        running: false,
      };
      yield* writeFakeDocker(engine, {
        endpoint: "npipe:////./pipe/docker_engine",
        built: true,
        containers: {
          leftover,
          unrelated: { ...leftover, labels: { "dev.t3.secure.managed": "true" } },
        },
      });
      yield* Effect.gen(function* () {
        // Retiring waits for the startup sweep, which holds the container lock until it's done.
        yield* (yield* DockerRunner.DockerRunner).retire(() => false);
        expect(Object.keys((yield* readFakeDocker(engine)).containers)).toEqual(["unrelated"]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("completes exec and terminate without stream EOF on pipes that stay open", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true, noCloseExec: true });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        const ok = yield* runner.run(command(workspace, { command: "echo no-eof-ok" }));
        expect(ok.exitCode).toBe(0);
        expect(ok.timedOut).toBe(false);
        expect(text(ok.stdout.bytes)).toBe("no-eof-ok\n");
        const timed = yield* runner.run(
          command(workspace, {
            command: "echo partial; sleep 30",
            timeout: Duration.millis(400),
          }),
        );
        expect(timed.timedOut).toBe(true);
        expect(text(timed.stdout.bytes)).toBe("partial\n");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "does not deliver the secret frame if a delayed upgrade finishes after cancellation",
    () =>
      Effect.gen(function* () {
        const { engine, layer, workspace } = yield* harness();
        yield* writeFakeDocker(engine, { built: true });
        yield* Effect.gen(function* () {
          const runner = yield* DockerRunner.DockerRunner;
          yield* runner.run(command(workspace, { command: "true" }));
          yield* writeFakeDocker(engine, { holdUpgrade: true });
          const pending = yield* runner
            .run(
              command(workspace, {
                command: "echo should-never-run",
                deliveries: { SECRET_TOKEN: TOKEN },
                timeout: Duration.seconds(30),
              }),
            )
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* awaitFakeDockerUpgrade(engine);
          yield* Fiber.interrupt(pending);
          yield* releaseFakeDockerUpgrade(engine);
          const frames = yield* readDockerFrames(engine);
          expect(frames).toHaveLength(1);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("clears cached status and discards warm container when the engine goes down", () =>
    Effect.gen(function* () {
      const { engine, layer, workspace } = yield* harness();
      yield* writeFakeDocker(engine, { built: true });
      yield* Effect.gen(function* () {
        const runner = yield* DockerRunner.DockerRunner;
        yield* runner.run(command(workspace, { command: "true" }));
        expect((yield* runner.status(false)).state).toBe("ready");
        yield* writeFakeDocker(engine, { engine: false });
        const err = yield* runner.run(command(workspace, { command: "true" })).pipe(Effect.flip);
        expect(err.stage).toBe("runner");
        expect((yield* runner.status(false)).state).toBe("engine_unavailable");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
