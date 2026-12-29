/**
 * Out-of-process regression test for the crash guard's breadcrumb path
 * (BLO-20618, review round 6).
 *
 * The sibling `process-crash-guard.test.ts` drives the guard in-process with a
 * fake `EventEmitter` and a mocked `exit`. That is right for the control flow
 * (re-entrancy, timeout racing, cause chains) but structurally blind to the
 * defect this file exists for: whether the bytes reach the fd *before* the
 * process dies. A mocked `exit` never tears down the event loop, so an
 * asynchronous `process.stderr.write` always appears to succeed.
 *
 * So these tests spawn a real child with real piped stderr — the deployed
 * kubelet shape — let it really crash, and read what actually survived.
 *
 * Falsification: against the pre-fix `shutdown-log.ts` (which used
 * `process.stderr.write`) the padded cases fail, losing the trailing
 * `exiting 1 after uncaughtException` breadcrumb while the first short line
 * still lands. That asymmetry is why the bug survived two review rounds, and
 * it is the specific thing these assertions pin.
 *
 * Run mutations against the whole file, never `-t` filtered: alone, the stalled case
 * pays a cold `tsx` compile and dies at the startup watchdog having never reached
 * backpressure, which looks like a mutation kill and is not one.
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { MAX_WRITE_WAIT_MS } from "../shutdown-log.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "crash-guard-exit-fixture.ts");
const tsx = path.resolve(here, "..", "..", "node_modules", ".bin", "tsx");

/**
 * Padding for the *crash message*, to make the guard's breadcrumb writes large.
 * The three `runFixture` cases that pass it drain stderr, so they assert on content
 * rather than on the channel filling up, and this constant carries no backpressure
 * assumption. It used to be described as overrunning "the 64 KB pipe buffer":
 * `stdio: "pipe"` is really a unix socketpair sized by net.core.wmem_default (212992
 * by default), and betting a constant against that unknown is exactly what made the
 * stalled-stderr case flake (BLO-25854). The stalled case now fills until the stream
 * reports backpressure instead of guessing.
 */
const PIPE_PRESSURE_BYTES = 200_000;
/**
 * How long the parent waits for PREFILL_RUN — the only consumer — to announce stderr
 * backpressure before the startup watchdog SIGKILLs the child.
 *
 * PLUMBING, and that is what makes its size cheap: the watchdog is cleared by the first
 * BACKPRESSURE chunk, so on the passing path this budget never elapses and adds nothing to
 * the shard's wall clock. It is paid only on a run that is already failing. Contrast
 * STALL_DIAGNOSTIC_TIMEOUT_MS below, whose two runs are built never to announce, so its
 * value is spent in full on every green run of this file. The two are in opposite
 * positions and must not be reasoned about together.
 *
 * What it covers is the child reaching backpressure: `node` boot, the tsx load of the
 * fixture's dependency closure, then the fixture filling stderr. The tsx load is WARM in a
 * whole-file run — the `it.each` cases above spawn this same fixture first, so the
 * transform cache is populated before this budget is ever used. Cold tsx is the
 * `-t`-filtered case the file header tells you not to run, and it is NOT what this budget
 * is sized against.
 *
 * Derived from its own measured ceiling rather than left a bare literal. It is deliberately
 * NOT spelled in terms of STALL_DIAGNOSTIC_TIMEOUT_MS even though both cover `node` boot:
 * that constant is declared ~250 lines below this one, so referencing it here is a temporal
 * dead zone error at module evaluation. Measured warm, 4-CPU cgroup, n=6/arm, spawn ->
 * closure loaded (PEN-3381):
 *
 *     spinners   warm start -> closure loaded (min / med / max)
 *            0       311ms /   331ms /   334ms
 *           24      2002ms /  2200ms /  3001ms
 *           48      8520ms / 10889ms / 14817ms   <- over the old 10_000
 *          128     13996ms / 18690ms / 23191ms   <- over it in 6 of 6
 *          384     not completed; calibration is the 128 arm, see below
 *
 * NOT in that table: the fixture's own stderr fill. It is therefore a FLOOR on what this
 * budget must cover, which is why the allowance is generous rather than tight — generosity
 * is free here.
 */
/** Worst warm start measured at the 128-spinner arm above, rounded. */
const FIXTURE_WARM_START_CEILING_MS = 24_000;
/**
 * Multiple of that ceiling a contended runner is allowed. Bounded at the top by vitest's
 * `testTimeout` (60_000): FIXTURE_RUN_WATCHDOG_MS derives from this constant and both are
 * backstops whose entire value is producing an informative error, so if their sum passes
 * that timeout vitest kills the test first and the message never appears. At 1.5x the
 * watchdog lands 1.46x clear of it.
 */
