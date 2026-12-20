// frame-correlator.mjs — the LabVIEW-launch FRAME CORRELATOR webview (rebuilt to the operator's spec).
//
// Upper half: CPU / RAM / disk curves over the capture's frame timeline (each normalized to its own range so
// all three are visible), with a RED vertical line you GRAB and drag left/right (or arrow keys). Lower half:
// the REAL captured screenshot at the scrubbed frame index. Between them, when the capture recorded it, a strip
// with one row per logical processor and its load over the frame timeline. Fed a launch-capture@1 record whose frames carry a
// webview `imageSrc` (a webview URI for the VM-local PNG long-packet payload) so nothing is embedded here.
//
// Pure builder (no VS Code API): model + nonce + cspSource -> a self-contained document, so the markup stays
// deterministically testable. The inline runtime is single-quote concatenation only (no backticks / ${}) so it
// embeds cleanly under the CSP nonce.

/** Escape text for safe HTML insertion. */
function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Neutralize a JSON island so it cannot close the script tag early. */
function island(model) {
  return JSON.stringify(model)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const STYLE = `
  html, body { margin: 0; height: 100%; }
  body { font-family: var(--vscode-font-family, system-ui, sans-serif); color: var(--vscode-foreground, #ddd);
    background: var(--vscode-editor-background, #1e1e1e); overflow: hidden; }
  #fc-root { position: absolute; inset: 0; display: flex; flex-direction: column; }
  #fc-graphwrap { flex: 0 0 44%; position: relative; border-bottom: 1px solid var(--vscode-editorWidget-border, #444); }
  #fc-graph { position: absolute; inset: 0; width: 100%; height: 100%; cursor: ew-resize; touch-action: none; }
  #fc-legend { position: absolute; left: 10px; top: 6px; font-size: 12px; line-height: 1.5; z-index: 2;
    background: var(--vscode-editorWidget-background, #252526cc); padding: 4px 8px; border-radius: 4px;
    border: 1px solid var(--vscode-editorWidget-border, #444); }
  #fc-legend .sw { display: inline-block; width: 11px; height: 3px; vertical-align: middle; margin-right: 5px; }
  #fc-readout { position: absolute; right: 10px; top: 6px; font-size: 12px; z-index: 2;
    font-family: var(--vscode-editor-font-family, monospace);
    background: var(--vscode-editorWidget-background, #252526cc); padding: 4px 8px; border-radius: 4px;
    border: 1px solid var(--vscode-editorWidget-border, #444); }
  #fc-hint { position: absolute; left: 10px; bottom: 6px; font-size: 11px; opacity: 0.7; z-index: 2; }
  #fc-framewrap { flex: 1 1 56%; position: relative; background: #0b0b0b; overflow: hidden; }
  #fc-img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  #fc-empty { padding: 20px; color: var(--vscode-descriptionForeground, #999); }
  #fc-markreadout { position: absolute; right: 10px; bottom: 6px; font-size: 12px; z-index: 2;
    font-family: var(--vscode-editor-font-family, monospace);
    background: var(--vscode-editorWidget-background, #252526cc); padding: 4px 8px; border-radius: 4px;
    border: 1px solid var(--vscode-editorWidget-border, #444); display: none; }
  #fc-markreadout.on { display: block; }
  #fc-cpuwrap { flex: 0 0 auto; position: relative; border-bottom: 1px solid var(--vscode-editorWidget-border, #444);
    padding: 2px 10px 3px; font-size: 11px; }
  #fc-cpuwrap.off { color: var(--vscode-descriptionForeground, #999); }
  #fc-cputitle { margin-bottom: 2px; }
  #fc-cpus { display: block; width: 100%; height: 160px; image-rendering: pixelated; cursor: ew-resize; touch-action: none; }
  #fc-cpureadout { margin-top: 2px; font-family: var(--vscode-editor-font-family, monospace); }
  .fc-marker { cursor: pointer; }
  .fc-marker.sel { stroke: #ffffff; stroke-width: 1.5; }
  #fc-markerbar { flex: 0 0 auto; display: flex; flex-direction: column; gap: 4px; padding: 4px 10px; font-size: 12px;
    border-bottom: 1px solid var(--vscode-editorWidget-border, #444); }
  #fc-markerctl { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  #fc-label { flex: 0 1 28em; min-width: 10em; font: inherit; color: var(--vscode-input-foreground, #ddd);
    background: var(--vscode-input-background, #3c3c3c); border: 1px solid var(--vscode-input-border, #555); padding: 2px 6px; }
  #fc-label-left { opacity: 0.75; }
  #fc-label-left.over { opacity: 1; color: var(--vscode-errorForeground, #f48771); }
  #fc-markerbar button { font: inherit; cursor: pointer; border: none; padding: 2px 10px;
    color: var(--vscode-button-foreground, #fff); background: var(--vscode-button-background, #0e639c); }
  #fc-toast { display: none; }
  #fc-toast.on { display: inline; }
  #fc-markerlist { list-style: none; margin: 0; padding: 0; max-height: 7.5em; overflow-y: auto;
    font-family: var(--vscode-editor-font-family, monospace); }
  #fc-markerlist li { display: flex; align-items: center; gap: 12px; padding: 1px 4px; cursor: pointer; }
  #fc-markerlist li.sel { background: var(--vscode-list-activeSelectionBackground, #094771); }
  #fc-markerlist li .l { flex: 1 1 auto; }
  #fc-markerlist li button.x { background: transparent; color: inherit; padding: 0 6px; }
`;

const SCRIPT = `
(function () {
  'use strict';
  var island = document.getElementById('fc-model');
  var root = document.getElementById('fc-root');
  var model; try { model = JSON.parse(island.textContent || '{}'); } catch (e) { model = {}; }
  var frames = (model && model.frames) || [];
  if (!frames.length) { root.innerHTML = '<div id=\\'fc-empty\\'>No captured frames in this record.</div>'; return; }
  var n = frames.length;
  var sel = model.selectedIndex | 0; if (sel < 0 || sel >= n) { sel = 0; }

  // metric set: v2 performance-counter keys when the frames carry a counters{} object (all correlated to the
  // same 12 FPS frame axis), else the legacy flat CPU/RAM/disk fields. Backward-compatible.
  var PALETTE = ['#4fc1ff', '#a5d6a7', '#ffd166', '#ff8fab', '#c792ea', '#82e0aa', '#f78c6c', '#7fdbff'];
  function valueOf(f, m) {
    if (m.gpu != null) {
      if (!f || !Array.isArray(f.gpus)) { return null; }
      for (var g = 0; g < f.gpus.length; g++) { if (f.gpus[g] && f.gpus[g].index === m.gpu) { var gv = f.gpus[g][m.field]; return typeof gv === 'number' ? gv : null; } }
      return null;
    }
    if (m.disk != null) {
      if (!f || !Array.isArray(f.disks)) { return null; }
      for (var j = 0; j < f.disks.length; j++) { if (f.disks[j] && f.disks[j].name === m.disk) { var dv = f.disks[j][m.field]; return typeof dv === 'number' ? dv : null; } }
      return null;
    }
    return m.counters ? (f && f.counters ? f.counters[m.key] : null) : (f ? f[m.key] : null);
  }
  function labelFor(key) { var L = { cpuPct: 'CPU %', ramMb: 'RAM MB', diskPct: 'Disk %' }; return L[key] || key; }
  var useCounters = frames.some(function (f) { return f && f.counters && typeof f.counters === 'object'; });
  var metricKeys;
  if (useCounters && Array.isArray(model.counterKeys) && model.counterKeys.length) {
    metricKeys = model.counterKeys.slice(0, 8);
  } else if (useCounters) {
    var want = ['cpuTotalPct', 'memAvailableMb', 'diskWriteBytesPerSec', 'diskReadBytesPerSec', 'netBytesReceivedPerSec', 'contextSwitchesPerSec'];
    var union = {};
    frames.forEach(function (f) { if (f && f.counters) { Object.keys(f.counters).forEach(function (k) { union[k] = 1; }); } });
    metricKeys = want.filter(function (k) { return union[k]; });
    if (!metricKeys.length) { metricKeys = Object.keys(union).slice(0, 6); }
  } else {
    metricKeys = ['cpuPct', 'ramMb', 'diskPct'];
  }
  var metrics = metricKeys.map(function (key) {
    return { key: key, label: useCounters ? key : labelFor(key), counters: useCounters };
  });
  // per-PHYSICAL-DISK throughput curves (write + read MB/s), one pair per disk, appended alongside the base
  // metrics so a real disk workload (e.g. a streaming VI) shows even when % Disk Time barely moves. Each is
  // auto-scaled to its own range like the others. Disk names come from the record (diskNames) or the frames.
  var diskNames = (model && Array.isArray(model.diskNames)) ? model.diskNames.slice() : [];
  if (!diskNames.length) {
    var seenDisk = {};
    frames.forEach(function (f) { if (f && Array.isArray(f.disks)) { f.disks.forEach(function (d) { if (d && d.name != null && !seenDisk[d.name]) { seenDisk[d.name] = 1; diskNames.push(d.name); } }); } });
  }
  diskNames.forEach(function (name) {
    metrics.push({ disk: name, field: 'writeMBs', label: 'Disk ' + name + ' write MB/s' });
    metrics.push({ disk: name, field: 'readMBs', label: 'Disk ' + name + ' read MB/s' });
  });
  // per-GPU indicators (#134, LBA-REQ-113), one set per GPU index like the per-disk curves: utilization %,
  // dedicated memory MiB (with the card's total in the label and the percentage beside the value), power W and the
  // card's temperature in degrees C as the NVIDIA driver reports it. "[N/A]" readings stay gaps (null), never zero.
  // A sampled field this GPU never reported says "not reported by this GPU"; a capture whose nvidia-smi rejected
  // temperature.gpu says it was not sampled; an old capture (no temperature field at all) charts as before. When the
  // model carries gpuSeries (what each GPU reported over ALL its samples), it decides "not reported" and the total,
  // so a reading taken between frames counts and a reading missing at the selected frame shows "--".
  var gpuIndices = [];
  var gpuSampled = {};
  frames.forEach(function (f) { if (f && Array.isArray(f.gpus)) { f.gpus.forEach(function (g) { if (g && typeof g.index === 'number') { if (gpuIndices.indexOf(g.index) < 0) { gpuIndices.push(g.index); } Object.keys(g).forEach(function (k) { gpuSampled[k] = 1; }); } }); } });
  var rejected = (model && model.gpuQueryFallback && Array.isArray(model.gpuQueryFallback.fields)) ? model.gpuQueryFallback.fields : [];
  var gpuSeries = (model && Array.isArray(model.gpuSeries)) ? model.gpuSeries : [];
  function seriesOf(index) {
    for (var i = 0; i < gpuSeries.length; i++) { if (gpuSeries[i] && gpuSeries[i].index === index && Array.isArray(gpuSeries[i].reported)) { return gpuSeries[i]; } }
    return null;
  }
  function gpuTotalMb(index) {
    var series = seriesOf(index);
    if (series) { return typeof series.memoryTotalMb === 'number' && series.memoryTotalMb > 0 ? series.memoryTotalMb : null; }
    var best = null;
    frames.forEach(function (f) { var t = valueOf(f, { gpu: index, field: 'memoryTotalMb' }); if (typeof t === 'number' && t > 0 && (best == null || t > best)) { best = t; } });
    return best;
  }
  function gpuMetric(index, field, label, extra) {
    var series = seriesOf(index);
    var m = { gpu: index, field: field, label: label };
    if (series) { m.neverReported = !!gpuSampled[field] && series.reported.indexOf(field) < 0; }
    Object.keys(extra || {}).forEach(function (k) { m[k] = extra[k]; });
    return m;
  }
  gpuIndices.sort(function (a, b) { return a - b; }).forEach(function (index) {
    var total = gpuTotalMb(index);
    var memNote = total != null ? ' of ' + total : gpuSampled.memoryTotalMb ? ' (total not reported by this GPU)' : rejected.indexOf('memory.total') >= 0 ? ' (total not sampled)' : '';
    metrics.push(gpuMetric(index, 'utilizationPct', 'GPU ' + index + ' util %'));
    metrics.push(gpuMetric(index, 'memoryUsedMb', 'GPU ' + index + ' dedicated memory MiB' + memNote, { totalMb: total }));
    metrics.push(gpuMetric(index, 'powerW', 'GPU ' + index + ' power W'));
    if (gpuSampled.temperatureC || rejected.indexOf('temperature.gpu') >= 0) {
      metrics.push(gpuMetric(index, 'temperatureC', 'GPU ' + index + ' temperature \\u00b0C', { notSampled: !gpuSampled.temperatureC }));
    }
  });
  metrics.forEach(function (m, i) { m.color = PALETTE[i % PALETTE.length]; });
  var VW = 1000, VH = 300, PADL = 8, PADR = 8, PADT = 10, PADB = 16;
  function gx(i) { return PADL + (n <= 1 ? 0 : (i / (n - 1)) * (VW - PADL - PADR)); }

  var svgNs = 'http://www.w3.org/2000/svg';
  var graphwrap = document.getElementById('fc-graphwrap');
  var svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('id', 'fc-graph');
  svg.setAttribute('viewBox', '0 0 ' + VW + ' ' + VH);
  svg.setAttribute('preserveAspectRatio', 'none');
  graphwrap.appendChild(svg);

  // one normalized polyline per metric (each scaled to its own min/max so all shapes are visible)
  metrics.forEach(function (m) {
    var vals = frames.map(function (f) { var v = valueOf(f, m); return typeof v === 'number' ? v : null; });
    var present = vals.filter(function (v) { return v != null; });
    m.reported = present.length > 0;
    if (m.gpu != null && m.neverReported == null) { m.neverReported = !m.reported && !!gpuSampled[m.field]; }
    m.min = present.length ? Math.min.apply(null, present) : 0;
    m.max = present.length ? Math.max.apply(null, present) : 1;
    var span = (m.max - m.min) || 1;
    var pts = [];
    for (var i = 0; i < n; i++) {
      if (vals[i] == null) { continue; }
      var y = PADT + (1 - (vals[i] - m.min) / span) * (VH - PADT - PADB);
      pts.push(gx(i).toFixed(1) + ',' + y.toFixed(1));
    }
    if (pts.length > 1) {
      var poly = document.createElementNS(svgNs, 'polyline');
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', m.color);
      poly.setAttribute('stroke-width', '2');
      poly.setAttribute('vector-effect', 'non-scaling-stroke');
      poly.setAttribute('points', pts.join(' '));
      svg.appendChild(poly);
    }
  });

  // the draggable red line
  var line = document.createElementNS(svgNs, 'line');
  line.setAttribute('y1', '0'); line.setAttribute('y2', String(VH));
  line.setAttribute('stroke', '#ff3b30'); line.setAttribute('stroke-width', '2');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.appendChild(line);

  var legend = document.getElementById('fc-legend');
  var readout = document.getElementById('fc-readout');
  var img = document.getElementById('fc-img');
  var markreadout = document.getElementById('fc-markreadout');
  var vscode = (typeof acquireVsCodeApi === 'function') ? acquireVsCodeApi() : null;
  var TOL = (model && typeof model.markerToleranceMs === 'number') ? model.markerToleranceMs : 200;
  var LABEL_MAX = model.maxMarkerLabelLength;
  var USER_KIND = 'user-marker';
  var frameMs = 1000 / (model.fps || 12);
  var labelInput = document.getElementById('fc-label');
  var labelLeft = document.getElementById('fc-label-left');
  var addBtn = document.getElementById('fc-add');
  var list = document.getElementById('fc-markerlist');
  var toast = document.getElementById('fc-toast');
  var toastText = document.getElementById('fc-toast-text');
  var undoBtn = document.getElementById('fc-undo');
  // view entries { m, stored, pin, row } in the order capture.json had when the correlator opened
  var markers = [];
  var selected = null;
  // every removal the host acknowledged since the correlator opened, newest last, each with the index capture.json
  // gave it (hostIndex): Undo / Ctrl+Z puts them back in reverse, at that index
  var removals = [];
  // removals posted to the host and not yet acknowledged, by request number; Undo waits for them
  var pendingRemovals = {};
  // the removal an Undo posted to the host: its marker is shown again only once the host has stored it
  var restoring = null;
  // added markers posted to the host and not yet acknowledged, by request number
  var pendingAdds = {};
  // what the host last could not do, for the toast: { text, removal }; removal is set when Undo can try it again
  var failure = null;
  var removalSeq = 0;
  var restoreSeq = 0;
  var addSeq = 0;
  var markerSeq = 0;

  function fmt(v, suffix) { return (v == null ? '--' : v) + (suffix || ''); }
  function fmtVal(v) { return (typeof v === 'number') ? (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 100) / 100) : v; }
  function valueText(f, m) {
    if (m.notSampled) { return 'not sampled (nvidia-smi rejected temperature.gpu)'; }
    if (m.neverReported) { return 'not reported by this GPU'; }
    var v = valueOf(f, m);
    if (m.totalMb != null && typeof v === 'number') { return fmtVal(v) + ' (' + Math.round(v / m.totalMb * 1000) / 10 + '%)'; }
    return fmt(fmtVal(v));
  }
  // --- logical CPUs: one row per logical processor (the Processor counter's instances "0".."N-1"), its load
  // 0-100 % per frame column, so a launch that pins one processor or spreads over all of them shows at a glance
  // beside the total CPU curve. Frames carry cpus:[number|null,...] when the sampler recorded them; a capture taken
  // before this field (or by a sampler without it) says so instead of an empty strip.
  var cpuwrap = document.getElementById('fc-cpuwrap');
  var cpuCanvas = document.getElementById('fc-cpus');
  var cpuTitle = document.getElementById('fc-cputitle');
  var cpuReadout = document.getElementById('fc-cpureadout');
  var cpuRows = 0;
  frames.forEach(function (f) { if (f && Array.isArray(f.cpus) && f.cpus.length > cpuRows) { cpuRows = f.cpus.length; } });
  if (typeof model.cpuCount === 'number' && model.cpuCount > cpuRows) { cpuRows = Math.floor(model.cpuCount); }
  var cpuSampled = cpuRows > 0;
  function cpuColor(pct) {
    var p = Math.max(0, Math.min(100, pct)) / 100;
    var hue = Math.round(215 - 215 * p), sat = 70 + Math.round(20 * p), light = 18 + Math.round(26 * p);
    return 'hsl(' + hue + ',' + sat + '%,' + light + '%)';
  }
  function cpuMean(values) {
    var sum = 0, count = 0;
    for (var i = 0; i < values.length; i++) { if (typeof values[i] === 'number') { sum += values[i]; count += 1; } }
    return count ? sum / count : null;
  }
  var CPU_COLS = 1000;
  function drawCpus() {
    var cols = Math.min(n, CPU_COLS);
    if (cpuCanvas.width !== cols || cpuCanvas.height !== cpuRows) { cpuCanvas.width = cols; cpuCanvas.height = cpuRows; }
    var ctx = cpuCanvas.getContext('2d');
    if (!ctx) { return; }
    ctx.clearRect(0, 0, cols, cpuRows);
    for (var c = 0; c < cols; c++) {
      var lo = Math.floor(c * n / cols), hi = Math.max(lo + 1, Math.floor((c + 1) * n / cols));
      for (var r = 0; r < cpuRows; r++) {
        var vals = [];
        for (var i = lo; i < hi; i++) { var cp = frames[i] && Array.isArray(frames[i].cpus) ? frames[i].cpus[r] : null; vals.push(typeof cp === 'number' ? cp : null); }
        var mean = cpuMean(vals);
        ctx.fillStyle = mean == null ? 'rgba(255,255,255,0.06)' : cpuColor(mean);
        ctx.fillRect(c, r, 1, 1);
      }
    }
    // the reference line's column, so the strip reads with the curves above it
    var sc = Math.min(cols - 1, Math.floor(sel * cols / n));
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.fillRect(sc, 0, 1, cpuRows);
  }
  function renderCpuReadout() {
    var f = frames[sel];
    if (!cpuSampled) {
      cpuReadout.textContent = 'Logical CPUs were not sampled by this capture: it was taken before the sampler recorded one load per logical processor. A new capture shows them here.';
      return;
    }
    var cpus = (f && Array.isArray(f.cpus)) ? f.cpus.filter(function (v) { return typeof v === 'number'; }) : [];
    if (!cpus.length) { cpuReadout.textContent = 'Frame ' + (sel + 1) + ': no logical-processor reading at this frame.'; return; }
    var best = -1, bestV = -1, sum = 0;
    (f.cpus || []).forEach(function (v, i) { if (typeof v === 'number' && v > bestV) { bestV = v; best = i; } });
    cpus.forEach(function (v) { sum += v; });
    var minV = Math.min.apply(null, cpus), mean = Math.round(sum / cpus.length * 10) / 10, maxV = Math.max.apply(null, cpus);
    cpuReadout.textContent = 'Frame ' + (sel + 1) + ': min ' + minV.toFixed(1) + '%  mean ' + mean.toFixed(1) + '%  max ' + maxV.toFixed(1) + '%' + (best >= 0 ? '  most loaded: logical CPU ' + best : '') + '.';
  }
  if (cpuSampled) {
    cpuTitle.textContent = 'Logical CPUs (' + cpuRows + '): one row per logical processor, load 0-100 % over the frame timeline (blue idle, red busy)';
    cpuCanvas.addEventListener('pointerdown', function (e) {
      e.preventDefault(); leaveLabel();
      var r = cpuCanvas.getBoundingClientRect();
      if (!(r.width > 1)) { return; }
      setSel(Math.round((e.clientX - r.left) / r.width * (n - 1)));
    });
  } else {
    cpuwrap.className = 'off';
    cpuCanvas.style.display = 'none';
  }
  function render() {
    var f = frames[sel];
    if (cpuSampled) { drawCpus(); }
    renderCpuReadout();
    line.setAttribute('x1', gx(sel).toFixed(1));
    line.setAttribute('x2', gx(sel).toFixed(1));
    legend.innerHTML = metrics.map(function (m) {
      return '<span class=sw style="background:' + m.color + '"></span>' + m.label + ': <b>' + valueText(f, m) + '</b>';
    }).join('<br>');
    readout.textContent = 'frame ' + (sel + 1) + '/' + n + '   t=' + (f.tMs != null ? f.tMs : sel * Math.round(1000 / (model.fps || 12))) + 'ms';
    root.setAttribute('data-selected-index', String(sel));
    if (img.getAttribute('src') !== (f.imageSrc || '')) { img.setAttribute('src', f.imageSrc || ''); }
  }
  function setSel(i) {
    if (i < 0) { i = 0; } if (i >= n) { i = n - 1; } if (i !== sel) { sel = i; }
    // a selected marker stays selected only while the reference line is on it
    if (selected && selected.m.frameIndex !== sel) { selected = null; renderList(); }
    render();
  }

  function frameFromClientX(clientX) {
    var r = svg.getBoundingClientRect();
    if (!(r.width > 1)) { return sel; }
    var vbx = (clientX - r.left) * (VW / r.width);
    var frac = (vbx - PADL) / (VW - PADL - PADR);
    return Math.round(frac * (n - 1));
  }

  // --- markers (LBA-REQ-114, LBA-REQ-115): added on purpose at the reference line, listed under the timeline,
  // removed at once with Undo. The nearest-frame grab mirrors resolveMarkerImageGrab for seeded markers without one.
  function tMsOf(i) { var f = frames[i]; return f && f.tMs != null ? f.tMs : i * frameMs; }
  function grabNearestImage(instantMs) {
    var best = null;
    for (var i = 0; i < n; i++) {
      var tm = tMsOf(i), d = Math.abs(tm - instantMs);
      if (best === null || d < best.d || (d === best.d && tm < best.tm)) { best = { d: d, i: i, tm: tm, img: frames[i].imageSrc || null }; }
    }
    if (best === null) { return { nearestFrameIndex: null, deltaMs: null, admitted: false, imageSrc: null }; }
    var admitted = best.d <= TOL;
    return { nearestFrameIndex: best.i, deltaMs: best.d, admitted: admitted, imageSrc: admitted ? best.img : null };
  }
  function post(msg) { if (vscode) { try { vscode.postMessage(msg); } catch (_) {} } }
  function frameText(m) { return 'frame ' + ((m.frameIndex | 0) + 1); }
  function leaveLabel() { if (document.activeElement === labelInput) { labelInput.blur(); } }
  function selectMarker(entry) {
    setSel(entry.m.frameIndex | 0);
    selected = entry;
    renderMarkReadout(entry.m);
    renderList();
  }
  function drawMarkerPin(entry) {
    var m = entry.m;
    var x = gx(m.frameIndex);
    var pin = document.createElementNS(svgNs, 'polygon');
    pin.setAttribute('points', (x - 5).toFixed(1) + ',0 ' + (x + 5).toFixed(1) + ',0 ' + x.toFixed(1) + ',11');
    pin.setAttribute('fill', (m.imageGrab && m.imageGrab.admitted) ? '#ffb020' : '#8a8a8a');
    pin.setAttribute('vector-effect', 'non-scaling-stroke');
    pin.setAttribute('class', 'fc-marker');
    pin.setAttribute('data-frame', String(m.frameIndex));
    pin.setAttribute('data-marker-id', String(m.id));
    // a pin selects its marker; it does not start a scrub
    pin.addEventListener('pointerdown', function (e) { e.stopPropagation(); e.preventDefault(); leaveLabel(); selectMarker(entry); });
    svg.appendChild(pin);
    entry.pin = pin;
  }
  function renderMarkReadout(m) {
    var g = m.imageGrab || {};
    markreadout.className = 'on';
    markreadout.textContent = 'marker @frame ' + ((m.frameIndex | 0) + 1) + '  t=' + Math.round(m.instantMs) + 'ms  image ' +
      (g.admitted ? '\\u2713 \\u0394' + Math.round(g.deltaMs) + 'ms' : '\\u2014 outside ' + TOL + 'ms') +
      (m.label ? '  ' + m.kind + ': ' + m.label : '');
  }
  // time order; markers at one instant (the 1.6.7 twins) keep their stored order as separate rows
  function sortedEntries() {
    return markers.slice().sort(function (a, b) { return (a.m.instantMs - b.m.instantMs) || (markers.indexOf(a) - markers.indexOf(b)); });
  }
  function renderList() {
    while (list.firstChild) { list.removeChild(list.firstChild); }
    sortedEntries().forEach(function (entry) {
      var m = entry.m;
      var row = document.createElement('li');
      row.setAttribute('data-marker-id', String(m.id));
      row.setAttribute('data-frame', String(m.frameIndex));
      if (entry === selected) { row.className = 'sel'; }
      [['f', frameText(m)], ['t', 't=' + Math.round(m.instantMs) + 'ms'], ['k', String(m.kind)], ['l', m.label || '']].forEach(function (cell) {
        var span = document.createElement('span');
        span.className = cell[0];
        span.textContent = cell[1];
        row.appendChild(span);
      });
      var x = document.createElement('button');
      x.type = 'button';
      x.className = 'x';
      x.textContent = '\\u00d7';
      x.title = 'Remove this marker';
      x.setAttribute('aria-label', 'Remove marker at ' + frameText(m));
      x.addEventListener('click', function (e) { e.stopPropagation(); removeMarker(entry); });
      row.appendChild(x);
      row.addEventListener('click', function () { selectMarker(entry); });
      list.appendChild(row);
    });
    markers.forEach(function (entry) { if (entry.pin) { entry.pin.setAttribute('class', entry === selected ? 'fc-marker sel' : 'fc-marker'); } });
    root.setAttribute('data-marker-count', String(markers.length));
    root.setAttribute('data-selected-marker', selected ? String(selected.m.id) : '');
  }
  function addMarker(m, stored) {
    var entry = { m: m, stored: stored, pin: null };
    markers.push(entry);
    drawMarkerPin(entry);
    root.setAttribute('data-last-marker-frame', String(m.frameIndex));
    root.setAttribute('data-last-marker-admitted', String(!!(m.imageGrab && m.imageGrab.admitted)));
    return entry;
  }
  function updateLabelLeft() {
    var left = LABEL_MAX - labelInput.value.trim().length;
    labelLeft.className = left < 0 ? 'over' : '';
    labelLeft.textContent = left < 0 ? (-left) + ' characters over the limit of ' + LABEL_MAX : left + ' characters left';
  }
  function pendingRemovalList() {
    return Object.keys(pendingRemovals).map(function (key) { return pendingRemovals[key]; });
  }
  // an id in the Undo history stays taken, so Undo never brings back a second marker with a new marker's id
  function hasMarkerId(id) {
    var held = markers.concat(removals.map(function (r) { return r.entry; }), pendingRemovalList().map(function (r) { return r.entry; }), restoring ? [restoring.entry] : []);
    for (var k = 0; k < held.length; k++) { if (held[k].m.id === id) { return true; } }
    return false;
  }
  // takes a marker off the timeline and the list
  function unlist(entry) {
    var index = markers.indexOf(entry);
    if (index < 0) { return -1; }
    markers.splice(index, 1);
    if (entry.pin && entry.pin.parentNode) { entry.pin.parentNode.removeChild(entry.pin); }
    entry.pin = null;
    if (selected === entry) { selected = null; }
    return index;
  }
  // LBA-REQ-114: one user-marker exactly at the reference line (that frame, its tMs, its image), with the trimmed label.
  // It is shown at once; the host answers whether capture.json stored it.
  function addAtLine() {
    var label = labelInput.value.trim();
    if (label.length > LABEL_MAX) {
      labelLeft.className = 'over';
      labelLeft.textContent = 'Label refused: ' + label.length + ' characters; the limit is ' + LABEL_MAX + '.';
      return;
    }
    var instantMs = tMsOf(sel);
    for (var k = 0; k < markers.length; k++) {
      var had = markers[k].m;
      // #138: the same marker again would be an exact twin; select the one already there
      if (had.kind === USER_KIND && had.instantMs === instantMs && had.frameIndex === sel && (had.label || '') === label) {
        labelInput.value = ''; updateLabelLeft(); selectMarker(markers[k]); return;
      }
    }
    var id;
    do { markerSeq += 1; id = 'm-' + Math.round(instantMs) + '-' + markerSeq; } while (hasMarkerId(id));
    var m = { id: id, instantMs: instantMs, frameIndex: sel, kind: USER_KIND };
    if (label) { m.label = label; }
    m.imageGrab = { nearestFrameIndex: sel, deltaMs: 0, admitted: true, imageSrc: frames[sel].imageSrc || null };
    var entry = addMarker(m, m);
    labelInput.value = '';
    updateLabelLeft();
    selectMarker(entry);
    failure = null;
    showUndo();
    if (vscode) {
      addSeq += 1;
      pendingAdds[addSeq] = entry;
      post({ type: 'frame-marker', marker: m, add: addSeq });
    }
  }
  // the toast: a removal or an Undo waiting for the host, else what the host last could not do, else the removal
  // Undo brings back next
  function showUndo() {
    var pending = pendingRemovalList();
    var last = removals[removals.length - 1];
    var text = '';
    undoBtn.disabled = true;
    if (pending.length) { text = 'Removing marker at ' + frameText(pending[pending.length - 1].entry.m) + ': '; }
    else if (restoring) { text = 'Restoring marker at ' + frameText(restoring.entry.m) + '\\u2026 '; }
    else if (failure) { text = failure.text; undoBtn.disabled = !failure.removal || failure.removal !== last; }
    else if (last) { text = 'Removed marker at ' + frameText(last.entry.m) + ': '; undoBtn.disabled = false; }
    else { undoBtn.disabled = false; }
    toast.className = text ? 'on' : '';
    toastText.textContent = text;
  }
  // LBA-REQ-115: a removal happens at once and offers Undo instead of a confirmation. Undo is offered once the host
  // names the index the marker had in capture.json, which differs from its place here after an edit elsewhere (MCP).
  function removeMarker(entry) {
    var index = unlist(entry);
    if (index < 0) { return; }
    failure = null;
    var removal = { entry: entry, index: index, hostIndex: index };
    if (vscode) {
      removalSeq += 1;
      pendingRemovals[removalSeq] = removal;
      post({ type: 'frame-marker-removed', marker: entry.stored, removal: removalSeq });
    } else {
      removals.push(removal);
    }
    showUndo();
    renderList();
  }
  // the host's answer to a removal: the index capture.json had the marker at; null when it no longer held it (removed
  // elsewhere, or never stored because its add failed), which leaves nothing to put back; or failed when capture.json
  // could not be read or written and still holds the marker, which then comes back here too, unless its add failed
  function removalAcknowledged(msg) {
    var removal = pendingRemovals[msg.removal];
    if (!removal) { return; }
    delete pendingRemovals[msg.removal];
    if (typeof msg.failed === 'string') {
      if (!removal.entry.unstored) {
        markers.splice(Math.min(removal.index, markers.length), 0, removal.entry);
        drawMarkerPin(removal.entry);
        failure = { text: 'Could not remove marker at ' + frameText(removal.entry.m) + ' (' + msg.failed + '); it is still stored. ' };
        renderList();
      }
    } else if (typeof msg.index === 'number') {
      removal.hostIndex = msg.index;
      removals.push(removal);
    }
    showUndo();
  }
  // puts a removed marker back at its place in the list and selects it
  function putBack(removal) {
    markers.splice(Math.min(removal.index, markers.length), 0, removal.entry);
    drawMarkerPin(removal.entry);
    showUndo();
    selectMarker(removal.entry);
  }
  // Undo / Ctrl+Z: the latest removal, once no removal or Undo waits for the host. With the host, the marker comes
  // back only when the host has put it back in capture.json, at the index it gave for the removal.
  function undoRemoval() {
    if (pendingRemovalList().length || restoring) { return; }
    var last = removals.pop();
    if (!last) { return; }
    failure = null;
    if (!vscode) { putBack(last); return; }
    restoreSeq += 1;
    last.restore = restoreSeq;
    restoring = last;
    showUndo();
    post({ type: 'frame-marker-restored', marker: last.entry.stored, index: last.hostIndex, restore: restoreSeq });
  }
  // the host's answer to an Undo: capture.json holds the marker again (index null: it already did), so it comes back
  // here; or failed when capture.json could not be read or written, which leaves the marker removed and its removal
  // back on top of the Undo history, so Undo can try again
  function restoreAcknowledged(msg) {
    var removal = restoring;
    if (!removal || msg.restore !== removal.restore) { return; }
    restoring = null;
    if (typeof msg.failed === 'string') {
      removals.push(removal);
      failure = { text: 'Could not restore marker at ' + frameText(removal.entry.m) + ' (' + msg.failed + '); it is still removed. ', removal: removal };
      showUndo();
      return;
    }
    putBack(removal);
  }
  // the host's answer to an added marker: failed when capture.json did not store it (it could not be read or written,
  // the host refused the label, or it holds an exact twin): the marker leaves the page, and its label goes back into
  // the label field when the field is empty
  function addAcknowledged(msg) {
    var entry = pendingAdds[msg.add];
    if (!entry) { return; }
    delete pendingAdds[msg.add];
    if (typeof msg.failed !== 'string') { return; }
    entry.unstored = true;
    if (unlist(entry) >= 0) { renderList(); }
    if (labelInput.value === '' && entry.m.label) { labelInput.value = entry.m.label; updateLabelLeft(); }
    failure = { text: 'Could not add marker at ' + frameText(entry.m) + ' (' + msg.failed + '); it is not stored. ' };
    showUndo();
  }
  // [ and ]: the previous or next marker in time order (from the selected one, else from the reference line)
  function stepMarker(dir) {
    var order = sortedEntries();
    var next = null;
    var at = selected ? order.indexOf(selected) : -1;
    if (at >= 0) { next = order[at + dir] || null; }
    else {
      for (var k = 0; k < order.length; k++) {
        var cand = order[dir > 0 ? k : order.length - 1 - k];
        if (dir > 0 ? cand.m.frameIndex > sel : cand.m.frameIndex < sel) { next = cand; break; }
      }
    }
    if (next) { selectMarker(next); }
  }

  // LBA-REQ-114: a click or a drag on the timeline only moves the reference line; it never adds a marker
  var dragging = false;
  svg.addEventListener('pointerdown', function (e) {
    dragging = true;
    leaveLabel();
    try { svg.setPointerCapture(e.pointerId); } catch (_) {}
    setSel(frameFromClientX(e.clientX)); e.preventDefault();
  });
  svg.addEventListener('pointermove', function (e) {
    if (!dragging) { return; }
    setSel(frameFromClientX(e.clientX));
  });
  function endGesture() { dragging = false; }
  svg.addEventListener('pointerup', endGesture);
  svg.addEventListener('pointercancel', endGesture);
  svg.addEventListener('lostpointercapture', endGesture);
  addBtn.addEventListener('click', function () { addAtLine(); });
  undoBtn.addEventListener('click', function () { undoRemoval(); });
  window.addEventListener('message', function (e) {
    var msg = e.data;
    if (!msg) { return; }
    if (msg.type === 'frame-marker-removal') { removalAcknowledged(msg); }
    else if (msg.type === 'frame-marker-restore') { restoreAcknowledged(msg); }
    else if (msg.type === 'frame-marker-add') { addAcknowledged(msg); }
  });
  labelInput.addEventListener('input', updateLabelLeft);
  document.addEventListener('keydown', function (e) {
    // while the label field has focus every key edits the field; only Enter adds the marker
    if (e.target === labelInput) {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addAtLine(); }
      return;
    }
    var plain = !(e.ctrlKey || e.metaKey || e.altKey);
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
      if (!removals.length) { return; }
      undoRemoval();
    }
    else if (e.key === 'ArrowLeft') { setSel(sel - 1); }
    else if (e.key === 'ArrowRight') { setSel(sel + 1); }
    else if (e.key === 'Home') { setSel(0); }
    else if (e.key === 'End') { setSel(n - 1); }
    else if (plain && (e.key === 'm' || e.key === 'M')) { addAtLine(); }
    else if (plain && (e.key === 'Delete' || e.key === 'Backspace')) {
      if (!selected) { return; }
      removeMarker(selected);
    }
    else if (plain && e.key === '[') { stepMarker(-1); }
    else if (plain && e.key === ']') { stepMarker(1); }
    else { return; }
    e.preventDefault();
  });

  // pre-seeded markers, in capture.json order; each keeps the marker as stored, which a removal posts back. An entry
  // that is not an object is not a marker: it is not shown, so it cannot be posted for removal.
  (model.markers || []).forEach(function (mk) {
    if (!mk || typeof mk !== 'object') { return; }
    markerSeq += 1;
    var inst = mk.instantMs != null ? mk.instantMs : (mk.frameIndex != null ? tMsOf(mk.frameIndex) : 0);
    var grab = mk.imageGrab ? mk.imageGrab : grabNearestImage(inst);
    var fi = mk.frameIndex != null ? mk.frameIndex : (grab.nearestFrameIndex == null ? 0 : grab.nearestFrameIndex);
    addMarker({ id: mk.id || ('m-seed-' + markerSeq), instantMs: inst, frameIndex: fi, kind: mk.kind || 'seed', label: typeof mk.label === 'string' ? mk.label : undefined, imageGrab: grab }, mk);
  });
  renderList();
  updateLabelLeft();
  if (markers.length) { renderMarkReadout(markers[markers.length - 1].m); }

  render();
})();
`;

/**
 * Build the frame-correlator document.
 * @param {object} model { title, fps, frames:[{index,tMs,imageSrc, cpuPct?,ramMb?,diskPct?, counters?:{key:number}}],
 *   selectedIndex, counterKeys?:string[], markers?:[{id?,instantMs?,frameIndex?,kind?,label?,imageGrab?}], markerToleranceMs? }
 *   (frames may carry gpus:[{index,utilizationPct,memoryUsedMb,powerW,temperatureC?,memoryTotalMb?}] -> per-GPU
 *   indicators; gpuQueryFallback?:{fields,reason} names the fields nvidia-smi rejected; gpuSeries?:[{index,reported,
 *   memoryTotalMb}] says what each GPU reported over all its samples, which decides "not reported" and the total;
 *   frames may carry cpus:[number|null,...], the load of each logical processor at that frame (cpuCount: how many
 *   the host has), which draws the logical-CPU strip under the curves; without it the strip says the capture did
 *   not sample logical CPUs)
 *   -- frames carrying a v2 `counters` object plot the performance-counter curves (counterKeys selects/orders which,
 *   else a curated default subset); legacy flat {cpuPct,ramMb,diskPct} frames still plot CPU/RAM/disk (back-compat).
 *   The timeline only scrubs (LBA-REQ-114). "Add marker", Enter in the label field or M adds a `user-marker` at the
 *   reference line (that frame, its tMs, its image) with the trimmed label (at most maxMarkerLabelLength, 80 default,
 *   the host's MAX_MARKER_LABEL_LENGTH), shows it at once and posts { type:'frame-marker', marker, add } with a request
 *   number. The host answers { type:'frame-marker-add', add, failed? }; with failed (capture.json could not be read or
 *   written, the label was refused, or capture.json holds an exact twin) the marker leaves the page, its label goes
 *   back into an empty label field, and the toast says "Could not add marker at frame N (reason); it is not stored."
 *   The marker list removes a marker at once (x, Delete, Backspace) and posts { type:'frame-marker-removed', marker,
 *   removal } with a request number; the host answers { type:'frame-marker-removal', removal, index, failed? } with
 *   the index capture.json had the marker at (null when it held none; with failed the marker comes back, unless its
 *   add failed). Only then can Undo or Ctrl+Z take the latest removal back: they post { type:'frame-marker-restored',
 *   marker, index, restore } with that index and a request number and show "Restoring marker at frame N…" with Undo
 *   disabled. The host answers { type:'frame-marker-restore', restore, index, failed? } (index: where capture.json
 *   got the marker back, null when it already held it). The marker is shown again only then; with failed it stays
 *   removed, its removal goes back on top of the Undo history and the toast says "Could not restore marker at frame
 *   N (reason); it is still removed." with Undo enabled, to try again (LBA-REQ-115). Without the host (no
 *   acquireVsCodeApi) nothing is posted and Undo restores at once. Ids waiting for an answer or in the Undo history
 *   are never given to a new marker. Seeded markers without an imageGrab grab the
 *   nearest frame image only within markerToleranceMs (200 default).
 * @param {string} nonce per-load CSP nonce
 * @param {string} cspSource the webview.cspSource (so the frame <img> can load VM-local webview URIs)
 * @returns {string} self-contained HTML
 */
export function buildFrameCorrelatorHtml(model, nonce, cspSource) {
  const src = cspSource || '';
  const normalized = {
    title: (model && model.title) || 'LabVIEW launch \u2014 frame correlator',
    fps: (model && model.fps) || 12,
    selectedIndex: model && typeof model.selectedIndex === 'number' ? model.selectedIndex : 0,
    frames: Array.isArray(model && model.frames) ? model.frames : [],
    markers: Array.isArray(model && model.markers) ? model.markers : [],
    markerToleranceMs: model && typeof model.markerToleranceMs === 'number' ? model.markerToleranceMs : 200,
    maxMarkerLabelLength: model && Number.isInteger(model.maxMarkerLabelLength) && model.maxMarkerLabelLength > 0 ? model.maxMarkerLabelLength : 80,
    counterKeys: Array.isArray(model && model.counterKeys) ? model.counterKeys : [],
    diskNames: Array.isArray(model && model.diskNames) ? model.diskNames : [],
    cpuCount: model && typeof model.cpuCount === 'number' && model.cpuCount > 0 ? Math.floor(model.cpuCount) : undefined,
    ...(model && model.gpuQueryFallback && Array.isArray(model.gpuQueryFallback.fields) ? { gpuQueryFallback: model.gpuQueryFallback } : {}),
    ...(model && Array.isArray(model.gpuSeries) ? { gpuSeries: model.gpuSeries } : {}),
  };
  const csp =
    "default-src 'none'; " +
    `img-src ${src} data:; ` +
    "style-src 'unsafe-inline'; " +
    `script-src 'nonce-${nonce}'; ` +
    "font-src 'none';";
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${esc(normalized.title)}</title>
    <style nonce="${nonce}">${STYLE}</style>
  </head>
  <body>
    <div id="fc-root">
      <div id="fc-graphwrap">
        <div id="fc-legend"></div>
        <div id="fc-readout"></div>
        <div id="fc-hint">Drag the red line or press \u2190 \u2192 Home End to scrub; a click only moves the line. Add marker (or Enter in the label field, or M) marks the frame under the line. [ ] go to the previous or next marker; Delete removes the selected one; Ctrl+Z undoes. The frame below is the captured screenshot at that instant.</div>
        <div id="fc-markreadout"></div>
      </div>
      <div id="fc-cpuwrap">
        <div id="fc-cputitle">Logical CPUs</div>
        <canvas id="fc-cpus" aria-label="Load of each logical processor over the frame timeline"></canvas>
        <div id="fc-cpureadout"></div>
      </div>
      <div id="fc-markerbar">
        <div id="fc-markerctl">
          <input id="fc-label" type="text" placeholder="Marker label (optional)" aria-label="Marker label" autocomplete="off" spellcheck="false" />
          <span id="fc-label-left" aria-live="polite"></span>
          <button id="fc-add" type="button" title="Add a marker at the red line (Enter in the label field, or M)">Add marker</button>
          <span id="fc-toast" role="status"><span id="fc-toast-text"></span><button id="fc-undo" type="button" title="Put the last removed marker back (Ctrl+Z)">Undo</button></span>
        </div>
        <ul id="fc-markerlist" aria-label="Markers"></ul>
      </div>
      <div id="fc-framewrap"><img id="fc-img" alt="captured screenshot at the scrubbed frame" /></div>
    </div>
    <script id="fc-model" type="application/json" nonce="${nonce}">${island(normalized)}</script>
    <script nonce="${nonce}">${SCRIPT}</script>
  </body>
</html>`;
}
