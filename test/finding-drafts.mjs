// T-134 (LBA-REQ-134): File Findings from Run, host-free. A fake station result and a fake GitHub writer drive the
// real parser, the real draft-to-request mapping and the real filing pipeline; nothing reaches the network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  defaultTarget, draftFilingRequest, fileFindingsFromRun, findingFingerprint, findingsResultLines, parseFindingDrafts,
} = require('../out/findingDrafts.js');
const { fileWithConfirmation } = require('../out/issueFiling.js');
const { GitHubIssueWriteError, WRITE_TARGETS } = require('../out/githubIssueWriter.js');

let cases = 0;
const LBA = 'svelderrainruiz/labview-benchmark-actor';
const IE = 'labview-benchmark-actor-plugins/labview-icon-editor';
const AF = 'labview-benchmark-actor-plugins/actor-framework';
const DRS = 'labview-benchmark-actor-plugins/diadem-reviewer-station';

// The shared vectors, copied byte for byte from DRS v0.3.0 (commit 131506ef94d76cb9bb237913b04db831d6d60cde0ee60d1f3074c7d821810a80,
// test/fixtures/finding-fingerprint-vectors.json).
{
  const bytes = readFileSync(new URL('./fixtures/drs-finding-fingerprint-vectors.json', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), 'c8842abfc2d8c2f17b80714c2e1d1bf390b713d85d58fc7f527329cde0d4a4e2',
    'the vectors are DRS v0.3.0\'s, unchanged');
  const vectors = JSON.parse(bytes.toString('utf8'));
  assert.equal(vectors.schema, 'drs-finding-fingerprint-vectors@1');
  assert.ok(vectors.vectors.length > 0);
  for (const vector of vectors.vectors) {
    assert.equal(`drs-finding/v1|${vector.run_id}|${vector.kind}|${vector.locator}`, vector.input);
    assert.equal(findingFingerprint(vector.run_id, vector.kind, vector.locator), vector.fingerprint, vector.input);
  }
  cases++;
}

const RUN = 'run-00000000-0000-4000-8000-000000000134';
const env = { labview: '2025 Q3 64-bit', os: 'Windows', commit: '' };
const make = (kind, locator, extra = {}) => ({
  schema: 'drs-findings-draft@1', run_id: RUN, kind,
  ...(kind === 'trace-check' ? { verdict: 'fail' } : {}),
  title: `${kind} ${locator}`,
  body_markdown: kind === 'trace-check' ? 'Trace-check rule `dett-txt` reported `fail`.\n\nExport the DETT .txt.' : 'A sampled interval exceeded twice the median interval for this channel.',
  proposed_target: kind === 'trace-check' ? LBA : LBA,
  preselected: kind !== 'marker',
  locator,
  fingerprint: findingFingerprint(RUN, kind, locator),
  evidence: [{ kind, relative_time_s: 1.5, absolute_time: '2026-12-10T12:00:01.500000000Z', duration_s: kind === 'timing-gap' ? 0.25 : 0, step_id: 'ie/3/1/2', ni_test_id: '3' }],
  environment: env,
  ...extra,
});
const marker = make('marker', 'station-marker:0');
const gap = make('timing-gap', 'group:0|channel:1|sample:4');
const trace = make('trace-check', 'dett-txt|dett');
const line = (drafts, extra = {}) => JSON.stringify({ code: 0, drafts, ...extra });

// The station's success line parses; CRLF ends it, case of the run ID does not matter, and each draft is frozen.
{
  const drafts = parseFindingDrafts(`${line([marker, gap, trace])}\r\n`, RUN.toUpperCase());
  assert.equal(drafts.length, 3);
  assert.deepEqual(drafts.map((d) => d.kind), ['marker', 'timing-gap', 'trace-check']);
  assert.ok(Object.isFrozen(drafts) && Object.isFrozen(drafts[0]) && Object.isFrozen(drafts[0].evidence[0]));
  assert.deepEqual(parseFindingDrafts(line([]), RUN), []);
  // Lengths are code points, as in JSON Schema: 200 astral characters are a valid title.
  const astral = '\u{1F600}'.repeat(200);
  assert.equal(parseFindingDrafts(line([{ ...gap, title: astral }]), RUN)[0].title, astral);
  cases++;
}

