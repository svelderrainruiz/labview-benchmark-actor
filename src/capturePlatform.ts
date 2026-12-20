import * as path from 'node:path';
import type { MachineSbomRecord } from './machineSbom';
import type { RunClassification } from './runClassification';

export type CaptureWorkload = 'labview-launch' | 'desktop-capture';

export interface CaptureMetadata {
  workload: CaptureWorkload;
  plane: 'WIN' | 'LINUX';
  source: CaptureSource;
  frameIntervalSeconds?: number;
  /** #134 local-model loop: a desktop capture at a frame rate (frames per second) instead of an interval. */
  framesPerSecond?: number;
  /** LBA-REQ-117: what each frame's time is, written at Stop (see CaptureFrameClock). */
  frameClock?: CaptureFrameClock;
  /** LBA-REQ-117: why frames are timed by their arrival instead of by when ffmpeg grabbed them. */
  frameClockReason?: string;
  /** LBA-REQ-117: the first frame timed by its arrival after ffmpeg's grab times were refused; the frames before it keep their grab times. */
  frameClockFallbackFrame?: number;
  /** LBA-REQ-141: capture-clock offsets, committed together at Stop (minutes east of UTC). */
  utcOffsetMinutes?: number;
  stopUtcOffsetMinutes?: number;
  /** LBA-REQ-133: labviewBenchmarkActor.runClassification at Start; only a recorded IE/AF test or benchmark run may be filed. */
  runClassification?: RunClassification;
  /** LBA-REQ-142: the machine SBOM regenerated at this Start (status, digest, VIPM edition, reason); never a path. */
  machineSbom?: MachineSbomRecord;
}

/**
 * LBA-REQ-117: what a capture's frame times are. `recorder`: the time ffmpeg grabbed each frame from the screen.
 * `arrival`: the time each frame's PNG reached the extension, some frames after the grab. `recording`: a GNOME
 * Wayland frame's timestamp in the recording, counted from the capture's start.
 */
export type CaptureFrameClock = 'recorder' | 'arrival' | 'recording';

export const CAPTURE_SOURCES = ['ffmpeg-gdigrab', 'ffmpeg-x11grab', 'gnome-shell-screencast', 'ffmpeg-lavfi-testsrc'] as const;
export type CaptureSource = (typeof CAPTURE_SOURCES)[number];
/** #134: the local-model loop's desktop frame rate ceiling. A LabVIEW-launch maximum has no upper limit (LBA-REQ-112). */
export const MAX_CAPTURE_FPS = 30;
/** LBA-REQ-112: `labviewBenchmarkActor.captureMaxFps` caps a LabVIEW-launch capture; the host's ingest rate sets the rest. */
export const DEFAULT_CAPTURE_MAX_FPS = 12;
export const MIN_CAPTURE_MAX_FPS = 1;

/**
 * LBA-REQ-112: the most frames per second a LabVIEW-launch capture may take: any number of at least 1, with no upper
 * limit (12.5 and 1.3 are allowed). A maximum above what the host ingests lets the host set the rate.
 */
export function captureMaxFps(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_CAPTURE_MAX_FPS) {
    throw new Error(`labviewBenchmarkActor.captureMaxFps must be a number of frames per second of at least ${MIN_CAPTURE_MAX_FPS}, such as 12, 12.5 or 1.3`);
  }
  return value;
}

/**
 * LBA-REQ-112: the ffmpeg output option that writes only the frames the grabber delivered, with no copies added to
 * hold a constant rate the host cannot reach. `-fps_mode` exists from ffmpeg 5.1; older builds (Ubuntu 22.04 ships
 * 4.4) and builds whose `-version` line has no release number take `-vsync`, which every ffmpeg through 8.1 accepts.
 */
export function ffmpegPassthroughArgs(versionText: string): string[] {
  const match = /^ffmpeg version n?(\d+)\.(\d+)/m.exec(versionText);
  const fpsMode = match !== null && (Number(match[1]) > 5 || (Number(match[1]) === 5 && Number(match[2]) >= 1));
  return fpsMode ? ['-fps_mode', 'passthrough'] : ['-vsync', 'passthrough'];
}

/** LBA-REQ-112: the file in a Wayland run folder where ffmpeg lists the time of each frame it takes from the GNOME recording. */
export const WAYLAND_FRAME_TIMES_FILE = 'wayland-frame-times.txt';

