import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, copyFile, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  nativeInputReleaseDirectory,
  nativeInputSourcesArchiveName,
  nativeInputSourcesDirectory,
} from '../native-input/integration/resource-paths.mjs';
import { bashBuildInputsForTarget, copyNativeRebuildSources, readBashBuildInputs } from '../native-input/integration/rebuild-sources.mjs';

const root = path.resolve(import.meta.dirname, '../..');

it('packs an unsupported target twice and rejects a missing catalogue for an admitted target', async () => {
  const artifacts = path.join(root, 'artifacts/tests/native-resource-packaging');
  await mkdir(artifacts, { recursive: true });
  const directory = await mkdtemp(path.join(artifacts, 'run-'));
  try {
    for (const name of ['scripts/native-input/prepare-resources.mjs', 'scripts/native-input/integration/frozen-validation.mjs',
      'scripts/native-input/integration/resource-paths.mjs','scripts/native-input/integration/rebuild-sources.mjs', 'scripts/native-input/integration/bash-profiles.mjs',
      'scripts/native-input/integration/bash-build-inputs.json', 'protocol/agent/runtime/native-editor-admission.json']) {
      await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
      await copyFile(path.join(root, name), path.join(directory, name));
    }
    const legacy = path.join(directory, 'src-tauri/resources/native-input/generated');
    await mkdir(legacy, { recursive: true });
    await writeFile(path.join(legacy, 'retained.txt'), 'owned prior fixture');
    const execute = (target) => spawnSync(process.execPath, ['scripts/native-input/prepare-resources.mjs',
      '--no-build', '--target', target], { cwd: directory, windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    const first = execute('unsupported');
    expect(first.status, first.stderr).toBe(0);
    const output = JSON.parse(first.stdout);
    expect(output.directory).toBe(nativeInputReleaseDirectory(directory));
    expect(output.directory).toBe(path.join(directory, 'src-tauri/target/native-input/generated'));
    await expect(readdir(path.join(directory, 'artifacts'))).rejects.toMatchObject({ code: 'ENOENT' });
    const manifest = JSON.parse(await readFile(path.join(output.directory, 'resource-manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ targets: [], unsupportedHost: true, validationOnly: false });
    expect(await readdir(output.directory)).toEqual(['resource-manifest.json']);
    const missing = execute('x86_64-pc-windows-msvc');
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('Required native editor catalogue missing: editors-windows-x64.json');
    expect(JSON.parse(await readFile(path.join(output.directory, 'resource-manifest.json'), 'utf8'))).toEqual(manifest);
    const second = execute('unsupported');
    expect(second.status, second.stderr).toBe(0);
    const repeated = JSON.parse(second.stdout);
    expect(repeated.previousRetained).toContain(path.join(directory, 'src-tauri/target/native-input/resource-build'));
    expect(JSON.parse(await readFile(path.join(repeated.previousRetained, 'resource-manifest.json'), 'utf8'))).toEqual(manifest);
    expect(await readFile(path.join(legacy, 'retained.txt'), 'utf8')).toBe('owned prior fixture');
    expect(await readdir(output.directory)).toEqual(['resource-manifest.json']);
  } finally {
    const relative = path.relative(artifacts, directory);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe fixture cleanup path');
    await rm(directory, { recursive: true, force: true });
  }
});

it('ships the declared Bash sources and Windows capture include while excluding generated files',async()=>{
  const artifacts=path.join(root,'artifacts/tests/native-resource-packaging');await mkdir(artifacts,{recursive:true});const directory=await mkdtemp(path.join(artifacts,'sources-'));
  try{
    const input=path.join(directory,'input'),output=path.join(directory,'output');
    const manifest=await readBashBuildInputs(root);
    const sources=bashBuildInputsForTarget(manifest,'linux-x86_64-glibc-2.28');
    for(const name of [...sources,'src-tauri/native-input-editors/examples/windows_acceptance.rs','src-tauri/src/terminal_command/capture.rs','src-tauri/vendor/portable-pty/Cargo.toml']){
      await mkdir(path.dirname(path.join(input,name)),{recursive:true});
      await copyFile(path.join(root,name),path.join(input,name));
    }
    const generated=[
      'src-tauri/native-input-adapter/.DS_Store','src-tauri/native-input-adapter/src/local-analysis.json',
      'scripts/dependency-builds/bash-native/unapproved-local.patch','scripts/native-input/prototype/.DS_Store',
      'src-tauri/native-input-editors/.DS_Store','src-tauri/native-input-editors/target/build.log',
      'src-tauri/native-input-editors/__pycache__/build.pyc','src-tauri/vendor/portable-pty/.DS_Store',
    ];
    for(const name of generated){
      await mkdir(path.dirname(path.join(input,name)),{recursive:true});
      await copyFile(path.join(root,'scripts/native-input/integration/bash-build-inputs.json'),path.join(input,name));
    }
    await copyNativeRebuildSources(input,output,sources);
    for(const name of sources)expect(await readFile(path.join(output,name))).toEqual(await readFile(path.join(root,name)));
    const example=path.join(output,'src-tauri/native-input-editors/examples/windows_acceptance.rs');
    expect(await readFile(path.resolve(path.dirname(example),'../../src/terminal_command/capture.rs'))).toEqual(await readFile(path.join(root,'src-tauri/src/terminal_command/capture.rs')));
    expect(await readFile(path.join(output,'src-tauri/src/terminal_command/protocol.rs'))).toEqual(await readFile(path.join(root,'src-tauri/src/terminal_command/protocol.rs')));
    for(const name of generated)await expect(access(path.join(output,name))).rejects.toMatchObject({code:'ENOENT'});
  }finally{const relative=path.relative(artifacts,directory);if(!relative||relative.startsWith('..')||path.isAbsolute(relative))throw Error('Unsafe fixture cleanup path');await rm(directory,{recursive:true,force:true});}
});

it('keeps sources out of generated bundle resources and packages standalone GPL sources separately', async () => {
  const artifacts = path.join(root, 'artifacts/tests/native-resource-packaging');
  await mkdir(artifacts, { recursive: true });
  const directory = await mkdtemp(path.join(artifacts, 'split-'));
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  try {
    const scriptsToCopy = [
      'scripts/native-input/prepare-resources.mjs',
      'scripts/native-input/package-sources.mjs',
      'scripts/native-input/integration/frozen-validation.mjs',
      'scripts/native-input/integration/resource-paths.mjs',
      'scripts/native-input/integration/rebuild-sources.mjs',
      'scripts/native-input/integration/bash-profiles.mjs',
      'scripts/native-input/integration/bash-build-inputs.json',
      'scripts/native-input/prototype/readline-sources.json',
      'protocol/agent/runtime/native-editor-admission.json',
      'src-tauri/src/terminal_command/capture.rs',
      'src-tauri/vendor/portable-pty/Cargo.toml',
    ];
    const manifest = await readBashBuildInputs(root);
    const bashTarget = 'linux-x86_64-glibc-2.28';
    const bashSources = bashBuildInputsForTarget(manifest, bashTarget);
    for (const name of new Set([...scriptsToCopy, ...bashSources])) {
      await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
      await copyFile(path.join(root, name), path.join(directory, name));
    }

    // Use minimal zero-dependency manifests for the GPL producer crates so cargo vendor
    // runs cleanly offline, while placing an unresolvable Windows dev-dependency in the
    // MIT editor crate to prove it is never synced into the GPL source bundle.
    await writeFile(
      path.join(directory, 'src-tauri/native-input-adapter/Cargo.toml'),
      '[package]\nname = "shellspan-native-input-adapter"\nversion = "1.0.0"\nedition = "2021"\n\n[lib]\ncrate-type = ["staticlib"]\n',
    );
    await writeFile(
      path.join(directory, 'src-tauri/native-input-adapter/Cargo.lock'),
      '# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "shellspan-native-input-adapter"\nversion = "1.0.0"\n',
    );
    await writeFile(
      path.join(directory, 'scripts/native-input/prototype/Cargo.toml'),
      '[package]\nname = "shellspan-native-input-p0"\nversion = "0.0.0"\nedition = "2021"\n\n[lib]\ncrate-type = ["staticlib"]\n',
    );
    await writeFile(
      path.join(directory, 'scripts/native-input/prototype/Cargo.lock'),
      '# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "shellspan-native-input-p0"\nversion = "0.0.0"\n',
    );
    await mkdir(path.join(directory, 'src-tauri/native-input-editors/src'), { recursive: true });
    await writeFile(
      path.join(directory, 'src-tauri/native-input-editors/Cargo.toml'),
      '[package]\nname = "shellspan-native-input-editors"\nversion = "1.0.0"\nedition = "2021"\n\n[dev-dependencies]\nnonexistent-windows-only-crate = "99.0.0"\n',
    );
    await writeFile(path.join(directory, 'src-tauri/native-input-editors/src/lib.rs'), '');

    const policy = JSON.parse(await readFile(path.join(directory, 'protocol/agent/runtime/native-editor-admission.json'), 'utf8'));
    const windowsProfileId = policy.productionProfiles.find(id => id.endsWith('-windows-x64-native'));
    const bashProfile = 'gnu-bash-5.3-readline-8.3.6-linux-x86_64-glibc-2.28-native';
    const sourceRoot = path.join(directory, 'src-tauri/target/native-input/integration/resources/native-input');
    await mkdir(path.join(sourceRoot, windowsProfileId), { recursive: true });
    await mkdir(path.join(sourceRoot, bashProfile), { recursive: true });
    await mkdir(path.join(sourceRoot, 'sources'), { recursive: true });

    const dllBytes = Buffer.from('fake-windows-editor-dll');
    await writeFile(path.join(sourceRoot, windowsProfileId, 'shellspan_native_input_editors.dll'), dllBytes);
    const editorSourceFile = 'src-tauri/native-input-editors/src/lib.rs';
    await writeFile(
      path.join(sourceRoot, 'editors-windows-x64.json'),
      JSON.stringify({
        version: 1,
        sources: { [editorSourceFile]: sha(await readFile(path.join(directory, editorSourceFile))) },
        profiles: [{
          profile: { verifiedProfileId: windowsProfileId, shell: 'pwsh' },
          module: `${windowsProfileId}/shellspan_native_input_editors.dll`,
          moduleSha256: sha(dllBytes),
        }],
      }, null, 2),
    );

    const readlineArchiveBytes = Buffer.from('fixture-readline-8.3.tar.gz\n');
    const readlinePatchNames = ['readline83-001', 'readline83-002', 'readline83-003', 'readline83-004', 'readline83-005', 'readline83-006'];
    const readlinePatchDigests = [];
    for (const patch of readlinePatchNames) {
      const bytes = Buffer.from(`fixture-${patch}\n`);
      await writeFile(path.join(sourceRoot, 'sources', patch), bytes);
      readlinePatchDigests.push(sha(bytes));
    }
    const readlineSourcesJson = `${JSON.stringify({ archive: sha(readlineArchiveBytes), patches: readlinePatchDigests }, null, 2)}\n`;
    await writeFile(path.join(directory, 'scripts/native-input/prototype/readline-sources.json'), readlineSourcesJson);
    await writeFile(path.join(sourceRoot, 'sources/readline-8.3.tar.gz'), readlineArchiveBytes);
    await writeFile(path.join(sourceRoot, 'sources/readline-sources.json'), readlineSourcesJson);

    const bashBytes = Buffer.from('fake-linux-bash');
    const adapterBytes = Buffer.from('fake-linux-adapter');
    const relayBytes = Buffer.from('fake-linux-relay');
    await writeFile(path.join(sourceRoot, bashProfile, 'bash'), bashBytes);
    await writeFile(path.join(sourceRoot, bashProfile, 'adapter.so'), adapterBytes);
    await writeFile(path.join(sourceRoot, bashProfile, 'native-input-relay'), relayBytes);

    const bashSourceHashes = Object.fromEntries(
      await Promise.all(bashSources.map(async file => [file, sha(await readFile(path.join(directory, file)))])),
    );
    await writeFile(
      path.join(sourceRoot, `catalogue-${bashTarget}.json`),
      JSON.stringify({
        version: 1,
        sources: bashSourceHashes,
        profiles: [{
          id: bashProfile,
          target: bashTarget,
          bashVersion: '5.3',
          readlineVersion: '8.3.6',
          captureFence: 1,
          readlineDisplayAbi: 1,
          module: `${bashProfile}/adapter.so`,
          moduleSha256: sha(adapterBytes),
          relay: `${bashProfile}/native-input-relay`,
          relaySha256: sha(relayBytes),
          shellSha256: sha(bashBytes),
        }],
      }, null, 2),
    );

    for (const file of ['bash-5.3.tar.gz', 'bash-COPYING', 'bash-AUTHORS', 'ncurses-COPYRIGHT']) {
      await writeFile(path.join(sourceRoot, 'sources', file), `fixture-${file}\n`);
    }
    for (const sourcePath of bashSources) {
      if (sourcePath.startsWith('scripts/dependency-builds/bash-native/') && /\.(patch|h)$/.test(sourcePath)) {
        await copyFile(path.join(directory, sourcePath), path.join(sourceRoot, 'sources', path.basename(sourcePath)));
      }
    }

    const prepare = spawnSync(
      process.execPath,
      ['scripts/native-input/prepare-resources.mjs', '--no-build', '--target', 'x86_64-pc-windows-msvc', '--require-ssh'],
      { cwd: directory, windowsHide: true, encoding: 'utf8', timeout: 15_000 },
    );
    expect(prepare.status, prepare.stderr).toBe(0);

    const generated = nativeInputReleaseDirectory(directory);
    const entries = (await readdir(generated)).sort();
    expect(entries).toEqual([
      'README.txt',
      `catalogue-${bashTarget}.json`,
      'editors-windows-x64.json',
      bashProfile,
      'notices',
      windowsProfileId,
      'resource-manifest.json',
    ].sort());
    expect(entries).not.toContain('sources');
    expect((await readdir(path.join(generated, 'notices'))).sort()).toEqual([
      'bash-AUTHORS',
      'bash-COPYING',
      'ncurses-COPYRIGHT',
    ]);
    const readme = await readFile(path.join(generated, 'README.txt'), 'utf8');
    expect(readme).toContain('notices/');
    expect(readme).toContain(nativeInputSourcesArchiveName);

    const archiveRelative = `src-tauri/target/releases/staging/${nativeInputSourcesArchiveName}`;
    const packSources = spawnSync(
      process.execPath,
      ['scripts/native-input/package-sources.mjs', '--target', 'x86_64-pc-windows-msvc', '--require-ssh', '--archive', archiveRelative],
      { cwd: directory, env: { ...process.env, CARGO_NET_OFFLINE: 'true' }, windowsHide: true, encoding: 'utf8', timeout: 30_000 },
    );
    expect(packSources.status, packSources.stderr).toBe(0);
    const summary = JSON.parse(packSources.stdout);
    expect(summary.directory).toBe(nativeInputSourcesDirectory(directory));
    expect(summary.vendoredManifests).toEqual([
      'src-tauri/native-input-adapter/Cargo.toml',
      'scripts/native-input/prototype/Cargo.toml',
    ]);
    expect(summary.archive.bytes).toBeGreaterThan(0);

    const sourceEntries = await readdir(summary.directory);
    expect(sourceEntries).toEqual(expect.arrayContaining([
      'README.txt',
      'ShellSpan',
      'bash-5.3.tar.gz',
      'readline-8.3.tar.gz',
      'bash-COPYING',
      'bash-AUTHORS',
      'ncurses-COPYRIGHT',
      'source-manifest.json',
    ]));
    await access(path.join(summary.directory, 'ShellSpan/.cargo/config.toml'));
    const archiveListing = execFileSync('tar', ['-tzf', summary.archive.path], { encoding: 'utf8' });
    expect(archiveListing).toContain('ShellSpan-native-input-sources/bash-5.3.tar.gz');
    expect(archiveListing).toContain('ShellSpan-native-input-sources/ShellSpan/.cargo/config.toml');

    // Removing any required GPL source/notice file must fail closed instead of silently omitting it.
    await rm(path.join(sourceRoot, 'sources/ncurses-COPYRIGHT'));
    const missingNotice = spawnSync(
      process.execPath,
      ['scripts/native-input/package-sources.mjs', '--target', 'x86_64-pc-windows-msvc', '--require-ssh'],
      { cwd: directory, env: { ...process.env, CARGO_NET_OFFLINE: 'true' }, windowsHide: true, encoding: 'utf8', timeout: 30_000 },
    );
    expect(missingNotice.status).not.toBe(0);
    expect(missingNotice.stderr).toContain('ncurses-COPYRIGHT');
  } finally {
    const relative = path.relative(artifacts, directory);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe fixture cleanup path');
    await rm(directory, { recursive: true, force: true });
  }
}, 45_000);
