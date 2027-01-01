// oxlint-disable effecttsgo/node-builtin-import -- real HTTP upgrade and child streams for the fake engine.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { RUNNER_CONTRACT } from "./DockerRunner.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// The CLI only discovers the socket and builds the image.
const FAKE_DOCKER_SCRIPT = String.raw`#!/usr/bin/env node
const fs = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const dir = process.env.DOCKER_CONFIG;
const file = path.join(dir,"fake-docker.json");
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir,"invocations.jsonl"), JSON.stringify(args)+"\n");
if (args[0] === "context") process.stdout.write(JSON.stringify(state.endpoint));
else if (args[0] === "--host" && args[1] === state.endpoint && args[2] === "build") {
  fs.writeFileSync(path.join(dir,"Dockerfile"),fs.readFileSync(0));
  fs.writeFileSync(file,JSON.stringify({...state,built:true}));
} else process.exit(1);
`;

interface CreateBody {
  Image: string;
  Labels: Record<string, string>;
  HostConfig: { Mounts: Array<{ Source: string; Target: string }> };
}
interface Exec {
  Cmd: string[];
  AttachStdin: boolean;
  User: string;
}

const heldUpgrades = new Map<
  string,
  {
    readonly waiters: Array<() => void>;
    release: (() => void) | null;
  }
>();

const upgradeGate = (dir: string) => {
  let gate = heldUpgrades.get(dir);
  if (!gate) {
    gate = { waiters: [], release: null };
    heldUpgrades.set(dir, gate);
  }
  return gate;
};

/** Waits until the fake engine has intercepted an interactive HTTP 101 upgrade. */
export const awaitFakeDockerUpgrade = (stateDirectory: string) =>
  Effect.callback<void>((resume) => {
    const gate = upgradeGate(stateDirectory);
    if (gate.release !== null) {
      resume(Effect.void);
      return;
    }
    gate.waiters.push(() => resume(Effect.void));
  });

/** Releases a previously held interactive HTTP 101 upgrade in the fake engine. */
export const releaseFakeDockerUpgrade = (stateDirectory: string) =>
  Effect.sync(() => {
    const gate = heldUpgrades.get(stateDirectory);
    const release = gate?.release ?? null;
    if (gate) gate.release = null;
    release?.();
  });

