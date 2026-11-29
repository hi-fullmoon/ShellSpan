import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  NATIVE_INPUT_NOTICE_README,
  nativeInputBuildDirectory,
  nativeInputBuildPath,
  nativeInputSourcesDirectory,
} from './integration/resource-paths.mjs';
import {
  bashBuildInputsForTarget,
  copyNativeRebuildSources,
  readBashBuildInputs,
} from './integration/rebuild-sources.mjs';
import { bashProfileId, BASH_READLINE_VERSIONS, RELEASE_BASH_VERSION } from './integration/bash-profiles.mjs';

const root = resolve(import.meta.dirname, '../..');
const { values } = parseArgs({
  options: {
    acceptance: { type: 'boolean' },
    'require-ssh': { type: 'boolean' },
    target: { type: 'string' },
    output: { type: 'string' },
    archive: { type: 'string' },
  },
});

const target = values.target
  ?? (process.platform === 'darwin' && process.arch === 'arm64'
    ? 'aarch64-apple-darwin'
    : process.platform === 'linux' && process.arch === 'arm64'
      ? 'aarch64-unknown-linux-gnu'
      : process.platform === 'win32' && process.arch === 'x64'
        ? 'x86_64-pc-windows-msvc'
        : 'unsupported');

const editorTargetsByBuildTarget = new Map([
  ['aarch64-apple-darwin', 'macos-arm64'],
  ['aarch64-unknown-linux-gnu', 'linux-aarch64-glibc-2.36'],
  ['x86_64-pc-windows-msvc', 'windows-x64'],
]);
const editorTarget = editorTargetsByBuildTarget.get(target);
const pathSources = new Set([
  'scripts/native-input/build_paths.py',
  'scripts/native-input/integration/resource-paths.mjs',
]);
const linuxEditorTarget = editorTargetsByBuildTarget.get('aarch64-unknown-linux-gnu');
const linuxX86BashTarget = 'linux-x86_64-glibc-2.28';
const hostBashTarget = target === 'aarch64-apple-darwin'
  ? 'macos-arm64'
  : target === 'aarch64-unknown-linux-gnu'
    ? linuxEditorTarget
    : undefined;
const sshBashTargets = target === 'aarch64-apple-darwin' || target === 'aarch64-unknown-linux-gnu'
  ? [linuxEditorTarget, linuxX86BashTarget]
  : target === 'x86_64-pc-windows-msvc'
    ? [linuxX86BashTarget]
    : [];

const buildRoot = values.acceptance ? 'artifacts/tests' : nativeInputBuildPath;
const sourceRoot = resolve(nativeInputBuildDirectory(root, buildRoot, 'integration'), 'resources/native-input');
const acceptanceBuild = nativeInputBuildDirectory(root, buildRoot, 'acceptance');
const logDirectory = resolve(root, nativeInputBuildPath, 'resource-build');
await mkdir(logDirectory, { recursive: true, mode: 0o700 });

const policy = JSON.parse(await readFile(resolve(root, 'protocol/agent/runtime/native-editor-admission.json'), 'utf8'));
assert.equal(policy.version, 1);
assert(Array.isArray(policy.productionProfiles));
const productionProfilesFor = editor => policy.productionProfiles.filter(id => id.endsWith(`-${editor}-native`));

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function run(command, args, cwd = root, extraEnv = {}) {
  const log = openSync(resolve(logDirectory, 'package-sources.log'), 'a', 0o600);
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, SHELLSPAN_NATIVE_BUILD_ROOT: buildRoot, PYTHONDONTWRITEBYTECODE: '1', ...extraEnv },
    stdio: ['ignore', log, log],
  });
  const code = await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', resolveExit);
  });
  closeSync(log);
  assert.equal(code, 0, `${command} failed; see ${logDirectory}`);
}

async function writableTree(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = resolve(directory, entry.name);
    assert(!entry.isSymbolicLink(), 'Packaged corresponding sources must not contain symbolic links');
    if (entry.isDirectory()) {
      await chmod(entryPath, 0o755);
      await writableTree(entryPath);
    } else {
      const mode = (await stat(entryPath)).mode;
      await chmod(entryPath, mode & 0o111 ? 0o755 : 0o644);
    }
  }
}

async function movePath(from, to, { recursive = false } = {}) {
  try {
    await rename(from, to);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await cp(from, to, { recursive });
    await rm(from, { recursive, force: true });
  }
}

const runId = randomUUID();
const archiveRootName = 'ShellSpan-native-input-sources';
const archiveStaging = resolve(logDirectory, `sources-staging-${runId}`);
const staged = resolve(archiveStaging, archiveRootName);
const destination = values.output ? resolve(root, values.output) : nativeInputSourcesDirectory(root);
await mkdir(staged, { recursive: true });

