import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_FILE_PATTERN = /\.test\.(?:ts|tsx|js|mjs|cjs)$/;
const NATIVE_TEST_PATTERN = /\.native\.test\.(?:ts|tsx)$/;
const PLATFORM_PATTERN = /\b(?:process|os)\.platform\b/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', 'artifacts', '.artifacts', '.worktrees']);

async function collectTests(directory, rootDir, out) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectTests(fullPath, rootDir, out);
    } else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name) && !NATIVE_TEST_PATTERN.test(entry.name)) {
      const source = await readFile(fullPath, 'utf8');
      if (PLATFORM_PATTERN.test(source)) {
        out.push(path.relative(rootDir, fullPath).split(path.sep).join('/'));
      }
    }
  }
}

export async function discoverPlatformTestFiles(rootDir) {
  const files = [];
  for (const base of ['src', 'scripts']) {
    await collectTests(path.join(rootDir, base), rootDir, files);
  }
  files.sort();
  assert(files.length > 0, 'No platform-conditional Vitest files were discovered');
  return files;
}

async function main() {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const files = await discoverPlatformTestFiles(rootDir);
  const vitest = spawn(process.execPath, [
    path.join(rootDir, 'node_modules/vitest/vitest.mjs'),
    'run',
    ...files,
  ], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  await new Promise((resolve, reject) => {
    vitest.once('error', reject);
    vitest.once('close', (code, signal) => (
      code === 0 ? resolve() : reject(new Error(`Platform Vitest suite failed (${signal ?? code})`))
    ));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
