import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { GitHubIssueWriter, GitHubIssueWriteError } = require('../out/githubIssueWriter.js');
const targets = [
  'labview-benchmark-actor-plugins/labview-icon-editor',
  'labview-benchmark-actor-plugins/actor-framework',
  'labview-benchmark-actor-plugins/diadem-reviewer-station',
  'svelderrainruiz/labview-benchmark-actor',
];
const issue = { title: 'Synthetic finding', body: 'Host-free fixture only.' };
const comment = { body: 'Synthetic duplicate finding.' };
const response = (status, data) => ({ status, json: async () => data });
const receipt = { number: 7, id: 11, html_url: 'https://github.com/example/fixture/issues/7' };
const operations = [
  { name: 'issue', run: (writer, target) => writer.createIssue(target, issue), suffix: '/issues', body: issue,
    result: { number: 7, htmlUrl: receipt.html_url } },
  { name: 'comment', run: (writer, target) => writer.createComment(target, 7, comment), suffix: '/issues/7/comments', body: comment,
    result: { id: 11, htmlUrl: receipt.html_url } },
];
const calls = [];
function fakeTransport(resolve, write = () => response(201, receipt)) {
  return async (url, request) => {
    calls.push({ url, ...request });
    return request.method === 'GET' ? resolve(url, request) : write(url, request);
  };
}
const writes = () => calls.filter(({ method }) => method !== 'GET');
const rejects = (action, kind, reason) => assert.rejects(action, (error) => {
  assert.ok(error instanceof GitHubIssueWriteError);
  assert.equal(error.kind, kind);
  assert.match(error.message, reason);
  assert.doesNotMatch(error.message, /[\r\n]|PRIVATE_CANARY/);
  return true;
});
let cases = 0;

// T-130: both entry points actually GET then POST for every exact, case-insensitive target.
for (const operation of operations) {
  for (const target of targets) {
    for (const requested of [target, target.toUpperCase()]) {
      calls.length = 0;
      const writer = new GitHubIssueWriter(fakeTransport(() => response(200, { full_name: target.toUpperCase() })));
      assert.deepEqual(await operation.run(writer, requested), operation.result);
      assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
        ['GET', `https://api.github.com/repos/${target}`],
        ['POST', `https://api.github.com/repos/${target}${operation.suffix}`],
      ]);
      assert.equal(calls[0].body, undefined);
      assert.deepEqual(JSON.parse(calls[1].body), operation.body);
      assert.ok(calls.every(({ redirect }) => redirect === 'error'));
      cases++;
    }
  }
}

const refusedTargets = [
  'ni/actor-framework', 'ni/labview-icon-editor', 'NI/Actor-Framework', 'ni/anything',
  'labview-benchmark-actor-plugins/actor-framework-x', 'fork-owner/actor-framework',
  'labview-benchmark-actor-plugins-x/actor-framework', 'svelderrainruiz/actor-framework',
  'labview-benchmark-actor-plugins/labview-benchmark-actor',
  '', null, undefined, {}, ['labview-benchmark-actor-plugins/actor-framework'],
  ...[' ', '\n', '/', '.git', '?other=ni/actor-framework', '#fragment', '/issues'].map((suffix) => targets[1] + suffix),
  ` ${targets[1]}`, `https://github.com/${targets[1]}`, targets[1].replaceAll('/', '\\'),
  targets[1].replaceAll('/', '%2F'), `${targets[1]}/../../ni/actor-framework`,
  targets[1].replace('plugins', 'plugıns'), targets[1].replace('-', '\u2010'),
  targets[1].replace('benchmark', 'benchmar\u212A'), // Kelvin sign lowercases to ASCII k.
];
for (const operation of operations) {
  for (const target of refusedTargets) {
    calls.length = 0;
    const writer = new GitHubIssueWriter(fakeTransport(() => { throw new Error('must not resolve'); }));
    await rejects(() => operation.run(writer, target), 'target', /four permitted repositories/);
    assert.deepEqual(calls, [], 'refused spelling must not even resolve');
    cases++;
  }
}

