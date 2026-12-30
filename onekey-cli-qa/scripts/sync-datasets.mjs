#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let sdkDir = process.env.ONEKEY_SDK_DIR || path.resolve(projectRoot, '../../hardware-js-sdk');
  for (let i = 0; i < argv.length; i += 1) {
    if ((argv[i] === '--sdk-dir' || argv[i] === '-s') && argv[i + 1]) {
      sdkDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { sdkDir };
}

const { sdkDir } = parseArgs(process.argv.slice(2));
const expoExampleDir = path.join(sdkDir, 'packages', 'connect-examples', 'expo-example');
if (!existsSync(expoExampleDir)) {
  console.error(`[sync-datasets] expo-example not found at: ${expoExampleDir}`);
  console.error('Pass --sdk-dir <path-to-hardware-js-sdk> or set ONEKEY_SDK_DIR.');
  process.exit(1);
}

const tsxCandidates = [
  path.join(sdkDir, 'node_modules', '.bin', 'tsx'),
  path.join(projectRoot, 'node_modules', '.bin', 'tsx'),
];
const tsxBin = tsxCandidates.find(p => existsSync(p));
const extractor = path.join(__dirname, 'extract-from-sdk.ts');

const cmd = tsxBin || 'npx';
const args = tsxBin ? [extractor, sdkDir, projectRoot] : ['tsx', extractor, sdkDir, projectRoot];

console.log(`[sync-datasets] Source SDK: ${sdkDir}`);
console.log(`[sync-datasets] Target Dir: ${path.join(projectRoot, 'datasets')}`);

const res = spawnSync(cmd, args, {
  stdio: 'inherit',
  cwd: projectRoot,
  env: {
    ...process.env,
    NODE_PATH: path.join(sdkDir, 'node_modules'),
  },
});

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}