// One draft outside the contract refuses the whole set.
const bad = [
  ['not one line', `${line([gap])}\n${line([])}`],
  ['empty', ''],
  ['not JSON', '{"code":0,'],
  ['refusal code', line([gap], { code: 4 })],
  ['extra top-level key', line([gap], { extra: 1 })],
  ['extra draft key', line([{ ...gap, extra: 1 }])],
  ['missing key', line([(({ environment, ...rest }) => rest)(gap)])],
  ['wrong schema', line([{ ...gap, schema: 'drs-findings-draft@2' }])],
  ['another run', line([{ ...gap, run_id: 'run-00000000-0000-4000-8000-000000000999', fingerprint: findingFingerprint('run-00000000-0000-4000-8000-000000000999', 'timing-gap', gap.locator) }])],
  ['malformed run ID', line([{ ...gap, run_id: 'synthetic-run' }])],
  ['wrong fingerprint', line([{ ...gap, fingerprint: '0000000000000000' }])],
  ['upper-case fingerprint', line([{ ...gap, fingerprint: gap.fingerprint.toUpperCase() }])],
  ['duplicate fingerprints', line([gap, gap])],
  ['marker preselected', line([{ ...marker, preselected: true }])],
  ['timing gap not preselected', line([{ ...gap, preselected: false }])],
  ['timing gap with verdict', line([{ ...gap, verdict: 'fail' }])],
  ['trace check without verdict', line([(({ verdict, ...rest }) => rest)(trace)])],
  ['trace check pass', line([{ ...trace, verdict: 'pass' }])],
  ['kind as an array', line([{ ...gap, kind: ['timing-gap'] }])],
  ['evidence kind as an array', line([{ ...gap, evidence: [{ ...gap.evidence[0], kind: [gap.evidence[0].kind] }] }])],
  ['locator of another kind', line([{ ...gap, locator: 'station-marker:0', fingerprint: findingFingerprint(RUN, 'timing-gap', 'station-marker:0') }])],
  ['DRS as proposed target', line([{ ...gap, proposed_target: DRS }])],
  ['ni as proposed target', line([{ ...gap, proposed_target: 'ni/labview-icon-editor' }])],
  ['empty title', line([{ ...gap, title: '' }])],
  ['title over 200', line([{ ...gap, title: 'x'.repeat(201) }])],
  ['body over 2000', line([{ ...gap, body_markdown: 'x'.repeat(2001) }])],
  ['evidence not an array', line([{ ...gap, evidence: {} }])],
  ['extra evidence key', line([{ ...gap, evidence: [{ ...gap.evidence[0], path: 'C:\\x' }] }])],
  ['local absolute time', line([{ ...gap, evidence: [{ ...gap.evidence[0], absolute_time: '2026-12-10T12:00:01.500' }] }])],
  ['negative duration', line([{ ...gap, evidence: [{ ...gap.evidence[0], duration_s: -1 }] }])],
  ['string time', line([{ ...gap, evidence: [{ ...gap.evidence[0], relative_time_s: '1.5' }] }])],
  ['bad step ID', line([{ ...gap, evidence: [{ ...gap.evidence[0], step_id: 'xx/1/2/3' }] }])],
  ['excerpt over 1000', line([{ ...trace, evidence: [{ ...trace.evidence[0], excerpt: 'x'.repeat(1001) }] }])],
  ['extra environment key', line([{ ...gap, environment: { ...env, machine: 'name' } }])],
  ['bad commit', line([{ ...gap, environment: { ...env, commit: 'xyz' } }])],
];
for (const [name, stdout] of bad) {
  assert.throws(() => parseFindingDrafts(stdout, RUN), /outside drs-findings-draft@1.*Nothing was filed/, name);
  cases++;
}

