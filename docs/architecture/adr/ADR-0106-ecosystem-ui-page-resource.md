# ADR-0106: One read-only MCP resource for the ecosystem UI page

- Status: Proposed
- Date: 2026-12-18
- Owner: WIN
- Traces to: LBA-REQ-143, ADR-0084

## Context

The release rule of UI-REQ-007 (the ecosystem-ops wiki, decided on
18 Dec 2026) makes the UI of a release the TypeScript UI of the
ecosystem-ui package, attached to the MCP server of this extension. The
package renders the page of one `Reading` with `src/page.ts`; its command
`npm run page` writes that page to a file, which a server does not do for a
client. The server already lists read-only, pathless resources for active
captures (ADR-0084): fixed URIs, side-effect-free reads, and folders given
only through the stdio process environment.

## Decision

The server lists one more resource, `lba-ecosystem://ui/page`
(`text/html`), only while the folder of the new
`labviewBenchmarkActor.ecosystemUiRoot` setting holds the ecosystem-ui
package (`src/page.ts` and `examples/reference-reading.ts`). The stdio
server loads the two files in its own process and returns the page the
first renders for the reading the second exports. The two files are loaded by a require created from
the package's own folder (`module.createRequire`): Node loads an ES module
by `require()` from 22.12 and strips the types of a `.ts` file without a
flag from 22.18, in the compiled CommonJS server and in the test alike.
No code is built or run from a string. The resource takes no
argument: its URI is fixed and pathless, the folder comes only through
`LBA_ECOSYSTEM_UI_ROOT` in the environment the extension hands to the
stdio server, and a read writes no file. A folder that does not hold a
package that renders a page lists nothing. A separate injected provider
(`uiResources`) is folded into `resources/list` and `resources/read` beside
the capture resources; the capture provider is unchanged.

## Consequences

- The attachment lives on the side of the server: the package is neither
  changed, bundled nor vendored, and its own tests stay the proof of what
  it renders.
- The server needs a Node that loads TypeScript without a flag (22.18 or
  later); a host that cannot lists no resource. Measured on Node 24.19.0
  with the package at commit 6055ecd: 3088 bytes, equal to the output of
  its `npm run page` command. The Node version of the VS Code extension
  host is not measured by this change.
- The package is loaded once per process; a change of its files is seen
  after the MCP server restarts (a window reload).
- No tool gains a path argument; the capture resource contract and its
  tests are unchanged.
