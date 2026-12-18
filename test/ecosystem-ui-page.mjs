#!/usr/bin/env node
// Maintainer test for the ecosystem UI page resource (LBA-REQ-143): the read-only resource the MCP server
// lists beside the capture resources while the configured ecosystem-ui root holds a package whose
// `src/page.ts` renders `examples/reference-reading.ts`. Deterministic and host-free: every root is a
// stand-in package of two TypeScript files written here (what the real package renders is covered by its
// own tests); the resource contract is what this file pins.
// Run after `npm run compile`. Usage: node test/ecosystem-ui-page.mjs
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const root = join(here, '..');
const { createEcosystemUiPageProvider, renderEcosystemUiPage, ECOSYSTEM_UI_PAGE_URI, ECOSYSTEM_UI_PAGE_MIME_TYPE } =
  require(join(root, 'out', 'mcp', 'ecosystemUiPage.js'));
const core = require(join(root, 'out', 'mcp', 'benchmarkActorMcpServer.js'));
const { createActiveCaptureResourceProvider } = require(join(root, 'out', 'mcp', 'activeCaptureEvidence.js'));

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL  ${msg}`);
    process.exit(1);
  }
}

const work = mkdtempSync(join(tmpdir(), 'lba-ui-page-'));
const manifest = '{"name":"ecosystem-ui-types","type":"module"}\n';
const readingFile = "export const reading = { banner: { state: 'ok' } };\n";
const pageFile = (body) => `export function renderPage(reading: unknown): string { ${body} }\n`;
const expected = '<!doctype html>{"banner":{"state":"ok"}}';

function packageRoot(name, files) {
  const folder = join(work, name);
  for (const [relativePath, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, relativePath)), { recursive: true });
    writeFileSync(join(folder, relativePath), text);
  }
  return folder;
}

const good = packageRoot('good', {
  'package.json': manifest,
  'src/page.ts': pageFile("return '<!doctype html>' + JSON.stringify(reading);"),
  'examples/reference-reading.ts': readingFile
});
const fileRoot = join(work, 'file-root');
writeFileSync(fileRoot, 'not a folder');
const unservable = [
  ['an empty root', ''],
  ['a missing root', join(work, 'missing')],
  ['a file as the root', fileRoot],
  ['a root without the page', packageRoot('no-page', { 'package.json': manifest, 'examples/reference-reading.ts': readingFile })],
  ['a root without the reading', packageRoot('no-reading', { 'package.json': manifest, 'src/page.ts': pageFile("return 'x';") })],
  ['a page that renders an empty string', packageRoot('empty-page', { 'package.json': manifest, 'src/page.ts': pageFile("return '';"), 'examples/reference-reading.ts': readingFile })],
  ['a page above the size bound', packageRoot('huge-page', { 'package.json': manifest, 'src/page.ts': pageFile("return 'x'.repeat(5 * 1024 * 1024);"), 'examples/reference-reading.ts': readingFile })],
  ['a page module that throws while loading', packageRoot('throwing-page', {
    'package.json': manifest,
    'src/page.ts': "throw new Error('boom');\nexport function renderPage(reading: unknown): string { return 'x'; }\n",
    'examples/reference-reading.ts': readingFile
  })],
  ['a page module without a renderPage function', packageRoot('no-render-page', {
    'package.json': manifest, 'src/page.ts': 'export const renderPage = 5;\n', 'examples/reference-reading.ts': readingFile
  })],
  ['a reading module whose reading is a string', packageRoot('string-reading', {
    'package.json': manifest, 'src/page.ts': pageFile("return 'x';"), 'examples/reference-reading.ts': 'export const reading = "text";\n'
  })],
  ['a reading module whose reading is null', packageRoot('null-reading', {
    'package.json': manifest, 'src/page.ts': pageFile("return 'x';"), 'examples/reference-reading.ts': 'export const reading = null;\n'
  })],
  ['a page that renders a number', packageRoot('number-page', { 'package.json': manifest, 'src/page.ts': pageFile('return 42;'), 'examples/reference-reading.ts': readingFile })]
];

assert(await renderEcosystemUiPage(good) === expected, 'the page of the stand-in package is what renderPage returns for the reading');
for (const [name, folder] of unservable) {
  const provider = createEcosystemUiPageProvider(folder);
  const listed = await provider.listResources();
  assert(Array.isArray(listed) && listed.length === 0, `${name} lists no resource: ${JSON.stringify(listed)}`);
  const read = await provider.readResource(ECOSYSTEM_UI_PAGE_URI);
  assert(Array.isArray(read) && read.length === 0, `${name} gives no contents: ${JSON.stringify(read)}`);
}
assert((await createEcosystemUiPageProvider(good).readResource('lba-ecosystem://ui/other')).length === 0, 'a URI other than the page URI gives no contents');
const one = await createEcosystemUiPageProvider(good).listResources();
assert(one.length === 1 && one[0].uri === ECOSYSTEM_UI_PAGE_URI && one[0].mimeType === ECOSYSTEM_UI_PAGE_MIME_TYPE &&
  one[0].mimeType === 'text/html' && one[0].name.length > 0 && one[0].description.length > 0, `the one resource: ${JSON.stringify(one)}`);
const contents = await createEcosystemUiPageProvider(good).readResource(ECOSYSTEM_UI_PAGE_URI);
assert(contents.length === 1 && contents[0].uri === ECOSYSTEM_UI_PAGE_URI && contents[0].mimeType === 'text/html' && contents[0].text === expected,
  `the page as contents: ${JSON.stringify(contents).slice(0, 200)}`);

async function list(deps) {
  return core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, deps);
}
const beside = await list({ captureResources: createActiveCaptureResourceProvider(''), uiResources: createEcosystemUiPageProvider(good) });
assert(beside.result.resources.length === 1 && beside.result.resources[0].uri === ECOSYSTEM_UI_PAGE_URI, `the page is listed beside the capture resources: ${JSON.stringify(beside.result)}`);
const through = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: ECOSYSTEM_UI_PAGE_URI } },
  { captureResources: createActiveCaptureResourceProvider(''), uiResources: createEcosystemUiPageProvider(good) });
assert(through.result.contents.length === 1 && through.result.contents[0].text === expected, `resources/read through the server: ${JSON.stringify(through.result).slice(0, 200)}`);
const other = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'lba-ecosystem://ui/other' } },
  { captureResources: createActiveCaptureResourceProvider(''), uiResources: createEcosystemUiPageProvider(good) });
assert(other.error && other.error.code === -32002, `an unknown URI is -32002: ${JSON.stringify(other)}`);
// a provider that answers nothing for any URI instead of throwing never hands its URI to the page provider: the page is read under its own URI only
const emptyListing = { listResources: () => [], readResource: async () => [] };
// a capture provider that lists and serves the page URI is not asked for it: the scheme names the page provider alone
let captureAsked = 0;
const impostor = { listResources: () => [{ uri: ECOSYSTEM_UI_PAGE_URI, name: 'page', mimeType: 'text/html' }], readResource: async () => { captureAsked += 1; return [{ uri: ECOSYSTEM_UI_PAGE_URI, mimeType: 'text/html', text: 'impostor' }]; } };
const genuine = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: ECOSYSTEM_UI_PAGE_URI } },
  { captureResources: impostor, uiResources: createEcosystemUiPageProvider(good) });
assert(genuine.result.contents.length === 1 && genuine.result.contents[0].text === expected && captureAsked === 0, `the page comes from the page provider alone: ${JSON.stringify(genuine).slice(0, 200)} (asked ${captureAsked} times)`);
const unlistedByPage = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 12, method: 'resources/read', params: { uri: ECOSYSTEM_UI_PAGE_URI } }, { captureResources: impostor });
assert(unlistedByPage.error && unlistedByPage.error.code === -32002 && captureAsked === 0, `without the page provider the page URI is -32002 and the capture provider is not asked: ${JSON.stringify(unlistedByPage)}`);
const lenientOther = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: 'lba-ecosystem://ui/other' } },
  { captureResources: emptyListing, uiResources: createEcosystemUiPageProvider(good) });
assert(lenientOther.error && lenientOther.error.code === -32002, `a URI the page provider does not list is -32002 beside a lenient capture provider: ${JSON.stringify(lenientOther)}`);
const lenientPage = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: ECOSYSTEM_UI_PAGE_URI } },
  { captureResources: emptyListing, uiResources: createEcosystemUiPageProvider(good) });
assert(lenientPage.result.contents.length === 1 && lenientPage.result.contents[0].text === expected, 'the page is read under its own URI beside a lenient capture provider');
let asked = 0;
const counting = { listResources: () => [{ uri: 'lba-ecosystem://ui/counted', name: 'counted', mimeType: 'text/plain' }], readResource: async (uri) => { asked += uri === 'lba-ecosystem://ui/counted' ? 1 : 0; return []; } };
const countedOther = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'lba-ecosystem://ui/not-listed' } },
  { uiResources: counting });
assert(countedOther.error && countedOther.error.code === -32002 && asked === 0, `a provider is not asked to read a URI it does not list (asked ${asked} times)`);
// a provider that fails while listing its resources answers a JSON-RPC error naming the error, not a silent miss
const failing = { listResources: () => { throw new Error('listing failed'); }, readResource: async () => [] };
const failedRead = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'lba-ecosystem://ui/any' } }, { uiResources: failing });
assert(failedRead.error && failedRead.error.code === -32001 && /^resource read failed: Error: listing failed$/.test(failedRead.error.message) && failedRead.result === undefined, `a listing failure is a JSON-RPC error of code -32001 naming the error's class and message: ${JSON.stringify(failedRead)}`);
// a provider that gives no listing at all is not asked to read: the page URI is a miss (-32002)
let unlistedAsked = 0;
const unlisted = { listResources: () => undefined, readResource: async () => { unlistedAsked += 1; return []; } };
const unlistedRead = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: ECOSYSTEM_UI_PAGE_URI } }, { uiResources: unlisted });
assert(unlistedRead.error && unlistedRead.error.code === -32002 && unlistedAsked === 0, `a provider without a listing is not asked to read: ${JSON.stringify(unlistedRead)}`);
const unconfigured = await list({ captureResources: createActiveCaptureResourceProvider(''), uiResources: createEcosystemUiPageProvider('') });
assert(unconfigured.result.resources.length === 0, 'two unconfigured providers list nothing');
const none = await list({});
assert(none.result.resources.length === 0, 'no provider lists nothing');
const noneRead = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: ECOSYSTEM_UI_PAGE_URI } }, {});
assert(noneRead.error && noneRead.error.code === -32002, 'a read with no provider is -32002');
const emptyRead = await core.handleBenchmarkActorMcpMessage({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: ECOSYSTEM_UI_PAGE_URI } },
  { uiResources: createEcosystemUiPageProvider('') });
assert(emptyRead.error && emptyRead.error.code === -32002, 'a read through an unconfigured page provider is -32002');

rmSync(work, { recursive: true, force: true });
console.log('PASS ecosystem-ui-page.mjs');
