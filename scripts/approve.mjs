import { copyFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalName } from '../test/helpers/approvals.mjs';

const directory = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'approvals');
const received = (existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : [])
  .filter((entry) => entry.isFile() && /^[a-zA-Z0-9][a-zA-Z0-9_-]*\.received\.(json|txt)$/.test(entry.name))
  .map((entry) => entry.name).sort();
const names = process.argv.slice(2);
if (names.length === 0) {
  for (const file of received) console.log(file);
} else {
  if (process.env.CI) throw new Error('approving baselines in CI is not allowed');
  const selected = [...new Set(names)].flatMap((name) => {
    approvalName(name);
    const matches = received.filter((file) => file === `${name}.received.json` || file === `${name}.received.txt`);
    if (matches.length !== 1) throw new Error(`expected exactly one received file for ${name}`);
    return matches;
  });
  for (const file of selected) {
    copyFileSync(join(directory, file), join(directory, file.replace('.received.', '.approved.')));
    rmSync(join(directory, file));
    console.log(`approved ${file}`);
  }
}
