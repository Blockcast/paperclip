import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { notFound } from "../errors.js";
import { resolveRunLogBasePath, resolveRunLogBasePathOverride } from "../home-paths.js";
import { createS3StorageProvider } from "../storage/s3-provider.js";
import type { StorageProvider } from "../storage/types.js";

export type RunLogStoreType = "local_file";

export interface RunLogHandle {
  store: RunLogStoreType;
  logRef: string;
  /** Stdout lines earlier attempts persisted, not to be written twice. */
  persisted?: PersistedLines;
  /** When the file was kept: highest `seq` already in it, so the new attempt numbers past it. */
  lastSeq?: number;
  /** When the file was kept: its size when the handle was opened. */
  bytes?: number;
  /** Settles when the appends made so far have run. */
  queue?: Promise<unknown>;
  /** The last write failed, so the file may end in part of a record. */
  torn?: boolean;
}

/** The longest one write can hold back the ones behind it. */
const QUEUE_WAIT_MS = 30_000;

/** Where each line sits (hash -> positions, last first), and how far the replay has got. */
interface PersistedLines {
  positions: Map<string, number[]>;
  /** The hashes in stream order. */
  order: string[];
  next: number;
  /** Whether the first line sent was the first one stored. If not, the pod log may have been rotated. */
  fromStart?: boolean;
  /** Set while the last line matched past `from`, where the replay was before it. */
  jump?: { from: number; line: string };
  /** Lines this attempt has written, which shift the positions of the ones after them. */
  added: number;
}

export interface RunLogReadOptions {
  offset?: number;
  limitBytes?: number;
}

export interface RunLogReadResult {
  content: string;
  nextOffset?: number;
  /**
   * Total size of the log at the instant it was served, when the backing store
   * can say. Both backends already compute it to clamp the range; surfacing it
   * lets a reader seek to the END of a log instead of walking it from byte
   * zero. `heartbeatRuns.logBytes` cannot serve that purpose: it is only
   * written back on finalize (PEN-2106), so it is null for exactly the
   * still-running rows a tail reader cares about.
   */
  totalBytes?: number;
}

export interface RunLogFinalizeSummary {
  bytes: number;
  sha256?: string;
  compressed: boolean;
}

export interface RunLogStore {
  /**
   * A file that is already there is kept and written on. With `reattach`, `append` skips the lines it holds;
   * without it, a `restart` record is added and nothing is skipped.
   */
  begin(input: { companyId: string; agentId: string; runId: string; reattach?: boolean }): Promise<RunLogHandle>;
  append(
    handle: RunLogHandle,
    event: { stream: "stdout" | "stderr" | "system"; chunk: string; ts: string; seq?: number },
    /** Receives the chunk as written, which during a replay can be less than what was sent. */
    onWritten?: (chunk: string) => void,
  ): Promise<number>;
  finalize(handle: RunLogHandle): Promise<RunLogFinalizeSummary>;
  read(handle: RunLogHandle, opts?: RunLogReadOptions): Promise<RunLogReadResult>;
}

function safeSegments(...segments: string[]) {
  return segments.map((segment) => segment.replace(/[^a-zA-Z0-9._-]/g, "_"));
}

function resolveWithin(basePath: string, relativePath: string) {
  const resolved = path.resolve(basePath, relativePath);
  const base = path.resolve(basePath) + path.sep;
  if (!resolved.startsWith(base) && resolved !== path.resolve(basePath)) {
    throw new Error("Invalid log path");
  }
  return resolved;
}

