import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src/zip.cjs', import.meta.url));
const target = fileURLToPath(new URL('../out/zip.cjs', import.meta.url));
writeFileSync(target, readFileSync(source, 'utf8').replace(/\r\n/g, '\n'));
console.log('staged out/zip.cjs');
