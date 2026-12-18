import { statSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { BenchmarkActorMcpResources, McpResourceContents, McpResourceDescriptor } from './benchmarkActorMcpServer';

/** The one URI of the ecosystem UI page resource (LBA-REQ-143): fixed and pathless, so no argument of any tool selects a file. */
export const ECOSYSTEM_UI_PAGE_URI = 'lba-ecosystem://ui/page';
export const ECOSYSTEM_UI_PAGE_MIME_TYPE = 'text/html';
/** The largest page the resource returns (the page of a reading of 320 facts is 12,625 characters). */
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const PAGE_FILE = ['src', 'page.ts'] as const;
const READING_FILE = ['examples', 'reference-reading.ts'] as const;

// This file compiles to CommonJS and the ecosystem-ui package is TypeScript loaded as ESM, so use a real
// dynamic import() (hidden from tsc's down-levelling via new Function), the way runBenchmarkActorMcpServer.ts
// loads the grid bundle. It needs a Node that strips TypeScript types without a flag (22.18 or later).
const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<Record<string, unknown>>;

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** The page that the package's `src/page.ts` renders for its `examples/reference-reading.ts`, or null when
 *  the root holds no package that renders one. Reads only: no file is written and no network is used. The
 *  package is loaded once per process, as every ES module is. */
export async function renderEcosystemUiPage(root: string): Promise<string | null> {
  if (!root || !isFile(path.join(root, ...PAGE_FILE)) || !isFile(path.join(root, ...READING_FILE))) return null;
  try {
    const page = await dynamicImport(pathToFileURL(path.join(root, ...PAGE_FILE)).href);
    const reading = await dynamicImport(pathToFileURL(path.join(root, ...READING_FILE)).href);
    const renderPage = page.renderPage;
    const reference = reading.reading;
    if (typeof renderPage !== 'function' || typeof reference !== 'object' || reference === null) return null;
    const text: unknown = renderPage(reference);
    if (typeof text !== 'string' || text.length === 0 || Buffer.byteLength(text, 'utf8') > MAX_PAGE_BYTES) return null;
    return text;
  } catch {
    return null;
  }
}

export function createEcosystemUiPageProvider(root: string): BenchmarkActorMcpResources {
  const descriptor: McpResourceDescriptor = {
    uri: ECOSYSTEM_UI_PAGE_URI,
    name: 'ecosystem-ui page',
    mimeType: ECOSYSTEM_UI_PAGE_MIME_TYPE,
    description: 'The page that src/page.ts of the ecosystem-ui package renders for its reference reading; read-only.'
  };
  return {
    async listResources(): Promise<McpResourceDescriptor[]> {
      return (await renderEcosystemUiPage(root)) === null ? [] : [descriptor];
    },
    async readResource(uri: string): Promise<McpResourceContents[]> {
      if (uri !== ECOSYSTEM_UI_PAGE_URI) return [];
      const text = await renderEcosystemUiPage(root);
      return text === null ? [] : [{ uri: ECOSYSTEM_UI_PAGE_URI, mimeType: ECOSYSTEM_UI_PAGE_MIME_TYPE, text }];
    }
  };
}
