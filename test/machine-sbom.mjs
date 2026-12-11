import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// T-142 (LBA-REQ-142, #242): the machine SBOM provider and its regeneration at capture Start, host-free (fake VIPM CLI).
const require = createRequire(import.meta.url);
const {
  checkMachineSbom, machineSbomProvider, machineSbomPath, regenerateMachineSbom, ecosystemInstallerFiles, MachineSbomRefusal, MACHINE_SBOM_DISPLAY_PATH,
  MACHINE_SBOM_MAX_BYTES, combineCycloneDx, readRecordedMachineSbom, vipmRunner,
} = require('../out/machineSbom.js');
const { fileWithConfirmation, IssueFilingRefusal } = require('../out/issueFiling.js');

let cases = 0;
const root = mkdtempSync(join(tmpdir(), 'lba-machine-sbom-'));
const localAppData = join(root, 'LocalAppData');
const sbomFile = join(localAppData, 'VITechnologies', 'ecosystem', 'sbom', 'machine.cdx.json');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const valid = (overrides = {}) => ({
  bomFormat: 'CycloneDX', specVersion: '1.5', serialNumber: 'urn:uuid:3e671687-395b-41f5-a30f-a58921a69b79', version: 1,
  metadata: { component: { type: 'application', name: 'x' } }, components: [{ type: 'library', name: 'jki_lib_caraya' }], ...overrides,
});
const write = (content) => {
  mkdirSync(dirname(sbomFile), { recursive: true });
  rmSync(sbomFile, { recursive: true, force: true });
  writeFileSync(sbomFile, typeof content === 'string' ? content : JSON.stringify(content));
};
const refusal = (result) => {
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.refusal, /[\r\n]/, 'a refusal is one line');
  assert.ok(!result.refusal.includes(root), 'a refusal names no local path');
  return result.refusal;
};

