#!/usr/bin/env node
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

// Bun names the Windows target `windows`; build-cli.ts writes `.exe` binaries for it.
const windows = process.platform === 'win32';
const platform = windows ? 'windows' : process.platform;
const ext = windows ? '.exe' : '';
const candidates = [
  join(__dirname, 'dist', `forge-${platform}-${process.arch}${ext}`),
  join(__dirname, 'dist', `forge${ext}`),
  join(__dirname, 'dist', `token-tracker-${platform}-${process.arch}${ext}`),
];
const binary = candidates.find((candidate) => existsSync(candidate));
const sourceEntry = join(__dirname, 'src', 'cli', 'run.ts');
const run = binary
  ? () => spawnSync(binary, process.argv.slice(2), { stdio: 'inherit' })
  : existsSync(sourceEntry)
    ? () => spawnSync('bun', [sourceEntry, ...process.argv.slice(2)], { stdio: 'inherit' })
    : null;
if (!run) {
  console.error(
    `Forge supports macOS, Linux, and Windows on x64 or arm64. No binary was bundled for ${process.platform}-${process.arch}.`,
  );
  process.exit(1);
}
const result = run();
if (result.error) {
  console.error(`Could not start Forge: ${result.error.message}`);
  process.exit(1);
}
if (result.signal) {
  // Windows cannot re-raise most POSIX signals on itself.
  try {
    process.kill(process.pid, result.signal);
  } catch {
    process.exit(1);
  }
}
process.exit(result.status ?? 1);
