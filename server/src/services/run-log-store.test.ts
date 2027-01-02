import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { createDurableRunLogStore, isRunLogUnwritableError } from "./run-log-store.js";
import {
  findTerminalResultEventInRunLogTail,
  readRunLogTerminalTail,
} from "./run-log-terminal-result.js";
import type { StorageProvider } from "../storage/types.js";

// In-memory StorageProvider stand-in: durable, survives the "pod roll" (local
// dir wipe) the same way Cubbit does. Records calls so we can assert behaviour.
function createMemoryProvider() {
  const objects = new Map<string, Buffer>();
  const calls = { put: 0, get: 0, head: 0 };
  const provider: StorageProvider = {
    id: "s3",
    async putObject(input) {
      calls.put++;
      if (Buffer.isBuffer(input.body)) {
        objects.set(input.objectKey, Buffer.from(input.body));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of input.body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      objects.set(input.objectKey, Buffer.concat(chunks));
    },
    async getObject(input) {
      calls.get++;
      const buf = objects.get(input.objectKey);
      if (!buf) {
        const err = new Error("Object not found") as Error & { name: string };
        err.name = "NoSuchKey";
        throw err;
      }
      if (input.range) {
        // Faithful to S3, and load-bearing for the EOF tests below: a range
        // whose start is past the last valid byte is UNSATISFIABLE and real
        // providers answer 416. `Buffer.subarray` silently returns an empty
        // buffer instead, so a permissive stand-in here would let the
        // `bytes=total-total` bug (PEN-3129) pass every test in this file.
        if (input.range.start >= buf.length || input.range.start > input.range.end) {
          const err = new Error(
            `Range ${input.range.start}-${input.range.end} not satisfiable for ${buf.length} bytes`,
          ) as Error & { name: string; $metadata: { httpStatusCode: number } };
          err.name = "InvalidRange";
          err.$metadata = { httpStatusCode: 416 };
          throw err;
        }
      }
      const slice = input.range ? buf.subarray(input.range.start, input.range.end + 1) : buf;
      return { stream: Readable.from(slice), contentLength: slice.length };
    },
    async headObject(input) {
      calls.head++;
      const buf = objects.get(input.objectKey);
      return buf ? { exists: true, contentLength: buf.length } : { exists: false };
    },
    async deleteObject(input) {
      objects.delete(input.objectKey);
    },
  };
  return { provider, objects, calls };
}

let baseDir: string;
beforeEach(async () => {
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "run-log-store-test-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(baseDir, { recursive: true, force: true });
});

const begin = { companyId: "co1", agentId: "ag1", runId: "run1" };

describe("createDurableRunLogStore", () => {
  it("keeps store id 'local_file' so downstream coupling (feedback, casts) is unchanged", async () => {
    const { provider } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });
    const handle = await store.begin(begin);
    expect(handle.store).toBe("local_file");
  });

  it("appends locally and reads back during a run WITHOUT hitting S3 (fast live tail)", async () => {
    const { provider, calls } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });
    const handle = await store.begin(begin);
    await store.append(handle, { stream: "stdout", chunk: "hello", ts: "t1" });
    const res = await store.read(handle);
    expect(res.content).toContain("hello");
    expect(calls.get).toBe(0); // local file present -> no S3 read
  });

  it("uploads the complete log to S3 on finalize", async () => {
    const { provider, objects, calls } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider, keyPrefix: "run-logs" } });
    const handle = await store.begin(begin);
    await store.append(handle, { stream: "stdout", chunk: "line-A", ts: "t1" });
    await store.append(handle, { stream: "stdout", chunk: "line-B", ts: "t2" });
    const summary = await store.finalize(handle);
    expect(calls.put).toBe(1);
    expect(summary.bytes).toBeGreaterThan(0);
    // keyed by prefix + the handle's logRef so read can find it later
    const key = `run-logs/${handle.logRef}`;
    expect(objects.has(key)).toBe(true);
    expect(objects.get(key)!.toString("utf8")).toContain("line-A");
    expect(objects.get(key)!.toString("utf8")).toContain("line-B");
  });

  it("falls back to S3 when the local file is gone (the pod-roll case that caused 'Run log not found')", async () => {
    const { provider } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider, keyPrefix: "run-logs" } });
    const handle = await store.begin(begin);
    await store.append(handle, { stream: "stdout", chunk: "persisted-line", ts: "t1" });
    await store.finalize(handle);
    // Simulate a pod restart wiping the emptyDir.
    await fs.rm(baseDir, { recursive: true, force: true });
    const res = await store.read(handle);
    expect(res.content).toContain("persisted-line");
  });

  it("S3 fallback honours offset/limitBytes (range read) and reports nextOffset", async () => {
    const { provider } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider, keyPrefix: "p" } });
    const handle = await store.begin(begin);
    // one line; persisted bytes = JSON line + "\n"
    await store.append(handle, { stream: "stdout", chunk: "0123456789", ts: "t" });
    await store.finalize(handle);
    const full = await store.read(handle); // from local, to learn total size
    const total = Buffer.byteLength(full.content, "utf8");
    await fs.rm(baseDir, { recursive: true, force: true }); // force S3 path
    const firstHalf = await store.read(handle, { offset: 0, limitBytes: 5 });
    expect(Buffer.byteLength(firstHalf.content, "utf8")).toBe(5);
    expect(firstHalf.nextOffset).toBe(5);
    const tail = await store.read(handle, { offset: total - 3, limitBytes: 100 });
    expect(Buffer.byteLength(tail.content, "utf8")).toBe(3);
    expect(tail.nextOffset).toBeUndefined();
  });

  it("S3 fallback answers an at-EOF read as empty instead of an unsatisfiable range", async () => {
    // The revalidation read `readRunLogTerminalTail` issues for a log that fits
    // in the tail window: offset === totalBytes, asking "did anything land after
    // the size probe?". Both backends floored `end` at `start`, so this built
    // `bytes=total-total` -- one byte past the end -- which S3 answers with 416
    // (PEN-3129). Local files tolerated it; S3 did not, and the heartbeat turned
    // the throw into a silently skipped 429 recovery.
    const { provider } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider, keyPrefix: "p" } });
    const handle = await store.begin(begin);
    await store.append(handle, { stream: "stdout", chunk: "terminal-line", ts: "t" });
    await store.finalize(handle);
    const full = await store.read(handle);
    const total = full.totalBytes!;
    await fs.rm(baseDir, { recursive: true, force: true }); // force the S3 path

    const atEof = await store.read(handle, { offset: total, limitBytes: 256 });
    expect(atEof.content).toBe("");
    expect(atEof.totalBytes).toBe(total);
    expect(atEof.nextOffset).toBeUndefined(); // nothing left to resume from
    // Past EOF too -- the same clamp produced the same unsatisfiable range.
    const pastEof = await store.read(handle, { offset: total + 99, limitBytes: 256 });
    expect(pastEof.content).toBe("");
    expect(pastEof.totalBytes).toBe(total);
    expect(pastEof.nextOffset).toBeUndefined();
  });

  it("local read answers an at-EOF read as empty, identically to the S3 path", async () => {
    // Same invariant on the backend that tolerated the bad range by accident.
    // Asserted so the two cannot drift apart again -- that divergence is what
    // kept the defect invisible to every local-file test.
    const { provider } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });
    const handle = await store.begin(begin);
    await store.append(handle, { stream: "stdout", chunk: "line", ts: "t" });
    const full = await store.read(handle);
    const total = full.totalBytes!;
    const atEof = await store.read(handle, { offset: total, limitBytes: 256 });
    expect(atEof.content).toBe("");
    expect(atEof.totalBytes).toBe(total);
    expect(atEof.nextOffset).toBeUndefined();
  });

  it("recovers a terminal verdict from a SMALL S3-backed log (the PEN-3129 end-to-end case)", async () => {
    // The population the fix exists for: a 429 refusal dies at num_turns 1, so
    // its log is far under the tail window, and after an API pod roll the local
    // file is gone and S3 is the only source. With the unsatisfiable range this
    // threw, the heartbeat logged a warning and booked `job_failed` anyway.
    const { provider } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider, keyPrefix: "p" } });
    const handle = await store.begin(begin);
    const result = JSON.stringify({
      type: "result",
      is_error: true,
      api_error_status: 429,
      result: "API Error: Request rejected (429)",
    });
    await store.append(handle, { stream: "stdout", chunk: `${result}\n`, ts: "2026-09-10T00:00:00Z" });
    await store.finalize(handle);
    await fs.rm(baseDir, { recursive: true, force: true }); // pod roll -> S3 only

    const tailRead = await readRunLogTerminalTail((range) => store.read(handle, range));
    expect(tailRead.kind).toBe("tail");
    const terminal = findTerminalResultEventInRunLogTail(
      tailRead.kind === "tail" ? tailRead.tail : "",
    );
    expect(terminal?.event.api_error_status).toBe(429);
  });

  it("falls back to S3 when the local file vanishes between stat() and open (TOCTOU race)", async () => {
    const { provider } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider, keyPrefix: "run-logs" } });
    const handle = await store.begin(begin);
    await store.append(handle, { stream: "stdout", chunk: "raced-line", ts: "t1" });
    await store.finalize(handle);
    // Delete the local file DURING stat(), i.e. after it reports the file
    // present but before createReadStream opens it -> the open hits ENOENT.
    const realStat = fs.stat.bind(fs);
    const statSpy = vi.spyOn(fs, "stat").mockImplementation(async (target, ...rest) => {
      const result = await realStat(target as Parameters<typeof realStat>[0], ...(rest as []));
      if (String(target).endsWith(".ndjson")) {
        await fs.rm(target as string, { force: true });
      }
      return result;
    });
    try {
      const res = await store.read(handle);
      expect(res.content).toContain("raced-line");
    } finally {
      statSpy.mockRestore();
    }
  });

  it("throws notFound when neither local nor S3 has the log (pre-S3 run after a roll)", async () => {
    const { provider } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });
    const handle = await store.begin(begin);
    await fs.rm(baseDir, { recursive: true, force: true }); // never finalized -> never uploaded
    await expect(store.read(handle)).rejects.toThrow(/not found/i);
  });

  it("without S3 configured behaves exactly like the local-only store (safe degrade)", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const handle = await store.begin(begin);
    await store.append(handle, { stream: "stdout", chunk: "local-only", ts: "t1" });
    await store.finalize(handle);
    const res = await store.read(handle);
    expect(res.content).toContain("local-only");
    // and a roll loses it (documented limitation; this is the pre-fix behaviour)
    await fs.rm(baseDir, { recursive: true, force: true });
    await expect(store.read(handle)).rejects.toThrow(/not found/i);
  });
});

