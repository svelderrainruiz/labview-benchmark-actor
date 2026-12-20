import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { GitHubIssueWriter, GitHubIssueWriteError } = require('../out/githubIssueWriter.js');
const { fileWithConfirmation, redact, renderPreview, IssueFilingRefusal } = require('../out/issueFiling.js');
const { signInForFiling, FILING_SCOPES, createVsCodeConfirm, REVIEW_COMPLETE } = require('../out/issueFilingVsCode.js');

const AF = 'labview-benchmark-actor-plugins/actor-framework';
const IE = 'labview-benchmark-actor-plugins/labview-icon-editor';
const FP = '0123456789abcdef';
const SBOM = 'a'.repeat(64);
const response = (status, data) => ({ status, json: async () => data });
let cases = 0;

/** Fake GitHub: resolves targets, lists open issues, records writes. */
function fakeGitHub({ open = [], listFails = false, pages } = {}) {
  const calls = [];
  const transport = async (url, request) => {
    calls.push({ url, ...request });
    const { pathname, searchParams } = new URL(url);
    if (request.method === 'GET' && pathname.endsWith('/issues')) {
      if (listFails) return response(500, {});
      if (pages) return response(200, pages(Number(searchParams.get('page'))));
      return response(200, Number(searchParams.get('page')) === 1 ? open : []);
    }
    if (request.method === 'GET') return response(200, { full_name: pathname.replace('/repos/', ''), permissions: { push: true } });
    return response(201, pathname.endsWith('/comments')
      ? { id: 5, html_url: 'https://github.com/x/y/issues/9#issuecomment-5' }
      : { number: 42, html_url: 'https://github.com/x/y/issues/42',
        labels: (JSON.parse(request.body).labels ?? []).map((name) => ({ name })) });
  };
  return { calls, writer: new GitHubIssueWriter(transport), writes: () => calls.filter((c) => c.method === 'POST') };
}
const request = (overrides = {}) => ({
  target: AF, kind: 'timing-gap', title: 'Gap of 1.2 s after step 3', evidence: { verdict: 'WARN', description: 'Synthetic finding.' }, fingerprint: FP,
  run: { id: 'run-1', subject: 'actor-framework', purpose: 'test' }, ...overrides,
});
const deps = (github, overrides = {}) => ({
  writer: github.writer, account: 'octo-dev', redaction: { userNames: ['SergioVelderrain'] },
  machineSbom: async () => ({ sha256: SBOM }), recordedRun: async (id) => ({ 'run-1': 'actor-framework-test', 'run-SergioVelderrain': 'actor-framework-benchmark' })[id],
  confirm: async () => 'confirm', ...overrides,
});
const refused = (promise, reason) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof IssueFilingRefusal, String(error));
  assert.match(error.message, reason);
  assert.match(error.message, /Nothing was filed\.$/);
  return true;
});

// LBA-REQ-131: no write without a confirmation for this exact preview; cancel writes nothing.
{
  const github = fakeGitHub();
  const seen = [];
  const result = await fileWithConfirmation(request(), deps(github, { confirm: async (p) => { seen.push(p); return 'confirm'; } }));
  assert.equal(result.outcome, 'filed');
  assert.equal(seen.length, 1);
  assert.ok(Object.isFrozen(seen[0]));
  const [post] = github.writes();
  assert.equal(post.url, `https://api.github.com/repos/${AF}/issues`);
  const sent = JSON.parse(post.body);
  assert.deepEqual(sent, { title: seen[0].title, body: seen[0].body, labels: ['found-by-lba', 'drs-finding', 'timing-gap'] });
  assert.equal(sent.body, `**Kind:** timing-gap\n**Verdict:** WARN\n**Description:** Synthetic finding.\n**Run:** run-1\n\nLBA machine SBOM: sha256:${SBOM}\nLBA fingerprint: ${FP}\n`);
  // Byte for byte: the preview document contains the exact body that was sent.
  assert.ok(renderPreview(seen[0]).includes(`----- BEGIN BODY -----\n${sent.body.replace(/\n$/, '')}\n----- END BODY -----`));
  cases++;
}
for (const decision of ['cancel', undefined, 'yes', true]) {
  const github = fakeGitHub();
  const result = await fileWithConfirmation(request(), deps(github, { confirm: async () => decision }));
  assert.equal(result.outcome, 'cancelled');
  assert.deepEqual(github.writes(), []);
  cases++;
}
{
  // Mutating the caller's request after preview cannot change what is written.
  const github = fakeGitHub();
  const req = request();
  await fileWithConfirmation(req, deps(github, { confirm: async (p) => { req.title = 'CHANGED'; req.target = IE; assert.throws(() => { p.title = 'x'; }); return 'confirm'; } }));
  assert.equal(JSON.parse(github.writes()[0].body).title, 'Gap of 1.2 s after step 3');
  assert.match(github.writes()[0].url, /actor-framework\/issues$/);
  cases++;
}
{
  // beforeWrite refusal (e.g. switched account) after confirmation sends nothing.
  const github = fakeGitHub();
  await assert.rejects(fileWithConfirmation(request(), deps(github, { beforeWrite: async () => { throw new IssueFilingRefusal('switched'); } })), /switched/);
  assert.deepEqual(github.writes(), []);
  cases++;
}