/**
 * True when a read begins at or past the end of the object, so there is
 * nothing to serve.
 *
 * Both backends MUST answer such a read with an empty result instead of
 * building a range. They floor `end` at `start`, so the range computed for
 * `offset >= total` is `bytes=total-total` — one byte PAST the last valid
 * index (`total - 1`). A local file tolerates that and yields zero bytes, but
 * S3 rejects it with `416 InvalidRange`, and `getObject` only maps
 * `NoSuchKey`/`NotFound`, so the 416 propagates to a caller that treats any
 * throw as "no verdict" (PEN-3129).
 *
 * The read is legitimate rather than a caller bug: `readRunLogTerminalTail`
 * re-probes the end of a small log to see whether the pod appended anything
 * after its size probe. Nothing appended is the STEADY STATE — the reconciler
 * runs after the pod is terminal — so this is the ordinary path for every
 * log that fits the tail window, not an edge case.
 *
 * Shared so the two backends cannot disagree about EOF again; that divergence
 * is what let the defect reach only the S3 path, where no local-file test
 * could see it.
 */
function isAtOrPastEnd(offset: number, total: number): boolean {
  return Math.max(0, Math.min(offset, total)) >= total;
}

// PEN-5424: a run log that cannot be opened must say SO. The bare errno this
// replaces (`EACCES: permission denied, mkdir '...'`) is raised inside run
// startup and reaches the caller only as a failed run, so what a developer sees
// is an unrelated downstream assertion — `firstAdapterStarted` false, status
// `failed` — with nothing anywhere naming a permission. That disguise is the
// expensive part: it reads as "my change broke run scheduling", and the honest
// response is to go bisect the diff. Confirming it was environmental once cost a
// matched two-arm run of ~28 minutes per arm.
//
// Only the permission/read-only family is re-described. ENOENT, ENOSPC and the
// rest already name themselves, and rewriting them would bury a real fault under
// a guess about its cause.
const RUN_LOG_PERMISSION_ERRNOS = new Set(["EACCES", "EPERM", "EROFS"]);

/**
 * `heartbeatRuns.errorCode` for a run that died because its log could not be
 * opened. Distinct from `adapter_failed` on purpose: this failure happens
 * BEFORE the adapter is spawned, so recording it as an adapter fault is the
 * mislabel that sends the next reader to the diff. It is also not retryable —
 * re-running remounts nothing and re-attempts the identical mkdir — so it is
 * deliberately outside the `adapter_failed` retry arms rather than burning
 * attempts against a permission that will not change.
 */
export const RUN_LOG_UNWRITABLE_ERROR_CODE = "run_log_unwritable";

// Branded rather than errno-sniffed: an EACCES raised anywhere else in a run is
// not this fault, and classifying it as one would be the same conflation in the
// other direction.
const RUN_LOG_UNWRITABLE_BRAND = Symbol.for("paperclip.runLogUnwritable");

export function isRunLogUnwritableError(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && RUN_LOG_UNWRITABLE_BRAND in (error as object);
}

function describeRunLogWriteFailure(
  err: unknown,
  target: string,
  basePath: string,
  basePathOrigin: string | undefined,
): unknown {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (!code || !RUN_LOG_PERMISSION_ERRNOS.has(code)) return err;
  // `process.getuid` is undefined on Windows; the uid is the single most useful
  // fact here, so report it when the platform has one and say nothing when not.
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const who = uid === undefined ? "this process" : `uid ${uid}`;
  // "cannot write to the path" rather than "does not own the path": ownership is
  // only one of the three ways to get here. EROFS says nothing about ownership
  // at all, and an EACCES can land on a path the uid DOES own whose mode bits
  // deny the write. The inaccurate half would send the reader to `chown` for a
  // fault `chown` cannot fix.
  const detail =
    `Run log store could not open ${target} for writing (${code}): ${who} cannot write to the path. ` +
    `The run-log root is ${basePath}` +
    // Provenance is passed in by whoever CHOSE the base path, not read back out
    // of the environment: a store constructed with an explicit `basePath` (every
    // test, and any caller that is not `getRunLogStore`) would otherwise be
    // labelled with whatever RUN_LOG_BASE_PATH happens to hold, which may name a
    // directory this store never used. This message exists to stop a
    // misdiagnosis, so it says nothing rather than something it cannot support.
    (basePathOrigin ? ` (${basePathOrigin})` : "") + "." +
    // Remedy phrased as write ACCESS rather than ownership, for the same reason
    // as the clause above: `chown` does not fix an EROFS or a denying mode bit.
    " Set RUN_LOG_BASE_PATH to a directory this process can write, or fix permissions on the root." +
    " This is a storage-permission fault, not a run-scheduling fault.";
  const wrapped = new Error(detail, { cause: err });
  // Keep the errno readable by callers that branch on it (ENOENT fallbacks and
  // the like) so re-describing the message does not reclassify the failure.
  (wrapped as NodeJS.ErrnoException).code = code;
  Object.defineProperty(wrapped, RUN_LOG_UNWRITABLE_BRAND, { value: true });
  return wrapped;
}

