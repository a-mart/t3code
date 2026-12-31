// oxlint-disable effecttsgo/node-builtin-import -- Docker hijacks HTTP over a local socket or named pipe.
import * as Effect from "effect/Effect";
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import type { BoundedOutput } from "./boundedOutput.ts";
import { SECURE_EXEC_MAX_STREAM_BYTES } from "./SecureExec.ts";

export const CONTROL_OUTPUT_BYTES = 4 * 1024 * 1024;
const DOCKER_API_VERSION = "/v1.44";

export interface Response {
  readonly status: number;
  readonly body: string;
}

export const unavailable: Response = { status: 0, body: "" };

// Never surface engine errors: they may echo command output.
export const request = (socketPath: string, method: string, path: string, body?: string) =>
  Effect.callback<Response>((resume) => {
    let settled = false;
    const finish = (response: Response) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(response));
    };
    const fail = () => finish(unavailable);
    const headers: NodeHttp.OutgoingHttpHeaders =
      body === undefined
        ? {}
        : {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          };
    const req = NodeHttp.request(
      {
        socketPath,
        method,
        path: `${DOCKER_API_VERSION}${path}`,
        agent: false,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let length = 0;
        res.on("error", fail);
        res.once("close", fail);
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > CONTROL_OUTPUT_BYTES) {
            res.destroy();
            fail();
          } else chunks.push(chunk);
        });
        res.once("end", () => {
          if (!res.complete) return fail();
          const status = res.statusCode ?? 0;
          finish({
            status,
            // Never surface non-2xx engine error bodies.
            body: status >= 200 && status < 300 ? Buffer.concat(chunks).toString("utf8") : "",
          });
        });
      },
    );
    req.once("error", fail);
    req.end(body);
    return Effect.sync(() => {
      settled = true;
      req.destroy();
    });
  });

// Grow with actual output. Never allocate from an untrusted frame length.
class Output {
  private data = Buffer.alloc(0);
  private used = 0;
  private overflow = false;

  append(chunk: Buffer) {
    const end = Math.min(this.used + chunk.length, SECURE_EXEC_MAX_STREAM_BYTES);
    if (end > this.data.length) {
      const next = Buffer.allocUnsafe(
        Math.max(end, Math.min(2 * this.data.length, SECURE_EXEC_MAX_STREAM_BYTES)),
      );
      this.data.copy(next, 0, 0, this.used);
      this.data = next;
    }
    chunk.copy(this.data, this.used, 0, end - this.used);
    this.overflow ||= end < this.used + chunk.length;
    this.used = end;
  }

  result(): BoundedOutput {
    return { bytes: this.data.subarray(0, this.used), overflow: this.overflow };
  }
}

const DONE_SUFFIX = /^:(0|[1-9][0-9]{0,2}):(0|[1-9][0-9]{0,14})\n$/;