const FIXTURE_STARTUP_HEADROOM = 1.5;
const FIXTURE_STARTUP_TIMEOUT_MS = FIXTURE_WARM_START_CEILING_MS * FIXTURE_STARTUP_HEADROOM;
/**
 * Harness backstop for `runFixture`, never the thing under test: those tests assert
 * exit code and stderr content and never elapsed time, so unlike the stalled-exit
 * watchdog below this one competes with no assertion. It is derived rather than
 * literal because at a bare 5_000 it contradicted the constant directly above — this
 * budget spans spawn through child exit, a superset of the startup that
 * FIXTURE_STARTUP_TIMEOUT_MS above already budgets for on a loaded runner, and it
 * additionally has to cover the crash and draining PIPE_PRESSURE_BYTES through the
 * stderr socket. Deriving it keeps the two watchdogs in this file from disagreeing
 * again about how slow a loaded runner is allowed to be.
 */
const FIXTURE_RUN_WATCHDOG_MS = FIXTURE_STARTUP_TIMEOUT_MS + 5_000;
/**
 * How far the two bounded breadcrumb waits may stretch before the stalled-exit
 * assertion calls it a regression rather than a slow runner.
 *
 * The fatal path performs exactly two sequential waits, each capped at
 * MAX_WRITE_WAIT_MS, so a healthy guard spends 2 budgets; this allowance is the
 * multiple of that a contended runner is permitted. Measured first-party
 * (BLO-55723) against the guard's own crash-to-exit time inside the child, on a
 * 4-CPU cgroup, 20 samples per saturated arm:
 *
 *     spinners   guard crash->exit (med / max)   stretch (max)
 *            0            207ms /  208ms              1.00x
 *           24            224ms /  296ms              1.43x
 *           48            300ms /  499ms              2.41x
 *          128            402ms /  595ms              2.87x
 *          384            490ms /  703ms              3.40x
 *
 * (This table carried a `load` column — idle / ~13 / ~13 / ~12 / ~98 — with no unit and
 * no sampling point, and it did not track the spinner count: equal at 24 and 48, lower
 * at 128 than at 48. Dropped rather than relabelled. Under a CPU-capped cgroup the load
 * average is a nonlinear proxy for the spinner count, because throttled spinners are not
 * runnable — re-measured 2026-11-14, a 24-spinner arm read 8.66-10.55 across one arm's
 * own samples. The spinner count is the controlled variable; read that.)
 *
 * 6x clears the worst of those by 1.71x, at a contention level well past the one
 * that produced the 2206ms report this bound was re-derived for (PEN-3381). It is
 * also still under the 10x a budget regression produces, so this assertion keeps
 * the backstop role the pin below is primary for.
 */