// LBA-REQ-132: an open issue with the footer gets a comment offer, never a second issue.
{
  const open = [
    { number: 3, state: 'open', html_url: 'u3', body: 'other' },
    { number: 9, state: 'open', html_url: 'u9', body: `text\r\nLBA fingerprint: ${FP}\r\n` },
    { number: 8, state: 'open', html_url: 'u8', pull_request: {}, body: `LBA fingerprint: ${FP}` },
  ];
  const github = fakeGitHub({ open });
  let preview;
  const result = await fileWithConfirmation(request(), deps(github, { confirm: async (p) => { preview = p; return 'confirm'; } }));
  assert.equal(preview.action, 'comment');
  assert.deepEqual(preview.duplicate, { number: 9, htmlUrl: 'u9' });
  assert.match(renderPreview(preview), /Comment on open issue #9/);
  assert.equal(result.outcome, 'commented');
  assert.deepEqual(github.writes().map((c) => c.url), [`https://api.github.com/repos/${AF}/issues/9/comments`]);
  assert.equal(JSON.parse(github.writes()[0].body).body, preview.body);
  cases++;
}
{
  // A CR-only body (old Mac line ends) still matches the footer line.
  const github = fakeGitHub({ open: [{ number: 5, state: 'open', html_url: 'u5', body: `evidence\rLBA fingerprint: ${FP}\r` }] });
  const result = await fileWithConfirmation(request(), deps(github));
  assert.equal(result.outcome, 'commented');
  assert.deepEqual(github.writes().map((c) => c.url), [`https://api.github.com/repos/${AF}/issues/5/comments`]);
  cases++;
}
{
  // Closed issues are not listed (state=open) and a near-miss line does not match.
  const github = fakeGitHub({ open: [{ number: 4, state: 'open', html_url: 'u4', body: `LBA fingerprint: ${FP}0` }] });
  assert.equal((await fileWithConfirmation(request(), deps(github))).outcome, 'filed');
  assert.ok(github.calls.some((c) => c.method === 'GET' && /state=open/.test(c.url)));
  cases++;
}
for (const github of [
  fakeGitHub({ listFails: true }),
  fakeGitHub({ open: [{ number: 1, state: 'closed', html_url: 'u', body: '' }] }),
  fakeGitHub({ open: [{ number: 1, state: 'open', html_url: 'u', body: 7 }] }),
  fakeGitHub({ pages: () => Array.from({ length: 100 }, (_, i) => ({ number: i + 1, state: 'open', html_url: 'u', body: '' })) }),
]) {
  let asked = false;
  await assert.rejects(fileWithConfirmation(request(), deps(github, { confirm: async () => { asked = true; return 'confirm'; } })),
    (error) => error instanceof GitHubIssueWriteError && /nothing was filed/.test(error.message) && !/[\r\n]/.test(error.message));
  assert.equal(asked, false, 'a failed duplicate check never reaches confirmation');
  assert.deepEqual(github.writes(), []);
  cases++;
}

// LBA-REQ-133: redaction corpus; the preview shows the redacted text that is sent.
const ctx = { userNames: ['SergioVelderrain', 'sergio', 'octo-dev'] };
const corpus = [
  ['Saved C:\\Users\\SergioVelderrain\\NITraces\\dett.txt ok', 'Saved <local path>'],
  ['at c:/users/sergiovelderrain/AppData/x.json.', 'at <local path>.'],
  ['VI C:\\Program Files\\National Instruments\\LabVIEW 2020\\vi.lib\\a.vi was missing', 'VI <local path>'],
  ['share \\\\fileserver\\team\\SergioVelderrain\\run-1 copied', 'share <local path>'],
  ['log /home/sergio/work/lba/run.log end', 'log <local path>'],
  ['in (/Users/sergio/x.txt)', 'in (<local path>)'],
  ['see ~/NITraces/dett.txt now', 'see <local path>'],
  ['Log at `/opt/acme-secret/project/run.log` failed', 'Log at `<local path>'],
  ['see file:///srv/acme-secret/x.log', 'see <local path>'],
  ['path:/srv/acme-secret/x.log', 'path:<local path>'],
  ['**/srv/acme/x.log**', '**<local path>**'],
  ['C:\\Users\\John Smith', '<local path>'],
  ['Open C:\\Projects\\Secret Client\\run 1.vi now', 'Open <local path>'],
  ['`C:\\Users\\John Smith\\x` then', '`<local path>'],
  ['C:\\Users\\J.Smith Jr\\Documents\\x.vi', '<local path>'],
  ['C:\\Work\\Acme v1.2 Client\\proj\\run.vi ok', '<local path>'],
  ['C:\\Builds\\release.v3 SecretCo\\a.vi', '<local path>'],
  ['C:\\Users\\J.Smith Jr', '<local path>'],
  ['C:\\Users\\jdoe\\Desktop\\acme.com Merger Draft.docx failed', '<local path>'],
  ['/home/jdoe/budget.v2 Acme Layoffs.xlsx', '<local path>'],
  ['/Users/jdoe/Secret Project/run.vi', '<local path>'],
  ['~/Library/Application Support/SecretCo/x.log', '<local path>'],
  ['a\r\nC:\\x\\y z.log\r\nb', 'a\r\n<local path>\r\nb'],
  ['see https://example.com/a/b.html and localhost:8080/x then', 'see https://example.com/a/b.html and localhost:8080/x then'],
  ['user SergioVelderrain and @octo-dev ran it', 'user <user> and @<user> ran it'],
  ['SERGIOVELDERRAIN.', '<user>.'],
  ['run-sergio_x and sergiox', 'run-<user>_x and sergiox'],
  ['https://github.com/labview-benchmark-actor-plugins/actor-framework stays', 'https://github.com/labview-benchmark-actor-plugins/actor-framework stays'],
  ['12/09/2026 and 1.5 s/step stay', '12/09/2026 and 1.5 s/step stay'],
  ['copy //fileserver/team/run.log ok', 'copy <local path>'],
  ['read /secret.txt now', 'read <local path>'],
  ['read \\secret.txt\n\\Users\\alice\\x.log now', 'read <local path>\n<local path>'],
  ['open "file:///C:/Users/me/Secret Report.txt" ok', 'open "<local path>'],
  ['open "C:\\Projects\\O\'Brien\\SecretCo\\run.vi" ok', 'open "<local path>'],
  ['open C:\\Projects\\O\'Brien\\SecretCo\\run.vi', 'open <local path>'],
  ['see file:///C:/O\'Brien/SecretCo/r.vi', 'see <local path>'],
  ['open "C:\\Users\\alice\\Desktop\\acme.com Merger Draft" ok', 'open "<local path>'],
  ['open C:\\Users\\alice\\Desktop\\acme.com Merger Draft', 'open <local path>'],
  ['open /home/alice/acme.com Merger Draft', 'open <local path>'],
  ['open "C:\\x\\never closed', 'open "<local path>'],
  ['- C: \\Users\\alice\\x', '- C: <local path>'],
  ['open "C:\\x\\My Report.txt" and \'/home/a/Q3 Report.txt\'', 'open "<local path>'],
  ['\'/home/alice/O\'Brien Merger Draft.docx\' sent', '\'<local path>'],
  ['open C:SecretClient\\run.vi ok', 'open <local path>'],
  ['open ~alice/SecretClient/run.vi', 'open <local path>'],
  ['open /[SecretClient]/run.vi and /(SecretClient)/run.log', 'open <local path>'],
  ['Verdict: FAIL at 12:00:01.250, ratio 3:4, 10:00/11:00, OK/FAIL', 'Verdict: FAIL at 12:00:01.250, ratio 3:4, 10:00/11:00, OK/FAIL'],
  ['see https://github.com/x/y and git@github.com:org/repo.git', 'see https://github.com/x/y and git@github.com:org/repo.git'],
  ['open C:Secret Client\\run.vi and c:O\'Brien\\x and C:SecretClient.vi', 'open <local path>'],
  ['open /home/alice/Budget|SecretClient/report.txt', 'open <local path>'],
  ['open C:\\a\\b`c\\d.txt', 'open <local path>'],
  ['see https://host//x and km/h', 'see https://host//x and km/h'],
  ['log ///home/alice/SecretClient/run.log', 'log <local path>'],
  ['log ////srv/SecretClient', 'log <local path>'],
  ['src vscode-resource:///home/alice/SecretClient/x and cwd=:///home/q', 'src vscode-resource:<local path>'],
  ['keep smb://srv/share and http://x//srv/a', 'keep smb://srv/share and http://x//srv/a'],
  ['log \\/fileserver/SecretClient/run.log', 'log <local path>'],
  ['log /\\fileserver\\SecretClient\\run.log', 'log <local path>'],
  ['json \"https:\\/\\/github.com\\/x\"', 'json \"https:\\/\\/github.com\\/x\"'],
  ['open / SecretClient/run.vi and \\ Secret Client\\x', 'open <local path>'],
  ['- C:  Secret Client\\run.vi', '- <local path>'],
  ['Verdict: OK / FAIL, 3 / 4 steps, T: ok', 'Verdict: OK / FAIL, 3 / 4 steps, T: ok'],
];
{
  // Linear: trailing punctuation is trimmed by a backward scan, not a regex retried at every position.
  const started = Date.now();
  assert.equal(redact('/a' + ' '.repeat(400000) + 'b', ctx), '<local path>');
  for (const spaced of ['x / ' + ' '.repeat(200000) + 'b', 'x C: ' + ' '.repeat(200000) + 'b', '/ ' + 'a '.repeat(100000), 'a: b'.repeat(40000)]) {
    assert.equal(redact(spaced, ctx), spaced);
  }
  const spacedSlashes = 'x / a'.repeat(40000);
  assert.equal(redact(spacedSlashes, ctx), spacedSlashes);
  assert.ok(Date.now() - started < 1000, 'redaction stays linear');
  cases++;
}
for (const [input, expected] of corpus) {
  assert.equal(redact(input, ctx), expected, input);
  cases++;
}
{
  const github = fakeGitHub();
  let preview;
  await fileWithConfirmation(request({
    title: 'Gap in C:\\Users\\SergioVelderrain\\run', evidence: { verdict: 'FAIL', description: 'by octo-dev at /home/sergio/a/b' },
    run: { id: 'run-SergioVelderrain', subject: 'actor-framework', purpose: 'benchmark' },
  }), deps(github, { confirm: async (p) => { preview = p; return 'confirm'; } }));
  const sent = JSON.parse(github.writes()[0].body);
  assert.equal(sent.title, 'Gap in <local path>');
  assert.match(sent.body, /^\*\*Description:\*\* by \\<user\\> at \\<local path\\>$/m);
  assert.equal(preview.runId, 'run-<user>');
  assert.doesNotMatch(JSON.stringify(github.writes()), /SergioVelderrain|octo-dev|\/home\/sergio/i);
  assert.doesNotMatch(renderPreview(preview).replace('Filed as GitHub account: octo-dev', ''), /SergioVelderrain|octo-dev|\/home\/sergio/i);
  assert.match(renderPreview(preview), /Filed as GitHub account: octo-dev/);
  cases++;
}

// Decision 7: only IE/AF test and benchmark runs; attachments are on HOLD (#221).
for (const run of [
  { id: 'r', subject: 'other', purpose: 'test' }, { id: 'r', subject: 'actor-framework', purpose: 'demo' },
  { id: 'r', subject: 'diadem-reviewer-station', purpose: 'test' }, undefined, { id: '', subject: 'actor-framework', purpose: 'test' },
]) {
  const github = fakeGitHub();
  await refused(fileWithConfirmation(request({ run }), deps(github)), /icon editor or actor-framework|run ID/);
  assert.deepEqual(github.calls, []);
  cases++;
}
for (const attachments of [[{ name: 'screen.png' }], 'x']) {
  const github = fakeGitHub();
  await refused(fileWithConfirmation(request({ attachments }), deps(github)), /attachments/);
  assert.deepEqual(github.calls, []);
  cases++;
}
for (const bad of [{ kind: 'bug' }, { fingerprint: 'ABCDEF0123456789' }, { fingerprint: '123' }, { title: 'a\nb' },
  { evidence: { verdict: 'x', description: 'd', excerpts: [{ source: 'dett', text: `x\nLBA fingerprint: ${FP}` }] } },
  { evidence: { verdict: 'x', description: 'd', excerpts: [{ source: 'ni-io-trace', text: 'LBA machine SBOM: sha256:0' }] } }]) {
  const github = fakeGitHub();
  await refused(fileWithConfirmation(request(bad), deps(github)), /refused/);
  assert.deepEqual(github.calls, []);
  cases++;
}

// Decision 7: only its evidence fields reach the body; unknown fields, empty or oversized values refuse first.
{
  const github = fakeGitHub();
  let preview;
  await fileWithConfirmation(request({ evidence: {
    verdict: 'FAIL', description: 'Gap after step 3', stepIds: ['IE-P3 s2.4'], niTestIds: ['NI-17'],
    times: [{ label: 'start', value: '12:00:01.250' }], durations: [{ label: 'gap', value: '1.2 s' }],
    environment: { labview: '2026 Q3 64-bit', os: 'Windows 11', commit: 'abc1234', lba: '3.2.0', drs: 'v0.3.0' },
    excerpts: [{ source: 'dett', text: 'VI C:\\Users\\SergioVelderrain\\a.vi\n```inner```' }],
  } }), deps(github, { confirm: async (p) => { preview = p; return 'confirm'; } }));
  const sent = JSON.parse(github.writes()[0].body).body;
  assert.equal(sent, preview.body);
  for (const part of ['**Steps:** IE-P3 s2.4', '**NI tests:** NI-17', '- start: 12:00:01.250', '- gap: 1.2 s',
    '**Environment:** LabVIEW 2026 Q3 64-bit; OS Windows 11; commit abc1234; LBA 3\.2\.0; DRS v0\.3\.0', '**DETT excerpt:**',
    '````text\nVI <local path>\n```inner```\n````']) assert.ok(sent.includes(part), part);
  assert.doesNotMatch(sent, /SergioVelderrain/);
  cases++;
}
const ok = { verdict: 'FAIL', description: 'd' };
for (const evidence of [undefined, 'text', { ...ok, body: 'whole run dump' }, { ...ok, sbom: { bomFormat: 'CycloneDX' } },
  { verdict: 'FAIL', description: '' }, { verdict: 'FAIL', description: '   ' }, { verdict: '', description: 'd' },
  { ...ok, description: 'a\nb' }, { ...ok, description: 'x'.repeat(2001) }, { ...ok, description: '\u{1F600}'.repeat(2001) }, { ...ok, verdict: 'x'.repeat(301) },
  { ...ok, environment: { lba: 'x'.repeat(301) } }, { ...ok, environment: { drs: 'a\nb' } }, { ...ok, stepIds: ['a\nb'] },
  { ...ok, stepIds: Array(51).fill('s') }, { ...ok, times: [{ label: 't', value: '1', extra: 1 }] },
  { ...ok, environment: { labview: '2026', machine: 'name' } }, { ...ok, excerpts: [{ source: 'csv', text: 'x' }] },
  { ...ok, excerpts: [{ source: 'dett', text: Array(41).fill('l').join('\n') }] },
  { ...ok, excerpts: [{ source: 'dett', text: 'x'.repeat(4001) }] },
  { ...ok, excerpts: [{ source: 'dett', text: Array(41).fill('l').join('\r') }] },
  { ...ok, excerpts: Array(6).fill({ source: 'dett', text: 'x' }) }]) {
  const github = fakeGitHub();
  await refused(fileWithConfirmation(request({ evidence }), deps(github)), /evidence|excerpt|decision 7/);
  assert.deepEqual(github.calls, []);
  cases++;
}
{
  // Limits count code points, as drs-findings-draft@1 does: 2,000 emoji (4,000 UTF-16 units) are within the limit.
  const outcome = await fileWithConfirmation(request({ evidence: { ...ok, description: '\u{1F600}'.repeat(2000) } }), deps(fakeGitHub()))
    .then((value) => value, (error) => error);
  assert.doesNotMatch(String(outcome?.message ?? ''), /evidence description/, 'a description of 2,000 code points is accepted');
  cases++;
}

// The request is read once before the first await; later mutation changes nothing.
{
  const github = fakeGitHub();
  const req = request();
  await fileWithConfirmation(req, deps(github, { machineSbom: async () => {
    req.target = IE; req.fingerprint = 'f'.repeat(16); req.evidence.description = 'CHANGED'; return { sha256: SBOM };
  } }));
  assert.ok(github.calls.every((c) => c.url.includes('/actor-framework')));
  assert.doesNotMatch(JSON.parse(github.writes()[0].body).body, /CHANGED|ffffffff/);
  cases++;
}

// The SBOM is checked again after confirmation; a rebuilt or removed SBOM refuses with zero writes.
for (const second of [async () => ({ sha256: 'c'.repeat(64) }), async () => { throw new Error('removed'); }]) {
  let calls = 0;
  const github = fakeGitHub();
  await refused(fileWithConfirmation(request(), deps(github, { machineSbom: () => (calls++ === 0 ? Promise.resolve({ sha256: SBOM }) : second()) })), /machine SBOM changed while the preview was open/);
  assert.equal(calls, 2);
  assert.deepEqual(github.writes(), []);
  cases++;
}

// The duplicate check is repeated after confirmation; a change refuses with zero writes.
for (const [before, after] of [[[], [9]], [[9], []], [[9], [7]]]) {
  let listed = 0;
  const issue = (n) => ({ number: n, state: 'open', html_url: `u${n}`, body: `LBA fingerprint: ${FP}` });
  const github = fakeGitHub({ pages: (page) => (page === 1 ? (listed++ === 0 ? before : after).map(issue) : []) });
  await refused(fileWithConfirmation(request(), deps(github)), /changed while the preview was open/);
  assert.deepEqual(github.writes(), []);
  cases++;
}

// One filing per target and fingerprint at a time: a second while the first preview is open refuses.
{
  const github = fakeGitHub();
  let release;
  const first = fileWithConfirmation(request(), deps(github, { confirm: () => new Promise((resolve) => { release = resolve; }) }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  await refused(fileWithConfirmation(request(), deps(github)), /already being filed/);
  release('confirm');
  assert.equal((await first).outcome, 'filed');
  assert.equal((await fileWithConfirmation(request(), deps(github))).outcome, 'filed', 'the guard is released');
  cases++;
}

// The modal never opens until the developer marks the scrollable preview as read.
{
  let preview;
  await fileWithConfirmation(request(), deps(fakeGitHub(), { confirm: async (p) => { preview = p; return 'cancel'; } }));
  for (const [review, modal, expected] of [[REVIEW_COMPLETE, 'button', 'confirm'], [REVIEW_COMPLETE, undefined, 'cancel'],
    ['Cancel', 'button', 'cancel'], [undefined, 'button', 'cancel']]) {
    const steps = [];
    let shown;
    const api = {
      EventEmitter: class { event = () => {}; dispose() {} },
      Uri: { from: (parts) => parts },
      workspace: {
        registerTextDocumentContentProvider: (_scheme, provider) => { shown = provider; return { dispose() {} }; },
        openTextDocument: async (uri) => ({ text: shown.provideTextDocumentContent(uri) }),
      },
      window: {
        showTextDocument: async (doc) => { steps.push(['document', doc.text]); },
        showInformationMessage: async (message, ...items) => { steps.push(['review', items]); return review; },
        showWarningMessage: async (message, options, button) => { steps.push(['modal', options.modal]); return modal && button; },
      },
    };
    const decision = await createVsCodeConfirm(api, { subscriptions: [] })(preview);
    assert.equal(decision, expected);
    assert.equal(steps[0][0], 'document');
    assert.ok(steps[0][1].includes(preview.body));
    assert.deepEqual(steps[1], ['review', [REVIEW_COMPLETE, 'Cancel']]);
    assert.deepEqual(steps.slice(2), review === REVIEW_COMPLETE ? [['modal', true]] : []);
    cases++;
  }
  // Two previews: the second document opens only after the first prompt is answered.
  {
    const steps = [];
    let shown;
    const answers = [];
    const waiting = [];
    const api = {
      EventEmitter: class { event = () => {}; dispose() {} },
      Uri: { from: (parts) => parts },
      workspace: {
        registerTextDocumentContentProvider: (_scheme, provider) => { shown = provider; return { dispose() {} }; },
        openTextDocument: async (uri) => ({ text: shown.provideTextDocumentContent(uri) }),
      },
      window: {
        showTextDocument: async (doc) => { steps.push(doc.text.includes('MARK-B') ? 'doc-b' : 'doc-a'); },
        showInformationMessage: (message) => (/still waiting/.test(message) ? (waiting.push(message), Promise.resolve(undefined)) : new Promise((resolve) => answers.push({ message, resolve }))),
        showWarningMessage: async () => undefined,
      },
    };
    const confirm = createVsCodeConfirm(api, { subscriptions: [] });
    const first = confirm({ ...preview, fingerprint: 'a'.repeat(16) });
    const second = confirm({ ...preview, fingerprint: 'b'.repeat(16), body: `${preview.body}\nMARK-B` });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(steps, ['doc-a']);
    assert.equal(answers.length, 1);
    assert.match(answers[0].message, /a{16}/);
    assert.equal(waiting.length, 1, 'the queued filing says it is waiting');
    assert.match(waiting[0], /b{16}/);
    answers[0].resolve('Cancel');
    assert.equal(await first, 'cancel');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(steps, ['doc-a', 'doc-b']);
    assert.match(answers[1].message, /b{16}/);
    answers[1].resolve(undefined);
    assert.equal(await second, 'cancel');
    cases++;
  }
}

// The one-line fields render as plain text: no image, link, HTML, mention or issue reference.
{
  const github = fakeGitHub();
  await fileWithConfirmation(request({ evidence: { verdict: 'FAIL',
    description: '![desktop](https://example.com/desktop.png) <img src=x> @someone #12 *x*',
    times: [{ label: '[a](b)', value: '1 s' }] } }), deps(github));
  const sent = JSON.parse(github.writes()[0].body).body;
  assert.ok(sent.includes('**Description:** \\!\\[desktop\\]\\(https://example.com/desktop.png\\) \\<img src=x\\> ＠someone ＃12 \\*x\\*'), sent);
  assert.doesNotMatch(sent.split('LBA machine SBOM')[0], /@|#/);
  assert.ok(sent.includes('- \\[a\\]\\(b\\): 1 s'));
  cases++;
}

// GitHub limits a body to 65,536 characters; a longer one refuses before any request.
{
  const github = fakeGitHub();
  const many = Array.from({ length: 50 }, () => 'x'.repeat(300));
  await refused(fileWithConfirmation(request({ evidence: { verdict: 'FAIL', description: 'd', stepIds: many, niTestIds: many,
    times: many.map((value) => ({ label: 't', value })), durations: many.map((value) => ({ label: 'd', value })),
    excerpts: Array(5).fill({ source: 'dett', text: 'y'.repeat(4000) }) } }), deps(github)), /65536-character limit/);
  assert.deepEqual(github.calls, []);
  cases++;
}

// GitHub rejects titles over 256 characters; 256 previews, 257 refuses before any request.
{
  const github = fakeGitHub();
  await refused(fileWithConfirmation(request({ title: 'x'.repeat(257) }), deps(github)), /longer than GitHub's 256 characters/);
  await refused(fileWithConfirmation(request({ title: '\u{1F600}'.repeat(257) }), deps(github)), /longer than GitHub's 256 characters/);
  const emojiTitle = await fileWithConfirmation(request({ title: '\u{1F600}'.repeat(129) }), deps(fakeGitHub())).then((value) => value, (error) => error);
  assert.doesNotMatch(String(emojiTitle?.message ?? ''), /longer than GitHub/, 'the title limit counts code points, as drs-findings-draft@1 does');
  assert.deepEqual(github.calls, []);
  const ok = fakeGitHub();
  assert.equal((await fileWithConfirmation(request({ title: 'x'.repeat(256) }), deps(ok))).outcome, 'filed');
  cases++;
}

// Operator decision (10 Dec): the capture's recorded classification, not the request, decides; refusals send nothing.
{
  const { RUN_CLASSIFICATIONS, runClassificationSetting, readRecordedRunClassification } = require('../out/runClassification.js');
  for (const recordedRun of [undefined, async () => undefined, async () => 'none', async () => { throw new Error('PRIVATE'); },
    async () => 'actor-framework-benchmark', async () => 'labview-icon-editor-test', async () => 'C:\\Users\\x', async () => 42]) {
    const github = fakeGitHub();
    await refused(fileWithConfirmation(request(), deps(github, { recordedRun })), /recorded/);
    assert.deepEqual(github.calls, []);
    cases++;
  }
  await refused(fileWithConfirmation(request(), deps(fakeGitHub(), { recordedRun: async () => 'actor-framework-benchmark' })),
    /recorded as actor-framework-benchmark, not actor-framework-test/);
  const seenIds = [];
  const github = fakeGitHub();
  await fileWithConfirmation(request(), deps(github, { recordedRun: async (id) => { seenIds.push(id); return 'actor-framework-test'; } }));
  assert.deepEqual(seenIds, ['run-1']);
  cases++;

  assert.equal(runClassificationSetting('actor-framework-test'), 'actor-framework-test');
  for (const bad of [undefined, '', 'Actor-Framework-Test', 'drs-test', 7, null]) assert.equal(runClassificationSetting(bad), 'none');
  assert.deepEqual([...RUN_CLASSIFICATIONS], ['none', 'labview-icon-editor-test', 'labview-icon-editor-benchmark', 'actor-framework-test', 'actor-framework-benchmark']);
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const folder = mkdtempSync(join(tmpdir(), 'lba-run-class-'));
  try {
    assert.equal(readRecordedRunClassification(folder), undefined, 'no capture.json');
    for (const [record, expected] of [
      [{ meta: { runClassification: 'labview-icon-editor-benchmark' } }, 'labview-icon-editor-benchmark'],
      [{ meta: { runClassification: 'none' } }, 'none'],
      [{ meta: { runClassification: 'something-else' } }, undefined],
      [{ meta: {} }, undefined], [{}, undefined], [null, undefined],
    ]) {
      writeFileSync(join(folder, 'capture.json'), JSON.stringify(record));
      assert.equal(readRecordedRunClassification(folder), expected);
    }
    writeFileSync(join(folder, 'capture.json'), '{not json');
    assert.equal(readRecordedRunClassification(folder), undefined);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  cases++;
}

// Operator decision (10 Dec): no valid machine SBOM, no filing, before any GitHub request.
for (const machineSbom of [undefined, async () => { throw new Error('missing'); }, async () => ({ sha256: 'abc' }),
  async () => undefined, async () => ({ sha256: SBOM.toUpperCase() })]) {
  const github = fakeGitHub();
  await refused(fileWithConfirmation(request(), deps(github, { machineSbom })), /no valid SBOM/);
  assert.deepEqual(github.calls, []);
  cases++;
}

// LBA-REQ-131 identity: VS Code session only, prompts sign-in, no token fallback, bound account.
{
  process.env.GITHUB_TOKEN = 'ENV_TOKEN_CANARY';
  process.env.GH_TOKEN = 'ENV_TOKEN_CANARY';
  const authCalls = [];
  let account = { id: '1', label: 'octo-dev' };
  const auth = { getSession: async (provider, scopes, options) => {
    authCalls.push({ provider, scopes: [...scopes], options });
    return { accessToken: `session-${account.id}`, account };
  } };
  const fetched = [];
  const identity = await signInForFiling(auth, async (url, init) => { fetched.push({ url, init }); return response(200, { full_name: AF }); });
  assert.deepEqual(authCalls[0], { provider: 'github', scopes: ['public_repo'], options: { createIfNone: true } });
  assert.deepEqual([...FILING_SCOPES], ['public_repo']);
  assert.equal(identity.account, 'octo-dev');
  await identity.transport(`https://api.github.com/repos/${AF}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(1000), headers: { A: 'b' } });
  assert.equal(fetched[0].init.headers.Authorization, 'Bearer session-1');
  assert.equal(fetched[0].init.redirect, 'error');
  assert.doesNotMatch(JSON.stringify(fetched), /ENV_TOKEN_CANARY/);
  account = { id: '2', label: 'other-dev' };
  await refused(identity.assertUnchanged(), /no longer octo-dev/);
  await assert.rejects(identity.transport('https://api.github.com/x', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1000), headers: {} }), /no longer octo-dev/);
  assert.equal(fetched.length, 1, 'no request is sent as a different account');
  assert.ok(authCalls.slice(1).every((c) => c.options.silent === true && !c.options.createIfNone));
  cases++;
  for (const getSession of [async () => undefined, async () => { throw new Error('User did not consent'); },
    async () => ({ accessToken: '', account: { id: '1', label: 'x' } })]) {
    let fetchedAny = false;
    await refused(signInForFiling({ getSession }, async () => { fetchedAny = true; }), /sign in to GitHub in VS Code/);
    assert.equal(fetchedAny, false);
    cases++;
  }
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
}

console.log(`issue-filing: ${cases} host-free cases passed (T-131 to T-133; no network).`);
