# BLO-66852 — do not corrupt a multibyte character split between two log reads

Tracking: [BLO-66852](https://paperclip.blockcast.net/BLO/issues/BLO-66852) · follows [#4112](https://github.com/Blockcast/paperclip/pull/4112)

**Files:** `src/server/execute.ts`, `src/server/execute.test.ts`

`tailPodLogFile` decoded each read on its own, so a character split between two reads was stored as U+FFFD in the transcript. It now holds one `StringDecoder` for the whole file.
