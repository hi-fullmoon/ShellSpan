import { afterAll as __cleanupAfterAll } from 'vitest';
import { rmSync as __cleanupRmSync } from 'node:fs';
import { resolve as __cleanupResolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { resolve, dirname, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const owner = resolve(import.meta.dirname, '../..');

describe('Tailwind generated-source boundary in a frozen copy without Git metadata', () => {
  it('excludes retained artifacts, including a real FIFO on Unix, while compiling shared-control classes', async () => {
    const parent = resolve(owner, 'artifacts/tests/tailwind-source');
    await mkdir(parent, { recursive: true });
    const root = await mkdtemp(resolve(parent, 'frozen-'));
    const styleFiles = (await readdir(resolve(owner, 'src/styles')))
      .filter((entry) => entry.endsWith('.css'))
      .map((entry) => `src/styles/${entry}`);
    for (const path of ['.gitignore', ...styleFiles, 'src/components/ui/button.tsx']) {
      await mkdir(dirname(resolve(root, path)), { recursive: true });
      await copyFile(resolve(owner, path), resolve(root, path));
    }
    const generated = ['artifacts', '.artifacts', 'src-tauri/target'];
    for (const directory of generated) {
      const ignored = resolve(root, directory, 'retained');
      await mkdir(ignored, { recursive: true });
      await copyFile(resolve(owner, 'src/components/ui/button.tsx'), resolve(ignored, 'button.tsx'));
      if (process.platform !== 'win32') execFileSync('mkfifo', [resolve(ignored, 'handoff.fifo')]);
    }
    const output = execFileSync(process.execPath, [resolve(owner, 'scripts/fixtures/tailwind-source-scan.mjs'), root], { cwd: owner, encoding: 'utf8', timeout: 12_000, maxBuffer: 2 * 1024 * 1024 });
    const result = JSON.parse(output);
    expect(result.scanned.some(path => relative(root, path) === ['src', 'components', 'ui', 'button.tsx'].join(sep))).toBe(true);
    for (const directory of generated) {
      expect(result.scanned.some(path => path.startsWith(resolve(root, directory) + sep))).toBe(false);
    }
    expect(result.selectors).toContain('.inline-flex');
    expect(result.selectors).toContain('.gap-1');
  });
});
__cleanupAfterAll(() => { for (const dir of ["artifacts/tests/tailwind-source"]) __cleanupRmSync(__cleanupResolve(import.meta.dirname, '../..', dir), { recursive: true, force: true }); });
