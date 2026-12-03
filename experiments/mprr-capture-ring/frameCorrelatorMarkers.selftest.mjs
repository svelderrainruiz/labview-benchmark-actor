// Self-test for the frame-correlator MARKER wiring (LBA-REQ-114, LBA-REQ-115; the image grab of LBA-REQ-011).
//
// Browser-free: asserts the built document embeds the marker runtime (Add marker at the reference line, the marker
// list, removal with Undo) and its controls, carries the label limit and pre-seeded markers in the model island, and
// anchors the nearest-image grab the runtime mirrors against the AUTHORITATIVE frameMarkers.mjs primitive
// (resolveMarkerImageGrab). The LIVE behavior (a real click or drag only scrubs; Add marker, Enter and M add one
// marker at the line; x, Delete and Undo remove and restore) is proven by the committed Playwright receipt
// (frameCorrelatorMarkers.playwright.cjs). Deterministic.
// Run: node frameCorrelatorMarkers.selftest.mjs  (exit 0 = all pass).

import assert from 'node:assert/strict';
import { buildFrameCorrelatorHtml } from './frame-correlator.mjs';
import { resolveMarkerImageGrab, DEFAULT_MARKER_TOLERANCE_MS } from '../resource-usage-correlation/frameMarkers.mjs';

let passed = 0;
const ok = (m) => { console.log(`  PASS  ${m}`); passed += 1; };
const islandOf = (html) => JSON.parse(html.match(/<script id="fc-model"[^>]*>([\s\S]*?)<\/script>/)[1].replace(/\\u003c/g, '<'));

const frames = [
  { index: 0, tMs: 0, cpuPct: 10, ramMb: 100, diskPct: 2, imageSrc: 'vscode-webview://x/f0.png' },
  { index: 1, tMs: 83, cpuPct: 40, ramMb: 130, diskPct: 8, imageSrc: 'vscode-webview://x/f1.png' },
  { index: 2, tMs: 167, cpuPct: 22, ramMb: 120, diskPct: 5, imageSrc: 'vscode-webview://x/f2.png' },
];

// --- built document embeds the marker runtime, its controls and the hint ---
{
  const html = buildFrameCorrelatorHtml({ title: 'markers', fps: 12, selectedIndex: 0, frames }, 'nonce-1', 'vscode-webview://x');
  for (const token of ['addAtLine', 'removeMarker', 'undoRemoval', 'stepMarker', 'grabNearestImage', 'data-marker-count', "type: 'frame-marker'", "type: 'frame-marker-removed'", "type: 'frame-marker-restored'", "'frame-marker-removal'", "'frame-marker-restore'", "'frame-marker-add'", "'user-marker'"]) {
    assert.ok(html.includes(token), `runtime must embed ${token}`);
  }
  for (const id of ['fc-markreadout', 'fc-label', 'fc-label-left', 'fc-add', 'fc-undo', 'fc-markerlist']) {
    assert.ok(html.includes(`id="${id}"`), `document has the #${id} control`);
  }
  assert.ok(/a click only moves the line/i.test(html) && /Add marker/.test(html) && /Ctrl\+Z undoes/.test(html), 'the hint says a click only scrubs and names Add marker and Undo');
  assert.ok(!/CLICK a spot to drop a marker/i.test(html), 'the hint no longer offers click-to-marker');
  ok('built document embeds the marker runtime, the label field, Add marker, the list, Undo and the hint');
}

// --- the label limit and pre-seeded markers are embedded in the model island ---
{
  const markers = [{ id: 'seed-a', frameIndex: 1, kind: 'seed' }];
  const html = buildFrameCorrelatorHtml({ title: 'seed', fps: 12, selectedIndex: 0, frames, markers, markerToleranceMs: 200, maxMarkerLabelLength: 80 }, 'nonce-2', '');
  const island = islandOf(html);
  assert.equal(island.markers.length, 1, 'seeded marker survives into the model island');
  assert.equal(island.markers[0].frameIndex, 1);
  assert.equal(island.markerToleranceMs, 200, 'tolerance carried into the runtime');
  assert.equal(island.maxMarkerLabelLength, 80, 'the label limit is carried into the runtime');
  assert.equal(islandOf(buildFrameCorrelatorHtml({ title: 'default', frames }, 'nonce-3', '')).maxMarkerLabelLength, 80, 'the label limit defaults to 80');
  assert.equal(islandOf(buildFrameCorrelatorHtml({ title: 'custom', frames, maxMarkerLabelLength: 12 }, 'nonce-4', '')).maxMarkerLabelLength, 12, 'a positive integer limit is kept');
  ok('pre-seeded markers, tolerance and the label limit are embedded in the model island');
}

// --- AUTHORITATIVE spec the runtime mirrors: nearest-image-within-tolerance grab ---
{
  const capFrames = frames.map((f) => ({ index: f.index, captureEpochMs: f.tMs, image: f.imageSrc }));
  const near = resolveMarkerImageGrab(90, capFrames, DEFAULT_MARKER_TOLERANCE_MS); // 7 ms from frame 1
  assert.equal(near.admitted, true, 'an instant near a frame grabs its image within tolerance');
  assert.equal(near.nearestFrameIndex, 1);
  assert.equal(near.imageRef, 'vscode-webview://x/f1.png');
  const far = resolveMarkerImageGrab(500, capFrames, 50); // >50 ms from any frame
  assert.equal(far.admitted, false, 'an instant far from every frame grabs NO image (never a wrong-frame image)');
  assert.equal(far.imageRef, null);
  ok('authoritative resolveMarkerImageGrab: within tolerance -> image, outside -> none');
}

console.log(`\nframeCorrelatorMarkers.selftest: ${passed}/${passed} checks passed`);