#!/usr/bin/env node
// record-release-agreement.selftest.mjs -- gated selftest for the release-agreement recorder (#419).
//
// Proves, over a throwaway fixture agreement file (never the committed one):
//   1. one call records a release entry that passes BOTH release gates (agreement + signed visual verdict);
//   2. the edit is MINIMAL -- every pre-existing line survives verbatim except the previous last entry's `}`
//      (which gains a trailing comma), and unrelated entries are byte-identical (no whole-file reformat);
//   3. it REFUSES to clobber an existing version;
//   4. it seeds an EMPTY releases map correctly;
//   5. it REFUSES a plane note citing a 64-hex value the signed verdict does not bind (#238), writing nothing,
//      and accepts notes citing the verdict's attestation digest and VSIX SHA-256.
// Run: `node tools/release-governance/record-release-agreement.selftest.mjs`.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordReleaseAgreement, insertReleaseEntry, buildReleaseEntry, unboundNoteDigests } from './record-release-agreement.mjs';
import { generateEnrolledKeypair, buildReviewerVerdict, signReviewerVerdict } from '../../experiments/handoff-beacon/reviewerVerdict.mjs';

const cases = [];
const ok = (name, fn) => cases.push({ name, fn });

const dir = mkdtempSync(join(tmpdir(), 'lba-record-agreement-'));
const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };

// A signed, enrolled reviewer verdict record for the fixture version (self-contained -- no real keys).
function makeSignedVerdict({ version, commit, extraEvidence = [] }) {
  const { publicKeyPem, privateKeyPem } = generateEnrolledKeypair();
  const reviewer = 'selftest-reviewer@example.com';
  const verdict = buildReviewerVerdict({
    target: { component: 'extension', version, commit, vsixSha256: 'a'.repeat(64) },
    verdict: 'pass', reviewer, station: 'WINDOWS_VM', notes: '',
    evidence: [{ kind: 'win-plane-validation', ref: `${version}@${commit.slice(0, 8)} winPlaneReady=true` }, ...extraEvidence],
    renderedAt: new Date().toISOString(),
  });
  const signOff = signReviewerVerdict(verdict, { privateKeyPem, reviewer, station: 'WINDOWS_VM' });
  return { record: { verdict, signOff }, allowlist: { [reviewer]: publicKeyPem } };
}

function fixtureDoc(releases = {}) {
  return {
    schema: 'release-agreement@v2',
    policy: 'selftest fixture',
    requiredPlanes: ['WIN', 'LINUX'],
    components: { extension: { releases } },
  };
}

// A committed prior release entry so the "append after last entry (minimal edit)" path is exercised.
const priorEntry = buildReleaseEntry({
  summary: 'prior 1.0.0 { with a brace in the note } to fool naive scanners',
  commit: 'b'.repeat(40), at: '2026-01-01T00:00:00.000Z',
  linuxNote: 'prior LINUX note', winNote: 'prior WIN note',
  visualReview: { verdict: { schema: 'x', verdict: 'pass', target: { version: '1.0.0' } } },
});

ok('records a release entry that passes both release gates (agreement + signed visual verdict)', () => {
  const { record, allowlist } = makeSignedVerdict({ version: '9.9.9', commit: 'c'.repeat(40) });
  const file = join(dir, 'agreement-a.json');
  const allowFile = join(dir, 'allowlist-a.json');
  const verdictFile = join(dir, 'visual-9.9.9.json');
  writeFileSync(file, `${JSON.stringify(fixtureDoc({ '1.0.0': priorEntry }), null, 2)}\n`);
  writeFileSync(allowFile, `${JSON.stringify(allowlist, null, 2)}\n`);
  writeFileSync(verdictFile, `${JSON.stringify(record, null, 2)}\n`);

  const report = recordReleaseAgreement({
    file, allowlist: allowFile, component: 'extension', version: '9.9.9', commit: 'c'.repeat(40),
    linuxNote: 'LINUX validated at 9.9.9', winNote: 'WIN validated at 9.9.9', visualVerdictPath: verdictFile,
    summary: 'selftest 9.9.9', at: '2026-08-05T00:00:00.000Z',
  });
  assert.equal(report.ok, true, `both gates must pass: ${JSON.stringify(report)}`);

  const doc = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(doc.components.extension.releases['9.9.9'].signoffs.WIN.agreed, true);
  assert.equal(doc.components.extension.releases['9.9.9'].signoffs.LINUX.agreed, true);
  assert.deepEqual(doc.components.extension.releases['9.9.9'].visualReview, record, 'visualReview embedded verbatim');
});

