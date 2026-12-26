# BLO-66852 — remove the unused file tail, `tailPodLogFile`

Tracking: [BLO-66852](https://paperclip.blockcast.net/BLO/issues/BLO-66852)

**Files:** `src/server/execute.ts`, `src/server/execute.test.ts`, `src/server/job-manifest.ts` (comment only)

`tailPodLogFile` had no production caller: fresh runs and reattaches read the transcript through `tailPodContainerLogs`, whose `setEncoding("utf-8")` already keeps a multibyte character split between two chunks. The reported U+FFFD defect therefore never reached a transcript, so the function is removed rather than fixed. `LOGGINGCHANGE.md` still describes it as the original design.