// PEN-5424. A run log that cannot be opened used to surface as a bare errno
// raised inside run startup, which reaches a developer only as a downstream
// assertion about scheduling. These pin the message that makes it name itself.
describe("createDurableRunLogStore permission diagnostics", () => {
  // root ignores the mode bits, so the unwritable-directory setup below proves
  // nothing there. CI and the agent sandbox both run as a non-root uid.
  const asNonRoot = typeof process.getuid === "function" && process.getuid() !== 0 ? it : it.skip;

  asNonRoot("names the path, the uid and the RUN_LOG_BASE_PATH remedy when mkdir is refused", async () => {
    const readOnlyRoot = await fs.mkdtemp(path.join(os.tmpdir(), "run-log-store-noperm-"));
    await fs.chmod(readOnlyRoot, 0o555);
    try {
      const store = createDurableRunLogStore({ basePath: readOnlyRoot });
      const err = await store.begin(begin).then(
        () => null,
        (caught: unknown) => caught as NodeJS.ErrnoException,
      );
      expect(err).not.toBeNull();
      const message = String(err?.message);
      // The three facts the bare errno withheld.
      expect(message).toContain(readOnlyRoot);
      expect(message).toContain(`uid ${process.getuid!()}`);
      expect(message).toContain("RUN_LOG_BASE_PATH");
      // And the disambiguation that stops the next reader bisecting a diff.
      expect(message).toContain("not a run-scheduling fault");
      // Ally suggestion 1: ownership is only one of the three ways to reach
      // this message. EROFS says nothing about ownership, and an EACCES can
      // land on a path the uid DOES own whose mode bits deny the write — so
      // the message must not send the reader to `chown` for a fault `chown`
      // cannot fix.
      expect(message).toContain("cannot write to the path");
      expect(message).not.toContain("does not own the path");
      // Callers that branch on the errno must still see it.
      expect(err?.code).toBe("EACCES");
      expect((err as { cause?: NodeJS.ErrnoException }).cause?.code).toBe("EACCES");
      // The brand is what lets executeRun record `run_log_unwritable` instead
      // of blaming an adapter that never started.
      expect(isRunLogUnwritableError(err)).toBe(true);
    } finally {
      await fs.chmod(readOnlyRoot, 0o755);
      await fs.rm(readOnlyRoot, { recursive: true, force: true });
    }
  });

  it("leaves a non-permission failure exactly as raised", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    // A plain file where the per-company directory must go: mkdir answers
    // ENOTDIR/EEXIST, which already names itself and must not be re-described
    // as a permission problem.
    await fs.writeFile(path.join(baseDir, begin.companyId), "not-a-directory", "utf8");
    const err = await store.begin(begin).then(
      () => null,
      (caught: unknown) => caught as NodeJS.ErrnoException,
    );
    expect(err).not.toBeNull();
    expect(err?.message).not.toContain("RUN_LOG_BASE_PATH");
    expect(["ENOTDIR", "EEXIST"]).toContain(err?.code);
    expect(isRunLogUnwritableError(err)).toBe(false);
  });

  // Ally suggestion 2: provenance is supplied by whoever CHOSE the base path,
  // not read back out of the environment. A store constructed with an explicit
  // `basePath` — every test, and any caller that is not `getRunLogStore` —
  // would otherwise be labelled with whatever RUN_LOG_BASE_PATH happens to
  // hold, naming a directory this store never used. This message exists to stop
  // a misdiagnosis, so an unsupported claim is worse than no claim.
  asNonRoot("claims no base-path provenance when the caller supplied one explicitly", async () => {
    const readOnlyRoot = await fs.mkdtemp(path.join(os.tmpdir(), "run-log-store-noprov-"));
    await fs.chmod(readOnlyRoot, 0o555);
    const savedOverride = process.env.RUN_LOG_BASE_PATH;
    // Deliberately set to a path this store does NOT use: the old message read
    // the env var and would have labelled the root as coming from it.
    process.env.RUN_LOG_BASE_PATH = path.join(os.tmpdir(), "some-other-root");
    try {
      const store = createDurableRunLogStore({ basePath: readOnlyRoot });
      const err = await store.begin(begin).then(
        () => null,
        (caught: unknown) => caught as NodeJS.ErrnoException,
      );
      const message = String(err?.message);
      expect(message).toContain(readOnlyRoot);
      expect(message).not.toContain("(from RUN_LOG_BASE_PATH)");
      expect(message).not.toContain("(derived from PAPERCLIP_HOME)");
      // The remedy sentence still names the variable; it is advice, not a claim
      // about where this store's root came from.
      expect(message).toContain("Set RUN_LOG_BASE_PATH");
    } finally {
      if (savedOverride === undefined) delete process.env.RUN_LOG_BASE_PATH;
      else process.env.RUN_LOG_BASE_PATH = savedOverride;
      await fs.chmod(readOnlyRoot, 0o755);
      await fs.rm(readOnlyRoot, { recursive: true, force: true });
    }
  });

  asNonRoot("states the provenance it was given", async () => {
    const readOnlyRoot = await fs.mkdtemp(path.join(os.tmpdir(), "run-log-store-prov-"));
    await fs.chmod(readOnlyRoot, 0o555);
    try {
      const store = createDurableRunLogStore({
        basePath: readOnlyRoot,
        basePathOrigin: "derived from PAPERCLIP_HOME",
      });
      const err = await store.begin(begin).then(
        () => null,
        (caught: unknown) => caught as NodeJS.ErrnoException,
      );
      expect(String(err?.message)).toContain("(derived from PAPERCLIP_HOME)");
    } finally {
      await fs.chmod(readOnlyRoot, 0o755);
      await fs.rm(readOnlyRoot, { recursive: true, force: true });
    }
  });

  it("does not claim an unrelated EACCES as a run-log fault", () => {
    // The guard is branded rather than errno-sniffed: an EACCES raised anywhere
    // else in a run must not be recorded as `run_log_unwritable`.
    const foreign = Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
    expect(isRunLogUnwritableError(foreign)).toBe(false);
    expect(isRunLogUnwritableError(null)).toBe(false);
    expect(isRunLogUnwritableError("EACCES")).toBe(false);
  });
});

