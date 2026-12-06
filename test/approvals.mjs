import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyApproval } from './helpers/approvals.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tracked = execFileSync('git', ['ls-files', '--', 'test/approvals'], { cwd: root, encoding: 'utf8' });
assert.equal(tracked.split(/\r?\n/).filter((file) => /\.received\./.test(file)).length, 0, 'received files must not be tracked');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
verifyApproval('package-contributes', manifest.contributes);
console.log('A-LBA-1 package-contributes: PASS');