ok('the edit is minimal: every pre-existing line survives except the previous last entry gains a comma', () => {
  const { record, allowlist } = makeSignedVerdict({ version: '2.0.0', commit: 'd'.repeat(40) });
  const file = join(dir, 'agreement-b.json');
  const verdictFile = join(dir, 'visual-2.0.0.json');
  const before = `${JSON.stringify(fixtureDoc({ '1.0.0': priorEntry }), null, 2)}\n`;
  writeFileSync(file, before);
  writeFileSync(join(dir, 'allowlist-b.json'), `${JSON.stringify(allowlist, null, 2)}\n`);
  writeFileSync(verdictFile, `${JSON.stringify(record, null, 2)}\n`);

  recordReleaseAgreement({
    file, allowlist: join(dir, 'allowlist-b.json'), component: 'extension', version: '2.0.0', commit: 'd'.repeat(40),
    linuxNote: 'L', winNote: 'W', visualVerdictPath: verdictFile, at: '2026-08-05T00:00:00.000Z',
  });
  const after = readFileSync(file, 'utf8');

  const bLines = before.split('\n');
  const aLines = after.split('\n');
  // POSITIONAL minimal-edit proof: identical prefix, exactly one line changed (the previous last entry's `}`
  // gains a trailing comma), then the new block is inserted, and the tail is byte-identical -- i.e. no
  // reformatting of any unrelated entry.
  let i = 0;
  while (i < bLines.length && bLines[i] === aLines[i]) i += 1;
  assert.ok(i < bLines.length, 'files must differ (an entry was added)');
  assert.equal(`${bLines[i]},`, aLines[i], 'the first changed line only gains a trailing comma');
  assert.match(bLines[i], /^\s*}$/, 'that changed line is a closing brace (the previous last entry)');
  const tail = bLines.slice(i + 1);
  assert.deepEqual(aLines.slice(aLines.length - tail.length), tail, 'the tail after the insertion is byte-identical (no reformat)');
  assert.ok(after.includes('to fool naive scanners'), 'prior entry stays byte-identical');
});

ok('refuses to clobber an existing version entry', () => {
  const { record, allowlist } = makeSignedVerdict({ version: '1.0.0', commit: 'e'.repeat(40) });
  const file = join(dir, 'agreement-c.json');
  const verdictFile = join(dir, 'visual-clobber.json');
  writeFileSync(file, `${JSON.stringify(fixtureDoc({ '1.0.0': priorEntry }), null, 2)}\n`);
  writeFileSync(join(dir, 'allowlist-c.json'), `${JSON.stringify(allowlist, null, 2)}\n`);
  writeFileSync(verdictFile, `${JSON.stringify(record, null, 2)}\n`);
  assert.throws(() => recordReleaseAgreement({
    file, allowlist: join(dir, 'allowlist-c.json'), component: 'extension', version: '1.0.0', commit: 'e'.repeat(40),
    linuxNote: 'L', winNote: 'W', visualVerdictPath: verdictFile,
  }), /refusing to clobber/, 'must refuse to overwrite an existing version');
});

ok('seeds an EMPTY releases map correctly (valid JSON, entry present)', () => {
  const text = `${JSON.stringify(fixtureDoc({}), null, 2)}\n`;
  const entry = buildReleaseEntry({ summary: 's', commit: 'f'.repeat(40), at: 'now', linuxNote: 'L', winNote: 'W', visualReview: { verdict: { verdict: 'pass' } } });
  const out = insertReleaseEntry({ text, component: 'extension', version: '0.0.1', entry });
  const doc = JSON.parse(out);
  assert.deepEqual(doc.components.extension.releases['0.0.1'], entry, 'entry seeded into an empty releases map');
});

// The 3.1.0 values (#238): the attestation's digest field, and the SHA-256 of the attestation file's bytes.
const ATTESTATION_DIGEST = 'c6add2f1c797b974d0aff22d0c9eda9fafa1c0d441f77d185b27aa31262e6da5';
const ATTESTATION_FILE_SHA256 = '718a0c72c2068454e9723010c523dabf5271a0165bf75aebd409edad1b321aeb';