const fakeEngine = (dir: string) => {
  const stateFile = NodePath.join(dir, "fake-docker.json");
  const read = () => decodeJson(NodeFS.readFileSync(stateFile, "utf8")) as FakeDockerState;
  const log = (args: string[]) =>
    NodeFS.appendFileSync(NodePath.join(dir, "invocations.jsonl"), encodeJson(args) + "\n");
  const execs = new Map<string, { exec: Exec; mounts: CreateBody["HostConfig"]["Mounts"] }>();
  let nextId = 0;
  const server = NodeHttp.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const url = new URL(req.url!, "http://localhost");
      const pathname = url.pathname.replace(/^\/v\d+\.\d+(?=\/)/, "");
      const [, resource, key, action] = pathname.split("/");
      const state = read();
      const containers = { ...state.containers };
      const save = () => NodeFS.writeFileSync(stateFile, encodeJson({ ...state, containers }));
      const reply = (status: number, data?: unknown) => {
        res.writeHead(status);
        res.end(data === undefined ? "" : encodeJson(data));
      };
      log([req.method!, pathname, raw]);
      if (!state.engine) return reply(500);
      if (resource === "version") return reply(200, { Os: "linux", Version: "29.0.0" });
      if (resource === "images")
        return state.built
          ? reply(200, { Config: { Labels: { "dev.t3.secure.runner-contract": RUNNER_CONTRACT } } })
          : reply(404);
      if (resource !== "containers" || !key) return reply(400);
      if (key === "json") {
        const filters = decodeJson(url.searchParams.get("filters")) as { label: string[] };
        return reply(
          200,
          Object.entries(containers)
            .filter(([, c]) =>
              filters.label.every((label) => {
                const [name, value] = label.split("=");
                return c.labels[name!] === value;
              }),
            )
            .map(([name]) => ({ Names: ["/" + name] })),
        );
      }
      if (key === "create") {
        const name = url.searchParams.get("name")!;
        if (containers[name]) return reply(409);
        const config = decodeJson(raw) as CreateBody;
        const id = "id-" + ++nextId;
        containers[name] = {
          id,
          image: config.Image,
          labels: config.Labels,
          config,
          running: false,
        };
        save();
        return reply(201, { Id: id });
      }
      const name = Object.keys(containers).find((n) => containers[n]?.id === key) ?? key;
      const container = containers[name];
      if (!container) return reply(404);
      if (action === "json")
        return reply(200, {
          Id: container.id,
          Config: { Image: container.image, Labels: container.labels },
          State: { Running: container.running },
        });
      if (action === "start") {
        containers[name] = { ...container, running: true };
        save();
        return reply(204);
      }
      if (req.method === "DELETE") {
        if (
          state.failRm ||
          url.searchParams.get("force") !== "true" ||
          url.searchParams.get("v") !== "true"
        )
          return reply(500);
        delete containers[name];
        save();
        return reply(204);
      }
      if (action !== "exec") return reply(400);
      if (!container.running) return reply(409);
      const exec = decodeJson(raw) as Exec;
      if (exec.User !== "65532:65532" || exec.Cmd[0] !== "node") return reply(403);
      const id = "exec-" + ++nextId;
      execs.set(id, { exec, mounts: container.config!.HostConfig.Mounts });
      reply(201, { Id: id });
    });
  });
  server.on("upgrade", (req, socket, head) => {
    const pathname = req.url!.replace(/^\/v\d+\.\d+(?=\/)/, "");
    const entry = execs.get(pathname.split("/")[2]!);
    if (!entry) return socket.destroy();
    const { exec, mounts } = entry;
    const state = read();
    log([req.method!, pathname]);
    socket.on("error", () => socket.destroy());
    socket.on("end", () => socket.destroy());
    socket.resume();
    const startUpgrade = () => {
      if (socket.destroyed) return;
      // Send part of a zero-length frame with the upgrade, then split another header.
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n\x01\x00\x00",
      );
      socket.write(Buffer.alloc(5));
      if (state.dropExec && exec.AttachStdin) return socket.end();
      const send = (type: number, bytes: Buffer) => {
        if (socket.destroyed) return;
        const header = Buffer.alloc(8);
        header[0] = type;
        header.writeUInt32BE(bytes.length, 4);
        socket.write(header.subarray(0, 5));
        socket.write(Buffer.concat([header.subarray(5), bytes]));
      };
      const child = NodeChildProcess.spawn(process.execPath, exec.Cmd.slice(1));
      child.stdout.on("data", (bytes: Buffer) => send(1, bytes));
      child.stderr.on("data", (bytes: Buffer) => {
        if (state.badDone && exec.AttachStdin) send(2, Buffer.from("malformed"));
        else send(2, bytes);
      });
      child.on("close", () => {
        if (!state.noCloseExec) socket.end();
      });
      if (!exec.AttachStdin) return child.stdin.end();
      // Node hands the start request's body to `req` when it arrives with the headers.
      let skip = Number(req.headers["content-length"]) - req.readableLength;
      req.resume();
      const chunks: Buffer[] = [];
      const receive = (chunk: Buffer) => {
        const offset = Math.min(chunk.length, skip);
        skip -= offset;
        chunks.push(chunk.subarray(offset));
        if (chunk.indexOf(10, offset) === -1) return;
        socket.off("data", receive);
        const frame = decodeJson(Buffer.concat(chunks).toString("utf8")) as {
          cwd: string;
          git: unknown;
          env: Record<string, string>;
          sshFiles: Record<string, string>;
        };
        NodeFS.appendFileSync(
          NodePath.join(dir, "frames.jsonl"),
          encodeJson({
            cwd: frame.cwd,
            git: frame.git,
            envNames: Object.keys(frame.env),
            sshFiles: Object.keys(frame.sshFiles),
          }) + "\n",
        );
        const mount = mounts.find((m) => frame.cwd === m.Target);
        if (mount) frame.cwd = mount.Source;
        // Keep stdin open like Docker Desktop's pipe.
        child.stdin.write(encodeJson(frame) + "\n");
      };
      socket.on("data", receive);
      receive(head);
    };
    if (state.holdUpgrade && exec.AttachStdin) {
      const gate = upgradeGate(dir);
      gate.release = startUpgrade;
      const waiters = gate.waiters.splice(0);
      for (const notify of waiters) notify();
    } else {
      startUpgrade();
    }
  });
  return server;
};