/** LBA-REQ-112: the time base, in ticks per second, of the integer `pts` ffmpeg lists in WAYLAND_FRAME_TIMES_FILE. */
export const WAYLAND_FRAME_TIME_BASE = 1_000_000;

/**
 * LBA-REQ-112: the ffmpeg arguments that take the frames of a GNOME recording at no more than `maxFps`. The frame kept
 * is the first in each 1/maximum slot of the recording's own timestamps, so a recording slower than the maximum, or
 * with gaps (GNOME records only when the screen changes), gives only the frames it has: `passthrough` (from
 * ffmpegPassthroughArgs) writes them with no copy added. The slots are centred on multiples of 1/maximum, so a
 * recording at the maximum keeps every frame even when its timestamps jitter. The `metadata` filters list each frame
 * kept in WAYLAND_FRAME_TIMES_FILE, a name relative to the run folder ffmpeg runs in, with its timestamp as an integer
 * `pts` in microseconds (`settb`): older ffmpeg prints `pts_time` to six significant digits only, which after about
 * 10,000 seconds gives neighbouring frames the same time. A maximum past GNOME_RECORDER_MAX_FRAMERATE selects nothing:
 * the recorder runs no faster than that, so every recorded frame is kept, and `t*maximum` (1e308) cannot overflow.
 */
export function waylandFrameExtractionArgs(videoFile: string, framePattern: string, maxFps: number, passthrough: readonly string[]): string[] {
  const fps = captureMaxFps(maxFps);
  const select = `select='isnan(prev_selected_t)+gt(round(t*${fps}),round(prev_selected_t*${fps}))'`;
  const timed = `settb=1/${WAYLAND_FRAME_TIME_BASE},metadata=mode=add:key=lba_frame:value=1,metadata=mode=print:key=lba_frame:file=${WAYLAND_FRAME_TIMES_FILE}`;
  // Past the recorder's top every recorded frame is kept: GNOME records no faster than that, and t*maximum can overflow to infinity.
  const filters = fps > GNOME_RECORDER_MAX_FRAMERATE ? timed : `${select},${timed}`;
  return ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', videoFile, '-vf', filters, ...passthrough, framePattern];
}

/**
 * LBA-REQ-112: the timestamp in seconds of each frame listed in WAYLAND_FRAME_TIMES_FILE, in the order ffmpeg wrote
 * them, from its integer `pts` in WAYLAND_FRAME_TIME_BASE. A frame with no timestamp (`NOPTS`) cannot be timed and is
 * refused.
 */
export function waylandFrameTimes(text: string): number[] {
  return [...text.matchAll(/^frame:\s*\d+\s+pts:\s*(\S+)\s+pts_time:\S+/gm)].map((match) => {
    if (!/^-?\d+$/.test(match[1])) throw new Error(`ffmpeg listed a frame of the GNOME recording with no time (${match[1]})`);
    return Number(match[1]) / WAYLAND_FRAME_TIME_BASE;
  });
}

/** LBA-REQ-117: the file in a run folder where ffmpeg lists the time it grabbed each frame of a piped capture. */
export const FRAME_GRAB_TIMES_FILE = 'frame-grab-times.txt';

/** LBA-REQ-117: the time base, in ticks per second, of the integer `pts` ffmpeg lists in FRAME_GRAB_TIMES_FILE. */
export const FRAME_GRAB_TIME_BASE = 1_000_000;

/**
 * LBA-REQ-117: whether an ffmpeg can list each frame's grab time as the frame passes, from what
 * `<ffmpeg> -hide_banner -h filter=metadata` prints: its `metadata` filter needs the `direct` option (ffmpeg 4.3 and
 * later), which writes each line at once instead of when a buffer fills.
 */
export function ffmpegFrameGrabTimesSupported(metadataHelp: string): boolean {
  return /^\s+direct\s+</m.test(metadataHelp);
}

/** LBA-REQ-112: the rate a capture achieved, from its frames' times (LBA-REQ-117): intervals over elapsed seconds, or null below two frames. */
export function achievedFramesPerSecond(frameMs: readonly number[]): number | null {
  if (frameMs.length < 2) return null;
  const elapsedMs = frameMs[frameMs.length - 1] - frameMs[0];
  return elapsedMs > 0 ? ((frameMs.length - 1) * 1000) / elapsedMs : null;
}

