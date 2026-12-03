# wei05 golden TDMS (vendored)

LBA-REQ-110 and LBA-SYS-REQ-008 say that the capture TDMS image segments are byte for byte what wei05 `build` writes.
wei05 (`svelderrainruiz/wei05`) is a private repository, so a reviewer of this public repository cannot open its
layout specification or run `build`. This folder holds what `build` wrote for four synthetic frames, so the claim can
be checked from here. Everything in it is synthetic: 5x3 pixels made by a formula, at times in November 2023.

| File | What it is |
|---|---|
| `input/frame-0000N.png` | The run folder's frames: 5x3 RGBA, pixels from `goldenRgba(N)` in [capture-tdms.mjs](../../../capture-tdms.mjs). `build` takes each frame's capture time from its last-write time; `golden.json` keeps those times as `captureMs`, because Git does not keep them. |
| `wei05-series/images-00001.tdms` | The split `build` wrote: 690 bytes, three image segments. |
| `wei05-series/images-00001.tdms_index` | Its index companion: 510 bytes. |
| `golden.json` | The producer (wei05 commit `8ed336f0`), each file's size and SHA-256, and the `Frames` entries of the `index.json` that `build` wrote, without `SplitPath` (a local path). |

## What the files show

- **One frame per second.** Frame 2 (`…000517` ms) is in the same second as frame 1 (`…000017` ms), so `build`
  left it out (`"selected": false`). The split holds frames 1, 3 and 4.
- **One segment per frame**, 230 bytes for a 5x3 frame with a 13-digit capture time:
  - a 28-byte lead-in: `TDSm`, ToC `0x0E` (metadata, raw data, new object list), version 4712, then the offset of
    the next segment (202) and of the raw data (142), each a little-endian u64;
  - 142 bytes of metadata: the objects `/`, `/'Images'` and `/'Images'/'Frame_<captureMs>'`, the channel being
    tdsTypeU32 (`0x07`), dimension 1, 15 values, with one property `NI_ChannelName` = `Frame_<captureMs>`;
  - 60 bytes of raw data: one little-endian `0x00RRGGBB` word per pixel, row by row (`[B, G, R, 0]` on disk; alpha
    is dropped).
- **The `.tdms_index`** repeats each segment's lead-in, tagged `TDSh`, and its metadata, without the raw data.
- **LBA-REQ-111.** LBA writes a metadata-only stream header segment (204 bytes for 8-bit RGBA) before these
  segments. After the header, an LBA split and its `.tdms_index` are equal to these files.

## How the test uses them

`node test/capture-tdms.mjs` (after `npm run compile`):

- checks every file here against the SHA-256 pinned in the test and in `golden.json`;
- checks that each input PNG decodes to its `goldenRgba` pixels;
- writes the selected input PNGs with the LBA writer, with and without a stream header, and compares the bytes
  with these files. On a mismatch it names the first byte that differs.

## Check them yourself

- npTDMS 1.14.0:

  ```sh
  python -c "from nptdms import TdmsFile; f = TdmsFile.read('test/fixtures/tdms/wei05-golden/wei05-series/images-00001.tdms'); print([c.name for c in f['Images'].channels()])"
  ```

  It prints `['Frame_1700000000017', 'Frame_1700000001017', 'Frame_1700000002999']`, and each channel has 15 values.
  The first value of the first channel is `0x259a1a`.
- Measurement Data Viewer 0.6.0 (`wovalab.tdms-viewer`), the viewer a person uses to review capture TDMS, opens the
  `.tdms` file and lists the same three channels under group `Images`.

## Regenerating

Only someone with access to wei05 can regenerate these files:

1. Write the four frames with `goldenRgba`.
2. Set their last-write times to `captureMs`.
3. Add a `capture-meta.json` and a `resources.jsonl` (they feed only the north star, which is not kept here).
4. Run `build` on the folder.
5. Copy the split and its `.tdms_index` here.
6. Update `golden.json` and the pins in `test/capture-tdms.mjs` in the same commit.
