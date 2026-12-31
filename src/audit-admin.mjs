import { readFileSync } from 'node:fs';
import { expireAudit, reviewAudit } from './audit-journal.mjs';

const [action, directory, receiptFile] = process.argv.slice(2);
try {
  if (!['review', 'expire'].includes(action) || !directory || !receiptFile || process.stdin.isTTY) {
    throw new Error('Restricted audit invocation required');
  }
  const hex = readFileSync(0, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('Audit key required');
  const key = Buffer.from(hex, 'hex');
  try {
    const receipt = readFileSync(receiptFile, 'utf8').trim();
    if (action === 'expire') {
      console.log(expireAudit(directory, key, receipt) ? 'Audit expired.' : 'Audit retained.');
    } else {
      console.log(JSON.stringify(reviewAudit(directory, key, receipt), null, 2));
    }
  } finally {
    key.fill(0);
  }
} catch {
  console.error('Audit operation denied.');
  process.exitCode = 1;
}