const STALLED_EXIT_STRETCH_ALLOWANCE = 6;
/**
 * The behaviour under test: with stderr stalled, the guard must still exit this fast.
 *
 * Derived, not literal, and derived from `MAX_WRITE_WAIT_MS` rather than from the
 * guard's `DEFAULT_CRASH_GUARD_TIMEOUT_MS` — that one budgets `onCrash` bookkeeping,
 * and this fixture installs the guard with no `onCrash` at all, so the 5_000ms timeout
 * is never armed here. Describing this bound as "30% of DEFAULT_CRASH_GUARD_TIMEOUT_MS"
 * (as it was until BLO-37311) measured it against a constant that does not govern it.
 *
 * What does govern it: the fatal path awaits two sequential bounded breadcrumb writes,
 * each capped at MAX_WRITE_WAIT_MS, then exits. Measured on a warm runner, clean tree:
 * 207ms of guard time, i.e. the 200ms budget plus ~5ms.
 *
 * WHAT IT IS ASSERTED AGAINST CHANGED IN BLO-55723, AND THAT IS THE POINT OF THIS
 * BLOCK. It used to bound the PARENT's spawn-to-exit wall clock, which spans three
 * terms: the stdin ack's trip down the pipe, the two bounded waits, and the kernel's
 * teardown of the child plus the parent's observation of `exit`. Only the middle term
 * is the guard. The other two are scheduler-bound, and measured on a 4-CPU cgroup they
 * carry 80-86% of everything contention adds:
 *
 *     arm         parent spawn->exit (med / max)   of which teardown+transit (med)
 *     idle                 234ms /  238ms                       27ms
 *     24 spinners          441ms /  532ms                      206ms
 *     48 spinners          796ms / 1000ms                      495ms
 *     128 spinners        1196ms / 1401ms                      793ms
 *     384 spinners        1897ms / 3600ms                     1496ms
 *
 * At the bottom arm the parent-observed number breached the old 1_800ms bound in 10 of
 * 20 samples — a false red on a guard that was working perfectly, which is the whole of
 * PEN-3381 — while the guard's own time never passed 703ms. So the fixture now reports
 * its own crash-to-exit elapsed through a regular file and this deadline asserts on
 * that. The parent's number is kept, and printed on failure, as the diagnostic that
 * separates "this runner is slow" from "the guard grew a third wait".
 *
 * Do not re-point this at the parent's elapsed to "measure the whole exit". Teardown
 * after `process.exit` is the kernel's, not this repo's; bounding it is what could not
 * be done on a shared pool, and giving it enough headroom to be quiet is what left no
 * headroom for the regression.
 *
 * The derivation documents where the number comes from; it is deliberately not what
 * catches a change to that budget, and the difference is the point of this block.
 * Because this bound and STALLED_EXIT_WATCHDOG_MS both scale with MAX_WRITE_WAIT_MS,
 * raising that constant moves the bound clear of the very regression it exists to
 * catch: measured at a 10x budget the guard takes 2006ms while this bound becomes
 * 12_000ms, so without the pin below that edit leaves every test in this file green.
 * The pin asserted in "the stalled-exit deadline is calibrated for the current write
 * budget" below is what restores it, so the two assertions divide the work:
 *   - the pin catches any change to the write budget, whatever its size, and fails by
 *     naming the constant that moved;
 *   - this deadline catches what the pin cannot see — exit-path slowdowns at an
 *     unchanged budget — once the two bounded waits take more than
 *     STALLED_EXIT_STRETCH_ALLOWANCE times their budget.
 *
 * Both ends are now measured rather than asserted, so do not widen this without
 * re-running both:
 *   - floor — 703ms, the worst of 20 samples at 384 spinners on 4 CPUs, i.e. past the
 *     contention that produced the PEN-3381 report. 1_200 clears it by 1.71x. The old
 *     1_800 against the parent's clock did not clear its own floor at all.
 *   - ceiling — 1_200 is 40% under the 2_006ms a 10x budget regression produces on
 *     this same measurement (measured, not projected), so the backstop survives the
 *     move: at an unchanged budget this deadline still fires on a 10x path regression.
 *
 * It is not the watchdog: STALLED_EXIT_WATCHDOG_MS bounds the parent's clock and is
 * sized separately, so a slow-but-working exit always fails this assertion with a
 * measured elapsed rather than degrading into a SIGKILL.
 *
 * Mutation-tested for independent value (BLO-37311), because the previous comment
 * claimed this assertion protects the `timer.unref()` early exit in the guard and that
 * is false: deleting `timer.unref?.()` leaves every test in this file green, since the
 * `if (!onCrash) { finish(); return; }` branch returns before that timer is ever created.
 */
const STALLED_EXIT_DEADLINE_MS = MAX_WRITE_WAIT_MS * 2 * STALLED_EXIT_STRETCH_ALLOWANCE;
/**
 * Harness backstop, never the thing under test, and the one bound here that is still
 * on the PARENT's spawn-to-exit clock — so it is deliberately NOT a multiple of
 * STALLED_EXIT_DEADLINE_MS any more. It has to clear the teardown term that deadline
 * now excludes: measured at 3_600ms on a 4-CPU cgroup at 384 spinners (BLO-55723),
 * which 9_000 clears by 2.5x. Tying it to the deadline would have shrunk it to 6_000
 * as a side effect of narrowing a bound on a different quantity.
 *
 * It is a LITERAL for the same reason. The argument above is an absolute one about a
 * kernel teardown, which has nothing to do with the write budget, yet this was spelled
 * `MAX_WRITE_WAIT_MS * 2 * 45` and so silently rescaled with it: at a 10x write budget
 * it became 90_000 while the teardown it must clear had not moved. The pin below names
 * only STALLED_EXIT_DEADLINE_MS and STALLED_EXIT_STRETCH_ALLOWANCE as the pair to move
 * together, so an editor following its remedy would have left this one rescaled and
 * unexamined. 9_000 === MAX_WRITE_WAIT_MS * 2 * 45 at today's budget, so this is a
 * no-op now and a divergence the moment that budget changes, which is the point.
 *
 * It must stay well clear of the deadline in the other direction too: a
 * slow-but-working exit has to fail the assertion with a measured elapsed time, not get
 * SIGKILLed into "did not exit" — a claim this harness cannot support, because it
 * killed the child rather than watching it fail to die. The startup watchdog next door
 * carries its headroom as a named multiple for the same reason; at 2s this one had 500ms.
 */
