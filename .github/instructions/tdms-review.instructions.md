---
applyTo: "src/tdms.ts,src/tdmsWorker.ts,src/captureTdms.ts,src/captureRing.ts,test/capture-tdms.mjs,test/fixtures/tdms/**,docs/requirements/**"
---

# Reviewing capture TDMS (LBA-REQ-110, LBA-REQ-111)

- `svelderrainruiz/wei05` is private: fetching it returns 404 for you. Do not try. What it specifies is
  checkable from here:
  - [`test/fixtures/tdms/wei05-golden`](../../test/fixtures/tdms/wei05-golden/README.md) holds the split and
    `.tdms_index` that wei05 `build` wrote for four synthetic frames, their SHA-256 and the `index.json`
    frame entries.
  - [`test/capture-tdms.mjs`](../../test/capture-tdms.mjs) compares the LBA writer's bytes with them.
- A person reviews capture TDMS in Measurement Data Viewer 0.6.0 (`wovalab.tdms-viewer`). Its source is public:
  `https://gitlab.com/wovalab/open-source/vs-code-extension-for-tdms-file`, tag `v0.6.0`, commit `32b6302c`.
  The release also has public demo `.tdms` files.
- To check a claim, run it. Both suites are host-free and need no LabVIEW, ffmpeg or drive D:.

  ```sh
  npm ci && npm run compile
  node test/capture-tdms.mjs           # writer, journal recovery, worker, sink, ring (about 3 s)
  node test/extension-activation.mjs   # capture commands end to end with a mocked ffmpeg (about 10 s)
  ```

- A capture's run folder holds `tdms/stream-<n>-<W>x<H>/` with:
  - `images-0000N.tdms`, `images-0000N.tdms_index` and `index.json`;
  - `index.journal.jsonl`, only while the stream is written or after its worker died.

  Next to `tdms/` is `tdms.json` (schema `labview-benchmark-actor/capture-tdms@1`). The `captures/` root is
  `labviewBenchmarkActor.captureStorageRoot`, by default the extension's global storage.
- System-level requirements are `LBA-SYS-REQ-*` in `docs/requirements/syrs.md`. Software requirements are
  `LBA-REQ-*` in `docs/requirements/srs.md`, one "shall" per row with contiguous IDs. `rtm.csv` and the test
  plan trace them.
- This repository is public: tests and fixtures use synthetic frames only.
