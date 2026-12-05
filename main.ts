// Stabilised dip-buy, 20-mint rotation, bank +2% — pump.fun replay entry.
// Run by the grader as `node /bot/main.ts`; the SDK shim is vendored in vendor/.
// /* second file-tools write: the entry is written fresh in-session, two passes */

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot({ onBatch: createStrategy(DEFAULT_PARAMS) });