const STALLED_EXIT_WATCHDOG_MS = 9_000;
interface CrashResult {
  code: number | null;
  stderr: string;
}

interface StalledCrashResult {
  code: number | null;
  /** The PARENT's spawn-to-exit clock. Diagnostic only — see STALLED_EXIT_DEADLINE_MS. */
  elapsedMs: number;
  /** The guard's own crash-to-`exit` elapsed, reported by the fixture. The asserted one. */
  guardElapsedMs: number;
}

function runFixture(kind: "throw" | "reject", padBytes: number, strictRejections = false): Promise<CrashResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(tsx, [fixture, kind, String(padBytes)], {
      env: strictRejections
        ? {
            ...process.env,
            NODE_OPTIONS: [process.env.NODE_OPTIONS, "--unhandled-rejections=strict"].filter(Boolean).join(" "),
          }
        : process.env,
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderr = "";
    const watchdog = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `crash fixture (${kind}) had not exited ${FIXTURE_RUN_WATCHDOG_MS}ms after spawn ` +
            `(harness backstop; these tests assert output rather than timing, so the child was ` +
            `SIGKILLed here, not observed failing)`,
        ),
      );
    }, FIXTURE_RUN_WATCHDOG_MS);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      clearTimeout(watchdog);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(watchdog);
      resolve({ code, stderr });
    });
  });
}

/**
 * Whatever the deliberately-undrained stderr FIFO still holds now the child is gone.
 * Reading it earlier would drain the stall this test exists to create; discarding it
 * (what `child.stderr.destroy()` used to do on this path) is why five occurrences of
 * `fixture exited before reporting stderr backpressure` were unattributable.
 *
 * Stderr here is a FIFO, not a socket (BLO-68655): a pipe's capacity is bounded by the
 * kernel (64 KiB by default, never more than `pipe-max-size`), whereas a socketpair's is
 * whatever the runner's kernel autotunes it to — a CI runner accepted 8 MB of writes
 * without ever reporting backpressure. Either way `writeShutdownBreadcrumb` and
 * `writeShutdownBreadcrumbsBounded` fall through their `isRegularFile` guard to
 * `process.stderr.write`, so padding and breadcrumbs share one stream and are strictly
 * FIFO behind it; they do not interleave.
 *
 * Keep both ends, not one: head and tail are both cheap context. Truncating to either
 * end alone was observed burying the one line that names the cause under the padding.
 */
function readRemainingStderr(fd: number): string {
  let out = "";
  const buf = Buffer.alloc(65_536);
  for (;;) {
    let n: number;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, null);
    } catch {
      break; // EAGAIN on the non-blocking read end: the FIFO holds nothing more.
    }
    if (n === 0) break;
    out += buf.toString("utf8", 0, n);
  }
  return out.length > 2_000
    ? `${out.slice(0, 1_000)} \u2026(${out.length} bytes, middle elided)\u2026 ${out.slice(-1_000)}`
    : out;
}

/**
 * What to spawn for a stalled-stderr run. Parameterised only so the diagnostic test
 * below can drive the startup-watchdog branch with a program that never reports
 * backpressure; the crash test uses PREFILL_RUN and is unaffected.
 */
interface StalledRun {
  command: string;
  args: string[];
  startupTimeoutMs: number;
}

/** The real crash fixture: fills stderr, announces BACKPRESSURE, then crashes on ack. */
const PREFILL_RUN: StalledRun = {
  command: tsx,
  args: [fixture, "throw", "0", "prefill-stderr"],
  startupTimeoutMs: FIXTURE_STARTUP_TIMEOUT_MS,
};