/**
 * A reattach holds one hash per stored stdout line, not the text: some 200 bytes a line, so 200 MB at most.
 * Past this many lines nothing is skipped, and the replay is written once more: a line twice, not a line lost.
 */
const MAX_PERSISTED_LINES = 1_000_000;

// BLO-66516: a k8s reattach calls `begin` again for the same run, and the adapter then
// re-sends the pod log from its first line. So the file is kept, and `append` skips each
// stdout line already in it once. `[paperclip] ` lines are the new attempt's own status.
// A line added before the replay reached the end of the file records in `at` where it belongs,
// so later reattaches match in stream order, not file order.
const isStatusLine = (line: string) => line.startsWith("[paperclip] ");
const splitLines = (chunk: string) => chunk.split(/(?<=\n)/);
const lineKey = (line: string) => createHash("sha1").update(line).digest("base64");

/** Same result as `splice`ing each insert in turn, for rising positions, in one pass. */
function mergeInserts(order: string[], inserts: [number, string][]) {
  const merged: string[] = [];
  let next = 0;
  for (const [at, key] of inserts) {
    while (merged.length < at && next < order.length) merged.push(order[next++]!);
    merged.push(key);
  }
  while (next < order.length) merged.push(order[next++]!);
  return merged;
}

async function readPersisted(absPath: string, hold = true) {
  let order: string[] = [];
  // Positions rise within one attempt; they are merged when they stop rising.
  let inserts: [number, string][] = [];
  const merge = () => {
    if (inserts.length) order = mergeInserts(order, inserts);
    inserts = [];
  };
  let lastSeq = 0;
  let tail = "";
  const events: { seq: number; at?: number[]; keys: string[] }[] = [];
  let lineCount = 0;
  const take = (record: string) => {
    let event: { stream?: string; chunk?: string; seq?: number; at?: number[]; restart?: boolean };
    try {
      event = JSON.parse(record);
    } catch {
      return; // torn by a crash mid-append
    }
    if (typeof event.seq === "number") lastSeq = Math.max(lastSeq, event.seq);
    if (event.restart) {
      // The lines before it are another attempt's: this one's pod log does not replay them.
      events.length = 0;
      lineCount = 0;
    }
    if (!hold || event.stream !== "stdout" || !event.chunk) return;
    // Status lines are never matched, so they take no position.
    const lines = splitLines(event.chunk).filter((line) => !isStatusLine(line));
    lineCount += lines.length;
    if (lineCount > MAX_PERSISTED_LINES) events.length = 0;
    else events.push({ seq: event.seq ?? lastSeq, at: event.at, keys: lines.map(lineKey) });
  };
  // Split on "\n" only: `readline` also splits on U+2028, which JSON leaves unescaped.
  for await (const piece of createReadStream(absPath, "utf8")) {
    const records = (tail + piece).split("\n");
    tail = records.pop()!;
    records.forEach(take);
  }
  // A write torn just before its newline leaves a whole record here, and the newline added below keeps it.
  if (tail) take(tail);
  // `at` counts in call order, which `seq` follows. A late write can put the file in another order.
  for (const { at: positions, keys } of events.sort((a, b) => a.seq - b.seq)) {
    keys.forEach((key, index) => {
      const at = positions?.[index];
      if (at === undefined || at <= (inserts.at(-1)?.[0] ?? -1)) merge();
      if (at === undefined) order.push(key);
      else inserts.push([at, key]);
    });
  }
  merge();
  const persisted: PersistedLines = { positions: new Map(), order, next: 0, added: 0 };
  for (let position = order.length - 1; position >= 0; position--) {
    const at = persisted.positions.get(order[position]!);
    if (at) at.push(position);
    else persisted.positions.set(order[position]!, [position]);
  }
  // Without this the next record would join the torn one and be lost with it.
  if (tail) await fs.appendFile(absPath, "\n", "utf8");
  return { persisted, lastSeq, bytes: (await fs.stat(absPath)).size };
}