// Each draft maps to decision 7's evidence only, with the LBA and DRS versions.
{
  const context = { target: IE, run: { id: RUN, subject: 'labview-icon-editor', purpose: 'test' }, versions: { lba: '3.2.0', drs: 'v0.3.0' } };
  const gapRequest = draftFilingRequest(gap, context);
  assert.deepEqual(gapRequest, {
    target: IE, kind: 'timing-gap', title: gap.title, fingerprint: gap.fingerprint, run: context.run,
    evidence: {
      verdict: 'timing gap', description: 'A sampled interval exceeded twice the median interval for this channel.',
      stepIds: ['ie/3/1/2'], niTestIds: ['3'],
      times: [{ label: 'from capture start', value: '1.5 s' }, { label: 'UTC', value: '2026-12-10T12:00:01.500000000Z' }],
      durations: [{ label: 'duration', value: '0.25 s' }],
      environment: { labview: '2025 Q3 64-bit', os: 'Windows', lba: '3.2.0', drs: 'v0.3.0' },
    },
  });
  assert.equal(draftFilingRequest(marker, context).kind, 'station-marker');
  assert.equal(draftFilingRequest(marker, context).evidence.verdict, 'station marker');
  const traceRequest = draftFilingRequest({ ...trace, evidence: [{ ...trace.evidence[0], excerpt: 'Save dett.txt' }, { ...trace.evidence[0], step_id: 'ie/3/1/3' }] }, context);
  assert.equal(traceRequest.evidence.verdict, 'fail');
  assert.equal(traceRequest.evidence.description, 'Trace-check rule dett-txt reported fail. Export the DETT .txt.', 'one line, no Markdown code');
  assert.deepEqual(traceRequest.evidence.excerpts, [{ source: 'dett', text: 'Save dett.txt' }]);
  assert.deepEqual(traceRequest.evidence.stepIds, ['ie/3/1/2', 'ie/3/1/3'], 'step IDs are listed once each');
  assert.deepEqual(traceRequest.evidence.niTestIds, ['3']);
  assert.deepEqual(traceRequest.evidence.times.map((t) => t.label), ['from capture start 1', 'UTC 1', 'from capture start 2', 'UTC 2']);
  const io = draftFilingRequest({ ...trace, locator: 'iotrace-history-depth|iotrace', evidence: [{ ...trace.evidence[0], excerpt: 'x' }] }, context);
  assert.deepEqual(io.evidence.excerpts, [{ source: 'ni-io-trace', text: 'x' }]);
  const run = draftFilingRequest({ ...trace, locator: 'run-utc|run', evidence: [{ ...trace.evidence[0], excerpt: 'x' }] }, context);
  assert.equal(run.evidence.excerpts, undefined, 'an excerpt whose trace is unknown is not filed');
  cases++;
}

// Marker and timing drafts that DRS proposed to LBA default to the run's plugin repository; a trace check keeps LBA.
{
  assert.equal(defaultTarget(gap, 'actor-framework'), AF);
  assert.equal(defaultTarget(marker, 'labview-icon-editor'), IE);
  assert.equal(defaultTarget({ ...gap, proposed_target: IE }, 'actor-framework'), IE, 'a plugin proposal from DRS is kept');
  assert.equal(defaultTarget(trace, 'labview-icon-editor'), LBA);
  cases++;
}

function fakeWriter(open = {}) {
  const calls = [];
  return {
    calls,
    writes: () => calls.filter((c) => c.op !== 'find'),
    findOpenIssuesWithLine: async (target, footer) => {
      calls.push({ op: 'find', target, footer });
      return open[`${target}|${footer}`] ?? [];
    },
    createIssue: async (target, input) => {
      calls.push({ op: 'issue', target, input });
      return { number: 7, htmlUrl: `https://github.com/${target}/issues/7` };
    },
    createComment: async (target, number, input) => {
      calls.push({ op: 'comment', target, number, input });
      return { id: 9, htmlUrl: `https://github.com/${target}/issues/${number}#issuecomment-9` };
    },
  };
}

