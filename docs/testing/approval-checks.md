# Approval checks

Approval checks are regression checks: unlike acceptance tests, they compare output with a previously approved
baseline. They do not change requirements or their status.

| Check | Output | Where |
| --- | --- | --- |
| A-LBA-0 | MCP tool registry, `docs/mcp-tools.md` | `node scripts/mcpToolDoc.mjs --check docs/mcp-tools.md`, also in `npm test` |
| A-LBA-1 | `package.json`'s `contributes` section, `test/approvals/package-contributes.approved.json` | `node test/approvals.mjs`, also in `npm test` |

A-LBA-1 and its harness trace to LBA-REQ-034 / T-034 as contribution-surface regression
checks. The existing `information-for-users-26514` gate still checks documentation coverage.

Later DIAdem package checks will approve DETECT's result for each stubbed registration state, the arguments
CAPTURE and REVIEW pass to the station's scripts (with paths as placeholders), and PIN's check report for
the synthetic archive. These checks are not yet provided here.

On a mismatch or missing baseline the test writes an ignored `.received.json` or `.received.txt` and reports
the first differing line. `npm run approve` lists received files without changing them;
`npm run approve -- <name>...` promotes the named files and removes the received files. Promotion is forbidden
in CI. A match also removes any stale received file.

Use synthetic fixtures only, never a real capture or trace. For volatile absolute paths, user names, host names
and wall-clock times, replace known values explicitly (for structured JSON, `replacePlaceholders` matches
whole string values); do not apply broad patterns to the output. For text or paths embedded in larger strings,
replace the specific known values at the call site. Preserve meaningful differences.

When a PR changes output, update its baseline in the same PR and list each changed `.approved.*` file in the
PR body with one line explaining why it changed. The reviewer reads each baseline diff as a finding to accept.
Screenshot baselines stay on the machine that made them; only their verdict may be recorded.
