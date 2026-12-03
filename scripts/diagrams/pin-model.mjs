// Rewrite tests/fixtures/diagram-model.json from the console's current source.
//
// Run this when tests/unit/diagram-model.test.ts fails. That failure means the
// console changed, so ISV-ARCH-06 now describes the previous one.
//
// ⚠ Re-pinning is not the fix. It records the new truth and turns the test
// green while leaving the served sheet exactly as wrong as it was. The sheet
// still has to be re-rendered and synced, which is why that is printed here
// rather than left to memory.

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liveSummary } from './summarise.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'tests/fixtures/diagram-model.json');

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(liveSummary(), null, 2) + '\n');
console.log(`pinned ${OUT}`);
console.log('\n⚠ this records the new truth; it does not update ISV-ARCH-06.');
console.log('  next: scripts/diagrams/build-flow.mjs (see CLAUDE.md), then in isv-portal');
console.log('        node presentations/diagrams/render-all.mjs && npm run sync-diagrams');