const STARTUP_STALL_SENTINEL = "STARTUP_STALL_SENTINEL";
/**
 * Startup budget for the two diagnostic runs below. Both spawn plain `node` rather than
 * the fixture under `tsx`, because this budget has to clear process startup and `node`
 * boots in tens of milliseconds where a cold `tsx` compile is measured in seconds.
 *
 * THE ONE BUDGET IN THIS FILE WHOSE VALUE IS SPENT IN FULL ON THE PASSING PATH, and it is
 * spent twice. Both runs below are built never to announce BACKPRESSURE, so the watchdog
 * firing IS the behaviour under test: "carries the captured stdout into the
 * startup-watchdog failure" waits one budget for it, and "ignores backpressure that
 * arrives after the startup watchdog fired" blocks the event loop for this budget + 200ms.
 * The green-path cost of this file is therefore `2 x this constant + 200ms`. Every other
 * budget here is cleared when the child reports in, so widening those is free; widening
 * this one is not, and that asymmetry is why it is calibrated the way it is below.
 *
 * It also must not be too SMALL, which is what it was. Past the budget the child is
 * SIGKILLed before it runs its first statement, so the sentinel is never written, the
 * failure reads `its stdout said: <nothing>`, and BOTH assertions below fail on a runner
 * that is merely slow — the PEN-3381 defect class, inside the file that owns it. The
 * previous value of 2_000 came with the claim "~50x the time the sentinel needs to reach
 * us", which is a ratio against an IDLE boot. Measured, 4-CPU cgroup, n=6/arm, spawn ->
 * first byte of the sentinel at the parent, which is exactly what the watchdog races:
 *
 *     spinners   node boot -> sentinel (min / med / max)
 *            0        60ms /    75ms /    84ms
 *           24       311ms /   480ms /   500ms
 *           48      1006ms /  1604ms /  2089ms   <- over the old 2_000 in 1 of 6
 *          128      2814ms /  4090ms /  6015ms   <- over it in 6 of 6
 *          384      8096ms / 10205ms / 11295ms
 *
 * Calibrated to the 128 arm, not 384, and the residual is named rather than hidden. The
 * cost is measured, not estimated: this file runs in 9.5s at the old 2_000 and 23.3s at
 * this value (9 tests, same machine), i.e. the +14s the arithmetic above predicts.
 * Calibrating to the 384 arm instead would make it ~34s.
 * The structural fix — arming the startup watchdog on the child's first sign of life, so
 * neither budget has to cover process boot at all — is the right answer to that and is
 * deliberately not in this change.
 *
 * Honest bound on the numbers above: those are STRESS arms. The real-CI contention
 * multipliers measured for this file are 6.6x-9.4x, around the 24-spinner arm, where even
 * 2_000 held 4x margin. No CI failure has been attributed to these two tests; this is
 * preventive, and it removes a headroom claim that was false.
 *
 * Do not shrink it back toward the idle number to reclaim the tax without re-measuring
 * this table, and move the two tests' cost deliberately when you do.
 */
/** Worst `node` boot -> sentinel measured at the 128-spinner arm above, rounded. */
const DIAGNOSTIC_BOOT_CEILING_MS = 6_000;
/** Multiple of that ceiling a contended runner is allowed. */
const DIAGNOSTIC_BOOT_HEADROOM = 1.5;
const STALL_DIAGNOSTIC_TIMEOUT_MS = DIAGNOSTIC_BOOT_CEILING_MS * DIAGNOSTIC_BOOT_HEADROOM;
/**
 * Drives the startup-watchdog branch: announces itself on stdout, then stays alive
 * without ever writing BACKPRESSURE, so the watchdog is the only thing that can end
 * the run.
 */
const STARTUP_STALL_RUN: StalledRun = {
  command: process.execPath,
  args: ["-e", `process.stdout.write("${STARTUP_STALL_SENTINEL}\\n"); setInterval(() => {}, 1_000);`],
  startupTimeoutMs: STALL_DIAGNOSTIC_TIMEOUT_MS,
};

/**
 * Same, except it *does* write BACKPRESSURE — immediately, so the bytes sit unread in the
 * stdout pipe while the test below holds the event loop past the startup deadline. That
 * is the one input that reaches the `startupTimedOut` guard in the stdout handler;
 * STARTUP_STALL_RUN never writes the token at all, which is why that guard shipped with
 * no failing mutation (BLO-38558).
 */
const LATE_BACKPRESSURE_RUN: StalledRun = {
  command: process.execPath,
  args: ["-e", `process.stdout.write("${STARTUP_STALL_SENTINEL}\\nBACKPRESSURE\\n"); setInterval(() => {}, 1_000);`],
  startupTimeoutMs: STALL_DIAGNOSTIC_TIMEOUT_MS,
};

/**
 * Hold the event loop — not sleep on it — for `ms`, from its check phase, so that a
 * timer already past due and an fd already readable both come due with nothing
 * servicing either. `Atomics.wait` on a never-notified SharedArrayBuffer is the stdlib
 * way to block without burning a core.
 *
 * Both halves are load-bearing, and `setImmediate` specifically. Blocking leaves the
 * child's stdout unread in the pipe. Which phase you block in then decides the release
 * order, because timers *run* at exactly one point per loop iteration — `uv__run_timers`,
 * ahead of the poll. (Note the weaker-looking claim that libuv samples `loop->time` once
 * per iteration is not the invariant and is falsifiable: `uv__io_poll` does re-call
 * `uv__update_time` while recomputing its timeout across partial waits. The run-point
 * invariant is the one this depends on, and it is stronger.) Block inside a timers- or
 * poll-phase callback and the rest of that same iteration — including its poll — runs
 * first, delivering the buffered read before the overdue timer. From the check phase the
 * block ends the iteration, so the next one runs timers before polling. Measured on
 * Node 24, 5/5 runs each way; it is also why a plain `await` here passed in isolation
 * and failed in a full file run.
 */