/** Writes on after an earlier attempt that is not replayed, and marks for the readers where the new one begins. */
async function markRestart(absPath: string) {
  const seq = (await readPersisted(absPath, false)).lastSeq + 1;
  const chunk = "[paperclip] The run was started again. The output above is from before.\n";
  const record = { ts: new Date().toISOString(), stream: "system", chunk, seq, restart: true };
  await fs.appendFile(absPath, `${JSON.stringify(record)}\n`, "utf8");
  return { lastSeq: seq, bytes: (await fs.stat(absPath)).size };
}

function dropPersistedLines(persisted: PersistedLines, chunk: string) {
  const at: number[] = [];
  const kept: string[] = [];
  let outOfPlace = false;
  const keep = (line: string) => {
    outOfPlace ||= persisted.next < persisted.order.length;
    at.push(persisted.next + persisted.added + at.length);
    kept.push(line);
  };
  for (const line of splitLines(chunk)) {
    if (!line || isStatusLine(line)) {
      kept.push(line); // neither takes a position
      continue;
    }
    const key = lineKey(line);
    if (isMistakenJump(persisted, key)) {
      const { from, line: jumped } = persisted.jump!;
      persisted.positions.get(lineKey(jumped))!.push(persisted.next - 1);
      persisted.next = from;
      keep(jumped);
    }
    persisted.jump = undefined;
    const found = persisted.positions.get(key);
    // Matched in order: a line the replay has gone past cannot swallow new output.
    while (found?.length && found[found.length - 1]! < persisted.next) found.pop();
    const position = found?.pop();
    persisted.fromStart ??= position === 0;
    if (position === undefined) {
      keep(line);
      continue;
    }
    if (position > persisted.next) persisted.jump = { from: persisted.next, line };
    persisted.next = position + 1;
  }
  return { chunk: kept.join(""), at: outOfPlace ? at : undefined, added: at.length };
}

/**
 * True when the line before this one was stored differently (or not at all) and matched a later copy of itself:
 * this line has no copy ahead, but carries on where the replay was before.
 *
 * shortcut: decided only for a replay that began with the first stored line. Stored `x, b, a` and sent `a, b` can be
 * a replay whose first line was stored as `x`, or one that starts at `a` because the pod log was rotated, with a new
 * `b`. Both look the same here, so `b` is written: a line twice, not a line lost.
 */
function isMistakenJump({ fromStart, jump, next, order, positions }: PersistedLines, key: string) {
  if (!jump || !fromStart || (positions.get(key)?.[0] ?? next) >= next) return false;
  return [jump.from, jump.from + 1].some((position) => position < next - 1 && order[position] === key);
}

