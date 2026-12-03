# Capture frame-rate fixture (LBA-REQ-112)

`sandbox-fps-probe.json` is a real measurement of ffmpeg `gdigrab`, piped as PNG the way Capture LabVIEW Launch
pipes it (`-f image2pipe -c:v png`). It was taken in Windows Sandbox, whose desktop holds no customer data, on
2026-12-02. The host had 16 CPUs, a 2033x1112 desktop and ffmpeg 8.1.2. Each case ran for 10 seconds.

Each case records:

- `case`: the requested maximum frame rate and the output mode.
- `captured`: frames the grabber delivered.
- `written`: frames ffmpeg wrote.
- `dup`: copies ffmpeg added.
- `achievedFps`: (frames − 1) / elapsed seconds, from `arrivalsS`.
- `args`: the extra output arguments.
- `arrivalsS`: the `showinfo` `pts_time` of every grabbed frame, in seconds.

What it shows:

| Maximum | Output mode | Grabbed | Written | Copies | Achieved fps |
|---|---|---|---|---|---|
| 1.3 | default (CFR) or `-fps_mode passthrough` | 14 | 13 | 0 | 1.30 |
| 12.5 | default, `-fps_mode` or `-vsync passthrough` | 126 | 125 | 0 | 12.50 |
| 30 | default (CFR) | 147 | 300 | 155 | 14.52 |
| 30 | `-fps_mode passthrough` | 160 | 159 | 0 | 15.85 |

- A fractional maximum such as 12.5 or 1.3 is honoured.
- When the host takes in fewer frames than the maximum, the default constant-rate output pads to the maximum with
  copies: 300 written from 147 grabbed.
- Passthrough writes only the frames the grabber delivered. That is why the extension adds `-fps_mode passthrough`
  (ffmpeg 5.1 or later) or `-vsync passthrough` (older ffmpeg) to every piped capture.

`test/capture-platform.mjs` checks that `achievedFramesPerSecond` reproduces each case's `achievedFps` from its
arrivals.

## GNOME Wayland: one frame per slot, no copy (`wayland-probe.json`)

`wayland-probe.json` comes from `wayland-probe.mjs`. That script ran the extension's exact GNOME-recording
extraction arguments (`waylandFrameExtractionArgs`) through a real ffmpeg 9.1 (the gyan.dev essentials build,
so `-fps_mode passthrough`) in Windows Sandbox on 2026-12-03. The inputs are 4-second synthetic recordings
(`testsrc2`, no desktop) shaped like GNOME's: a steady 30 fps, 30 fps with no frame between 1 and 2 s, and 12
and 13 fps with timestamps jittered by up to 6 ms. The recordings are encoded with `-enc_time_base 1:90000`.
With the encoder's default time base of 1/rate, the jitter is rounded back onto the regular grid and the
jittered recordings test nothing, so the script fails unless ffprobe finds each jittered recording more than
1 ms off its regular grid and each steady one within 0.02 ms. Run it again with
`npm run compile && node test/fixtures/capture-fps/wayland-probe.mjs`. Set `FFMPEG_BIN` to use another ffmpeg.

Each entry of `report` records:

- `source` and `maxFps`: the recording and the requested maximum.
- `sourceFrames`: frames in the recording, read with ffprobe.
- `sourceJitterMs`: how far ffprobe finds the recording's frames from its regular 1/rate grid, in ms.
- `kept`: PNGs ffmpeg wrote.
- `timed`: times ffmpeg listed in `wayland-frame-times.txt`.
- `uniqueImages`: distinct PNGs by SHA-256, so a copy would show as `uniqueImages` < `kept`.
- `expected`: frames the centred slot rule keeps, computed from ffprobe's frame times.
- `floorRuleKept`: frames that slots starting at multiples of 1/maximum (`floor(t*<maximum>)`) would keep,
  computed the same way from ffprobe's times, for comparison.
- `achievedFps`: (kept − 1) / (last time − first time).
- `largestGapS`: the longest time between kept frames.

| Recording | Maximum | Frames | Jitter (ms) | Kept | `floor` keeps | Achieved fps | Largest gap (s) |
|---|---|---|---|---|---|---|---|
| steady 30 fps | 60 | 120 | 0 | 120 | 120 | 30 | 0.033 |
| steady 30 fps | 30 | 120 | 0 | 120 | 80 | 30 | 0.033 |
| steady 30 fps | 12.5 | 120 | 0 | 51 | 50 | 12.61 | 0.1 |
| steady 30 fps | 12 | 120 | 0 | 49 | 48 | 12.1 | 0.1 |
| 30 fps, no frame 1–2 s | 60 | 89 | 0 | 89 | 89 | 22.18 | 1.067 |
| 30 fps, no frame 1–2 s | 12.5 | 89 | 0 | 39 | 38 | 9.58 | 1.1 |
| 12 fps, jittered | 12 | 48 | 5.989 | 48 | 43 | 11.99 | 0.088 |
| 13 fps, jittered | 12.5 | 52 | 5.01 | 50 | 50 | 12.5 | 0.149 |
| 13 fps, jittered | 13 | 52 | 5.01 | 52 | 41 | 13.01 | 0.083 |

What it shows:

- In every case, `kept`, `timed`, `uniqueImages` and `expected` are equal. ffmpeg wrote no copy, listed a time
  for every frame it kept, and kept exactly what the slot rule says.
- A recording at or below the maximum keeps every frame, and a gap stays a gap.
- `floor` slots lose frames when the recording runs at the maximum: 5 of the 48 jittered 12 fps frames, 11 of
  the 52 jittered 13 fps frames, and 40 of 120 steady frames at 30, whose six-decimal times (0.033333 s) land
  just below a slot edge. GNOME records at
  the maximum rounded up (12 by default), so this is the common case. It is why the slots are centred
  (`round(t*<maximum>)`).
- Centred slots keep at most one frame per slot, like `floor`. The last frame can come up to half a slot
  before its slot's centre, so over 4 seconds the achieved rate reads 12.61 for 12.5 and 12.1 for 12. The
  longer the capture, the closer it comes to the maximum.

### Older ffmpeg: `-vsync passthrough` (`wayland-probe-4.4.1.json`, `wayland-probe-5.0.1.json`)

ffmpeg before 5.1 has no `-fps_mode`, so `ffmpegPassthroughArgs` gives it `-vsync passthrough`. To show that this
path works on a real old ffmpeg, the same script ran in Windows Sandbox on 2026-12-03 with `FFMPEG_BIN` set to
the 4.4.1 and 5.0.1 essentials builds from the gyan.dev archive (GyanD/codexffmpeg releases). Both picked
`-vsync passthrough`, encoded the sources with it and `-enc_time_base 1:90000`, and passed all 9 cases. Every
field of every entry is the same as with ffmpeg 9.1 in `wayland-probe.json`.

ffprobe before 5.0 names a frame's time `pkt_pts_time` instead of `pts_time`, and the 5.0 CSV writer appends a
separator to a frame with side data (x264's first frame). The script therefore reads the times from ffprobe's
JSON under either name, and stops if a time is missing or is not a number.