function scenario({ recorded = 'labview-icon-editor-test', drafted, pick, target, writer = fakeWriter() } = {}) {
  const seen = { drafted: 0, offered: undefined, targetCalls: [] };
  const deps = {
    runId: RUN,
    lbaVersion: '3.2.0',
    recordedRun: async () => recorded,
    draft: async () => { seen.drafted++; return drafted ?? { status: 'drafted', drafts: parseFindingDrafts(line([marker, gap, trace]), RUN), drsVersion: 'v0.3.0' }; },
    ui: {
      pickDrafts: async (drafts) => { seen.offered = drafts; return pick ? pick(drafts) : drafts.filter((d) => d.preselected); },
      pickTarget: async (draft, targets, proposed) => { seen.targetCalls.push({ draft, targets, proposed }); return target ? target(draft, proposed) : proposed; },
    },
    file: (request) => fileWithConfirmation(request, {
      writer, account: 'octo-dev', redaction: { userNames: ['SergioVelderrain'] }, confirm: async () => 'confirm',
      machineSbom: async () => ({ sha256: 'a'.repeat(64) }), recordedRun: async () => recorded,
    }),
  };
  return { deps, seen, writer };
}

// An unclassified run is refused before the station drafts anything.
for (const recorded of [null, 'none', 'something-else']) {
  const { deps, seen, writer } = scenario({ recorded });
  assert.deepEqual(await fileFindingsFromRun(deps), { status: 'unclassified' });
  assert.equal(seen.drafted, 0);
  assert.deepEqual(writer.calls, []);
  cases++;
}
{
  const { deps, writer } = scenario();
  deps.recordedRun = async () => { throw new Error('unreadable'); };
  assert.deepEqual(await fileFindingsFromRun(deps), { status: 'unclassified' });
  assert.deepEqual(writer.calls, []);
  cases++;
}

// A station without the draft entry, or with nothing to report, files nothing.
for (const [drafted, status] of [[{ status: 'unsupported' }, 'unsupported'], [{ status: 'drafted', drafts: [], drsVersion: 'v0.3.0' }, 'no-findings']]) {
  const { deps, seen, writer } = scenario({ drafted });
  assert.deepEqual(await fileFindingsFromRun(deps), { status });
  assert.equal(seen.offered, undefined);
  assert.deepEqual(writer.calls, []);
  cases++;
}

// Deselecting everything, cancelling the picker, or returning drafts that were not offered files nothing.
for (const pick of [() => [], () => undefined, () => [{ ...gap }]]) {
  const { deps, seen, writer } = scenario({ pick });
  assert.deepEqual(await fileFindingsFromRun(deps), { status: 'nothing-selected' });
  assert.equal(seen.targetCalls.length, 0);
  assert.deepEqual(writer.calls, []);
  cases++;
}

// DRS's preselection is offered as is; N selected drafts give N issues, each on the target chosen for it.
{
  const { deps, seen, writer } = scenario({ target: (draft, proposed) => (draft.kind === 'trace-check' ? DRS : proposed) });
  const result = await fileFindingsFromRun(deps);
  assert.deepEqual(seen.offered.map((d) => [d.kind, d.preselected]), [['marker', false], ['timing-gap', true], ['trace-check', true]]);
  assert.deepEqual(seen.targetCalls.map((c) => c.proposed), [IE, LBA], 'timing proposes the run\'s repository and the trace check LBA');
  assert.ok(seen.targetCalls.every((c) => JSON.stringify(c.targets) === JSON.stringify([...WRITE_TARGETS])), 'only the write allowlist is offered');
  assert.equal(result.status, 'done');
  assert.deepEqual(result.outcomes.map((o) => [o.fingerprint, o.target, o.outcome]), [[gap.fingerprint, IE, 'filed'], [trace.fingerprint, DRS, 'filed']]);
  const issues = writer.writes();
  assert.deepEqual(issues.map((w) => w.target), [IE, DRS]);
  assert.deepEqual(issues[0].input.labels, ['found-by-lba', 'drs-finding', 'timing-gap']);
  assert.deepEqual(issues[1].input.labels, ['found-by-lba', 'drs-finding', 'trace-check']);
  for (const part of ['**Kind:** timing-gap', '**Verdict:** timing gap', 'LBA 3.2.0; DRS v0.3.0', '- UTC: 2026-12-10T12:00:01.500000000Z',
    `LBA fingerprint: ${gap.fingerprint}`, `LBA machine SBOM: sha256:${'a'.repeat(64)}`]) assert.ok(issues[0].input.body.includes(part), part);
  assert.deepEqual(findingsResultLines(result), [
    'Findings: 2 filed.',
    `${gap.fingerprint} "${gap.title}" on ${IE} filed: https://github.com/${IE}/issues/7`,
    `${trace.fingerprint} "${trace.title}" on ${DRS} filed: https://github.com/${DRS}/issues/7`,
  ]);
  cases++;
}