export function desktopCaptureInterval(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 120) {
    throw new Error('Desktop frame interval must be an integer from 1 through 120 seconds');
  }
  return value;
}

/** A desktop frame rate in frames per second: a number above 0 and at most 30. */
export function captureFramesPerSecond(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_CAPTURE_FPS) {
    throw new Error(`Capture frame rate must be a number above 0 and at most ${MAX_CAPTURE_FPS} frames per second`);
  }
  return value;
}

/** The frame rate a capture was recorded at, from its capture-meta.json: framesPerSecond (the maximum of a LabVIEW-launch capture, LBA-REQ-112), else 1/interval, else 12. */
export function captureFpsOf(meta: Pick<CaptureMetadata, 'workload' | 'frameIntervalSeconds' | 'framesPerSecond'>): number {
  if (meta.framesPerSecond !== undefined) {
    return meta.workload === 'labview-launch' ? captureMaxFps(meta.framesPerSecond) : captureFramesPerSecond(meta.framesPerSecond);
  }
  return meta.workload === 'desktop-capture' ? 1 / desktopCaptureInterval(meta.frameIntervalSeconds) : 12;
}

export function labviewCandidatesForPlatform(platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    return [
      'C:\\Program Files (x86)\\National Instruments\\LabVIEW 2026\\LabVIEW.exe',
      'C:\\Program Files\\National Instruments\\LabVIEW 2026\\LabVIEW.exe',
    ];
  }
  if (platform === 'linux') {
    return [
      '/usr/local/natinst/LabVIEW-2026-64/labview',
      '/usr/local/natinst/LabVIEW-2026-64/labview64',
    ];
  }
  return [];
}

export function captureMetadataForPlatform(platform: NodeJS.Platform, sessionType = ''): CaptureMetadata {
  if (platform === 'linux') {
    if (sessionType.trim().toLowerCase() === 'wayland') {
      return { workload: 'labview-launch', plane: 'LINUX', source: 'gnome-shell-screencast' };
    }
    return { workload: 'labview-launch', plane: 'LINUX', source: 'ffmpeg-x11grab' };
  }
  return { workload: 'labview-launch', plane: 'WIN', source: 'ffmpeg-gdigrab' };
}

/** The GNOME recorder's `framerate` option is a signed 32-bit integer (`GLib.Variant("i")`). */
export const GNOME_RECORDER_MAX_FRAMERATE = 2147483647;

/**
 * The GNOME Shell recorder client; the recorder takes a whole frame rate, so a fractional maximum rounds up, and a
 * maximum past the recorder's integer range asks for that range's top (LBA-REQ-112). Stop's selection and the
 * capture's metadata keep the configured maximum.
 */
export function gnomeScreencastScript(maxFps: number = DEFAULT_CAPTURE_MAX_FPS): string {
  const framerate = Math.min(GNOME_RECORDER_MAX_FRAMERATE, Math.ceil(captureMaxFps(maxFps)));
  return [
    'const { Gio, GLib, GLibUnix } = imports.gi;',
    'const proxy = Gio.DBusProxy.new_for_bus_sync(Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, null, "org.gnome.Shell.Screencast", "/org/gnome/Shell/Screencast", "org.gnome.Shell.Screencast", null);',
    `const options = { framerate: new GLib.Variant("i", ${framerate}), "draw-cursor": new GLib.Variant("b", true) };`,
    'const [started, output] = proxy.call_sync("Screencast", new GLib.Variant("(sa{sv})", [ARGV[0], options]), Gio.DBusCallFlags.NONE, -1, null).deep_unpack();',
    'if (!started) throw new Error("GNOME Shell rejected the screencast request");',
    'print(`READY:${output}`);',
    'const loop = new GLib.MainLoop(null, false);',
    'const stop = () => { try { proxy.call_sync("StopScreencast", null, Gio.DBusCallFlags.NONE, -1, null); } finally { loop.quit(); } return GLib.SOURCE_REMOVE; };',
    'GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, 2, stop);',
    'GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, 15, stop);',
    'loop.run();',
  ].join('\n');
}