async function holdEventLoopAfterPoll(ms: number): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function runFixtureWithStalledStderr(run: StalledRun = PREFILL_RUN): Promise<StalledCrashResult> {
  return new Promise((resolve, reject) => {
    /**
     * Where the fixture reports its own crash-to-`exit` elapsed. Per-run and in a
     * fresh directory so concurrent vitest workers cannot read each other's file;
     * the two diagnostic runs below spawn plain `node`, never write it, and always
     * take the reject path, so its absence there is expected rather than a failure.
     */
    const timingDir = fs.mkdtempSync(path.join(os.tmpdir(), "crash-guard-exit-"));
    const timingPath = path.join(timingDir, "guard-timing.json");
    const dropTimingDir = (): void => {
      try {
        fs.closeSync(stderrReadFd);
      } catch {
        /* already closed by an earlier settle path */
      }
      try {
        fs.rmSync(timingDir, { recursive: true, force: true });
      } catch {
        /* a leaked temp dir must not mask the verdict */
      }
    };

    // The undrained stderr is a FIFO we hold the read end of and never read, so the
    // backpressure the fixture fills toward is the kernel's bounded pipe capacity rather
    // than a socket buffer that varies by runner (BLO-68655). Read end opens first: a
    // non-blocking write open of a FIFO with no reader fails with ENXIO.
    const fifoPath = path.join(timingDir, "stderr.fifo");
    execFileSync("mkfifo", [fifoPath]);
    const stderrReadFd = fs.openSync(fifoPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stderrWriteFd = fs.openSync(fifoPath, fs.constants.O_WRONLY);
    const child = spawn(run.command, run.args, {
      stdio: ["pipe", "pipe", stderrWriteFd],
      env: { ...process.env, CRASH_GUARD_EXIT_TIMING_PATH: timingPath },
    });
    fs.closeSync(stderrWriteFd);

    let startedAt: number | undefined;
    let watchdog: NodeJS.Timeout | undefined;
    /**
     * Set by the startup watchdog so the `exit` handler can name which way this run
     * failed. The watchdog deliberately does not reject: it only SIGKILLs, and the
     * kill raises `exit`, whose handler is the single place a never-reached-
     * backpressure failure is formatted.
     *
     * It used to reject here with a bare string, and because first-settle-wins that
     * bare string beat the rich message the `exit` handler was already building —
     * so the branch most likely to fail was the one branch with no context
     * (BLO-36057). Recording the reason rather than reporting it is what makes the
     * two entry points unable to drift apart again: there is only one formatter.
     */
    let startupTimedOut = false;
    /**
     * Set when a BACKPRESSURE chunk arrives *after* the startup watchdog already
     * SIGKILLed the child — i.e. when the guard below is entered rather than merely
     * present. Reported in the `exit` message so a test can assert the branch was
     * taken instead of inferring it from timing: the two runs differ only in whether
     * the fixture writes the token, and both otherwise fail with the same text.
     */
    let lateBackpressureIgnored = false;
    const startupWatchdog = setTimeout(() => {
      startupTimedOut = true;
      child.kill("SIGKILL");
    }, run.startupTimeoutMs);

    child.stdout!.setEncoding("utf8");
    // Captured for the failure path below. Once the fixture has deliberately filled
    // stderr, stdout is the only channel it can still be heard on — see the ceiling
    // branch in the fixture.
    let stdout = "";
    child.stdout!.on("data", (chunk: string) => {
      stdout += chunk;
      // Keep accumulating after a SIGKILL — late bytes are context for the message
      // below — but do not start the deadline off them: the child is already dead,
      // so `stdin.end` would write to a closed pipe and the elapsed time would be
      // measured against a corpse.
      if (startedAt !== undefined || !chunk.includes("BACKPRESSURE")) return;
      if (startupTimedOut) {
        lateBackpressureIgnored = true;
        return;
      }
      clearTimeout(startupWatchdog);
      startedAt = Date.now();
      watchdog = setTimeout(() => {
        child.kill("SIGKILL");
        reject(
          new Error(
            `crash guard had not exited ${STALLED_EXIT_WATCHDOG_MS}ms after the stall ` +
              `(harness backstop on the parent's clock; the asserted deadline is ` +
              `${STALLED_EXIT_DEADLINE_MS}ms of GUARD time, which is a different quantity)`,
          ),
        );
      }, STALLED_EXIT_WATCHDOG_MS);
      child.stdin!.end("CRASH\n");
    });

    child.on("error", (error) => {
      clearTimeout(startupWatchdog);
      dropTimingDir();
      reject(error);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(startupWatchdog);
      if (watchdog) clearTimeout(watchdog);
      if (startedAt === undefined) {
        // Snapshot before the await: `readRemainingStderr` yields, and a BACKPRESSURE
        // chunk delivered in that window would set the flag after `exit` had already
        // branched. The guard does run in that shape — but it is also the shape where
        // the mutation survives (see the test below), so crediting it would have this
        // test report a kill it no longer makes.
        const lateAtExit = lateBackpressureIgnored;
        void Promise.resolve(readRemainingStderr(stderrReadFd))
          .then((stderr) => {
            dropTimingDir();
            reject(
              new Error(
                `${
                  startupTimedOut
                    ? `fixture did not report stderr backpressure within ${run.startupTimeoutMs}ms ` +
                      `(SIGKILLed by the startup watchdog)`
                    : "fixture exited before reporting stderr backpressure"
                } ` +
                  `(code=${code}, signal=${signal}); its stdout said: ${stdout.trim() || "<nothing>"}; ` +
                  `its stderr said: ${stderr.trim() || "<nothing>"}; ` +
                  `late backpressure after timeout: ${lateAtExit}`,
              ),
            );
          })
          .catch((error) => {
            dropTimingDir();
            reject(error);
          });
        return;
      }
      const elapsedMs = Date.now() - startedAt;
      /**
       * A PRESENT, finite number is the only reading that passes. A missing or
       * unparseable file means the child never reached its `exit` handler — which is
       * exactly the failure this suite exists to catch — so it must not default to
       * anything the deadline below can clear.
       */
      let reported: unknown;
      try {
        reported = (JSON.parse(fs.readFileSync(timingPath, "utf8")) as { guardElapsedMs?: unknown }).guardElapsedMs;
      } catch (error) {
        dropTimingDir();
        reject(
          new Error(
            `crash guard exited (code=${code}, signal=${signal}) without reporting its own elapsed time: ` +
              `${error instanceof Error ? error.message : String(error)} ` +
              `(parent-observed spawn-to-exit was ${elapsedMs}ms)`,
          ),
        );
        return;
      }
      dropTimingDir();
      if (typeof reported !== "number" || !Number.isFinite(reported)) {
        reject(
          new Error(
            `crash guard reported a non-numeric elapsed time (${JSON.stringify(reported)}); ` +
              `parent-observed spawn-to-exit was ${elapsedMs}ms`,
          ),
        );
        return;
      }
      resolve({ code, elapsedMs, guardElapsedMs: reported });
    });
  });
}

describe("process crash guard — real process exit", () => {
  it.each([
    ["uncaughtException", "throw"],
    ["unhandledRejection", "reject"],
  ] as const)("writes the breadcrumb, stack and exit line for %s", async (label, kind) => {
    const { code, stderr } = await runFixture(kind, 0);

    expect(code).toBe(1);
    expect(stderr).toContain(`[shutdown] ${label}: Error: BOOM_SENTINEL`);
    // The stack breadcrumb — the guard writes `causeChain[0].stack` separately.
    expect(stderr).toContain("crash-guard-exit-fixture.ts");
    expect(stderr).toContain(`[shutdown] exiting 1 after ${label}`);
  });

  it.each([
    ["uncaughtException", "throw"],
    ["unhandledRejection", "reject"],
  ] as const)(
    "does not drop the trailing breadcrumb for %s when the stack overruns the pipe buffer",
    async (label, kind) => {
      const { code, stderr } = await runFixture(kind, PIPE_PRESSURE_BYTES);

      expect(code).toBe(1);
      // Pre-fix this line landed (uv_try_write on an empty pipe) …
      expect(stderr).toContain(`[shutdown] ${label}: Error: BOOM_SENTINEL`);
      // … the padding filled the buffer …
      expect(stderr.length).toBeGreaterThan(PIPE_PRESSURE_BYTES);
      // … and this one was discarded by `process.exit`. It must survive now.
      expect(stderr).toContain(`[shutdown] exiting 1 after ${label}`);
    },
  );

  /**
   * Pins the input STALLED_EXIT_DEADLINE_MS is calibrated against, not the guard.
   *
   * That deadline is a multiple of MAX_WRITE_WAIT_MS, so without this assertion a change
   * to the write budget widens it and the slowdown it causes goes unnoticed —
   * measured at 1_000 the guard takes
   * 2006ms against a deadline that has itself become 12_000ms, so every other test in
   * the file still passes. Failing here instead names the constant that moved; the
   * assertion message carries the remedy.
   */
  it("the stalled-exit deadline is calibrated for the current write budget", () => {
    expect(
      MAX_WRITE_WAIT_MS,
      "write budget changed: re-measure the stalled exit, then move this pin and STALLED_EXIT_STRETCH_ALLOWANCE together",
    ).toBe(100);
  });

  it("still exits when stderr is not drained", async () => {
    const { code, elapsedMs, guardElapsedMs } = await runFixtureWithStalledStderr();

    expect(code).toBe(1);
    expect(
      guardElapsedMs,
      `the guard took ${guardElapsedMs}ms from crash to exit; the parent saw ${elapsedMs}ms spawn-to-exit, of ` +
        `which ${elapsedMs - guardElapsedMs}ms is stdin transit plus kernel teardown — the terms this bound ` +
        `deliberately excludes. A guard figure near ${MAX_WRITE_WAIT_MS * 2}ms beside a large parent figure is a ` +
        `contended runner and not a finding; a large GUARD figure is the regression.`,
    ).toBeLessThan(STALLED_EXIT_DEADLINE_MS);
  });

  /**
   * Pins the diagnostic, not the guard: this is the branch BLO-36057 exists for.
   * Before that fix the startup watchdog rejected with a bare
   * `fixture did not observe stderr backpressure`, which beat the rich message the
   * `exit` handler was concurrently building — the same unattributable-string defect
   * that cost BLO-25854 five occurrences and ~51 minutes of CI per occurrence.
   *
   * Reverting the watchdog to a bare reject must fail this test; asserting on the
   * passing path would not, which is why the assertion is on the failure text.
   */
  it("carries the captured stdout into the startup-watchdog failure", async () => {
    await expect(runFixtureWithStalledStderr(STARTUP_STALL_RUN)).rejects.toThrow(
      new RegExp(
        `did not report stderr backpressure within ${STARTUP_STALL_RUN.startupTimeoutMs}ms` +
          `[\\s\\S]*its stdout said: ${STARTUP_STALL_SENTINEL}`,
      ),
    );
  });

  /**
   * Pins the `startupTimedOut` guard in the stdout handler, which the test above cannot:
   * its program never writes BACKPRESSURE, so deleting that clause left the whole suite
   * green (BLO-38558).
   *
   * Without the guard, a chunk delivered after the watchdog fired starts the crash
   * deadline against a child the watchdog has already SIGKILLed — writing `CRASH\n` into
   * a pipe with no reader — and the `exit` handler then takes the success branch and
   * resolves `{ code: null }`, reporting a startup timeout as a crash-guard failure.
   * That is the unattributable-signature class BLO-25854 and BLO-36057 both paid for.
   *
   * The late chunk has to be *buffered* rather than written late. A fixture that waits
   * for the kill and only then writes delivers it after `exit`, where Node has already
   * destroyed `child.stdin` and the exit handler has already branched — measured, the
   * mutation survives that shape entirely. Holding the loop leaves the bytes readable
   * from the start, so the watchdog fires first and the chunk lands before `exit`.
   *
   * `late backpressure after timeout: true` is the half of this assertion that is not
   * shared with the neighbour above. Without it the two tests reject with byte-identical
   * text, so if the ordering ever drifted into the post-`exit` shape this one would keep
   * passing while silently stopping to kill the mutation — a test whose presence hides
   * the gap it was added to close.
   */
  it("ignores backpressure that arrives after the startup watchdog fired", async () => {
    const run = runFixtureWithStalledStderr(LATE_BACKPRESSURE_RUN);
    await holdEventLoopAfterPoll(LATE_BACKPRESSURE_RUN.startupTimeoutMs + 200);

    await expect(run).rejects.toThrow(
      new RegExp(
        `did not report stderr backpressure within ${LATE_BACKPRESSURE_RUN.startupTimeoutMs}ms` +
          `[\\s\\S]*its stdout said: ${STARTUP_STALL_SENTINEL}` +
          `[\\s\\S]*late backpressure after timeout: true`,
      ),
    );
  });

  it("flushes one complete crash record for a strict unhandled rejection", async () => {
    const { code, stderr } = await runFixture("reject", PIPE_PRESSURE_BYTES, true);

    expect(code).toBe(1);
    expect(stderr).toContain("[shutdown] unhandledRejection: Error: BOOM_SENTINEL");
    expect(stderr).toContain("[shutdown] exiting 1 after unhandledRejection");
    expect(stderr).not.toContain("crash-guard re-entered");
  });
});