function normalizeKeyPrefix(prefix: string | undefined): string {
  if (!prefix) return "";
  return prefix.trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

export interface DurableRunLogStoreOptions {
  basePath: string;
  // Human-readable provenance for `basePath`, used ONLY in the permission-failure
  // message (e.g. "from RUN_LOG_BASE_PATH"). Supplied by the caller that chose
  // the path; omitted when nobody can vouch for where it came from, in which
  // case the message simply does not claim one.
  basePathOrigin?: string;
  // When provided, completed logs are mirrored to object storage on finalize and
  // served from there on read whenever the local file is missing (e.g. the pod
  // rolled and wiped the emptyDir). When omitted, the store is local-only (the
  // historical behaviour: a restart loses the log).
  s3?: { provider: StorageProvider; keyPrefix?: string };
}

// Run-log store with TRANSPARENT durability. The store id stays "local_file" so
// nothing downstream (feedback.ts, the heartbeat read cast, fixtures) changes;
// the S3 mirror is keyed by the same logRef and is purely an implementation
// detail. Live append/tail stays on the pod-local file (fast, no per-chunk PUT);
// on finalize the complete .ndjson is uploaded to object storage; on read we try
// local first and fall back to S3 when the local file is gone. This is the fix
// for "Run log not found" after a deploy/restart (the /paperclip data dir is an
// emptyDir in cloud_tenant mode -- persistence is disabled to avoid the
// operator's privileged selinux-relabel init container in our hardened ns).
export function createDurableRunLogStore(options: DurableRunLogStoreOptions): RunLogStore {
  const { basePath, basePathOrigin } = options;
  const s3 = options.s3;
  const s3Prefix = normalizeKeyPrefix(s3?.keyPrefix);

  function s3Key(logRef: string): string {
    return s3Prefix ? `${s3Prefix}/${logRef}` : logRef;
  }

  async function ensureDir(relativeDir: string) {
    const dir = resolveWithin(basePath, relativeDir);
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (err) {
      throw describeRunLogWriteFailure(err, dir, basePath, basePathOrigin);
    }
  }

  async function readLocalRange(
    filePath: string,
    offset: number,
    limitBytes: number,
  ): Promise<RunLogReadResult | null> {
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat) return null;
    // Nothing to serve: answer empty rather than opening a zero-length range.
    // See `isAtOrPastEnd` — the S3 twin of this read cannot express that range.
    if (isAtOrPastEnd(offset, stat.size)) return { content: "", totalBytes: stat.size };
    const start = Math.max(0, Math.min(offset, stat.size));
    const end = Math.max(start, Math.min(start + limitBytes - 1, stat.size - 1));

    const chunks: Buffer[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(filePath, { start, end });
        stream.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        stream.on("error", reject);
        stream.on("end", () => resolve());
      });
    } catch (err) {
      // File deleted between stat() and open (pod-roll cleanup racing a read):
      // treat as missing so the caller falls through to the S3 mirror instead
      // of surfacing the very "Run log not found" this store exists to prevent.
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
      throw err;
    }
    const content = Buffer.concat(chunks).toString("utf8");
    const nextOffset = end + 1 < stat.size ? end + 1 : undefined;
    return { content, nextOffset, totalBytes: stat.size };
  }

  async function readS3Range(
    logRef: string,
    offset: number,
    limitBytes: number,
  ): Promise<RunLogReadResult> {
    if (!s3) throw notFound("Run log not found");
    const key = s3Key(logRef);
    const head = await s3.provider.headObject({ objectKey: key });
    if (!head.exists) throw notFound("Run log not found");
    const total = head.contentLength ?? 0;
    // Answer an at-or-past-EOF probe WITHOUT a range request: `bytes=total-total`
    // is unsatisfiable and S3 answers 416. See `isAtOrPastEnd`.
    if (isAtOrPastEnd(offset, total)) return { content: "", totalBytes: total };
    const start = Math.max(0, Math.min(offset, total));
    const end = Math.max(start, Math.min(start + limitBytes - 1, total - 1));

    const result = await s3.provider.getObject({ objectKey: key, range: { start, end } });
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      result.stream.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      result.stream.on("error", reject);
      result.stream.on("end", () => resolve());
    });
    const content = Buffer.concat(chunks).toString("utf8");
    const nextOffset = end + 1 < total ? end + 1 : undefined;
    return { content, nextOffset, totalBytes: total };
  }

  async function sha256Stream(stream: Readable): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = createHash("sha256");
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  }

  async function write(
    handle: RunLogHandle,
    event: Parameters<RunLogStore["append"]>[1],
    onWritten?: (chunk: string) => void,
  ): Promise<number> {
    if (handle.store !== "local_file") return 0;
    const absPath = resolveWithin(basePath, handle.logRef);
    const { chunk, at, added } =
      event.stream === "stdout" && handle.persisted?.positions.size
        ? dropPersistedLines(handle.persisted, event.chunk)
        : { chunk: event.chunk, at: undefined, added: 0 };
    if (!chunk && event.chunk) return 0;
    const line = JSON.stringify({
      ts: event.ts,
      stream: event.stream,
      chunk,
      // Monotonic per-run sequence so readers can dedupe and order records
      // even when several identical chunks share the same millisecond ts
      // (common for ACP-style token deltas).
      ...(typeof event.seq === "number" && Number.isFinite(event.seq) ? { seq: event.seq } : {}),
      ...(at ? { at } : {}),
    });
    // A new line first after a failed write, so this record does not join what it left behind.
    const record = `${handle.torn ? "\n" : ""}${line}\n`;
    handle.torn = false;
    // Reserved before the write, so a write the queue leaves behind keeps its positions.
    // Given back on failure: a failed write must not shift the positions of later lines.
    if (handle.persisted) handle.persisted.added += added;
    try {
      await fs.appendFile(absPath, record, "utf8");
    } catch (err) {
      handle.torn = true;
      if (handle.persisted) handle.persisted.added -= added;
      throw err;
    }
    onWritten?.(chunk);
    return Buffer.byteLength(record, "utf8");
  }

  return {
    async begin(input) {
      const [companyId, agentId] = safeSegments(input.companyId, input.agentId);
      const runId = safeSegments(input.runId)[0]!;
      const relDir = path.join(companyId, agentId);
      const relPath = path.join(relDir, `${runId}.ndjson`);
      await ensureDir(relDir);
      const absPath = resolveWithin(basePath, relPath);
      let earlier: Pick<RunLogHandle, "persisted" | "lastSeq" | "bytes"> | undefined;
      try {
        await fs.writeFile(absPath, "", { encoding: "utf8", flag: "a" });
        if (input.reattach) earlier = await readPersisted(absPath);
        else if ((await fs.stat(absPath)).size > 0) earlier = await markRestart(absPath);
      } catch (err) {
        // The other half of "open the log": the directory can be present and
        // traversable while the file itself is not creatable.
        throw describeRunLogWriteFailure(err, absPath, basePath, basePathOrigin);
      }
      return { store: "local_file", logRef: relPath, ...earlier };
    },

    append(handle, event, onWritten) {
      // One at a time: `opencode_k8s` does not wait for `onLog`, and a line's position depends on the writes before it.
      const previous = handle.queue ?? Promise.resolve();
      const result = previous.then(() => write(handle, event, onWritten));
      // shortcut: a write stuck past the wait is left behind, so later appends and `finalize` still run.
      // If it never lands, records written meanwhile still count its lines in `at`, so a later
      // reattach can write a stored line again. The same holds if appendFile rejects after the whole
      // line landed (its give-back of `added` then undercounts), and `torn` is only exact for
      // writes that do not outlast the wait: a late failure adds a blank line, which readers skip.
      handle.queue = previous.then(
        () =>
          new Promise<void>((release) => {
            const timer = setTimeout(release, QUEUE_WAIT_MS);
            const done = () => {
              clearTimeout(timer);
              release();
            };
            result.then(done, done);
          }),
      );
      return result;
    },

    async finalize(handle) {
      if (handle.store !== "local_file") return { bytes: 0, compressed: false };
      const absPath = resolveWithin(basePath, handle.logRef);
      // Sized in the append queue, so a later append cannot be half written at that moment.
      const sized = Promise.resolve(handle.queue).then(() => fs.stat(absPath).catch(() => null));
      handle.queue = sized;
      const stat = await sized;
      if (!stat) throw notFound("Run log not found");
      // The file can still grow (a late append, or a write that outlasted the queue wait),
      // so hash and upload only the bytes counted here.
      const snapshot = () =>
        stat.size ? createReadStream(absPath, { end: stat.size - 1 }) : Readable.from([]);
      const hash = await sha256Stream(snapshot());

      // Mirror the completed log to object storage so it survives a pod roll.
      // Best-effort upload failures must NOT fail run finalization (which also
      // records cost/usage); the local copy still serves reads until the pod
      // rolls, and a failed mirror only loses durability for that one run.
      if (s3) {
        try {
          // Stream from disk instead of buffering the whole .ndjson in the
          // heap; long agent sessions can produce large logs.
          await s3.provider.putObject({
            objectKey: s3Key(handle.logRef),
            body: snapshot(),
            contentType: "application/x-ndjson",
            contentLength: stat.size,
          });
        } catch (err) {
          // Best-effort: finalization must not break, but a persistently
          // failing mirror (bad creds/bucket/endpoint) should be visible to
          // operators before a pod roll makes the logs unreadable.
          console.warn(
            `[run-log-store] Failed to mirror run log to object storage (key: ${s3Key(handle.logRef)}):`,
            err,
          );
        }
      }

      return { bytes: stat.size, sha256: hash, compressed: false };
    },

    async read(handle, opts) {
      if (handle.store !== "local_file") throw notFound("Run log not found");
      const absPath = resolveWithin(basePath, handle.logRef);
      const offset = opts?.offset ?? 0;
      const limitBytes = opts?.limitBytes ?? 256_000;
      const local = await readLocalRange(absPath, offset, limitBytes);
      if (local) return local;
      // Local file gone (pod rolled) -> serve from the S3 mirror if configured.
      return readS3Range(handle.logRef, offset, limitBytes);
    },
  };
}

