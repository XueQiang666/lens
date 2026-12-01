import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Verification scripts run from any checkout, not just the author's D: drive.
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CLI_PATH = join(ROOT, 'src', 'cli.mjs');