try {
  const targets = [];
  const editorSources = new Set();
  const selectedEditors = [editorTarget, ...(editorTarget === 'macos-arm64' ? [linuxEditorTarget] : [])].filter(Boolean);

  const copiedDependencies = new Set();
  for (const editor of selectedEditors) {
    const approved = productionProfilesFor(editor);
    if (approved.length === 0) continue;
    const name = `editors-${editor}.json`;
    const required = editor === editorTarget || values['require-ssh'];
    const bytes = await readFile(resolve(sourceRoot, name)).catch(error => {
      if (error.code === 'ENOENT' && !required) return undefined;
      if (error.code === 'ENOENT') throw Error(`Required native editor catalogue missing: ${name}`);
      throw error;
    });
    if (!bytes) continue;
    const catalogue = JSON.parse(bytes);
    assert.equal(catalogue.version, 1);
    const actual = catalogue.profiles.map(value => value.profile.verifiedProfileId);
    assert.deepEqual(actual.sort(), approved.sort(), `Unexpected production profiles in ${name}`);
    for (const [sourcePath, expected] of Object.entries(catalogue.sources)) {
      assert(
        (sourcePath.startsWith('src-tauri/')
          || sourcePath.startsWith('scripts/native-input/acceptance/')
          || sourcePath.startsWith('scripts/dependency-builds/zsh/')
          || pathSources.has(sourcePath))
          && !sourcePath.includes('..'),
      );
      assert.equal(sha(await readFile(resolve(root, sourcePath))), expected, `Stale editor source: ${sourcePath}`);
      editorSources.add(sourcePath);
    }
    for (const profile of catalogue.profiles) {
      if (profile.core) {
        const pin = JSON.parse(await readFile(resolve(root, 'scripts/dependency-builds/zsh/pin.json'), 'utf8'));
        const archiveName = `zsh-${pin.version}.tar.xz`;
        if (!copiedDependencies.has(archiveName)) {
          const archive = resolve(acceptanceBuild, 'dependencies', archiveName);
          assert.equal(sha(await readFile(archive)), pin.archiveSha256);
          await mkdir(resolve(staged, 'dependencies'), { recursive: true });
          await cp(archive, resolve(staged, 'dependencies', archiveName));
          copiedDependencies.add(archiveName);
        }
      }
    }
    targets.push(name);
  }

  const bashTargets = [...new Set([hostBashTarget, ...sshBashTargets].filter(Boolean))];
  const bashInputs = await readBashBuildInputs(root);
  const bashSources = new Set();
  const bashFiles = new Set([
    `bash-${RELEASE_BASH_VERSION}.tar.gz`,
    'bash-COPYING',
    'bash-AUTHORS',
    'readline-8.3.tar.gz',
    'readline-sources.json',
  ]);

  for (const catalogueTarget of bashTargets) {
    const name = `catalogue-${catalogueTarget}.json`;
    const required = catalogueTarget === hostBashTarget || values['require-ssh'];
    const bytes = await readFile(resolve(sourceRoot, name)).catch(error => {
      if (error.code === 'ENOENT' && !required) return undefined;
      if (error.code === 'ENOENT') throw Error(`Required native Bash catalogue missing: ${name}`);
      throw error;
    });
    if (!bytes) continue;
    const catalogue = JSON.parse(bytes);
    assert.equal(catalogue.version, 1);
    assert.deepEqual(
      catalogue.profiles.map(profile => profile.id),
      [bashProfileId(RELEASE_BASH_VERSION, catalogueTarget)],
      `Unexpected release Bash profiles in ${name}`,
    );
    const inputs = bashBuildInputsForTarget(bashInputs, catalogueTarget);
    assert.deepEqual(
      Object.keys(catalogue.sources).sort(),
      inputs.toSorted(),
      `Bash build input list changed for ${catalogueTarget}. Rebuild the native resources.`,
    );
    for (const sourcePath of inputs) {
      assert.equal(sha(await readFile(resolve(root, sourcePath))), catalogue.sources[sourcePath], `Stale native source: ${sourcePath}`);
      bashSources.add(sourcePath);
    }
    if (catalogueTarget === linuxX86BashTarget) {
      bashFiles.add('ncurses-COPYRIGHT');
    }
    if (catalogueTarget === 'macos-arm64') {
      const pinPath = 'scripts/dependency-builds/bash-native/bash-5.3-patches.json';
      const pinBytes = await readFile(resolve(root, pinPath));
      assert.equal(catalogue.sources[pinPath], sha(pinBytes));
      const pins = JSON.parse(pinBytes);
      assert.equal(pins.length, 20);
      assert.equal(catalogue.profiles[0].bashPatchLevel, pins.length);
      for (const [index, expected] of pins.entries()) {
        const patch = `bash53-${String(index + 1).padStart(3, '0')}`;
        assert.equal(sha(await readFile(resolve(sourceRoot, 'sources', patch))), expected, `GNU Bash patch mismatch: ${patch}`);
        bashFiles.add(patch);
      }
    }
    const readline = JSON.parse(await readFile(resolve(root, 'scripts/native-input/prototype/readline-sources.json'), 'utf8'));
    assert.equal(readline.patches.length, 6);
    assert.equal(sha(await readFile(resolve(sourceRoot, 'sources/readline-8.3.tar.gz'))), readline.archive, 'GNU Readline archive mismatch');
    for (const [index, expected] of readline.patches.entries()) {
      const patch = `readline83-${String(index + 1).padStart(3, '0')}`;
      assert.equal(sha(await readFile(resolve(sourceRoot, 'sources', patch))), expected, `GNU Readline patch mismatch: ${patch}`);
      bashFiles.add(patch);
    }
    for (const profile of catalogue.profiles) {
      assert.equal(profile.target, catalogueTarget);
      assert.equal(profile.bashVersion, RELEASE_BASH_VERSION);
      assert.equal(profile.readlineVersion, BASH_READLINE_VERSIONS[RELEASE_BASH_VERSION]);
    }
    targets.push(name);
  }

  const includeBash = targets.some(name => name.startsWith('catalogue-'));
  const vendoredManifests = [];
  if (includeBash || targets.length > 0) {
    if (includeBash) {
      for (const sourcePath of bashSources) {
        if (sourcePath.startsWith('scripts/dependency-builds/bash-native/') && /\.(patch|h)$/.test(sourcePath)) {
          bashFiles.add(basename(sourcePath));
        }
      }
      const upstreamSources = resolve(sourceRoot, 'sources');
      for (const file of bashFiles) {
        await cp(resolve(upstreamSources, file), resolve(staged, file));
      }
      await writeFile(resolve(staged, 'README.txt'), NATIVE_INPUT_NOTICE_README);
    }

    const tree = resolve(staged, 'ShellSpan');
    await mkdir(tree, { recursive: true });
    await copyNativeRebuildSources(root, tree, [...(includeBash ? bashSources : bashInputs.adapter), ...editorSources]);

    // Vendor only the GPL Bash/Readline adapter and build helper manifests so
    // offline GPL reconstruction works without pulling MIT dev-only Windows crates.
    if (includeBash) {
      const adapterManifest = 'src-tauri/native-input-adapter/Cargo.toml';
      const prototypeManifest = 'scripts/native-input/prototype/Cargo.toml';
      vendoredManifests.push(adapterManifest, prototypeManifest);
      await run(
        'cargo',
        ['vendor', '--locked', '--versioned-dirs', '--manifest-path', adapterManifest, '--sync', prototypeManifest, 'vendor'],
        tree,
      );
      await mkdir(resolve(tree, '.cargo'), { recursive: true });
      await writeFile(
        resolve(tree, '.cargo/config.toml'),
        '[source.crates-io]\nreplace-with = "vendored-sources"\n[source.vendored-sources]\ndirectory = "vendor"\n',
      );
    }
  } else if (values.archive) {
    throw new Error(`No native-input sources found to archive for target ${target}`);
  }

  await writeFile(
    resolve(staged, 'source-manifest.json'),
    `${JSON.stringify({ version: 1, target, targets, includeBash, vendoredManifests }, null, 2)}\n`,
  );
  await writableTree(staged);

  let archiveOutput;
  if (values.archive) {
    const archivePath = resolve(root, values.archive);
    await mkdir(dirname(archivePath), { recursive: true });
    const tempArchive = resolve(logDirectory, `sources-archive-${runId}.tar.gz`);
    await run('tar', ['-czf', tempArchive, '-C', archiveStaging, archiveRootName], root, { COPYFILE_DISABLE: '1' });
    await rm(archivePath, { force: true });
    await movePath(tempArchive, archivePath);
    const archiveBytes = await readFile(archivePath);
    archiveOutput = { path: archivePath, bytes: archiveBytes.length, sha256: sha(archiveBytes) };
  }

  await mkdir(dirname(destination), { recursive: true });
  const backup = resolve(logDirectory, `previous-sources-${runId}`);
  let previous = false;
  try {
    await stat(destination);
    await movePath(destination, backup, { recursive: true });
    previous = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    await movePath(staged, destination, { recursive: true });
  } catch (error) {
    if (previous) await movePath(backup, destination, { recursive: true });
    throw error;
  }
  await rm(archiveStaging, { recursive: true, force: true });
  if (previous) await rm(backup, { recursive: true, force: true });

  console.log(JSON.stringify({ directory: destination, target, targets, includeBash, vendoredManifests, archive: archiveOutput }));
} catch (error) {
  await rm(archiveStaging, { recursive: true, force: true }).catch(() => {});
  throw error;
}