// A target outside the allowlist, a skipped target and a pipeline refusal affect only their own draft; an open
// duplicate gets a comment.
{
  const writer = fakeWriter({ [`${LBA}|LBA fingerprint: ${trace.fingerprint}`]: [{ number: 41, htmlUrl: `https://github.com/${LBA}/issues/41` }] });
  const { deps } = scenario({
    writer,
    pick: (drafts) => drafts,
    target: (draft, proposed) => (draft.kind === 'marker' ? 'ni/labview-icon-editor' : draft.kind === 'timing-gap' ? undefined : proposed),
  });
  const result = await fileFindingsFromRun(deps);
  assert.deepEqual(result.outcomes.map((o) => o.outcome), ['refused', 'skipped', 'commented']);
  assert.match(result.outcomes[0].cause, /not an allowed repository/);
  assert.deepEqual(writer.writes().map((w) => [w.op, w.target, w.number]), [['comment', LBA, 41]]);
  assert.equal(findingsResultLines(result)[0], 'Findings: 1 commented, 1 skipped, 1 refused.');
  cases++;
}
{
  const { deps, writer } = scenario({ recorded: 'actor-framework-benchmark' });
  deps.file = async () => { throw new Error('Issue filing refused: no valid SBOM exists for this machine. Nothing was filed.'); };
  const result = await fileFindingsFromRun(deps);
  assert.deepEqual(result.outcomes.map((o) => [o.target, o.outcome]), [[AF, 'refused'], [LBA, 'refused']]);
  assert.match(result.outcomes[0].cause, /no valid SBOM/);
  assert.deepEqual(writer.calls, []);
  cases++;
}
{
  // A write whose result is unknown may have filed the issue: it is reported as unconfirmed, never as refused.
  const { deps } = scenario({ recorded: 'actor-framework-benchmark' });
  deps.file = async () => { throw new GitHubIssueWriteError('GitHub issue creation did not return HTTP 201. Check GitHub before retrying.', 'write'); };
  const result = await fileFindingsFromRun(deps);
  assert.deepEqual(result.outcomes.map((o) => o.outcome), ['unconfirmed', 'unconfirmed']);
  assert.match(findingsResultLines(result)[0], /^Findings: 2 unconfirmed\.$/);
  assert.match(findingsResultLines(result)[1], /unconfirmed: .*Check GitHub before retrying/);
  cases++;
}

// Every status has a one-line summary with no path.
{
  assert.match(findingsResultLines({ status: 'unclassified' })[0], /runClassification/);
  assert.match(findingsResultLines({ status: 'unsupported' })[0], /cannot draft findings/);
  assert.match(findingsResultLines({ status: 'no-findings' })[0], /no findings/);
  assert.match(findingsResultLines({ status: 'nothing-selected' })[0], /no finding was selected/);
  cases++;
}

console.log(`finding-drafts: ${cases} host-free cases passed (T-134; no network).`);
