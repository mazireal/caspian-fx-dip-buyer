// Sandbox entrypoint for predicted-forex-week-01 (Node 22, stdlib only).
// The live bot runs outside the sandbox (node/bot.mjs); this program only
// copies the bind receipt PREDICTED.json to /output/PREDICTED.json.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
  console.log('PREDICTED.json copied to output');
} catch (err) {
  console.error(`PREDICTED.json copy failed: ${(err as Error).message}`);
  process.exit(1);
}