export interface FakeDockerState {
  readonly endpoint: string;
  readonly engine: boolean;
  readonly built: boolean;
  /** Exec streams close at once, as when the engine connection drops. */
  readonly dropExec?: boolean;
  readonly badDone?: boolean;
  /** Leave exec sockets open after completion, matching Windows pipes that omit EOF. */
  readonly noCloseExec?: boolean;
  /** Hold interactive HTTP 101 upgrades until released, for deterministic cancel tests. */
  readonly holdUpgrade?: boolean;
  /** Container removal fails, as when the engine can't delete a container. */
  readonly failRm?: boolean;
  readonly containers: Readonly<
    Record<
      string,
      {
        readonly id?: string;
        readonly image: string;
        readonly labels: Readonly<Record<string, string>>;
        readonly config?: CreateBody;
        readonly running: boolean;
      }
    >
  >;
}

/** Writes the fake as `docker` (or `docker.exe`) in `binDirectory`, with its state in `stateDirectory`. */
export const installFakeDocker = Effect.fn("installFakeDocker")(function* (input: {
  readonly binDirectory: string;
  readonly stateDirectory: string;
  readonly name?: string;
  readonly state?: Partial<FakeDockerState>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(input.binDirectory, { recursive: true });
  yield* fileSystem.makeDirectory(input.stateDirectory, { recursive: true });
  // Named outright: the PATH Docker gets in tests may not lead to node.
  yield* fileSystem.writeFileString(
    path.join(input.binDirectory, input.name ?? "docker"),
    FAKE_DOCKER_SCRIPT.replace("#!/usr/bin/env node", `#!${process.execPath}`),
    { mode: 0o755 },
  );
  const socketPath = path.join(input.stateDirectory, "engine.sock");
  yield* writeFakeDocker(input.stateDirectory, {
    endpoint: "unix://" + socketPath,
    ...input.state,
  });
  const server = fakeEngine(input.stateDirectory);
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.once("error", (error) => resume(Effect.die(error)));
      server.listen(socketPath, () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
});

export const readFakeDocker = Effect.fn("readFakeDocker")(function* (stateDirectory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fileSystem
    .readFileString(path.join(stateDirectory, "fake-docker.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const defaults: FakeDockerState = {
    endpoint: "unix:///fake/docker.sock",
    engine: true,
    built: false,
    containers: {},
  };
  return text === "" ? defaults : (decodeJson(text) as FakeDockerState);
});

export const writeFakeDocker = Effect.fn("writeFakeDocker")(function* (
  stateDirectory: string,
  patch: Partial<FakeDockerState>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const current = yield* readFakeDocker(stateDirectory);
  yield* fileSystem.writeFileString(
    path.join(stateDirectory, "fake-docker.json"),
    encodeJson({ ...current, ...patch }),
  );
});

const readLines = Effect.fn("readLines")(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => decodeJson(line));
});

/** CLI arguments and HTTP control calls, without exec stdin. */
export const readDockerInvocations = (stateDirectory: string) =>
  Path.Path.pipe(
    Effect.flatMap((path) => readLines(path.join(stateDirectory, "invocations.jsonl"))),
    Effect.map((lines) => lines as ReadonlyArray<ReadonlyArray<string>>),
  );

/** What each command's frame held, without its values. */
export const readDockerFrames = (stateDirectory: string) =>
  Path.Path.pipe(
    Effect.flatMap((path) => readLines(path.join(stateDirectory, "frames.jsonl"))),
    Effect.map(
      (lines) =>
        lines as ReadonlyArray<{
          readonly cwd: string;
          readonly git: Readonly<Record<string, string>> | null;
          readonly envNames: ReadonlyArray<string>;
          readonly sshFiles: ReadonlyArray<string>;
        }>,
    ),
  );
