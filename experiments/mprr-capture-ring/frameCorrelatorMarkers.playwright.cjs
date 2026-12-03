/**
 * Real-pointer and real-keyboard proof for the frame-correlator MARKERS (LBA-REQ-114, LBA-REQ-115).
 * Mirrors experiments/dashboard-slider/scrubberInteraction.playwright.cjs: it builds the SHIPPED document from
 * frame-correlator.mjs and drives REAL Chromium pointer and key events to prove the user-facing behavior --
 *   - a CLICK, a DRAG and a DOUBLE-CLICK on the timeline only move the reference line; none adds a marker;
 *   - Add marker adds one `user-marker` at the reference-line frame with the trimmed label, and posts
 *     { type:'frame-marker', marker, add } to the host (stubbed acquireVsCodeApi); Enter in the label field and M do the same;
 *   - while the label field has focus, M and [ are typed into it; a label over 80 characters is refused;
 *   - [ and ] select the previous and next marker; x, Delete and Backspace remove the selected marker at once and post
 *     { type:'frame-marker-removed', removal }; the stubbed host answers with the marker's index in its stored list, and
 *     Undo and Ctrl+Z post { type:'frame-marker-restored', index, restore } with that index, even after an edit
 *     elsewhere shifted the stored list, and put the marker back once the host answers that it stored it;
 *   - Undo shows the marker again only once the host answered; when the host could not store it, the marker stays
 *     removed and Undo tries again; when the host could not store an added marker, it leaves the page and its label
 *     goes back into the label field.
 * Emits a receipt to fixtures/frame-correlator-markers-playwright-receipt.json (committed; a local gate replays it).
 *
 * Hosted CI stays browser-free -- this driver is NOT in package.json / npm test. Run with a cached Chromium:
 *   dir=$(mktemp -d); (cd "$dir" && npm init -y >/dev/null && npm i playwright >/dev/null)
 *   NODE_PATH="$dir/node_modules" node experiments/mprr-capture-ring/frameCorrelatorMarkers.playwright.cjs
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright');

let failures = 0;
const checks = [];
function check(name, cond, detail) {
  checks.push({ name, pass: !!cond, detail: detail || undefined });
  if (cond) { console.log('  ok   ' + name); } else { failures += 1; console.log('  FAIL ' + name + (detail ? '  -- ' + detail : '')); }
}

// Three distinct 1x1 PNGs (red / green / blue) so the scrubbed frame is byte-distinguishable per selection.
const IMG = [
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA0eEd6QAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYPhfDwAEhQGAiHqV/AAAAABJRU5ErkJggg=='
];

async function main() {
  const mod = await import(pathToFileURL(path.join(__dirname, 'frame-correlator.mjs')).href);
  const N = 13;
  const frames = [];
  for (let i = 0; i < N; i += 1) {
    frames.push({ index: i, tMs: Math.round((i * 1000) / 12), cpuPct: 10 + (i % 5) * 8, ramMb: 100 + i, diskPct: 2 + (i % 3), imageSrc: 'data:image/png;base64,' + IMG[i % IMG.length] });
  }
  const html = mod.buildFrameCorrelatorHtml({ title: 'Frame Correlator Marker Proof', fps: 12, selectedIndex: 0, frames, markerToleranceMs: 200, maxMarkerLabelLength: 80 }, 'proof-nonce-0001', '');

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1000, height: 720 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  // Inject a nonce'd host stub (CSP permits the matching nonce) so it runs BEFORE the runtime defines `vscode`,
  // proving the real postMessage path in a browser. Like the extension, the stub keeps the stored markers and
  // answers each add, removal and restore, a moment later: a removal with the index the marker had there, a restore
  // with the index it got (null when already stored). While window.__fail holds a reason it stores nothing and
  // answers each with that reason; while window.__hold is set it keeps its answers until window.__release().
  const stub = '<script nonce="proof-nonce-0001">window.__msgs=[];window.__stored=[];window.__fail=null;window.__hold=false;window.__held=[];'
    + 'var sameStored=function(a,b){return a.id===b.id&&a.kind===b.kind&&a.instantMs===b.instantMs&&a.frameIndex===b.frameIndex;};'
    + 'var answer=function(a){if(window.__hold){window.__held.push(a);}else{setTimeout(function(){window.postMessage(a,"*");},0);}};'
    + 'window.__release=function(){var h=window.__held;window.__held=[];h.forEach(function(a){window.postMessage(a,"*");});};'
    + 'window.acquireVsCodeApi=function(){return{postMessage:function(m){window.__msgs.push(m);var s=window.__stored;var f=window.__fail;var k;'
    + 'if(m.type==="frame-marker"){if(!f){s.push(m.marker);}answer(f?{type:"frame-marker-add",add:m.add,failed:f}:{type:"frame-marker-add",add:m.add});}'
    + 'else if(m.type==="frame-marker-restored"){var at=null;if(!f){var had=false;for(k=0;k<s.length;k++){if(sameStored(s[k],m.marker)){had=true;}}'
    + 'if(!had){at=Math.min(m.index,s.length);s.splice(at,0,m.marker);}}'
    + 'answer(f?{type:"frame-marker-restore",restore:m.restore,index:null,failed:f}:{type:"frame-marker-restore",restore:m.restore,index:at});}'
    + 'else if(m.type==="frame-marker-removed"){var i=-1;if(!f){for(k=0;k<s.length;k++){if(sameStored(s[k],m.marker)){i=k;break;}}if(i>=0){s.splice(i,1);}}'
    + 'answer(f?{type:"frame-marker-removal",removal:m.removal,index:null,failed:f}:{type:"frame-marker-removal",removal:m.removal,index:i>=0?i:null});}'
    + '},getState:function(){},setState:function(){}};};</script>';
  await page.setContent(html.replace('<body>', '<body>' + stub), { waitUntil: 'load' });

  const attr = (name) => page.evaluate((n) => document.getElementById('fc-root').getAttribute(n), name);
  const msgs = () => page.evaluate(() => (window.__msgs ? window.__msgs.slice() : []));
  const sel = () => page.evaluate(() => document.getElementById('fc-root').getAttribute('data-selected-index'));
  const count = () => attr('data-marker-count');
  const rows = () => page.locator('#fc-markerlist li').count();
  const settle = () => page.waitForTimeout(40);
  const box = await page.locator('#fc-graph').boundingBox();
  const at = (fx) => ({ x: box.x + box.width * fx, y: box.y + box.height * 0.5 });

  check('render: no markers initially', (await count()) === '0' && (await rows()) === 0, 'count=' + (await count()));

  // LBA-REQ-114: a click, a drag and a double-click on the timeline only move the reference line.
  const selStart = await sel();
  const c1 = at(0.30);
  await page.mouse.click(c1.x, c1.y);
  await settle();
  const selClick = await sel();
  check('a click moves the reference line', selClick !== selStart, selStart + ' -> ' + selClick);
  check('a click adds no marker', (await count()) === '0' && (await msgs()).length === 0);
  const d0 = at(0.30);
  const d1 = at(0.78);
  await page.mouse.move(d0.x, d0.y);
  await page.mouse.down();
  await page.mouse.move(d1.x, d1.y, { steps: 12 });
  await page.mouse.up();
  await settle();
  check('a drag scrubs the reference line', (await sel()) !== selClick, selClick + ' -> ' + (await sel()));
  check('a drag adds no marker', (await count()) === '0' && (await msgs()).length === 0);
  const c2 = at(0.45);
  await page.mouse.dblclick(c2.x, c2.y);
  await settle();
  check('a double-click adds no marker', (await count()) === '0' && (await msgs()).length === 0, 'count=' + (await count()));

  // Add marker: move the line with the arrow keys, type a label, press Add marker: one user-marker at that frame.
  const beforeArrows = Number(await sel());
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await settle();
  const lineFrame = Number(await sel());
  check('the arrow keys move the reference line', lineFrame === beforeArrows + 2 && (await count()) === '0', beforeArrows + ' -> ' + lineFrame);
  await page.fill('#fc-label', '  dialog opens  ');
  await page.click('#fc-add');
  await settle();
  let posted = await msgs();
  const first = posted[0] && posted[0].marker;
  check('Add marker adds exactly one marker', (await count()) === '1' && (await rows()) === 1 && posted.length === 1, 'count=' + (await count()));
  check('the marker is at the reference-line frame', !!first && first.frameIndex === lineFrame && first.instantMs === frames[lineFrame].tMs, JSON.stringify(first || null));
  check('the marker is a user-marker with the trimmed label', !!first && posted[0].type === 'frame-marker' && first.kind === 'user-marker' && first.label === 'dialog opens', JSON.stringify(first || null));
  check('the marker grabs the frame under the line', !!first && first.imageGrab && first.imageGrab.admitted === true && first.imageGrab.nearestFrameIndex === lineFrame && first.imageGrab.imageSrc === frames[lineFrame].imageSrc);
  check('the label field is cleared after Add marker', (await page.inputValue('#fc-label')) === '');

  // Keys typed in the label field edit the field; Enter adds the marker.
  const c3 = at(0.85);
  await page.mouse.click(c3.x, c3.y);
  await settle();
  const enterFrame = Number(await sel());
  await page.click('#fc-label');
  await page.keyboard.type('M[x');
  await settle();
  check('M and [ typed in the label field go into the label', (await page.inputValue('#fc-label')) === 'M[x' && (await count()) === '1');
  await page.keyboard.press('Enter');
  await settle();
  posted = await msgs();
  check('Enter in the label field adds a marker at the line', (await count()) === '2' && posted.length === 2 && posted[1].marker.frameIndex === enterFrame && posted[1].marker.label === 'M[x', JSON.stringify(posted[1] ? posted[1].marker : null));

  // An 81-character label is refused; 80 characters are accepted.
  await page.fill('#fc-label', 'x'.repeat(81));
  await page.click('#fc-add');
  await settle();
  check('a label over 80 characters is refused', (await count()) === '2' && (await msgs()).length === 2 && (await page.getAttribute('#fc-label-left', 'class')) === 'over');
  await page.fill('#fc-label', 'y'.repeat(80));
  await page.click('#fc-add');
  await settle();
  posted = await msgs();
  check('an 80-character label is accepted', (await count()) === '3' && posted.length === 3 && posted[2].marker.label === 'y'.repeat(80));

  // M with the focus outside the label field adds an unlabelled marker at the line.
  const c4 = at(0.12);
  await page.mouse.click(c4.x, c4.y);
  await settle();
  const mFrame = Number(await sel());
  await page.keyboard.press('m');
  await settle();
  posted = await msgs();
  check('M adds an unlabelled marker at the line', (await count()) === '4' && posted.length === 4 && posted[3].marker.frameIndex === mFrame && !('label' in posted[3].marker), JSON.stringify(posted[3] ? posted[3].marker : null));

  // [ and ] select the previous and next marker in time order.
  const order = posted.map((m) => m.marker).sort((a, b) => a.instantMs - b.instantMs);
  await page.keyboard.press(']');
  await settle();
  const afterNext = await attr('data-selected-marker');
  await page.keyboard.press('[');
  await settle();
  const afterPrev = await attr('data-selected-marker');
  check('] and [ select the next and previous marker', afterNext === order[1].id && afterPrev === order[0].id, afterNext + ' / ' + afterPrev);

  // x removes at once; Undo puts the marker back.
  await page.locator('#fc-markerlist li').first().locator('button.x').click();
  await settle();
  posted = await msgs();
  const removedMsg = posted[posted.length - 1];
  check('x removes the marker at once', (await count()) === '3' && (await rows()) === 3 && removedMsg.type === 'frame-marker-removed' && removedMsg.marker.id === order[0].id, JSON.stringify(removedMsg));
  check('the removal offers Undo', (await page.getAttribute('#fc-toast', 'class')) === 'on' && (await page.isVisible('#fc-undo')));
  await page.click('#fc-undo');
  await settle();
  posted = await msgs();
  const restoredMsg = posted[posted.length - 1];
  check('Undo puts the marker back at its index', (await count()) === '4' && restoredMsg.type === 'frame-marker-restored' && restoredMsg.marker.id === order[0].id && restoredMsg.index === 3, JSON.stringify({ type: restoredMsg.type, index: restoredMsg.index }));

  // Delete and Backspace remove the selected marker; Ctrl+Z restores the last removal first.
  await page.keyboard.press(']');
  await settle();
  const toDelete = await attr('data-selected-marker');
  await page.keyboard.press('Delete');
  await settle();
  await page.keyboard.press(']');
  await settle();
  const toBackspace = await attr('data-selected-marker');
  await page.keyboard.press('Backspace');
  await settle();
  posted = await msgs();
  check('Delete and Backspace remove the selected marker', (await count()) === '2' && posted[posted.length - 2].marker.id === toDelete && posted[posted.length - 1].marker.id === toBackspace, toDelete + ' / ' + toBackspace);
  await page.keyboard.press('Control+z');
  await settle();
  posted = await msgs();
  check('Ctrl+Z restores the last removal first', (await count()) === '3' && posted[posted.length - 1].type === 'frame-marker-restored' && posted[posted.length - 1].marker.id === toBackspace);

  // An agent removes the first stored marker elsewhere (MCP), so capture.json no longer matches the list's order: the
  // host answers the next removal with the marker's index in capture.json, and Undo restores it there.
  const elsewhere = await page.evaluate(() => { window.__stored.shift(); return window.__stored[0].id; });
  await page.locator('#fc-markerlist li[data-marker-id="' + elsewhere + '"] button.x').click();
  await settle();
  await page.click('#fc-undo');
  await settle();
  posted = await msgs();
  const elsewhereMsg = posted[posted.length - 1];
  const storedNow = await page.evaluate(() => window.__stored.map((m) => m.id));
  check('Undo restores at the index capture.json gave, after an edit elsewhere', elsewhereMsg.type === 'frame-marker-restored' && elsewhereMsg.marker.id === elsewhere && elsewhereMsg.index === 0 && storedNow[0] === elsewhere, JSON.stringify({ index: elsewhereMsg.index, storedNow }));

  // Undo waits for the host: the marker comes back only once the host answered that it stored it again.
  const shown = Number(await count());
  const waitId = await page.locator('#fc-markerlist li').first().getAttribute('data-marker-id');
  const toastNow = () => page.textContent('#fc-toast-text');
  const listed = (id) => page.locator('#fc-markerlist li[data-marker-id="' + id + '"]').count();
  await page.locator('#fc-markerlist li[data-marker-id="' + waitId + '"] button.x').click();
  await settle();
  await page.evaluate(() => { window.__hold = true; });
  await page.click('#fc-undo');
  await settle();
  const waiting = { count: await count(), toast: await toastNow(), undoDisabled: await page.isDisabled('#fc-undo'), listed: await listed(waitId), held: await page.evaluate(() => window.__held.length) };
  check('Undo waits for the host before the marker comes back', waiting.count === String(shown - 1) && waiting.listed === 0 && /^Restoring marker at frame \d+\u2026 $/.test(waiting.toast) && waiting.undoDisabled && waiting.held === 1, JSON.stringify(waiting));
  await page.evaluate(() => { window.__hold = false; window.__release(); });
  await settle();
  check('the marker comes back once the host stored it', (await count()) === String(shown) && (await listed(waitId)) === 1 && (await attr('data-selected-marker')) === waitId, 'count=' + (await count()));

  // A failed Undo keeps the marker removed and offers Undo again, which tries the restore again.
  await page.locator('#fc-markerlist li[data-marker-id="' + waitId + '"] button.x').click();
  await settle();
  await page.evaluate(() => { window.__fail = 'EPERM: operation not permitted'; });
  await page.click('#fc-undo');
  await settle();
  const failedUndo = { count: await count(), toast: await toastNow(), undoDisabled: await page.isDisabled('#fc-undo'), listed: await listed(waitId), stored: await page.evaluate((id) => window.__stored.some((m) => m.id === id), waitId) };
  check('a failed Undo keeps the marker removed and offers Undo again', failedUndo.count === String(shown - 1) && failedUndo.listed === 0 && !failedUndo.stored && !failedUndo.undoDisabled
    && /^Could not restore marker at frame \d+ \(EPERM: operation not permitted\); it is still removed\. $/.test(failedUndo.toast), JSON.stringify(failedUndo));
  await page.evaluate(() => { window.__fail = null; });
  await page.click('#fc-undo');
  await settle();
  check('Undo tries the failed restore again', (await count()) === String(shown) && (await listed(waitId)) === 1 && (await page.evaluate((id) => window.__stored.some((m) => m.id === id), waitId)), 'count=' + (await count()));

  // A failed add: the marker is shown at once, leaves the page when the host answers that it is not stored, and its
  // label goes back into the empty label field.
  await page.evaluate(() => { window.__fail = 'EPERM: operation not permitted'; window.__hold = true; });
  const addFrame = Number(await sel()) + 1;
  await page.fill('#fc-label', 'lost label');
  await page.click('#fc-add');
  await settle();
  const atOnce = { count: await count(), label: await page.inputValue('#fc-label') };
  await page.evaluate(() => { window.__hold = false; window.__release(); });
  await settle();
  const failedAdd = { atOnce, count: await count(), label: await page.inputValue('#fc-label'), toast: await toastNow(), stored: await page.evaluate(() => window.__stored.some((m) => m.label === 'lost label')) };
  check('a failed add takes the marker off and puts its label back', atOnce.count === String(shown + 1) && atOnce.label === '' && failedAdd.count === String(shown) && failedAdd.label === 'lost label' && !failedAdd.stored
    && failedAdd.toast === 'Could not add marker at frame ' + addFrame + ' (EPERM: operation not permitted); it is not stored. ', JSON.stringify(failedAdd));
  await page.evaluate(() => { window.__fail = null; });

  check('no page errors', pageErrors.length === 0, pageErrors.join('; '));

  await browser.close();

  const receipt = {
    schema: 'labview-benchmark-actor/frame-correlator-markers-receipt@v2',
    requirements: ['LBA-REQ-114', 'LBA-REQ-115'],
    testItems: ['T-114', 'T-115'],
    producedBy: process.platform === 'win32' ? 'WIN' : (process.env.CODESPACES ? 'CODESPACE' : 'LINUX'),
    engine: 'headless chromium (playwright)',
    producedAt: new Date().toISOString(),
    pass: failures === 0,
    frames: N,
    markerToleranceMs: 200,
    maxMarkerLabelLength: 80,
    checks
  };
  const out = path.join(__dirname, 'fixtures', 'frame-correlator-markers-playwright-receipt.json');
  fs.writeFileSync(out, JSON.stringify(receipt, null, 2) + '\n');
  console.log('\nwrote ' + out + '  pass=' + receipt.pass + '  (' + checks.filter((c) => c.pass).length + '/' + checks.length + ')');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });