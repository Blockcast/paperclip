# BLO-66798 — do not corrupt a multibyte character split between two log reads

Tracking: [BLO-66798](https://paperclip.blockcast.net/BLO/issues/BLO-66798) · follows [#4099](https://github.com/Blockcast/paperclip/pull/4099)

**Files:** `src/server/execute.ts`, `src/server/pod-log-stream.ts`, `src/server/execute.test.ts`, `src/server/pod-log-stream.test.ts`

`tailPodLogFile` (the file tail) and `pumpPodLogRequest` (the container-log stream) decoded each read or chunk on its own, so a character split between two of them was stored as U+FFFD in the transcript. Each now holds one `StringDecoder` for the whole file or response. `tailPodLogFile` is exported for its test.
