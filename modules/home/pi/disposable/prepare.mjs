// Pi ships these operations as an example, not as SDK exports. Reuse just
// the file/search adapters. Changes to the example require explicit review.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const source = readFileSync(new URL('./node_modules/@earendil-works/pi-coding-agent/examples/extensions/gondolin/index.ts', import.meta.url), 'utf8');
if (createHash('sha256').update(source).digest('hex') !== '2f43182c3916f3388549c84af903744472c5dbfa9447e94a344e22299e7fd0c4') {
  throw Error('Unexpected Pi Gondolin example; review adapters before upgrading');
}
const adapters = source.slice(source.indexOf('const GUEST_WORKSPACE'), source.indexOf('function sanitizeEnv'));
writeFileSync(new URL('./node_modules/guest-files.mjs', import.meta.url), `
// From Pi 1.12.0 examples/extensions/gondolin/index.ts (MIT)
import path from 'node:path';
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine } from '@earendil-works/pi-coding-agent';
${stripTypeScriptTypes(adapters)}
export { createGondolinReadOps, createGondolinWriteOps, createGondolinEditOps,
  createGondolinLsOps, createGondolinFindOps, executeGondolinGrep };
`);