try {
  // The file is %LOCALAPPDATA%\VITechnologies\ecosystem\sbom\machine.cdx.json; no absolute LOCALAPPDATA, no file.
  assert.equal(machineSbomPath({ LOCALAPPDATA: localAppData }), sbomFile);
  for (const LOCALAPPDATA of [undefined, '', 'relative\\dir']) assert.equal(machineSbomPath({ LOCALAPPDATA }), undefined);
  assert.match(refusal(checkMachineSbom(undefined)), /%LOCALAPPDATA% is not set/);
  cases++;

  // Accepted: the lowercase SHA-256 of the exact bytes on disk (a UTF-8 BOM is tolerated and hashed as written).
  for (const text of [JSON.stringify(valid(), null, 2), `\uFEFF${JSON.stringify(valid())}`, JSON.stringify(valid({ components: [], serialNumber: undefined }))]) {
    write(text);
    const result = checkMachineSbom(sbomFile);
    assert.deepEqual(result, { ok: true, sha256: sha(readFileSync(sbomFile)) });
    assert.match(result.sha256, /^[0-9a-f]{64}$/);
    cases++;
  }

  // Refused, each with one line naming the unexpanded %LOCALAPPDATA% path only.
  rmSync(sbomFile, { force: true });
  assert.match(refusal(checkMachineSbom(sbomFile)), /does not exist; a capture Start with VIPM Pro writes it/);
  cases++;
  mkdirSync(sbomFile);
  assert.match(refusal(checkMachineSbom(sbomFile)), /is not a regular file/);
  rmSync(sbomFile, { recursive: true });
  cases++;
  // Larger than 64 MiB (a sparse file), or unreadable for another reason: refused with the error code only.
  write('');
  truncateSync(sbomFile, MACHINE_SBOM_MAX_BYTES + 1);
  assert.match(refusal(checkMachineSbom(sbomFile)), /is larger than 64 MiB/);
  assert.match(refusal(checkMachineSbom(`${sbomFile}\0`)), /could not be read \(ERR_INVALID_ARG_VALUE\)/);
  cases++;
  for (const [content, reason] of [
    ['', /is not JSON/],
    ['{"bomFormat":', /is not JSON/],
    [[], /not a JSON object/],
    [valid({ bomFormat: 'SPDX' }), /bomFormat is not CycloneDX/],
    [valid({ specVersion: '1.4' }), /specVersion is not 1\.5/],
    [valid({ specVersion: 1.5 }), /specVersion is not 1\.5/],
    [valid({ metadata: undefined }), /no metadata object/],
    [valid({ components: undefined }), /no components array/],
    [valid({ components: {} }), /no components array/],
    [valid({ components: [{ type: 'library' }] }), /component 0 has no valid type or no name/],
    [valid({ components: [{ type: 'bogus', name: 'a' }] }), /component 0 has no valid type or no name/],
    [valid({ components: [{ type: '', name: 'a' }] }), /component 0 has no valid type or no name/],
    [valid({ components: [{ type: 'library', name: 'a' }, 'b'] }), /component 1 has no valid type or no name/],
    [valid({ serialNumber: 'not-a-urn' }), /serialNumber is not a urn:uuid/],
  ]) {
    write(content);
    const text = refusal(checkMachineSbom(sbomFile));
    assert.match(text, reason);
    assert.ok(text.startsWith('No valid machine SBOM: ') && text.includes(MACHINE_SBOM_DISPLAY_PATH), text);
    cases++;
  }

  // The provider is fileWithConfirmation's machineSbom for one run: it reads that run's record and the file at every
  // call, and refuses an absent, malformed or stale record (the file's digest is no longer the recorded one).
  const present = (bytes) => ({ status: 'present', generatedAt: '2026-12-10T18:00:00.000Z', sha256: sha(bytes) });
  const refuses = async (provider, reason) => assert.rejects(provider(), (error) => {
    assert.ok(error instanceof MachineSbomRefusal);
    assert.match(error.message, reason);
    assert.doesNotMatch(error.message, /[\r\n]/);
    return true;
  });
  write(valid());
  const recorded = present(readFileSync(sbomFile));
  const provider = machineSbomProvider(recorded, sbomFile);
  assert.deepEqual(await provider(), { sha256: recorded.sha256 });
  write(valid({ serialNumber: 'urn:uuid:00000000-0000-4000-8000-000000000000' }));
  await refuses(provider, /changed after this run's capture Start, so the run's record is stale/);
  write(valid({ specVersion: '1.4' }));
  await refuses(provider, /specVersion is not 1\.5/);
  await refuses(machineSbomProvider(recorded, undefined), /%LOCALAPPDATA% is not set/);
  cases++;
  write(valid());
  for (const [record, reason] of [
    [undefined, /this run recorded no machine SBOM/],
    ['present', /this run recorded no machine SBOM/],
    [{ status: 'absent', generatedAt: 't', reason: 'x' }, /recorded the machine SBOM as absent/],
    [{ ...recorded, sha256: recorded.sha256.toUpperCase() }, /record has no valid digest/],
    [{ status: 'present' }, /record has no valid digest/],
  ]) {
    await refuses(machineSbomProvider(record, sbomFile), reason);
    cases++;
  }
  {
    // File Findings from Run (#205) passes the provider the record its run's capture.json carries.
    const run = join(root, 'run-recorded');
    mkdirSync(run, { recursive: true });
    assert.equal(readRecordedMachineSbom(run), undefined, 'a run without capture.json has no record');
    writeFileSync(join(run, 'capture.json'), JSON.stringify({ meta: { machineSbom: recorded } }));
    assert.deepEqual(await machineSbomProvider(readRecordedMachineSbom(run), sbomFile)(), { sha256: recorded.sha256 });
    for (const body of ['not json', '{}', '{"meta":null}', '{"meta":{}}']) {
      writeFileSync(join(run, 'capture.json'), body);
      await refuses(machineSbomProvider(readRecordedMachineSbom(run), sbomFile), /this run recorded no machine SBOM/);
    }
    cases++;
  }
  {
    // Without a file argument it reads the default path under the current %LOCALAPPDATA%.
    const saved = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = localAppData;
    try {
      assert.deepEqual(await machineSbomProvider(recorded)(), { sha256: recorded.sha256 });
    } finally {
      if (saved === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = saved;
    }
  }
  cases++;

  // Wired into the filing gate: a valid SBOM's digest is the one previewed; a missing one refuses with zero requests.
  const filing = async (machineSbom, decision = 'cancel') => {
    const requests = [];
    const writer = {
      findOpenIssuesWithLine: async (...args) => { requests.push(['find', ...args]); return []; },
      createIssue: async (...args) => { requests.push(['create', ...args]); return { number: 1, htmlUrl: 'https://github.com/x/y/issues/1' }; },
      createComment: async () => { throw new Error('unexpected'); },
    };
    let preview;
    const result = fileWithConfirmation({
      target: 'labview-benchmark-actor-plugins/actor-framework', kind: 'timing-gap', title: 'Gap', fingerprint: '0123456789abcdef',
      evidence: { verdict: 'WARN', description: 'Synthetic.' }, run: { id: 'run-1', subject: 'actor-framework', purpose: 'test' },
    }, {
      writer, account: 'octo', redaction: { userNames: [] }, machineSbom, recordedRun: async () => 'actor-framework-test',
      confirm: async (p) => { preview = p; return decision; },
    });
    return { result, requests, preview: () => preview };
  };
  write(valid());
  const accepted = await filing(machineSbomProvider(recorded, sbomFile));
  assert.equal((await accepted.result).outcome, 'cancelled');
  assert.equal(accepted.preview().machineSbomSha256, sha(readFileSync(sbomFile)));
  rmSync(sbomFile);
  const missing = await filing(machineSbomProvider(recorded, sbomFile));
  await assert.rejects(missing.result, (error) => error instanceof IssueFilingRefusal
    && /no valid SBOM exists for this machine \(%LOCALAPPDATA%\\VITechnologies\\ecosystem\\sbom\\machine\.cdx\.json does not exist; a capture Start with VIPM Pro writes it\)\. Nothing was filed\./.test(error.message));
  assert.deepEqual(missing.requests, []);
  // #250: a stale record keeps its own reason; a non-refusal error stays generic.
  write(valid());
  const stale = await filing(machineSbomProvider({ status: 'present', sha256: '0'.repeat(64) }, sbomFile));
  await assert.rejects(stale.result, (error) => /no valid SBOM exists for this machine \(the machine SBOM changed after this run's capture Start, so the run's record is stale; start a new capture\)\./.test(error.message));
  const broken = await filing(async () => { throw new Error('C:\\Users\\someone\\secret'); });
  await assert.rejects(broken.result, (error) => error.message === 'Issue filing refused: no valid SBOM exists for this machine. Nothing was filed.');
  // #250: the second check runs only after confirmation and the issue-list recheck; refusal prevents the write.
  write(valid());
  const secondCheck = async (failure) => {
    let calls = 0;
    return filing(async () => {
      calls += 1;
      if (calls === 1) return { sha256: sha(readFileSync(sbomFile)) };
      throw failure;
    }, 'confirm');
  };
  const secondRefusal = await secondCheck(new MachineSbomRefusal('No valid machine SBOM: the run record is stale; start a new capture.'));
  await assert.rejects(secondRefusal.result, (error) => error.message
    === 'Issue filing refused: the machine SBOM changed while the preview was open (the run record is stale; start a new capture); file again to see a fresh preview. Nothing was filed.');
  assert(!secondRefusal.requests.some(([kind]) => kind === 'create'), 'a second-check MachineSbomRefusal prevents issue creation');
  const secondBroken = await secondCheck(new Error('C:\\Users\\someone\\secret'));
  await assert.rejects(secondBroken.result, (error) => error.message
    === 'Issue filing refused: the machine SBOM changed while the preview was open; file again to see a fresh preview. Nothing was filed.');
  assert(!secondBroken.requests.some(([kind]) => kind === 'create'), 'a second-check ordinary error stays generic and prevents issue creation');
  rmSync(sbomFile);
  cases++;

  // Regeneration at capture Start, with a scripted VIPM CLI.
  const copy = (name, relative) => {
    const folder = join(root, 'copies', name);
    mkdirSync(join(folder, dirname(relative)), { recursive: true });
    writeFileSync(join(folder, relative), 'vipc');
    return folder;
  };
  const ie = copy('labview-icon-editor', join('.github', 'actions', 'apply-vipc', 'runner_dependencies.vipc'));
  const af = copy('actor-framework', join('Tooling', 'deployment', 'runner_dependencies.vipc'));
  const shared = { 'bom-ref': 'pkg:vipm/jki_lib_state_machine@2024.0.3.23', type: 'library', name: 'jki_lib_state_machine', purl: 'pkg:vipm/jki_lib_state_machine@2024.0.3.23' };
  const tools = { components: [{ type: 'application', name: 'vipm-cli', publisher: 'JKI', version: '26.3.2' }] };
  const vipmBom = (product, components) => ({
    $schema: 'http://cyclonedx.org/schema/bom-1.5.schema.json', bomFormat: 'CycloneDX', specVersion: '1.5',
    serialNumber: 'urn:uuid:d49b0979-5c41-4ee5-9e49-b25472e03c42', version: 1,
    metadata: { component: { 'bom-ref': `pkg:vipm/${product}`, name: product, type: 'application' }, timestamp: '2026-12-10T18:26:22.474Z', tools },
    components,
    dependencies: [{ ref: `pkg:vipm/${product}`, dependsOn: components.map((c) => c['bom-ref']) }],
  });
  const boms = {
    'labview-icon-editor': vipmBom('labview-icon-editor', [shared, { 'bom-ref': 'pkg:vipm/clash@1', type: 'library', name: 'clash', version: 'ie' }]),
    'actor-framework': vipmBom('actor-framework', [shared, { 'bom-ref': 'pkg:vipm/clash@1', type: 'library', name: 'clash', version: 'af' }]),
  };
  const fakeVipm = ({ about = { code: 0, stdout: JSON.stringify({ edition: 'Professional', cli_version: '26.3.2' }), timedOut: false }, sbom } = {}) => {
    const calls = [];
    const run = async (args, timeoutMs) => {
      calls.push({ args: [...args], timeoutMs });
      if (args[1] === 'about') return about;
      const name = args[args.indexOf('--product-name') + 1];
      const outcome = sbom ? sbom(name, args) : { code: 0 };
      if (outcome.code === 0 && outcome.write !== false) {
        writeFileSync(args[args.indexOf('--output') + 1], outcome.text ?? JSON.stringify(boms[name], null, 2));
      }
      return { code: outcome.code, stdout: '', timedOut: Boolean(outcome.timedOut) };
    };
    return { calls, run };
  };
  const now = () => new Date('2026-12-10T18:00:00.000Z');
  const drsSha = 'a'.repeat(64);
  const subjects = [{ name: 'labview-benchmark-actor', version: '3.2.0' }, { name: 'diadem-reviewer-station', version: 'v0.3.0', sha256: drsSha }];
  const subjectComponents = [
    { 'bom-ref': 'lba-subject:labview-benchmark-actor', type: 'application', name: 'labview-benchmark-actor', version: '3.2.0' },
    { 'bom-ref': 'lba-subject:diadem-reviewer-station', type: 'application', name: 'diadem-reviewer-station', version: 'v0.3.0', hashes: [{ alg: 'SHA-256', content: drsSha }] },
  ];
  const regenerate = (vipm, copies = [ie, af], extra = {}) => regenerateMachineSbom({ file: sbomFile, copies, run: vipm.run, now, timeoutSeconds: 60, subjects, ...extra });
  const noPath = (record) => assert.ok(!JSON.stringify(record).includes(root), 'the record names no local path');

  {
    write(valid());
    const vipm = fakeVipm();
    const record = await regenerate(vipm);
    noPath(record);
    const bytes = readFileSync(sbomFile);
    assert.deepEqual(record, { status: 'present', generatedAt: '2026-12-10T18:00:00.000Z', sha256: sha(bytes), vipmEdition: 'Professional' });
    assert.deepEqual(checkMachineSbom(sbomFile), { ok: true, sha256: record.sha256 });
    // The record capture Start writes is what binds filing for this run to this generation.
    assert.deepEqual(await machineSbomProvider(record, sbomFile)(), { sha256: record.sha256 });
    // The documented VIPM CLI calls: the edition, then one `vipm sbom <vipc>` per copy, each with a timeout.
    assert.deepEqual(vipm.calls.map((c) => c.args), [
      ['--json', 'about'],
      ['sbom', join(ie, '.github', 'actions', 'apply-vipc', 'runner_dependencies.vipc'), '--format', 'cyclonedx', '--schema-version', '1.5',
        '--product-name', 'labview-icon-editor', '--output', vipm.calls[1].args[9], '--timeout', '60'],
      ['sbom', join(af, 'Tooling', 'deployment', 'runner_dependencies.vipc'), '--format', 'cyclonedx', '--schema-version', '1.5',
        '--product-name', 'actor-framework', '--output', vipm.calls[2].args[9], '--timeout', '60'],
    ]);
    assert.ok(vipm.calls.every((c) => c.timeoutMs === 90_000), 'each call is killed 30 s after the CLI timeout');
    const combined = JSON.parse(bytes.toString('utf8'));
    assert.equal(combined.bomFormat, 'CycloneDX');
    assert.equal(combined.specVersion, '1.5');
    assert.equal(combined.metadata.timestamp, '2026-12-10T18:00:00.000Z');
    assert.deepEqual(combined.metadata.tools, tools);
    const refs = combined.components.map((c) => c['bom-ref']);
    assert.deepEqual(refs, ['pkg:vipm/labview-icon-editor', shared['bom-ref'], 'pkg:vipm/clash@1', 'pkg:vipm/actor-framework', 'copy-1:pkg:vipm/clash@1',
      'lba-subject:labview-benchmark-actor', 'lba-subject:diadem-reviewer-station']);
    // #247 subject 5: the running LBA and the pinned DRS (with its package digest) are components the machine depends on.
    assert.deepEqual(combined.components.slice(-2), subjectComponents);
    assert.equal(new Set(refs).size, refs.length, 'every bom-ref is unique');
    assert.deepEqual(combined.dependencies, [
      { ref: 'lba-machine', dependsOn: ['pkg:vipm/labview-icon-editor', 'pkg:vipm/actor-framework', 'lba-subject:labview-benchmark-actor', 'lba-subject:diadem-reviewer-station'] },
      { ref: 'pkg:vipm/labview-icon-editor', dependsOn: [shared['bom-ref'], 'pkg:vipm/clash@1'] },
      { ref: 'pkg:vipm/actor-framework', dependsOn: [shared['bom-ref'], 'copy-1:pkg:vipm/clash@1'] },
    ]);
    assert.deepEqual(readdirSync(dirname(sbomFile)), ['machine.cdx.json'], 'the per-copy documents are removed');
    cases++;
  }

  // Every failure removes the previous SBOM first, records why, and never throws: the capture still starts.
  const absent = async (vipm, copies, reason, extra = {}, options = {}) => {
    write(valid());
    const record = await regenerate(vipm, copies, options);
    noPath(record);
    assert.equal(record.status, 'absent');
    assert.equal(record.sha256, undefined);
    assert.match(record.reason, reason);
    for (const [key, value] of Object.entries(extra)) assert.deepEqual(record[key], value, key);
    assert.equal(existsSync(sbomFile), false, 'the previous SBOM is gone');
    assert.match(refusal(checkMachineSbom(sbomFile)), /does not exist/);
    assert.deepEqual(readdirSync(dirname(sbomFile)), [], 'no work folder is left');
    cases++;
    return vipm.calls;
  };
  for (const copies of [null, []]) {
    assert.equal((await absent(fakeVipm(), copies, /machineSbomCopies lists no plugins copies/)).length, 0);
  }
  for (const copies of [['relative'], [42], 'C:\\copies']) await absent(fakeVipm(), copies, /must list absolute folders/);
  await absent(fakeVipm(), [ie, join(root, 'copies', 'no-vipc')], /the copy no-vipc is not an existing folder/);
  mkdirSync(join(root, 'copies', 'empty'), { recursive: true });
  await absent(fakeVipm(), [ie, join(root, 'copies', 'empty')],
    /the copy empty has no runner_dependencies\.vipc \(looked in \.github[\\/]actions[\\/]apply-vipc, Tooling[\\/]deployment and the copy root\)/);
  const both = copy('both', 'runner_dependencies.vipc');
  mkdirSync(join(both, 'Tooling', 'deployment'), { recursive: true });
  writeFileSync(join(both, 'Tooling', 'deployment', 'runner_dependencies.vipc'), 'vipc');
  await absent(fakeVipm(), [both], /the copy both has more than one runner_dependencies\.vipc \(Tooling[\\/]deployment[\\/]runner_dependencies\.vipc, runner_dependencies\.vipc\)/);
  // VIPM Community: `--json` needs Pro, so `vipm --json about` exits 6 (ENTITLEMENT_ERROR); no SBOM is attempted.
  const community = await absent(fakeVipm({ about: { code: 6, stdout: '', timedOut: false } }), [ie],
    /vipm --json about refused: VIPM Pro is required \(exit 6/, { vipmExitCode: 6 });
  assert.equal(community.length, 1);
  await absent(fakeVipm({ about: { code: 0, stdout: JSON.stringify({ edition: 'Community' }), timedOut: false } }), [ie],
    /VIPM Community edition: VIPM Pro is required/, { vipmEdition: 'Community' });
  await absent(fakeVipm({ about: { code: 0, stdout: 'not json', timedOut: false } }), [ie], /did not report an edition/);
  await absent(fakeVipm({ about: { code: null, stdout: '', timedOut: false } }), [ie], /could not run \(is the VIPM CLI on PATH\?\)/, { vipmExitCode: null });
  await absent(fakeVipm({ about: { code: null, stdout: '', timedOut: true } }), [ie], /vipm --json about timed out/);
  await absent(fakeVipm({ sbom: (name) => (name === 'actor-framework' ? { code: 6 } : { code: 0 }) }), [ie, af],
    /vipm sbom for actor-framework refused: VIPM Pro is required/, { vipmExitCode: 6, vipmEdition: 'Professional' });
  await absent(fakeVipm({ sbom: () => ({ code: 124 }) }), [ie], /vipm sbom for labview-icon-editor timed out/, { vipmExitCode: 124 });
  await absent(fakeVipm({ sbom: () => ({ code: null, timedOut: true }) }), [ie], /timed out/, { vipmExitCode: null });
  await absent(fakeVipm({ sbom: () => ({ code: 14 }) }), [ie], /failed with exit code 14/, { vipmExitCode: 14 });
  await absent(fakeVipm({ sbom: () => ({ code: 0, write: false }) }), [ie], /wrote no readable JSON/);
  await absent(fakeVipm({ sbom: () => ({ code: 0, text: JSON.stringify(valid({ specVersion: '1.6' })) }) }), [ie],
    /wrote no CycloneDX 1\.5 document \(specVersion is not 1\.5\)/);
  {
    const record = await regenerateMachineSbom({ file: undefined, copies: [ie], run: fakeVipm().run, now });
    assert.deepEqual(record, { status: 'absent', generatedAt: '2026-12-10T18:00:00.000Z', reason: '%LOCALAPPDATA% is not set' });
    cases++;
  }
  {
    // Defaults: the real clock and the real VIPM CLI (never reached here, because %LOCALAPPDATA% is not set).
    const record = await regenerateMachineSbom({ file: undefined, copies: [ie] });
    assert.equal(record.status, 'absent');
    assert.ok(!Number.isNaN(Date.parse(record.generatedAt)));
    cases++;
  }
  {
    // A repeated copy is built once; a copy whose vipc lists no packages gives a document without components.
    const vipm = fakeVipm({ sbom: () => ({ code: 0, text: JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', metadata: {} }) }) });
    const record = await regenerate(vipm, [ie, `${join(ie, 'x')}${sep}..`]);
    assert.equal(record.status, 'present');
    assert.equal(vipm.calls.length, 2);
    assert.deepEqual(JSON.parse(readFileSync(sbomFile, 'utf8')).components, [{ type: 'application', name: 'labview-icon-editor', 'bom-ref': 'copy-0:labview-icon-editor' }, ...subjectComponents]);
    cases++;
  }
  await absent(fakeVipm({ about: { code: 0, stdout: JSON.stringify({ edition: 5 }), timedOut: false } }), [ie], /did not report an edition/);
  {
    // The previous SBOM cannot be removed (here a non-empty folder): absent, and VIPM is never called.
    rmSync(sbomFile, { recursive: true, force: true });
    mkdirSync(join(sbomFile, 'stuck'), { recursive: true });
    const vipm = fakeVipm();
    const record = await regenerate(vipm, [ie]);
    assert.equal(record.status, 'absent');
    assert.match(record.reason, /the previous machine SBOM could not be removed/);
    assert.equal(vipm.calls.length, 0);
    rmSync(sbomFile, { recursive: true, force: true });
    cases++;
  }
  {
    // The combined SBOM cannot be moved into place: absent with the error code, and the work folder is removed.
    const vipm = fakeVipm({ sbom: () => { mkdirSync(join(sbomFile, 'stuck'), { recursive: true }); return { code: 0 }; } });
    write(valid());
    const record = await regenerate(vipm, [ie]);
    noPath(record);
    assert.equal(record.status, 'absent');
    assert.match(record.reason, /the machine SBOM could not be written \([A-Z]+\)/);
    assert.deepEqual(readdirSync(dirname(sbomFile)), ['machine.cdx.json']);
    rmSync(sbomFile, { recursive: true, force: true });
    cases++;
  }

  // #247: the ecosystem installer's files under %ProgramData%\VITechnologies\ecosystem.
  assert.deepEqual(ecosystemInstallerFiles({ ProgramData: join(root, 'PD') }), {
    filing: join(root, 'PD', 'VITechnologies', 'ecosystem', 'filing.json'),
    inventory: join(root, 'PD', 'VITechnologies', 'ecosystem', 'sbom', 'inventory.cdx.json'),
    receipt: join(root, 'PD', 'VITechnologies', 'ecosystem', 'receipts', 'detection.json'),
  });
  assert.equal(ecosystemInstallerFiles({ PROGRAMDATA: join(root, 'PD') }).filing, join(root, 'PD', 'VITechnologies', 'ecosystem', 'filing.json'));
  for (const env of [{}, { ProgramData: '' }, { ProgramData: 'relative' }]) assert.equal(ecosystemInstallerFiles(env), undefined);
  cases++;
  const installer = {
    filing: join(root, 'PD', 'filing.json'), inventory: join(root, 'PD', 'sbom', 'inventory.cdx.json'), receipt: join(root, 'PD', 'receipts', 'detection.json'),
  };
  // #259: the kit's receipt, as filing/provision.py writes it (prerequisitesMet is `not refusalReasons`; #263: filingJson).
  const receiptDoc = (refusalReasons, prerequisitesMet = refusalReasons.length === 0, filingJson = { state: 'current' }) => ({
    schema: 'ecosystem-filing-detection@1', capabilities: { prerequisitesMet, refusalReasons }, ...(filingJson === null ? {} : { filingJson }),
  });
  const putInstaller = (filing, inventory, receipt = receiptDoc([])) => {
    rmSync(join(root, 'PD'), { recursive: true, force: true });
    mkdirSync(join(root, 'PD', 'sbom'), { recursive: true });
    mkdirSync(join(root, 'PD', 'receipts'), { recursive: true });
    if (filing !== undefined) writeFileSync(installer.filing, typeof filing === 'string' ? filing : JSON.stringify(filing));
    if (inventory !== undefined) writeFileSync(installer.inventory, typeof inventory === 'string' ? inventory : JSON.stringify(inventory));
    if (receipt !== null) writeFileSync(installer.receipt, typeof receipt === 'string' ? receipt : JSON.stringify(receipt));
  };
  const filingDoc = (pluginsCopies) => ({ schema: 'ecosystem-filing@1', pluginsCopies, labview: '2025 Q3 64-bit' });
  {
    // An empty setting reads the copies from filing.json; the installer inventory is required for these copies.
    putInstaller(filingDoc([ie, af]));
    write(valid());
    const vipm = fakeVipm();
    const record = await regenerate(vipm, [], { installer });
    noPath(record);
    assert.equal(record.status, 'absent');
    assert.match(record.reason, /inventory\.cdx\.json does not exist; install the ecosystem kit/);
    assert.equal(vipm.calls.length, 0);
    cases++;
  }
  {
    // A non-empty setting wins: filing.json is not read, and a missing installer inventory is optional.
    putInstaller('not json');
    const vipm = fakeVipm();
    assert.equal((await regenerate(vipm, [af], { installer })).status, 'present');
    assert.equal(vipm.calls.length, 2);
    cases++;
  }
  {
    // The setting still wins over a valid filing.json: only its copy is built, and the missing inventory stays optional.
    putInstaller(filingDoc([ie, af]));
    const vipm = fakeVipm();
    assert.equal((await regenerate(vipm, [af], { installer })).status, 'present');
    assert.equal(vipm.calls.length, 2);
    cases++;
  }
  {
    // A required inventory that exists but cannot be read is refused like a missing one, before VIPM is called.
    putInstaller(filingDoc([ie]));
    mkdirSync(installer.inventory);
    assert.equal((await absent(fakeVipm(), [], /inventory\.cdx\.json is not a regular file/, {}, { installer })).length, 0);
  }
  // filing.json or required inventory missing/invalid: absent with a path-free reason, and VIPM is never called.
  const installerAbsent = async (filingContent, reason, inventory) => {
    putInstaller(filingContent, inventory);
    assert.equal((await absent(fakeVipm(), [], reason, {}, { installer })).length, 0);
  };
  await installerAbsent(undefined, /machineSbomCopies lists no plugins copies and %ProgramData%\\VITechnologies\\ecosystem\\filing\.json does not exist/);
  assert.equal((await absent(fakeVipm(), [], /filing\.json cannot be found \(%ProgramData% is not set\)/)).length, 0);
  await installerAbsent('{', /filing\.json is not JSON/);
  await installerAbsent({ schema: 'ecosystem-filing@2', pluginsCopies: [ie] }, /filing\.json is not an ecosystem-filing@1 document/);
  await installerAbsent([ie], /filing\.json is not an ecosystem-filing@1 document/);
  await installerAbsent(filingDoc([]), /filing\.json pluginsCopies lists no plugins copies/);
  await installerAbsent(filingDoc(['relative']), /filing\.json pluginsCopies must list absolute folders/);
  {
    putInstaller();
    mkdirSync(installer.filing);
    assert.equal((await absent(fakeVipm(), [], /filing\.json is not a regular file/, {}, { installer })).length, 0);
    putInstaller(' '.repeat(1024 * 1024 + 1));
    assert.equal((await absent(fakeVipm(), [], /filing\.json is larger than 1 MiB/, {}, { installer })).length, 0);
  }
  // An inventory that exists but is not CycloneDX 1.5 makes the SBOM absent before VIPM is called.
  await installerAbsent(filingDoc([ie]), /inventory\.cdx\.json is not JSON/, 'nope');
  await installerAbsent(filingDoc([ie]), /inventory\.cdx\.json is not a CycloneDX 1\.5 document \(specVersion is not 1\.5\)/, valid({ specVersion: '1.4' }));
  await installerAbsent(filingDoc([ie]), /inventory\.cdx\.json is not a CycloneDX 1\.5 document \(it has no components array\)/, valid({ components: undefined }));
  for (const component of ['kit', { type: 'bogus', name: 'kit' }, { type: 'application' }]) {
    await installerAbsent(filingDoc([ie]), /inventory\.cdx\.json is not a CycloneDX 1\.5 document \(metadata\.component has no valid type or no name\)/,
      valid({ metadata: { component } }));
  }
  {
    // A valid inventory (subjects 2-4) is merged: its kit becomes a component the machine depends on, its components are
    // listed once beside the vipc packages, and a bom-ref it uses for different content is renamed.
    const inventory = {
      bomFormat: 'CycloneDX', specVersion: '1.5', version: 1,
      metadata: { component: { 'bom-ref': 'kit:ecosystem-installer', type: 'application', name: 'ecosystem-installer', version: '1.0.0' } },
      components: [
        { 'bom-ref': 'git:labview-icon-editor@0123abc', type: 'application', name: 'labview-icon-editor', version: '0123abc' },
        { 'bom-ref': 'msi:labview-2025-q3-64', type: 'application', name: 'LabVIEW 2025 Q3 (64-bit)', version: '25.3' },
        shared,
        { 'bom-ref': 'pkg:vipm/clash@1', type: 'library', name: 'clash', version: 'inventory' },
      ],
      dependencies: [{ ref: 'kit:ecosystem-installer', dependsOn: ['git:labview-icon-editor@0123abc', 'msi:labview-2025-q3-64'] }],
    };
    putInstaller(filingDoc([ie, af]), inventory);
    const record = await regenerate(fakeVipm(), [], { installer });
    noPath(record);
    assert.equal(record.status, 'present');
    const combined = JSON.parse(readFileSync(sbomFile, 'utf8'));
    assert.deepEqual(combined.components.map((c) => c['bom-ref']), [
      'pkg:vipm/labview-icon-editor', shared['bom-ref'], 'pkg:vipm/clash@1', 'pkg:vipm/actor-framework', 'copy-1:pkg:vipm/clash@1',
      'kit:ecosystem-installer', 'git:labview-icon-editor@0123abc', 'msi:labview-2025-q3-64', 'copy-2:pkg:vipm/clash@1',
      'lba-subject:labview-benchmark-actor', 'lba-subject:diadem-reviewer-station',
    ]);
    assert.deepEqual(combined.dependencies[0].dependsOn, ['pkg:vipm/labview-icon-editor', 'pkg:vipm/actor-framework', 'kit:ecosystem-installer',
      'lba-subject:labview-benchmark-actor', 'lba-subject:diadem-reviewer-station']);
    assert.deepEqual(combined.dependencies.at(-1), { ref: 'kit:ecosystem-installer', dependsOn: ['git:labview-icon-editor@0123abc', 'msi:labview-2025-q3-64'] });
    assert.deepEqual(checkMachineSbom(sbomFile), { ok: true, sha256: record.sha256 });
    cases++;
  }
  // #259: whenever the installer's files are used, the receipt must record that the kit found every prerequisite.
  // Otherwise the SBOM is absent, before VIPM is called, with a path-free reason naming only the kit's known reasons.
  const receiptAbsent = async (receipt, reason, copies = [], inventory = valid()) => {
    putInstaller(filingDoc([ie, af]), inventory, receipt);
    const calls = await absent(fakeVipm(), copies, reason, {}, { installer });
    assert.equal(calls.length, 0, 'VIPM is not called');
  };
  for (const reason of ['vipm-absent', 'vipm-not-pro', 'labview-absent', 'labview-activation-not-proven']) {
    await receiptAbsent(receiptDoc([reason]), new RegExp(`^the filing kit found: ${reason}$`));
  }
  await receiptAbsent(receiptDoc(['labview-activation-not-proven', 'vipm-absent', 'labview-absent']), /^the filing kit found: vipm-absent, labview-absent, labview-activation-not-proven$/);
  // A reason the kit does not define is never echoed (it could carry a path); a contradictory or partial receipt refuses.
  const unmet = /^%ProgramData%\\VITechnologies\\ecosystem\\receipts\\detection\.json does not record that the filing kit's prerequisites are met$/;
  await receiptAbsent(receiptDoc([join(root, 'secret')]), unmet);
  await receiptAbsent(receiptDoc(['labview-absent'], true), /^the filing kit found: labview-absent$/);
  await receiptAbsent(receiptDoc([], 'true'), unmet);
  await receiptAbsent(receiptDoc([], false), unmet);
  await receiptAbsent({ schema: 'ecosystem-filing-detection@1', capabilities: { prerequisitesMet: true } }, unmet);
  await receiptAbsent({ schema: 'ecosystem-filing-detection@1' }, unmet);
  await receiptAbsent(null, /^%ProgramData%\\VITechnologies\\ecosystem\\receipts\\detection\.json does not exist; install the ecosystem kit$/);
  await receiptAbsent('{', /receipts\\detection\.json is not JSON/);
  await receiptAbsent({ ...receiptDoc([]), schema: 'ecosystem-filing-detection@2' }, /receipts\\detection\.json is not an ecosystem-filing-detection@1 document/);
  await receiptAbsent([receiptDoc([])], /receipts\\detection\.json is not an ecosystem-filing-detection@1 document/);
  await receiptAbsent(' '.repeat(1024 * 1024 + 1), /receipts\\detection\.json is larger than 1 MiB/);
  {
    putInstaller(filingDoc([ie, af]), valid(), null);
    mkdirSync(installer.receipt);
    assert.equal((await absent(fakeVipm(), [], /receipts\\detection\.json is not a regular file/, {}, { installer })).length, 0);
  }
  // A setting's copies with a merged inventory still use the installer's files, so the receipt is required.
  await receiptAbsent(receiptDoc(['labview-absent']), /^the filing kit found: labview-absent$/, [ie]);
  {
    // The setting's copies without an installer inventory are unchanged: the receipt is not read.
    putInstaller(filingDoc([ie, af]), undefined, receiptDoc(['labview-absent']));
    assert.equal((await regenerate(fakeVipm(), [ie], { installer })).status, 'present');
    putInstaller(undefined, undefined, '{');
    assert.equal((await regenerate(fakeVipm(), [ie], { installer })).status, 'present');
    cases++;
  }
  {
    // A met receipt with installer copies and inventory: present.
    putInstaller(filingDoc([ie]), valid(), receiptDoc([]));
    const record = await regenerate(fakeVipm(), [], { installer });
    assert.equal(record.status, 'present');
    assert.deepEqual(checkMachineSbom(sbomFile), { ok: true, sha256: record.sha256 });
    cases++;
  }
  // #263: copies from filing.json also need the receipt to record that the kit wrote it. With no plugins copy ready, the
  // kit keeps the previous filing.json and records not-written (prerequisites met, exit 3); only its own reason is named.
  const notWritten = (reason) => receiptDoc([], true, { state: 'not-written', ...(reason === undefined ? {} : { reason }) });
  const receiptPath = String.raw`^%ProgramData%\\VITechnologies\\ecosystem\\receipts\\detection\.json`;
  await receiptAbsent(notWritten('no-plugins-copy-ready'), new RegExp(`${receiptPath} records that the filing kit did not write filing\\.json \\(no-plugins-copy-ready\\)$`));
  for (const reason of [undefined, join(root, 'secret')]) {
    await receiptAbsent(notWritten(reason), new RegExp(`${receiptPath} records that the filing kit did not write filing\\.json$`));
  }
  const unwritten = new RegExp(`${receiptPath} does not record that the filing kit wrote filing\\.json$`);
  for (const filingJson of [null, 'current', {}, { state: 'Current' }, { state: 'written' }]) {
    await receiptAbsent(receiptDoc([], true, filingJson), unwritten);
  }
  // Unmet prerequisites are named first.
  await receiptAbsent(receiptDoc(['labview-absent'], false, { state: 'not-written' }), /^the filing kit found: labview-absent$/);
  {
    // Listed copies do not come from filing.json, so its state is not checked, with or without a merged inventory.
    for (const inventory of [valid(), undefined]) {
      putInstaller(filingDoc([ie, af]), inventory, notWritten('no-plugins-copy-ready'));
      assert.equal((await regenerate(fakeVipm(), [ie], { installer })).status, 'present');
    }
    cases++;
  }
  rmSync(join(root, 'PD'), { recursive: true, force: true });
  // Subject 5 cannot be built: absent. A reason from the extension (the DRS pin is unreadable) stops before VIPM is called.
  assert.equal((await absent(fakeVipm(), [ie], /the pinned DRS version could not be read/, {},
    { subjects: 'the pinned DRS version could not be read from the extension package' })).length, 0);
  await absent(fakeVipm(), [ie], /the diadem-reviewer-station digest is not a lowercase SHA-256/, {},
    { subjects: [{ name: 'diadem-reviewer-station', version: 'v0.3.0', sha256: 'A'.repeat(64) }] });
  await absent(fakeVipm(), [ie], /an LBA or DRS subject has no name or version/, {}, { subjects: [{ name: 'labview-benchmark-actor', version: '' }] });
  {
    // A subject whose bom-ref a vipc package already uses gets a numbered bom-ref, so every bom-ref stays unique.
    const vipm = fakeVipm({ sbom: () => ({ code: 0, text: JSON.stringify(vipmBom('labview-icon-editor', [{ 'bom-ref': 'lba-subject:x', type: 'library', name: 'x' }])) }) });
    write(valid());
    assert.equal((await regenerate(vipm, [ie], { subjects: [{ name: 'x', version: '1' }] })).status, 'present');
    const refs = JSON.parse(readFileSync(sbomFile, 'utf8')).components.map((c) => c['bom-ref']);
    assert.deepEqual(refs.slice(-2), ['lba-subject:x', 'lba-subject-2:x']);
    cases++;
  }

  // One OS-held lock (a named pipe or abstract socket) serializes delete, generate, publish and hash across processes.
  {
    // Two Starts at once in one process: the second waits for the first, then rebuilds; each records its own digest.
    write(valid());
    const [first, second] = await Promise.all([regenerate(fakeVipm(), [ie]), regenerate(fakeVipm(), [ie])]);
    assert.equal(first.status, 'present');
    assert.equal(second.status, 'present');
    assert.notEqual(first.sha256, second.sha256);
    assert.deepEqual(checkMachineSbom(sbomFile), { ok: true, sha256: second.sha256 });
    await assert.rejects(machineSbomProvider(first, sbomFile)(), /record is stale/);
    assert.deepEqual(readdirSync(dirname(sbomFile)), ['machine.cdx.json'], 'nothing but the SBOM is left');
    cases++;
  }
  const child = (script, ...args) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    let stdout = '';
    proc.stdout.on('data', (chunk) => { stdout += chunk; });
    let exited = false;
    const exit = new Promise((resolve) => proc.on('exit', (code) => { exited = true; resolve({ code, stdout }); }));
    // Fails instead of hanging if the child dies or never answers.
    const line = (timeoutMs = 30000) => new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const poll = () => {
        if (stdout.includes('\n')) resolve(stdout);
        else if (exited) reject(new Error(`child exited before printing a line: ${JSON.stringify(stdout)}`));
        else if (Date.now() > deadline) { proc.kill('SIGKILL'); reject(new Error(`child printed no line within ${timeoutMs} ms`)); }
        else setTimeout(poll, 20);
      };
      poll();
    });
    return { proc, line, exit };
  };
  const moduleUrl = JSON.stringify(new URL('../out/machineSbom.js', import.meta.url).href);
  {
    // Another process holds the lock: this Start waits, then records absent without calling VIPM. When that process
    // dies (a crash), the OS releases the lock and the next Start rebuilds; there is no lock file to recover.
    const holder = child(`import { createServer } from 'node:net'; import m from ${moduleUrl};
      createServer().listen(m.machineSbomLockName(process.argv[1]), () => console.log('held'));`, sbomFile);
    assert.match(await holder.line(), /held/);
    const vipm = fakeVipm();
    const record = await regenerateMachineSbom({ file: sbomFile, copies: [ie], run: vipm.run, now, lockWaitMs: 300, subjects: [] });
    assert.equal(record.status, 'absent');
    assert.match(record.reason, /another capture Start is still rebuilding the machine SBOM/);
    assert.equal(vipm.calls.length, 0);
    assert.equal(checkMachineSbom(sbomFile).ok, true, 'the other Start\'s SBOM is left alone');
    holder.proc.kill('SIGKILL');
    await holder.exit;
    assert.equal((await regenerate(fakeVipm(), [ie])).status, 'present');
    cases++;
  }
  {
    // Another process that reaches the same folder through a different spelling (a junction or symlink) holds the same
    // lock, so this Start still waits instead of rebuilding beside it.
    const alias = join(root, 'sbom-alias');
    symlinkSync(dirname(sbomFile), alias, 'junction');
    const holder = child(`import { createServer } from 'node:net'; import m from ${moduleUrl};
      createServer().listen(m.machineSbomLockName(process.argv[1]), () => console.log('held'));`, join(alias, basename(sbomFile)));
    try {
      assert.match(await holder.line(), /held/);
      const vipm = fakeVipm();
      const record = await regenerateMachineSbom({ file: sbomFile, copies: [ie], run: vipm.run, now, lockWaitMs: 300, subjects: [] });
      assert.equal(record.status, 'absent');
      assert.match(record.reason, /another capture Start is still rebuilding the machine SBOM/);
      assert.equal(vipm.calls.length, 0);
    } finally {
      holder.proc.kill('SIGKILL');
      await holder.exit;
      unlinkSync(alias);
    }
    cases++;
  }
  {
    // Two separate processes rebuild at once: their VIPM calls never overlap, and each records a valid generation.
    const log = join(root, 'overlap.log');
    writeFileSync(log, '');
    const script = `import { appendFileSync, writeFileSync } from 'node:fs'; import m from ${moduleUrl};
      const [file, copy, log, bom] = process.argv.slice(1);
      const run = async (args) => {
        appendFileSync(log, 'start\\n');
        await new Promise((r) => setTimeout(r, 150));
        if (args[0] === 'sbom') writeFileSync(args[args.indexOf('--output') + 1], bom);
        appendFileSync(log, 'end\\n');
        return { code: 0, stdout: JSON.stringify({ edition: 'Professional' }), timedOut: false };
      };
      console.log(JSON.stringify(await m.regenerateMachineSbom({ file, copies: [copy], run, subjects: [] })));`;
    const bom = JSON.stringify(boms['labview-icon-editor']);
    const runs = [child(script, sbomFile, ie, log, bom), child(script, sbomFile, ie, log, bom)];
    const records = (await Promise.all(runs.map((r) => r.exit))).map(({ code, stdout }) => { assert.equal(code, 0); return JSON.parse(stdout); });
    assert.deepEqual(records.map((r) => r.status), ['present', 'present']);
    assert.notEqual(records[0].sha256, records[1].sha256);
    assert.ok(records.some((r) => r.sha256 === checkMachineSbom(sbomFile).sha256));
    assert.match(readFileSync(log, 'utf8'), /^(start\nend\n){4}$/, 'no VIPM call overlaps another process\'s rebuild');
    cases++;
  }
  {
    // The folder cannot be created: absent.
    const blocker = join(root, 'a-file');
    writeFileSync(blocker, '');
    const record = await regenerateMachineSbom({ file: join(blocker, 'sbom', 'machine.cdx.json'), copies: [ie], run: fakeVipm().run, now });
    noPath(record);
    assert.match(record.reason, /the machine SBOM folder could not be created \([A-Z]+\)/);
    cases++;
  }
  {
    // Copies in folders of the same name get distinct product names, so their products and dependencies stay apart.
    const twin = copy(join('other', 'labview-icon-editor'), join('.github', 'actions', 'apply-vipc', 'runner_dependencies.vipc'));
    const vipm = fakeVipm({ sbom: (name) => ({ code: 0, text: JSON.stringify(vipmBom(name, name === 'labview-icon-editor' ? [shared] : [])) }) });
    const record = await regenerate(vipm, [ie, twin], { subjects: [] });
    assert.equal(record.status, 'present');
    assert.deepEqual(vipm.calls.slice(1).map((c) => c.args[c.args.indexOf('--product-name') + 1]), ['labview-icon-editor', 'labview-icon-editor-2']);
    assert.deepEqual(JSON.parse(readFileSync(sbomFile, 'utf8')).dependencies, [
      { ref: 'lba-machine', dependsOn: ['pkg:vipm/labview-icon-editor', 'pkg:vipm/labview-icon-editor-2'] },
      { ref: 'pkg:vipm/labview-icon-editor', dependsOn: [shared['bom-ref']] },
      { ref: 'pkg:vipm/labview-icon-editor-2', dependsOn: [] },
    ]);
    // Combined directly, two identical products still stay two components with their own dependency rows.
    const same = combineCycloneDx([
      { name: 'src', bom: vipmBom('src', [shared]) }, { name: 'src', bom: vipmBom('src', []) },
    ], 't', 'urn:uuid:3e671687-395b-41f5-a30f-a58921a69b79');
    assert.deepEqual(same.components.map((c) => c['bom-ref']), ['pkg:vipm/src', shared['bom-ref'], 'copy-1:pkg:vipm/src']);
    assert.deepEqual(same.dependencies, [
      { ref: 'lba-machine', dependsOn: ['pkg:vipm/src', 'copy-1:pkg:vipm/src'] },
      { ref: 'pkg:vipm/src', dependsOn: [shared['bom-ref']] },
      { ref: 'copy-1:pkg:vipm/src', dependsOn: [] },
    ]);
    // After a bom-ref collision, identical later packages reuse the renamed reference: A, B, B gives two components.
    const pkg = (version) => ({ type: 'library', name: 'clash', version, 'bom-ref': 'pkg:vipm/clash' });
    const abb = combineCycloneDx(['a', 'b', 'c'].map((name, i) => ({ name, bom: {
      metadata: { component: { type: 'application', name, 'bom-ref': name } },
      components: [pkg(i === 0 ? '1' : '2')], dependencies: [{ ref: name, dependsOn: ['pkg:vipm/clash'] }],
    } })), 't', 'urn:uuid:3e671687-395b-41f5-a30f-a58921a69b79');
    assert.deepEqual(abb.components.map((c) => c['bom-ref']), ['a', 'pkg:vipm/clash', 'b', 'copy-1:pkg:vipm/clash', 'c']);
    assert.deepEqual(abb.dependencies.slice(1), [
      { ref: 'a', dependsOn: ['pkg:vipm/clash'] }, { ref: 'b', dependsOn: ['copy-1:pkg:vipm/clash'] }, { ref: 'c', dependsOn: ['copy-1:pkg:vipm/clash'] },
    ]);
    cases++;
  }

  // Combining tolerates the shapes CycloneDX 1.5 allows: no product, unreferenced components, legacy tool arrays.
  {
    const lone = { type: 'library', name: 'anonymous' };
    const combined = combineCycloneDx([
      { name: 'first', bom: { metadata: { tools: [{ name: 'vipm', version: '26.3', vendor: 'JKI' }, { name: 'bare' }, {}, 'odd'] }, components: [lone, lone, 'junk'],
        dependencies: ['junk', { ref: 7 }, { ref: 'copy-0:first', dependsOn: 'not-an-array' }, { ref: 'x', dependsOn: [1, 'y'] }] } },
      { name: 'second', bom: { metadata: 'junk', components: 'junk', dependencies: 'junk' } },
    ], '2026-12-10T18:00:00.000Z', 'urn:uuid:3e671687-395b-41f5-a30f-a58921a69b79');
    assert.deepEqual(combined.components, [
      { type: 'application', name: 'first', 'bom-ref': 'copy-0:first' }, lone, { type: 'application', name: 'second', 'bom-ref': 'copy-1:second' },
    ]);
    assert.deepEqual(combined.metadata.tools, { components: [
      { type: 'application', name: 'vipm', version: '26.3', publisher: 'JKI' }, { type: 'application', name: 'bare' }, { type: 'application', name: 'unknown' }, 'odd',
    ] });
    assert.deepEqual(combined.dependencies, [
      { ref: 'lba-machine', dependsOn: ['copy-0:first', 'copy-1:second'] }, { ref: 'copy-0:first', dependsOn: [] }, { ref: 'x', dependsOn: ['y'] },
    ]);
    assert.equal(combineCycloneDx([], 't', 's').metadata.tools.components.length, 0);
    cases++;
  }

  // The real runner: no shell, exit code and stdout passed through, killed at the timeout, null when it cannot start.
  {
    const node = vipmRunner(process.execPath);
    assert.deepEqual(await node(['-e', 'process.stdout.write("{}")'], 30_000), { code: 0, stdout: '{}', timedOut: false });
    assert.deepEqual(await node(['-e', 'process.exit(6)'], 30_000), { code: 6, stdout: '', timedOut: false });
    const slow = await node(['-e', 'setTimeout(() => {}, 60000)'], 500);
    assert.equal(slow.timedOut, true);
    assert.equal(slow.code, null);
    // A CLI that catches SIGTERM and exits 0 must still time out (the kill signal is uncatchable).
    const stubborn = await node(['-e', 'process.on("SIGTERM", () => process.exit(0)); setTimeout(() => {}, 60000)'], 500);
    assert.equal(stubborn.timedOut, true);
    assert.equal(stubborn.code, null);
    assert.deepEqual(await vipmRunner(join(root, 'no-such-vipm'))(['about'], 30_000), { code: null, stdout: '', timedOut: false });
    cases++;
  }

  // #251: Start rebuilds the SBOM only after every step that can refuse it (trace inbox arm, ffmpeg arguments), so a
  // refused Start leaves the previous run's record valid. Checked on the source because the Start needs LabVIEW and ffmpeg.
  {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'extension.ts'), 'utf8');
    const start = source.indexOf('async function startCaptureLaunch(');
    assert.ok(start >= 0, 'startCaptureLaunch exists');
    const end = source.indexOf('\nasync function ', start + 1);
    const body = source.slice(start, end < 0 ? undefined : end);
    const rebuild = body.indexOf('regenerateMachineSbom(');
    assert.ok(rebuild > 0, 'Start rebuilds the machine SBOM');
    assert.equal(body.indexOf('regenerateMachineSbom(', rebuild + 1), -1, 'Start rebuilds it once');
    for (const refusing of ['armTraceInbox(', 'ffmpegPipeCaptureArgsForPlatform(', 'resolveFfmpegChecked(', 'preflightCapturesRoot(']) {
      const at = body.indexOf(refusing);
      assert.ok(at > 0 && at < rebuild, `${refusing} runs before the SBOM rebuild`);
    }
    assert.ok(rebuild < body.indexOf('captureMetadata.machineSbom = machineSbom'), 'the rebuilt record is the one written to capture-meta.json');
    cases++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`machine-sbom: ${cases} host-free cases passed (T-142; fake VIPM CLI, no network).`);