for (const operation of operations) {
  const resolutions = [
    () => response(200, { full_name: 'ni/actor-framework' }),
    () => response(200, { full_name: 'fork-owner/actor-framework' }),
    () => response(200, { full_name: targets[0] }), // Different, even though independently allowed.
    () => response(200, { full_name: `${targets[1]}-renamed` }),
    ...[null, [], {}, { full_name: null }, { full_name: 1 }, { full_name: `${targets[1]}\n` },
      { full_name: targets[1].replace('benchmark', 'benchmar\u212A') }]
      .map((data) => () => response(200, data)),
    ...[301, 302, 307, 308, 401, 403, 404, 429, 500].map((status) =>
      () => response(status, { full_name: targets[1], location: 'https://api.github.com/repos/ni/actor-framework' })),
    () => { throw new Error('PRIVATE_CANARY\ntransport failure'); },
    () => { throw new DOMException('PRIVATE_CANARY', 'TimeoutError'); },
    () => ({ status: 200, json: async () => { throw new Error('PRIVATE_CANARY\ninvalid JSON'); } }),
  ];
  for (const resolve of resolutions) {
    calls.length = 0;
    await rejects(() => operation.run(new GitHubIssueWriter(fakeTransport(resolve)), targets[1]), 'resolution', /No write was sent/);
    assert.equal(calls.length, 1);
    assert.deepEqual(writes(), []);
    cases++;
  }

  // There is no reusable approval: changed preview targets and changed remote resolution are checked anew.
  calls.length = 0;
  let resolved = targets[1];
  const writer = new GitHubIssueWriter(fakeTransport(() => response(200, { full_name: resolved })));
  await operation.run(writer, targets[1]);
  calls.length = 0;
  await rejects(() => operation.run(writer, 'ni/actor-framework'), 'target', /four permitted/);
  assert.deepEqual(calls, []);
  resolved = targets[2];
  await operation.run(writer, targets[2]);
  assert.equal(calls[0].url, `https://api.github.com/repos/${targets[2]}`);
  assert.equal(calls[1].url, `https://api.github.com/repos/${targets[2]}${operation.suffix}`);
  calls.length = 0;
  resolved = 'ni/diadem-reviewer-station';
  await rejects(() => operation.run(writer, targets[2]), 'resolution', /differs/);
  assert.deepEqual(writes(), []);
  cases++;

  // A rename between GET and POST cannot be followed or retried by this boundary.
  for (const status of [301, 302, 307, 308, 401, 403, 422, 429, 500]) {
    calls.length = 0;
    const transport = fakeTransport(() => response(200, { full_name: targets[1] }),
      () => response(status, { location: 'https://api.github.com/repos/ni/actor-framework' }));
    await rejects(() => operation.run(new GitHubIssueWriter(transport), targets[1]), 'write', /Check GitHub before retrying/);
    assert.equal(writes().length, 1);
    assert.equal(writes()[0].redirect, 'error');
    assert.ok(calls.every(({ url }) => !new URL(url).pathname.startsWith('/repos/ni/')));
    cases++;
  }
  for (const write of [
    () => { throw new Error('PRIVATE_CANARY\nresponse lost'); },
    () => ({ status: 201, json: async () => { throw new Error('PRIVATE_CANARY'); } }),
    ...[null, {}, { ...receipt, html_url: null }, { ...receipt, number: 0, id: 0 }]
      .map((data) => () => response(201, data)),
  ]) {
    calls.length = 0;
    const transport = fakeTransport(() => response(200, { full_name: targets[1] }), write);
    await rejects(() => operation.run(new GitHubIssueWriter(transport), targets[1]), 'write', /[Cc]heck GitHub before retrying/);
    assert.equal(writes().length, 1, 'uncertain writes are never automatically retried');
    cases++;
  }
}

// GitHub drops labels silently without push access: refuse before the write, and never report a label-less issue as filed.
{
  const labelled = { ...issue, labels: ['found-by-lba', 'timing-gap'] };
  for (const resolved of [{ full_name: targets[1] }, { full_name: targets[1], permissions: { push: false, triage: true } },
    { full_name: targets[1], permissions: null }]) {
    calls.length = 0;
    const writer = new GitHubIssueWriter(fakeTransport(() => response(200, resolved)));
    await rejects(() => writer.createIssue(targets[1], labelled), 'resolution', /no push access.*No write was sent/);
    assert.deepEqual(writes(), []);
    cases++;
  }
  for (const labels of [undefined, [], [{ name: 'found-by-lba' }], ['found-by-lba', 'timing-gap']]) {
    calls.length = 0;
    const transport = fakeTransport(() => response(200, { full_name: targets[1], permissions: { push: true } }),
      () => response(201, { ...receipt, labels }));
    await rejects(() => new GitHubIssueWriter(transport).createIssue(targets[1], labelled), 'write', /#7 was created without the labels .*do not file it again/);
    assert.equal(writes().length, 1, 'a label-less issue is never re-filed automatically');
    cases++;
  }
  calls.length = 0;
  const transport = fakeTransport(() => response(200, { full_name: targets[1], permissions: { push: true } }),
    () => response(201, { ...receipt, labels: [{ name: 'Found-By-LBA' }, { name: 'timing-gap' }] }));
  assert.deepEqual(await new GitHubIssueWriter(transport).createIssue(targets[1], labelled), { number: 7, htmlUrl: receipt.html_url });
  cases++;
  // The response is checked against the labels sent, even if the caller empties its array while the POST is pending.
  calls.length = 0;
  const mutable = { ...issue, labels: ['found-by-lba'] };
  const racing = fakeTransport(() => response(200, { full_name: targets[1], permissions: { push: true } }),
    () => { mutable.labels.length = 0; return response(201, { ...receipt, labels: [] }); });
  await rejects(() => new GitHubIssueWriter(racing).createIssue(targets[1], mutable), 'write', /#7 was created without the labels found-by-lba/);
  cases++;
}

// A caller-owned read client still reads ni; the writer does not install a global request filter.
calls.length = 0;
const reader = fakeTransport(() => response(200, { full_name: 'ni/actor-framework' }));
const read = await reader('https://api.github.com/repos/ni/actor-framework', { method: 'GET' });
assert.deepEqual(await read.json(), { full_name: 'ni/actor-framework' });
for (const operation of operations) {
  await rejects(() => operation.run(new GitHubIssueWriter(reader), 'ni/actor-framework'), 'target', /four permitted/);
}
assert.equal(calls.length, 1);
assert.ok(!calls.some(({ method, url }) => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) && /\/repos\/ni\//i.test(url)));
cases++;

// The issue number is a path component, not caller-supplied path text.
calls.length = 0;
const writer = new GitHubIssueWriter(fakeTransport(() => { throw new Error('must not resolve'); }));
for (const number of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '7', '7/../../ni/actor-framework']) {
  await rejects(() => writer.createComment(targets[0], number, comment), 'request', /positive issue number/);
  cases++;
}
for (const input of [null, {}, { title: '', body: '' }, { title: 'ok', body: null }]) {
  await rejects(() => writer.createIssue(targets[0], input), 'request', /title and a text body/);
  cases++;
}
for (const input of [null, {}, { body: ' ' }]) {
  await rejects(() => writer.createComment(targets[0], 7, input), 'request', /text body/);
  cases++;
}
assert.deepEqual(calls, []);
console.log(`github-issue-writer: ${cases} host-free cases passed (T-130; no network).`);