export function x11DisplayForCapture(env: NodeJS.ProcessEnv = process.env): string {
  const display = String(env.DISPLAY || '').trim();
  if (!display) throw new Error('Linux LabVIEW capture requires DISPLAY from the active graphical session');
  const sessionType = String(env.XDG_SESSION_TYPE || '').trim().toLowerCase();
  if (sessionType !== 'x11') {
    throw new Error('Ubuntu LabVIEW capture requires an Xorg session (XDG_SESSION_TYPE=x11); Wayland rootless Xwayland produces incomplete frames');
  }
  return display;
}

export function ffmpegCaptureArgsForPlatform(
  platform: NodeJS.Platform,
  framePattern: string,
  env: NodeJS.ProcessEnv = process.env,
  x11VideoSize?: string,
  frameIntervalSeconds?: number,
  maxFps: number = DEFAULT_CAPTURE_MAX_FPS,
): string[] {
  const frameRate = frameIntervalSeconds === undefined ? String(captureMaxFps(maxFps)) : `1/${desktopCaptureInterval(frameIntervalSeconds)}`;
  return ffmpegFrameCaptureArgs(platform, framePattern, frameRate, env, x11VideoSize);
}

/**
 * LBA-REQ-109: the same capture, streaming PNG frames to stdout so the extension's RAM ring writes the files.
 * LBA-REQ-112: `passthrough` (from ffmpegPassthroughArgs) makes ffmpeg write only the frames it grabbed, so a host
 * that cannot reach the maximum gives fewer frames instead of copies.
 * LBA-REQ-117: with `grabTimes`, ffmpeg also lists each frame's grab time in FRAME_GRAB_TIMES_FILE, a name relative
 * to the run folder ffmpeg runs in, before it writes the frame's PNG. gdigrab and x11grab stamp each frame with the
 * wall clock in microseconds as they take it: `-copyts` keeps that stamp, `settb` lists it as an integer `pts` in
 * microseconds (`pts_time` has too few digits), and `direct` writes each line at once. `-enc_time_base` keeps the
 * microseconds up to the PNG encoder, so two frames in one 1/maximum slot are not reported as non-monotonic. The list
 * is made before ffmpeg's rate conversion, which at a constant rate adds and drops frames, so `grabTimes` needs
 * `passthrough` to keep one listed time per frame written.
 */
export function ffmpegPipeCaptureArgsForPlatform(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  x11VideoSize?: string,
  frameIntervalSeconds?: number,
  maxFps: number = DEFAULT_CAPTURE_MAX_FPS,
  passthrough: readonly string[] = [],
  grabTimes = false,
): string[] {
  const args = ffmpegCaptureArgsForPlatform(platform, 'pipe:1', env, x11VideoSize, frameIntervalSeconds, maxFps);
  if (grabTimes && passthrough.length === 0) throw new Error('ffmpeg can list each frame\'s grab time only with its passthrough option, which keeps one listed time per frame written');
  const timed = grabTimes
    ? [
      '-copyts',
      '-vf',
      `settb=1/${FRAME_GRAB_TIME_BASE},metadata=mode=add:key=lba_frame:value=1,metadata=mode=print:key=lba_frame:direct=1:file=${FRAME_GRAB_TIMES_FILE}`,
      '-enc_time_base',
      `1/${FRAME_GRAB_TIME_BASE}`,
    ]
    : [];
  return [...args.slice(0, -1), ...passthrough, ...timed, '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'];
}

/** The desktop frame-sequence capture argv (gdigrab on Windows, x11grab on Xorg) at an ffmpeg `-framerate` value. */
export function ffmpegFrameCaptureArgs(
  platform: NodeJS.Platform,
  framePattern: string,
  frameRate: string,
  env: NodeJS.ProcessEnv = process.env,
  x11VideoSize?: string,
): string[] {
  if (platform === 'win32') {
    return ['-y', '-f', 'gdigrab', '-framerate', frameRate, '-i', 'desktop', framePattern];
  }
  if (platform === 'linux') {
    const display = x11DisplayForCapture(env);
    const videoSize = String(x11VideoSize ?? '');
    if (!/^[1-9]\d*x[1-9]\d*$/.test(videoSize)) {
      throw new Error('Ubuntu LabVIEW capture requires the active X11 desktop dimensions');
    }
    return ['-y', '-f', 'x11grab', '-framerate', frameRate, '-video_size', videoSize, '-draw_mouse', '0', '-i', display, framePattern];
  }
  throw new Error(`LabVIEW launch capture is unsupported on ${platform}`);
}

