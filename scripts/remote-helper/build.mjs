#!/usr/bin/env node
/**
 * Builds static musl `shellspan-helper` binaries for Linux x86_64 & aarch64
 * (or host target in `--host-only` dev mode) and emits a SHA-256 manifest
 * under `src-tauri/target/remote-helper/generated/` (or `$SHELLSPAN_NATIVE_BUILD_ROOT/remote-helper/generated/`).
 *
 * Flags:
 *   --host-only            Build for the local host target (dev/testing).
 *   --target <triple>      Build a single Linux musl triple (e.g. x86_64-unknown-linux-musl)
 *                          and write `manifest-<arch>.json` alongside `manifest.json`.
 *   --zstd                 Compress output binary to `.zst` via `zstd` CLI (manifest records
 *                          the uncompressed binary's SHA-256 and byte length for verification).
 *   --merge-dir <dir>      Merge all `manifest-*.json` files inside `<dir>` into `<dir>/manifest.json`.
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const helperDir = path.join(repoRoot, 'remote-helper');

const buildRoot = process.env.SHELLSPAN_NATIVE_BUILD_ROOT
  ? path.resolve(repoRoot, process.env.SHELLSPAN_NATIVE_BUILD_ROOT)
  : path.join(repoRoot, 'src-tauri/target');
const outDir = path.join(buildRoot, 'remote-helper/generated');

const LINUX_TARGETS = [
  { arch: 'x86_64', triple: 'x86_64-unknown-linux-musl' },
  { arch: 'aarch64', triple: 'aarch64-unknown-linux-musl' },
];

function commandExists(cmd) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
    stdio: 'ignore',
  });
  return res.status === 0;
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function readHelperVersion() {
  const cargoToml = fs.readFileSync(path.join(helperDir, 'Cargo.toml'), 'utf8');
  const match = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
  if (!match) throw new Error('Could not read version from remote-helper/Cargo.toml');
  return match[1];
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return undefined;
  return process.argv[idx + 1];
}

function buildTarget(triple) {
  const useZigbuild = commandExists('cargo-zigbuild') && commandExists('zig');
  const useCross = !useZigbuild && commandExists('cross');
  const tool = useZigbuild ? 'cargo' : useCross ? 'cross' : 'cargo';
  const args = useZigbuild
    ? ['zigbuild', '--release', '--target', triple, '--manifest-path', path.join(helperDir, 'Cargo.toml')]
    : ['build', '--release', '--target', triple, '--manifest-path', path.join(helperDir, 'Cargo.toml')];

  execFileSync(tool, args, { stdio: 'inherit', cwd: repoRoot });
  return path.join(helperDir, 'target', triple, 'release', 'shellspan-helper');
}

function stageBinary(srcBinPath, destBaseName, useZstd) {
  const rawSize = fs.statSync(srcBinPath).size;
  const rawSha256 = sha256File(srcBinPath);
  const rawDestPath = path.join(outDir, destBaseName);
  fs.copyFileSync(srcBinPath, rawDestPath);

  if (useZstd) {
    if (!commandExists('zstd')) {
      throw new Error('--zstd requested, but `zstd` CLI was not found in PATH');
    }
    const zstName = `${destBaseName}.zst`;
    const zstPath = path.join(outDir, zstName);
    if (fs.existsSync(zstPath)) fs.unlinkSync(zstPath);
    execFileSync('zstd', ['-19', '--rm', '-q', rawDestPath, '-o', zstPath], { stdio: 'inherit' });
    return {
      filename: zstName,
      size: rawSize,
      compressedSize: fs.statSync(zstPath).size,
      sha256: rawSha256,
    };
  }

  return {
    filename: destBaseName,
    size: rawSize,
    sha256: rawSha256,
  };
}

function mergeManifests(targetDir) {
  const resolved = path.resolve(repoRoot, targetDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Merge directory does not exist: ${resolved}`);
  }
  const files = fs
    .readdirSync(resolved)
    .filter((f) => /^manifest-.+\.json$/.test(f))
    .sort();
  if (files.length === 0) {
    throw new Error(`No manifest-*.json files found in ${resolved}`);
  }

  let protocolVersion = 1;
  let helperVersion = '';
  const mergedByKey = new Map();

  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(resolved, file), 'utf8'));
    protocolVersion = parsed.protocolVersion ?? protocolVersion;
    if (!helperVersion) {
      helperVersion = parsed.helperVersion;
    } else if (parsed.helperVersion !== helperVersion) {
      throw new Error(
        `Version mismatch while merging ${file}: expected ${helperVersion}, got ${parsed.helperVersion}`,
      );
    }
    for (const entry of parsed.entries ?? []) {
      const assetPath = path.join(resolved, entry.filename);
      if (!fs.existsSync(assetPath)) {
        throw new Error(`Missing helper asset referenced by ${file}: ${entry.filename}`);
      }
      mergedByKey.set(`${entry.os}/${entry.arch}`, entry);
    }
  }

  const unified = {
    protocolVersion,
    helperVersion,
    entries: Array.from(mergedByKey.values()).sort((a, b) =>
      `${a.os}/${a.arch}`.localeCompare(`${b.os}/${b.arch}`),
    ),
  };
  fs.writeFileSync(
    path.join(resolved, 'manifest.json'),
    `${JSON.stringify(unified, null, 2)}\n`,
    'utf8',
  );
  for (const file of files) {
    fs.unlinkSync(path.join(resolved, file));
  }
  console.log(
    `Merged ${unified.entries.length} remote-helper target(s) (v${helperVersion}) -> ${path.join(resolved, 'manifest.json')}`,
  );
}

function main() {
  const mergeDir = getArgValue('--merge-dir');
  if (mergeDir) {
    mergeManifests(mergeDir);
    return;
  }

  const hostOnly = process.argv.includes('--host-only');
  const useZstd = process.argv.includes('--zstd');
  const singleTriple = getArgValue('--target');
  const version = readHelperVersion();
  fs.mkdirSync(outDir, { recursive: true });

  const entries = [];
  if (hostOnly) {
    execFileSync(
      'cargo',
      ['build', '--release', '--manifest-path', path.join(helperDir, 'Cargo.toml')],
      { stdio: 'inherit', cwd: repoRoot },
    );
    const binPath = path.join(helperDir, 'target/release/shellspan-helper');
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const osName = process.platform === 'darwin' ? 'macos' : process.platform;
    const staged = stageBinary(binPath, `shellspan-helper-${process.platform}-${arch}`, useZstd);
    entries.push({
      os: osName,
      arch,
      ...staged,
    });
  } else {
    const selectedTargets = singleTriple
      ? LINUX_TARGETS.filter((t) => t.triple === singleTriple)
      : LINUX_TARGETS;
    if (selectedTargets.length === 0) {
      throw new Error(`Unsupported Linux musl target: ${singleTriple}`);
    }
    for (const target of selectedTargets) {
      const binPath = buildTarget(target.triple);
      const staged = stageBinary(binPath, `shellspan-helper-linux-${target.arch}`, useZstd);
      entries.push({
        os: 'linux',
        arch: target.arch,
        triple: target.triple,
        ...staged,
      });
    }
  }

  const manifest = {
    protocolVersion: 1,
    helperVersion: version,
    entries,
  };
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  fs.writeFileSync(path.join(outDir, 'manifest.json'), serialized, 'utf8');
  if (singleTriple && entries.length === 1) {
    fs.writeFileSync(
      path.join(outDir, `manifest-linux-${entries[0].arch}.json`),
      serialized,
      'utf8',
    );
  }
  console.log(`Built remote-helper v${version} (${entries.length} target(s)) -> ${outDir}`);
}

main();