// PEN-5466. `getRunLogStore()` makes ONE decision -- override or instance-root
// default -- and reports it twice: as the store's `basePath` and as the
// provenance label the permission message prints. Those two reads used to key
// on different predicates (`??` vs truthiness), so they disagreed on exactly
// one value: `RUN_LOG_BASE_PATH=""`, which is what a k8s env entry with
// `value: ""` produces. The root became `""` -- cwd-RELATIVE, so run logs
// landed wherever the process was started -- while the label named
// PAPERCLIP_HOME, a root that was not in use. A label that contradicts the root
// it describes is worse than no label, because it is the sentence a reader
// trusts when a run-log fault surfaces.
describe("getRunLogStore base-path provenance", () => {
  const asNonRoot = typeof process.getuid === "function" && process.getuid() !== 0 ? it : it.skip;

  const saved = {
    base: process.env.RUN_LOG_BASE_PATH,
    home: process.env.PAPERCLIP_HOME,
    instance: process.env.PAPERCLIP_INSTANCE_ID,
    bucket: process.env.RUN_LOG_S3_BUCKET,
  };
  let home: string;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "pen5466-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    // Keep the store local-only: the S3 mirror is irrelevant here and would
    // need credentials.
    delete process.env.RUN_LOG_S3_BUCKET;
    // `getRunLogStore` memoizes, so every case needs a fresh module instance.
    vi.resetModules();
  });

  afterEach(async () => {
    for (const [key, value] of [
      ["RUN_LOG_BASE_PATH", saved.base],
      ["PAPERCLIP_HOME", saved.home],
      ["PAPERCLIP_INSTANCE_ID", saved.instance],
      ["RUN_LOG_S3_BUCKET", saved.bucket],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(home, { recursive: true, force: true });
    vi.resetModules();
  });

  const instanceRunLogRoot = () => path.join(home, "instances", "default", "data", "run-logs");

  it("roots a blank override under PAPERCLIP_HOME instead of the process cwd", async () => {
    process.env.RUN_LOG_BASE_PATH = "";
    const { getRunLogStore } = await import("./run-log-store.js");

    const handle = await getRunLogStore().begin(begin);

    // Written where PAPERCLIP_HOME says, which is what the label claims.
    const written = path.join(instanceRunLogRoot(), handle.logRef);
    await expect(fs.stat(written).then((s) => s.isFile())).resolves.toBe(true);
    // And NOT under the cwd, which is where the `""` root used to put it.
    await expect(fs.stat(path.resolve(begin.companyId))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Both halves of the decision in one assertion: the message names the root
  // the store actually used AND the branch it came from, so they cannot be
  // asserted apart from each other.
  asNonRoot("labels the blank-override root as derived from PAPERCLIP_HOME, which is the root it used", async () => {
    const root = instanceRunLogRoot();
    await fs.mkdir(root, { recursive: true });
    await fs.chmod(root, 0o555);
    process.env.RUN_LOG_BASE_PATH = "";
    try {
      const { getRunLogStore, isRunLogUnwritableError: isUnwritable } = await import("./run-log-store.js");
      const err = await getRunLogStore()
        .begin(begin)
        .then(
          () => null,
          (caught: unknown) => caught as NodeJS.ErrnoException,
        );
      expect(err).not.toBeNull();
      expect(isUnwritable(err)).toBe(true);
      const message = String(err?.message);
      expect(message).toContain(root);
      expect(message).toContain("(derived from PAPERCLIP_HOME)");
      expect(message).not.toContain("(from RUN_LOG_BASE_PATH)");
    } finally {
      await fs.chmod(root, 0o755);
    }
  });

  asNonRoot("labels a real override as coming from RUN_LOG_BASE_PATH", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pen5466-override-"));
    await fs.chmod(root, 0o555);
    // Padded on purpose: the resolver trims, so the label must describe the
    // trimmed root the store opened rather than the raw environment value.
    process.env.RUN_LOG_BASE_PATH = `  ${root}  `;
    try {
      const { getRunLogStore } = await import("./run-log-store.js");
      const err = await getRunLogStore()
        .begin(begin)
        .then(
          () => null,
          (caught: unknown) => caught as NodeJS.ErrnoException,
        );
      const message = String(err?.message);
      expect(message).toContain(`The run-log root is ${root} (from RUN_LOG_BASE_PATH)`);
      expect(message).not.toContain("(derived from PAPERCLIP_HOME)");
    } finally {
      await fs.chmod(root, 0o755);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

// BLO-66516: a k8s reattach calls `begin` again for the same run.
describe("createDurableRunLogStore reattach", () => {
  const ts = "2026-01-01T00:00:00.000Z";
  const reattach = { ...begin, reattach: true };
  const chunksOf = async (logRef: string) =>
    (await fs.readFile(path.join(baseDir, logRef), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((record) => JSON.parse(record).chunk as string);

  async function firstAttempt() {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const handle = await store.begin(begin);
    await store.append(handle, { stream: "stdout", chunk: "[paperclip] Created K8s Job\n", ts });
    await store.append(handle, { stream: "stdout", chunk: "one\nsame\n", ts });
    await store.append(handle, { stream: "stdout", chunk: "same\n", ts });
    return { store, logRef: handle.logRef };
  }

  it("keeps the earlier transcript when the reattach is refused", async () => {
    const { store, logRef } = await firstAttempt();
    const handle = await store.begin(reattach);
    await store.append(handle, { stream: "stderr", chunk: "[paperclip] Failed to create K8s Job\n", ts });
    expect(await chunksOf(logRef)).toEqual([
      "[paperclip] Created K8s Job\n",
      "one\nsame\n",
      "same\n",
      "[paperclip] Failed to create K8s Job\n",
    ]);
  });

  it("keeps the earlier transcript and skips no line when the run is started again without a reattach", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const first = await store.begin(begin);
    expect(first).toEqual({ store: "local_file", logRef: first.logRef });
    await store.append(first, { stream: "stdout", chunk: "one\nsame\n", ts, seq: 7 });
    const file = path.join(baseDir, first.logRef);
    await fs.appendFile(file, '{"ts":"torn');
    const before = await fs.readFile(file, "utf8");

    const handle = await store.begin(begin);
    expect(handle.persisted).toBeUndefined();
    expect(handle).toMatchObject({ lastSeq: 8, bytes: (await fs.stat(file)).size });
    for (const chunk of ["one\n", "same\n"]) await store.append(handle, { stream: "stdout", chunk, ts, seq: 9 });
    const after = await fs.readFile(file, "utf8");
    expect(after.startsWith(before)).toBe(true);
    const records = after.slice(before.length).trim().split("\n").map((record) => JSON.parse(record));
    expect(records.map(({ stream, seq, restart }) => [stream, seq, restart])).toEqual([
      ["system", 8, true],
      ["stdout", 9, undefined],
      ["stdout", 9, undefined],
    ]);
    expect((await store.finalize(handle)).bytes).toBe(Buffer.byteLength(after));
  });

  it("matches a replay only with what was stored since the run was last started again", async () => {
    const { store, logRef } = await firstAttempt();
    const second = await store.begin(begin);
    await store.append(second, { stream: "stdout", chunk: "one\n", ts });
    const handle = await store.begin(reattach);
    // The first attempt stored a "same" too, but this one is new output.
    await store.append(handle, { stream: "stdout", chunk: "one\nsame\n", ts });
    expect((await chunksOf(logRef)).slice(-2)).toEqual(["one\n", "same\n"]);
  });

  it("holds nothing of a transcript of more than a million lines, and writes the replay again", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const first = await store.begin(begin);
    const chunk = "\n".repeat(1_000_000);
    await store.append(first, { stream: "stdout", chunk, ts, seq: 1 });
    expect((await store.begin(reattach)).persisted?.order).toHaveLength(1_000_000);
    await store.append(first, { stream: "stdout", chunk: "last\n", ts, seq: 2 });
    const handle = await store.begin(reattach);
    expect(handle).toMatchObject({ lastSeq: 2, persisted: { order: [] } });
    await store.append(handle, { stream: "stdout", chunk: "last\n", ts });
    expect((await chunksOf(first.logRef)).slice(1)).toEqual(["last\n", "last\n"]);
  }, 60_000);

  it("does not repeat the lines a successful reattach replays", async () => {
    const { store, logRef } = await firstAttempt();
    const handle = await store.begin(reattach);
    // Status lines belong to this attempt even when they repeat an earlier one.
    await store.append(handle, { stream: "stdout", chunk: "[paperclip] Created K8s Job\n", ts });
    expect(await store.append(handle, { stream: "stdout", chunk: "one\n", ts })).toBe(0);
    // The replay re-slices the stream; the third "same" is new output.
    await store.append(handle, { stream: "stdout", chunk: "same\nsame\nsame\ntwo\n", ts });
    expect(await chunksOf(logRef)).toEqual([
      "[paperclip] Created K8s Job\n",
      "one\nsame\n",
      "same\n",
      "[paperclip] Created K8s Job\n",
      "same\ntwo\n",
    ]);
  });

  it("reports how far the kept file got", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const first = await store.begin(reattach);
    expect(first).toMatchObject({ lastSeq: 0, bytes: 0 });
    const bytes = await store.append(first, { stream: "stderr", chunk: "boom\n", ts, seq: 7 });
    expect(await store.begin(reattach)).toMatchObject({ lastSeq: 7, bytes });
  });

  it("keeps a new line that matches one the replay went past", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const first = await store.begin(begin);
    for (const chunk of ["one\nsame\n", "[paperclip] keepalive\n", "same\n"]) {
      await store.append(first, { stream: "stdout", chunk, ts });
    }
    const { logRef } = first;
    const handle = await store.begin(reattach);
    const written: string[] = [];
    // A partial replay: the first lines of the file are not re-sent.
    await store.append(handle, { stream: "stdout", chunk: "same\n", ts });
    await store.append(handle, { stream: "stdout", chunk: "same\none\n", ts }, (chunk) => written.push(chunk));
    expect(written).toEqual(["one\n"]);
    expect((await chunksOf(logRef)).at(-1)).toBe("one\n");
  });

  it("does not repeat the transcript on a second reattach when lines were stored differently", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const replay = async (...chunks: string[]) => {
      const handle = await store.begin(reattach);
      for (const chunk of chunks) await store.append(handle, { stream: "stdout", chunk, ts });
      return handle.logRef;
    };
    // The tail stores a status line between output lines, and can mangle a split character.
    await replay("a\n", "[paperclip] keepalive\n", "x\uFFFD\n", "y\uFFFD\n", "b\n", "c\n");
    // Two adjacent mangled lines and new output, all in one chunk.
    await replay("a\nx\u00e9\ny\u00e9\nb\nc\nd\n");
    const logRef = await replay("a\nx\u00e9\ny\u00e9\nb\nc\nd\n");
    expect(await chunksOf(logRef)).toEqual([
      "a\n",
      "[paperclip] keepalive\n",
      "x\uFFFD\n",
      "y\uFFFD\n",
      "b\n",
      "c\n",
      "x\u00e9\ny\u00e9\nd\n",
    ]);
  });

  it("keeps a new line when a partial replay matched only a later one", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const first = await store.begin(begin);
    await store.append(first, { stream: "stdout", chunk: "one\ndone\n", ts });
    const handle = await store.begin(reattach);
    await store.append(handle, { stream: "stdout", chunk: "done\none\n", ts });
    expect(await chunksOf(handle.logRef)).toEqual(["one\ndone\n", "one\n"]);
  });

  it.each([
    ["a line stored differently", "x\na\uFFFD\nb\nc\na\n", "x\na\nb\nc\na\nnew\n", "a\nnew\n"],
    ["a line stored differently, with more after the copy", "x\na\uFFFD\nb\na\nz\n", "x\na\nb\na\nz\nnew\n", "a\nnew\n"],
    ["a line that was never stored", "x\nb\nc\na\n", "x\na\nb\nc\na\nnew\n", "a\nnew\n"],
  ])("does not repeat the lines between when a later copy matched for %s", async (_, stored, replay, written) => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    for (const [runId, chunks] of Object.entries({ whole: [replay], lines: replay.split(/(?<=\n)/) })) {
      const run = { ...begin, runId };
      const first = await store.begin(run);
      await store.append(first, { stream: "stdout", chunk: stored, ts });
      // The second reattach writes nothing more.
      for (let reattach = 0; reattach < 2; reattach++) {
        const handle = await store.begin({ ...run, reattach: true });
        for (const chunk of chunks) await store.append(handle, { stream: "stdout", chunk, ts });
        expect((await chunksOf(first.logRef)).join("")).toBe(stored + written);
      }
    }
  });

  it("does not count a line whose write failed", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const first = await store.begin(begin);
    await store.append(first, { stream: "stdout", chunk: "one\nthree\n", ts });
    const handle = await store.begin(reattach);
    await store.append(handle, { stream: "stdout", chunk: "one\n", ts });
    vi.spyOn(fs, "appendFile").mockRejectedValueOnce(new Error("ENOSPC"));
    await expect(store.append(handle, { stream: "stdout", chunk: "lost\n", ts })).rejects.toThrow("ENOSPC");
    await store.append(handle, { stream: "stdout", chunk: "two\n", ts });
    await store.append(handle, { stream: "stdout", chunk: "new\nthree\n", ts });
    const again = await store.begin(reattach);
    await store.append(again, { stream: "stdout", chunk: "one\ntwo\nnew\nthree\n", ts });
    expect(await chunksOf(handle.logRef)).toEqual(["one\nthree\n", "two\n", "new\n"]);
  });

  it("writes appends nobody waited for in call order, before finalizing", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const handle = await store.begin(begin);
    const appendFile = fs.appendFile.bind(fs);
    vi.spyOn(fs, "appendFile").mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return appendFile(...args);
    });
    const appends = ["one\n", "two\n"].map((chunk) => store.append(handle, { stream: "stdout", chunk, ts }));
    await store.finalize(handle);
    expect(await chunksOf(handle.logRef)).toEqual(["one\n", "two\n"]);
    await Promise.all(appends);
  });

  it("does not let a write that never settles hold up later appends or finalize", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const handle = await store.begin(begin);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.spyOn(fs, "appendFile").mockImplementationOnce(() => new Promise<void>(() => {}));
      void store.append(handle, { stream: "stdout", chunk: "stuck\n", ts });
      const later = store.append(handle, { stream: "stdout", chunk: "two\n", ts });
      const finalized = store.finalize(handle);
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.all([later, finalized]);
      expect(await chunksOf(handle.logRef)).toEqual(["two\n"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps positions apart when a write the queue left behind lands first", async () => {
    const { store, logRef } = await firstAttempt();
    const handle = await store.begin(reattach);
    const appendFile = fs.appendFile.bind(fs);
    let land!: () => void;
    const released = new Promise<void>((resolve) => (land = resolve));
    let landed!: Promise<void>;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.spyOn(fs, "appendFile")
        .mockImplementationOnce((...args) => (landed = released.then(() => appendFile(...args))))
        .mockImplementationOnce(async (...args) => {
          land();
          await landed;
          return appendFile(...args);
        });
      const appends = ["stuck\n", "two\n"].map((chunk) => store.append(handle, { stream: "stdout", chunk, ts }));
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.all(appends);
    } finally {
      vi.useRealTimers();
    }
    const again = await store.begin(reattach);
    await store.append(again, { stream: "stdout", chunk: "stuck\ntwo\none\n", ts });
    expect((await chunksOf(logRef)).slice(-2)).toEqual(["stuck\n", "two\n"]);
  });

  it("keeps positions in call order when a write the queue left behind lands last", async () => {
    const { store, logRef } = await firstAttempt();
    const handle = await store.begin(reattach);
    const appendFile = fs.appendFile.bind(fs);
    let land!: () => void;
    const released = new Promise<void>((resolve) => (land = resolve));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.spyOn(fs, "appendFile").mockImplementationOnce((...args) => released.then(() => appendFile(...args)));
      const [stuck, later] = ["stuck\n", "two\n"].map((chunk, index) =>
        store.append(handle, { stream: "stdout", chunk, ts, seq: index + 1 }),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await later;
      land();
      await stuck;
    } finally {
      vi.useRealTimers();
    }
    const again = await store.begin(reattach);
    await store.append(again, { stream: "stdout", chunk: "stuck\ntwo\none\n", ts });
    expect((await chunksOf(logRef)).slice(-2)).toEqual(["two\n", "stuck\n"]);
  });

  it("reads a last record torn just before its newline", async () => {
    const { store, logRef } = await firstAttempt();
    const file = path.join(baseDir, logRef);
    await fs.truncate(file, (await fs.stat(file)).size - 1);
    const handle = await store.begin(reattach);
    await store.append(handle, { stream: "stdout", chunk: "one\nsame\nsame\n", ts });
    expect(await chunksOf(logRef)).toEqual(["[paperclip] Created K8s Job\n", "one\nsame\n", "same\n"]);
  });

  it("keeps the next record readable after a write that stopped partway", async () => {
    const store = createDurableRunLogStore({ basePath: baseDir });
    const handle = await store.begin(begin);
    const appendFile = fs.appendFile.bind(fs);
    vi.spyOn(fs, "appendFile").mockImplementationOnce(async (file, data) => {
      await appendFile(file, String(data).slice(0, 10));
      throw new Error("ENOSPC");
    });
    await expect(store.append(handle, { stream: "stdout", chunk: "lost\n", ts })).rejects.toThrow("ENOSPC");
    await store.append(handle, { stream: "stdout", chunk: "two\n", ts });
    const records = (await fs.readFile(path.join(baseDir, handle.logRef), "utf8")).split("\n");
    expect(JSON.parse(records.at(-2)!).chunk).toBe("two\n");
  });

  it("sizes, hashes and uploads the same bytes while the log is still growing", async () => {
    const mem = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider: mem.provider } });
    const handle = await store.begin(begin);
    await store.append(handle, { stream: "stdout", chunk: "one\n", ts });
    const file = path.join(baseDir, handle.logRef);
    const sized = await fs.readFile(file);
    const stat = fs.stat.bind(fs);
    let late: Promise<number> | undefined;
    vi.spyOn(fs, "stat").mockImplementationOnce(async (target) => {
      late = store.append(handle, { stream: "stdout", chunk: "late\n", ts });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const result = await stat(target);
      // A write that outlasted the queue wait lands after the size is taken.
      await fs.appendFile(file, "stuck\n");
      return result;
    });
    const summary = await store.finalize(handle);
    await late;
    expect(summary.bytes).toBe(sized.length);
    expect(summary.sha256).toBe(createHash("sha256").update(sized).digest("hex"));
    expect(mem.objects.get(handle.logRef)).toEqual(sized);
  });

  it("finalizes a log nothing was written to", async () => {
    const mem = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider: mem.provider } });
    const handle = await store.begin(begin);
    expect(await store.finalize(handle)).toMatchObject({ bytes: 0 });
    expect(mem.objects.get(handle.logRef)).toEqual(Buffer.alloc(0));
  });

  it("starts a new record after one torn by a crash", async () => {
    const { store, logRef } = await firstAttempt();
    await fs.appendFile(path.join(baseDir, logRef), '{"ts":"torn');
    const handle = await store.begin(reattach);
    await store.append(handle, { stream: "stdout", chunk: "two\n", ts });
    const records = (await fs.readFile(path.join(baseDir, logRef), "utf8")).split("\n");
    expect(JSON.parse(records.at(-2)!).chunk).toBe("two\n");
  });
});