/** A synthetic frame-sequence capture (ffmpeg lavfi testsrc, read at its real rate) for CI and headless checks. */
export function ffmpegTestSourceArgs(framePattern: string, framesPerSecond: number, size = '640x360'): string[] {
  const fps = captureFramesPerSecond(framesPerSecond);
  if (!/^[1-9]\d*x[1-9]\d*$/.test(size)) throw new Error('Test source size must be WIDTHxHEIGHT');
  return ['-y', '-re', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${fps}`, framePattern];
}

export function parseX11DisplaySize(xdpyinfo: string): string {
  const match = /\bdimensions:\s+([1-9]\d*)x([1-9]\d*)\s+pixels\b/i.exec(xdpyinfo);
  if (!match) throw new Error('xdpyinfo did not report active X11 desktop dimensions');
  return `${match[1]}x${match[2]}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function linuxSamplerScript(outFile: string): string {
  const out = shellQuote(outFile);
  return [
    'set -eu',
    `out=${out}`,
    'epoch_ms() {',
    '  local ns; ns=$(date +%s%N)',
    '  printf \'%s\\n\' "${ns:0:${#ns}-6}"',
    '}',
    'read_cpu() {',
    "  awk '/^cpu / { idle=$5+$6; total=0; for(i=2;i<=NF;i++) total+=$i; print total, idle; exit }' /proc/stat",
    '}',
    'read_disks() {',
    "  awk 'NF >= 14 { print $3, $6, $10, $13 }' /proc/diskstats",
    '}',
    'declare -A prev_read prev_write prev_io',
    // the previous per-processor snapshot as "name,total,idle name,total,idle ..."; every load of a tick comes from one awk pass
    "prev_cpus=$(awk '/^cpu[0-9]+ / { idle=$5+$6; total=0; for(i=2;i<=NF;i++) total+=$i; printf \"%s%s,%d,%d\", sep, $1, total, idle; sep=\" \" }' /proc/stat)",
    'while read -r name sectors_read sectors_written io_ms; do',
    '  case "$name" in loop*|ram*|zram*) continue ;; esac',
    '  [ -d "/sys/block/$name" ] || continue',
    '  prev_read["$name"]=$sectors_read',
    '  prev_write["$name"]=$sectors_written',
    '  prev_io["$name"]=$io_ms',
    'done < <(read_disks)',
    'prev_ms=$(epoch_ms)',
    'set -- $(read_cpu); prev_total=$1; prev_idle=$2',
    'while true; do',
    '  sleep 0.1',
    '  set -- $(read_cpu); total=$1; idle=$2',
    '  total_delta=$((total-prev_total)); idle_delta=$((idle-prev_idle))',
    "  cpu=$(awk -v t=\"$total_delta\" -v i=\"$idle_delta\" 'BEGIN { if (t <= 0) print 0; else printf \"%.1f\", 100*(t-i)/t }')",
    // one awk pass: each logical processor's load since the previous pass, a processor that appeared since it reads 0;
    // the pass also prints the snapshot and the count for the next tick
    "  both=$(awk -v prev=\"$prev_cpus\" 'BEGIN { n=split(prev, p, /[, ]/); for (k=1; k<=n; k+=3) { pt[p[k]]=p[k+1]; pi[p[k]]=p[k+2] } } /^cpu[0-9]+ / { idle=$5+$6; total=0; for (i=2; i<=NF; i++) total+=$i; if ($1 in pt) { t=total-pt[$1]; d=idle-pi[$1] } else { t=0; d=0 }; v=0; if (t>0) { v=(t-d)*100/t; if (v<0) v=0; if (v>100) v=100 }; printf \"%s%.1f\", sep, v; sep=\",\"; snap=snap sprintf(\"%s%s,%d,%d\", (snap==\"\" ? \"\" : \" \"), $1, total, idle); cn++ } END { printf \"\\n%s %d\\n\", snap, cn }' /proc/stat)",
    '  cpus=${both%%$\'\\n\'*}',
    '  rest=${both#*$\'\\n\'}',
    '  prev_cpus=${rest% *}',
    '  cn=${rest##* }',
    "  total_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)",
    "  avail_kb=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)",
    "  ram=$(awk -v t=\"$total_kb\" -v a=\"$avail_kb\" 'BEGIN { printf \"%.1f\", (t-a)/1024 }')",
    '  ms=$(epoch_ms)',
    '  elapsed=$((ms-prev_ms)); [ "$elapsed" -gt 0 ] || elapsed=1',
    "  disk_pct=0; disks=''; separator=''",
    '  while read -r name sectors_read sectors_written io_ms; do',
    '    case "$name" in loop*|ram*|zram*) continue ;; esac',
    '    [ -d "/sys/block/$name" ] || continue',
    '    read_delta=$((sectors_read-${prev_read[$name]:-$sectors_read}))',
    '    write_delta=$((sectors_written-${prev_write[$name]:-$sectors_written}))',
    '    io_delta=$((io_ms-${prev_io[$name]:-$io_ms}))',
    '    [ "$read_delta" -ge 0 ] || read_delta=0',
    '    [ "$write_delta" -ge 0 ] || write_delta=0',
    '    [ "$io_delta" -ge 0 ] || io_delta=0',
    "    read_mbs=$(awk -v s=\"$read_delta\" -v e=\"$elapsed\" 'BEGIN { printf \"%.3f\", s*512*1000/e/1000000 }')",
    "    write_mbs=$(awk -v s=\"$write_delta\" -v e=\"$elapsed\" 'BEGIN { printf \"%.3f\", s*512*1000/e/1000000 }')",
    "    util=$(awk -v i=\"$io_delta\" -v e=\"$elapsed\" 'BEGIN { v=100*i/e; if(v>100)v=100; printf \"%.1f\", v }')",
    "    disk_pct=$(awk -v a=\"$disk_pct\" -v b=\"$util\" 'BEGIN { print (b>a ? b : a) }')",
    "    disks=\"${disks}${separator}{\\\"name\\\":\\\"${name}\\\",\\\"writeMBs\\\":${write_mbs},\\\"readMBs\\\":${read_mbs}}\"",
    "    separator=','",
    '    prev_read["$name"]=$sectors_read',
    '    prev_write["$name"]=$sectors_written',
    '    prev_io["$name"]=$io_ms',
    '  done < <(read_disks)',
    "  printf '{\"ms\":%s,\"cpuPct\":%s,\"ramMb\":%s,\"diskPct\":%s,\"disks\":[%s],\"cpus\":[%s],\"cpuCount\":%s}\\n' \"$ms\" \"$cpu\" \"$ram\" \"$disk_pct\" \"$disks\" \"$cpus\" \"$cn\" >> \"$out\"",
    '  prev_total=$total; prev_idle=$idle',
    '  prev_ms=$ms',
    'done',
  ].join('\n');
}

// PowerShell sampler: fast System.Diagnostics.PerformanceCounter reads (NextValue() is sub-ms, unlike the old
// ~0.8 s CIM loop) frame-locked to ~100 ms. Emits CPU %, used RAM MB, disk % busy (kept for back-compat) AND
// per-PHYSICAL-DISK write/read THROUGHPUT in MB/s (decimal, bytes/1e6) for every physical disk. A modest
// sustained write (e.g. ~11 MB/s) registers on the throughput curve even though % Disk Time barely moves.
// It also emits `cpus` (the % Processor Time of every LOGICAL processor: the Processor category's instances "0".."N-1"
// in that order) and `cpuCount`; the Launch Frame Correlator draws one row per logical processor from it.
export function windowsSamplerScript(outFile: string): string {
  const out = outFile.replace(/'/g, "''");
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    `$out='${out}'`,
    'function NewPC($cat,$ctr,$inst){ try { if ($inst) { New-Object System.Diagnostics.PerformanceCounter $cat,$ctr,$inst } else { New-Object System.Diagnostics.PerformanceCounter $cat,$ctr } } catch { $null } }',
    '$totalMb=[math]::Round((Get-CimInstance Win32_OperatingSystem).TotalVisibleMemorySize/1024,0)',
    "$cpu=NewPC 'Processor' '% Processor Time' '_Total'",
    "$cpuInsts=@()",
    "try { $cpuInsts=@((New-Object System.Diagnostics.PerformanceCounterCategory 'Processor').GetInstanceNames() | Where-Object { $_ -match '^[0-9]+$' } | Sort-Object { [int]$_ }) } catch {}",
    '$cc=@()',
    "foreach($i in $cpuInsts){ $x=NewPC 'Processor' '% Processor Time' $i; if($x){ $cc+=$x } }",
    "$avail=NewPC 'Memory' 'Available MBytes' $null",
    "$dt=NewPC 'PhysicalDisk' '% Disk Time' '_Total'",
    "$insts=@()",
    "try { $insts=@((New-Object System.Diagnostics.PerformanceCounterCategory 'PhysicalDisk').GetInstanceNames() | Where-Object { $_ -ne '_Total' } | Sort-Object) } catch {}",
    '$wc=@{}; $rc=@{}',
    "foreach($i in $insts){ $wc[$i]=NewPC 'PhysicalDisk' 'Disk Write Bytes/sec' $i; $rc[$i]=NewPC 'PhysicalDisk' 'Disk Read Bytes/sec' $i }",
    'foreach($x in @($cpu,$dt)+$wc.Values+$rc.Values+$cc){ if($x){ try{ [void]$x.NextValue() }catch{} } }',
    'while ($true) {',
    '  $t0=[DateTimeOffset]::UtcNow',
    '  $c=if($cpu){[math]::Round($cpu.NextValue(),1)}else{0}',
    '  $cs=@()',
    '  foreach($x in $cc){ $cs+=[math]::Round($x.NextValue(),1) }',
    '  $am=if($avail){$avail.NextValue()}else{0}',
    '  $r=[math]::Round($totalMb-$am,1)',
    '  $d=if($dt){[math]::Round($dt.NextValue(),1)}else{0}',
    '  $ds=@()',
    '  foreach($i in $insts){',
    '    $w=if($wc[$i]){[math]::Round($wc[$i].NextValue()/1000000,3)}else{0}',
    '    $rd=if($rc[$i]){[math]::Round($rc[$i].NextValue()/1000000,3)}else{0}',
    '    $nm=$i.Replace(\'"\',\'\')',
    '    $ds+=("{""name"":"""+$nm+""",""writeMBs"":"+$w+",""readMBs"":"+$rd+"}")',
    '  }',
    '  $ms=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
    '  Add-Content -Path $out -Value ("{""ms"":"+$ms+",""cpuPct"":"+$c+",""ramMb"":"+$r+",""diskPct"":"+$d+",""disks"":["+($ds -join ",")+"],""cpus"":["+($cs -join ",")+"],""cpuCount"":"+($cc.Count)+"}")',
    '  $el=([DateTimeOffset]::UtcNow-$t0).TotalMilliseconds',
    '  $sl=100-$el; if($sl -gt 0){ Start-Sleep -Milliseconds ([int]$sl) }',
    '}',
  ].join('\n');
}

/** The CPU/RAM/disk sampler process for a capture: bash over /proc on Linux, PowerShell counters on Windows. */
export function resourceSamplerCommand(platform: NodeJS.Platform, outFile: string): { command: string; args: string[]; windowsHide: boolean } {
  if (platform === 'linux') return { command: 'bash', args: ['-c', linuxSamplerScript(outFile)], windowsHide: false };
  return { command: 'powershell', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', windowsSamplerScript(outFile)], windowsHide: true };
}

export const EXTENSION_ID = 'svelderrainruiz.labview-benchmark-actor';

/** The captures root the installed extension uses: VS Code's globalStorage for this extension + `captures`. */
export function defaultCapturesDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  let userDir: string;
  if (platform === 'win32') {
    const appData = String(env.APPDATA ?? '').trim();
    userDir = join(appData || join(home, 'AppData', 'Roaming'), 'Code', 'User');
  } else if (platform === 'darwin') {
    userDir = join(home, 'Library', 'Application Support', 'Code', 'User');
  } else {
    const config = String(env.XDG_CONFIG_HOME ?? '').trim();
    userDir = join(config || join(home, '.config'), 'Code', 'User');
  }
  return join(userDir, 'globalStorage', EXTENSION_ID, 'captures');
}