// Docker's non-TTY exec stream is [stream, 0, 0, 0, length BE32, payload].
// Hold back the last stderr bytes until the nonce, exit code, and stdout byte count are verified.
export const multiplexed = (done?: string, earlyStdout?: string) => {
  const stdout = new Output();
  const stderr = new Output();
  const header = Buffer.alloc(8);
  let filled = 0;
  let remaining = 0;
  let stdoutTotal = 0;
  let tail = Buffer.alloc(0);
  const keep = done === undefined ? 0 : done.length + 24;
  const parseDone = () => {
    if (done === undefined) return null;
    const line = tail.toString("latin1");
    const at = line.lastIndexOf(done + ":");
    if (at < 0) return null;
    const match = DONE_SUFFIX.exec(line.slice(at + done.length));
    if (!match) return null;
    const exitCode = Number(match[1]);
    const expectedStdout = Number(match[2]);
    if (exitCode > 255 || !Number.isSafeInteger(expectedStdout)) return null;
    return { at, exitCode, expectedStdout };
  };
  const read = (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (remaining === 0) {
        const previous = filled;
        filled += chunk.copy(header, filled, offset, offset + 8 - filled);
        if (filled < 8) break;
        offset += 8 - previous;
        filled = 0;
        if ((header[0] !== 1 && header[0] !== 2) || header.readUIntBE(1, 3) !== 0) return false;
        remaining = header.readUInt32BE(4);
        continue;
      }
      const count = Math.min(remaining, chunk.length - offset);
      const bytes = chunk.subarray(offset, offset + count);
      if (header[0] === 1) {
        stdoutTotal += bytes.length;
        stdout.append(bytes);
      } else {
        const joined = Buffer.concat([tail, bytes]);
        const split = Math.max(0, joined.length - keep);
        stderr.append(joined.subarray(0, split));
        tail = joined.subarray(split);
      }
      remaining -= count;
      offset += count;
    }
    return true;
  };
  // True once all expected bytes have arrived on a frame boundary, so Windows named pipes
  // that omit EOF after CloseWrite still complete immediately.
  const ready = () => {
    if (remaining !== 0 || filled !== 0) return false;
    if (done !== undefined) {
      const parsed = parseDone();
      return parsed !== null && stdoutTotal === parsed.expectedStdout;
    }
    if (earlyStdout !== undefined) {
      const out = stdout.result();
      return !out.overflow && new TextDecoder().decode(out.bytes) === earlyStdout;
    }
    return false;
  };
  const finish = () => {
    if (remaining !== 0 || filled !== 0) return null;
    let exitCode = 0;
    if (done !== undefined) {
      const parsed = parseDone();
      if (parsed === null || stdoutTotal !== parsed.expectedStdout) return null;
      exitCode = parsed.exitCode;
      stderr.append(tail.subarray(0, parsed.at));
      tail = Buffer.alloc(0);
    }
    return { stdout: stdout.result(), stderr: stderr.result(), exitCode };
  };
  const partial = () => ({ stdout: stdout.result(), stderr: stderr.result() });
  return { read, ready, finish, partial };
};

export interface ExecControl {
  aborted: boolean;
  written: boolean;
  partial?: () => { readonly stdout: BoundedOutput; readonly stderr: BoundedOutput };
}

type ExecResult = ReturnType<ReturnType<typeof multiplexed>["finish"]>;

export const startExec = (
  socketPath: string,
  id: string,
  input?: { readonly frame?: string; readonly done?: string; readonly earlyStdout?: string },
  control?: ExecControl,
) =>
  Effect.callback<ExecResult>((resume) => {
    let socket: NodeStream.Duplex | undefined;
    let settled = false;
    const settle = (value: ExecResult) => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      resume(Effect.succeed(value));
    };
    const fail = () => settle(null);
    if (control?.aborted) {
      fail();
      return Effect.void;
    }
    const body = '{"Detach":false,"Tty":false}';
    const req = NodeHttp.request({
      socketPath,
      method: "POST",
      path: `${DOCKER_API_VERSION}/exec/${encodeURIComponent(id)}/start`,
      agent: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "tcp",
        "Content-Type": "application/json",
        "Content-Length": body.length,
      },
    });
    req.once("error", fail);
    req.once("response", (res) => {
      res.destroy();
      fail();
    });
    req.once("upgrade", (res, stream, head) => {
      socket = stream;
      stream.on("error", fail);
      if (settled || control?.aborted || res.statusCode !== 101) return fail();
      const parser = multiplexed(input?.done, input?.earlyStdout);
      if (control) control.partial = () => parser.partial();
      if (!parser.read(head)) return fail();
      if (parser.ready()) return settle(parser.finish());
      stream.on("data", (chunk: Buffer) => {
        if (!parser.read(chunk)) return fail();
        if (parser.ready()) settle(parser.finish());
      });
      stream.once("end", () => settle(parser.finish()));
      stream.once("close", fail);
      // Named pipes cannot half-close. The guest consumes exactly one line.
      if (input?.frame !== undefined) {
        if (control) control.written = true;
        stream.write(input.frame + "\n");
      }
    });
    req.end(body);
    return Effect.sync(() => {
      settled = true;
      if (control) control.aborted = true;
      req.destroy();
      socket?.destroy();
    });
  });
