import { runCli } from './dist-bundle/cli.mjs';
import fs from 'node:fs';
const dir = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'pig-bundle-test-'));