function attestationFixture(tag) {
  const { record, allowlist } = makeSignedVerdict({
    version: '3.2.0', commit: '1'.repeat(40), extraEvidence: [{ kind: 'attestation-sha256', ref: ATTESTATION_DIGEST }],
  });
  const file = join(dir, `agreement-${tag}.json`);
  const allowFile = join(dir, `allowlist-${tag}.json`);
  const verdictFile = join(dir, `visual-${tag}.json`);
  writeFileSync(file, `${JSON.stringify(fixtureDoc({ '1.0.0': priorEntry }), null, 2)}\n`);
  writeFileSync(allowFile, `${JSON.stringify(allowlist, null, 2)}\n`);
  writeFileSync(verdictFile, `${JSON.stringify(record, null, 2)}\n`);
  const args = { file, allowlist: allowFile, component: 'extension', version: '3.2.0', commit: '1'.repeat(40), visualVerdictPath: verdictFile, at: '2026-12-11T00:00:00.000Z' };
  return { file, args };
}

ok('refuses a note citing a digest the signed verdict does not bind, and writes nothing (#238)', () => {
  const { file, args } = attestationFixture('unbound');
  const before = readFileSync(file, 'utf8');
  const linuxNote = `Cross-plane corroboration run 1 and attestation ${ATTESTATION_FILE_SHA256} passed`;
  for (const dryRun of [false, true]) {
    assert.throws(
      () => recordReleaseAgreement({ ...args, linuxNote, winNote: 'W', dryRun }),
      (e) => e.message.includes(`the LINUX note cites ${ATTESTATION_FILE_SHA256}`) && e.message.includes(`attestation-sha256 is ${ATTESTATION_DIGEST}`),
      `must refuse the attestation file hash (dryRun=${dryRun})`,
    );
  }
  assert.throws(
    () => recordReleaseAgreement({ ...args, linuxNote: 'L', winNote: `staged ${'b'.repeat(64)}` }),
    /the WIN note cites b{64}, which the signed visual verdict does not bind/,
    'the WIN note is checked too',
  );
  assert.equal(readFileSync(file, 'utf8'), before, 'a refused record leaves the agreement file byte-identical');
});

ok('accepts notes citing the attestation digest and the VSIX SHA-256 the verdict binds (#238)', () => {
  const { file, args } = attestationFixture('bound');
  const report = recordReleaseAgreement({
    ...args,
    linuxNote: `Cross-plane corroboration run 1 and attestation ${ATTESTATION_DIGEST.toUpperCase()} passed; repro run 2 reproduced ${'a'.repeat(64)}`,
    winNote: `Offline Windows Sandbox staged exact VSIX SHA-256 ${'a'.repeat(64)}`,
  });
  assert.equal(report.ok, true, `both gates must pass: ${JSON.stringify(report)}`);
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).components.extension.releases['3.2.0'], 'entry recorded');
});

ok('checks a digest however it is delimited: underscores, an 0x prefix or a file name (#238)', () => {
  const visualReview = { verdict: { evidence: [{ kind: 'attestation-sha256', ref: ATTESTATION_DIGEST }], target: { vsixSha256: 'a'.repeat(64) } } };
  const wrapped = (hex) => [`attestation_${hex}.json`, `_${hex}_`, `0x${hex}`, `sha256:${hex};`];
  for (const note of wrapped(ATTESTATION_FILE_SHA256)) {
    assert.equal(unboundNoteDigests({ notes: { LINUX: note }, visualReview }).length, 1, `must refuse ${note}`);
  }
  for (const note of [...wrapped(ATTESTATION_DIGEST), ...wrapped('A'.repeat(64))]) {
    assert.deepEqual(unboundNoteDigests({ notes: { WIN: note }, visualReview }), [], `must accept ${note}`);
  }
  assert.deepEqual(unboundNoteDigests({ notes: { LINUX: `sha512 ${'c'.repeat(128)}` }, visualReview }), [], 'a longer hex run is not a 64-hex digest');
});

let n = 0;
try {
  for (const c of cases) { c.fn(); n += 1; console.log(`ok ${n} - ${c.name}`); }
  console.log(`# record-release-agreement selftest ${n}/${cases.length} passed`);
} finally {
  cleanup();
}
if (n !== cases.length) process.exit(1);