// Build the run-log S3 mirror from dedicated RUN_LOG_S3_* env. Deliberately
// separate from PAPERCLIP_STORAGE_PROVIDER so enabling durable run logs does
// NOT redirect the product's workspace/file storage (smaller blast radius).
// Unset RUN_LOG_S3_BUCKET -> no mirror -> local-only (safe degrade). Creds come
// from the standard AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY chain.
function resolveRunLogS3(): { provider: StorageProvider; keyPrefix?: string } | undefined {
  const bucket = process.env.RUN_LOG_S3_BUCKET?.trim();
  if (!bucket) return undefined;
  const provider = createS3StorageProvider({
    bucket,
    region: process.env.RUN_LOG_S3_REGION?.trim() || "us-east-1",
    endpoint: process.env.RUN_LOG_S3_ENDPOINT?.trim() || undefined,
    prefix: undefined, // prefixing is handled by keyPrefix below (kept off the provider)
    forcePathStyle: process.env.RUN_LOG_S3_FORCE_PATH_STYLE
      ? process.env.RUN_LOG_S3_FORCE_PATH_STYLE === "true"
      : true, // Cubbit (and most S3-compatible endpoints) need path-style
  });
  return { provider, keyPrefix: process.env.RUN_LOG_S3_PREFIX?.trim() || "run-logs" };
}

let cachedStore: RunLogStore | null = null;

export function getRunLogStore() {
  if (cachedStore) return cachedStore;
  const basePath = resolveRunLogBasePath();
  // This is the one caller that KNOWS which branch the path came from, so it is
  // the one that gets to say so.
  //
  // PEN-5466: keyed on the SAME predicate the resolver branches on, never on the
  // raw env value's truthiness. The two disagreed at `RUN_LOG_BASE_PATH=""` —
  // not nullish, so `??` took it and rooted the store at the process cwd; falsy,
  // so the label read "derived from PAPERCLIP_HOME" and named a root that was not
  // in use. The blank value is now absent for both halves, so there is one branch
  // to get wrong instead of two. An unsupported claim is worse than no claim here:
  // this is the sentence a reader trusts when a run-log fault surfaces.
  const basePathOrigin =
    resolveRunLogBasePathOverride() === undefined ? "derived from PAPERCLIP_HOME" : "from RUN_LOG_BASE_PATH";
  cachedStore = createDurableRunLogStore({ basePath, basePathOrigin, s3: resolveRunLogS3() });
  return cachedStore;
}
