import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse } from 'yaml';
import { parse as parseToml } from 'smol-toml';
import { editTomlVersion, generateCandidates, latestAncestorStableTag } from '../release/bump-version.mjs';
import { command, validateNotes, updateChangelog, changelogSection, assertBaseline, latestStable, validVersion, readVersions, REVIEW_MARKER } from '../release/release-notes.mjs';
import { ASSET_SUFFIXES, assertDraft, findReleaseByTag, stageAssets } from '../release/publish-release.mjs';
import { discoverPlatformTestFiles } from '../checks/run-platform-vitest.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const directories = [];
async function temporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'shellspan-release-test-'));
  directories.push(directory);
  return directory;
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe('release notes', () => {
  it('updates only the selected version and preserves human-edited history and Markdown code blocks', async () => {
    const history = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    const notes = '### 问题修复\n\n- SSH 命令取消后可以立即重试。\n\n```md\n## [v9.9.9]\n```';
    const meta = { version: '9.0.0', date: '2026-09-21' };
    const updated = updateChangelog(history, meta, notes);
    expect(changelogSection(updated, '9.0.0').notes).toBe(notes);
    expect(updated.endsWith(history.slice(history.indexOf('## [')))).toBe(true);
    const revised = notes.replace('立即重试', '安全重试');
    const synced = updateChangelog(updated, meta, revised);
    expect(changelogSection(synced, '9.0.0').notes).toBe(revised);
    expect(synced.match(/releases\/tag\/v9.0.0/g)).toHaveLength(1);
    expect(synced.endsWith(history.slice(history.indexOf('## [')))).toBe(true);
  });

  it.each(['', 'Release v2.1.0', '### 新增功能', `### 修复\n\n- 已修复\n${REVIEW_MARKER}`, '### 修复\n\n- TODO: 编辑说明'])('rejects unreviewed or missing notes: %s', notes => {
    expect(() => validateNotes(notes)).toThrow();
  });

  it('rejects stale baselines, downgrade versions, and build metadata', () => {
    expect(() => assertBaseline({ version: '2.1.0', baseTag: 'v2.0.57' }, 'v2.0.59')).toThrow(/changed/);
    expect(() => assertBaseline({ version: '2.0.56', baseTag: 'v2.0.57' }, 'v2.0.57')).toThrow(/newer/);
    expect(() => assertBaseline({ version: '3.0.0-rc.1', baseTag: null }, null)).not.toThrow();
    expect(() => assertBaseline({ version: '3.0.0-rc.1', baseTag: null }, 'v2.5.0')).toThrow(/changed from none to v2\.5\.0/);
    expect(() => assertBaseline({ version: '3.0.0-rc.1', baseTag: 'v2.5.0' }, null)).toThrow(/changed from v2\.5\.0 to none/);
    expect(() => assertBaseline({ version: '3.0.0-rc.1' }, null)).toThrow(/changed/);
    expect(() => validVersion('2.1.0+build.1')).toThrow();
    expect(() => validVersion('2.1.0-rc.01')).toThrow();
    expect(validVersion('2.1.0-rc.1')).toBe('2.1.0-rc.1');
  });

  it('returns null from latestStable only when releases/latest is 404 on a reachable repository', () => {
    const validRelease = { tag_name: 'v2.5.0', draft: false, prerelease: false, assets: [{ name: 'latest.json' }] };
    expect(latestStable(() => validRelease)).toBe('v2.5.0');
    expect(() => latestStable(() => ({ ...validRelease, prerelease: true }))).toThrow(/updater manifest/);
    expect(() => latestStable(() => ({ ...validRelease, assets: [] }))).toThrow(/updater manifest/);

    const notFoundStderr = Object.assign(new Error('not found'), { stderr: 'gh: Not Found (HTTP 404)' });
    expect(latestStable(endpoint => {
      if (endpoint.endsWith('/releases/latest')) throw notFoundStderr;
      return { full_name: 'hi-fullmoon/ShellSpan' };
    })).toBeNull();

    const notFoundJson = Object.assign(new Error('not found'), { stdout: JSON.stringify({ status: '404' }) });
    expect(latestStable(endpoint => {
      if (endpoint.endsWith('/releases/latest')) throw notFoundJson;
      return { full_name: 'hi-fullmoon/ShellSpan' };
    })).toBeNull();

    expect(() => latestStable(() => {
      throw notFoundStderr;
    })).toThrow(/not found/);

    const calls = [];
    expect(() => latestStable(endpoint => {
      calls.push(endpoint);
      throw Object.assign(new Error('server error'), { stderr: 'gh: Internal Server Error (HTTP 500)' });
    })).toThrow(/server error/);
    expect(calls).toHaveLength(1);
  });

  it('includes changes across failed and prerelease tags using real git-cliff and Git history', async () => {
    const directory = await temporaryDirectory();
    const git = args => command('git', args, directory);
    git(['-c', 'init.defaultBranch=fixture-history', 'init', '--quiet']);
    const configuration = await readFile(path.join(root, 'cliff.toml'));
    const changes = [
      ['chore: initialize release configuration', 'v1.0.0'],
      ['feat: expose SSH reconnect action', 'v1.1.0'],
      ['fix: retain active connection after retry', 'v1.1.1-rc.1'],
      ['refactor!: remove obsolete connection settings', null],
      ['docs: update developer instructions', null],
      ['Improve connection accessibility', null],
    ];
    // Batch the same real Git history instead of launching a process for every
    // add/commit/tag. Git parses exact byte-counted fast-import data, including
    // the real UTF-8 cliff configuration; git-cliff remains unmodified.
    const stream = [];
    const data = value => {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
      stream.push(Buffer.from(`data ${bytes.length}\n`), bytes, Buffer.from('\n'));
    };
    let contents = '';
    for (const [index, [message, tag]] of changes.entries()) {
      const mark = index + 1;
      stream.push(Buffer.from(`commit refs/heads/fixture-history\nmark :${mark}\ncommitter Release tests <release-tests@localhost> ${1700000000 + index} +0000\n`));
      data(message);
      if (index) stream.push(Buffer.from(`from :${index}\n`));
      stream.push(Buffer.from(`M 100644 inline ${index ? 'changes.txt' : 'cliff.toml'}\n`));
      if (index) contents += message + '\n';
      data(index ? contents : configuration);
      stream.push(Buffer.from('\n'));
      if (tag) stream.push(Buffer.from(`reset refs/tags/${tag}\nfrom :${mark}\n\n`));
    }
    execFileSync('git', ['fast-import', '--quiet'], { cwd: directory, input: Buffer.concat(stream) });
    // Only the freshly created temporary repository is materialized here.
    git(['reset', '--hard', '--quiet', 'HEAD']);
    expect(git(['rev-list', '--count', 'HEAD'])).toBe('6');
    expect(git(['tag', '--list']).split(/\r?\n/)).toEqual(['v1.0.0', 'v1.1.0', 'v1.1.1-rc.1']);
    const head = git(['rev-parse', 'HEAD']);
    const base = git(['rev-parse', 'v1.0.0']);
    const notes = generateCandidates(base, head, directory);
    expect(notes).toContain('expose SSH reconnect action');
    expect(notes).toContain('retain active connection after retry');
    expect(notes).toContain('remove obsolete connection settings');
    expect(notes).toContain('升级注意事项');
    expect(notes).toContain('Improve connection accessibility');
    expect(notes).not.toContain('update developer instructions');
    expect(notes.match(/### 新增功能/g)).toHaveLength(1);

    expect(latestAncestorStableTag(head, directory)).toEqual({ tag: 'v1.1.0', sha: git(['rev-parse', 'v1.1.0^{commit}']) });
    const fullNotes = generateCandidates(null, head, directory);
    expect(fullNotes).toContain('expose SSH reconnect action');
    expect(fullNotes).toContain('remove obsolete connection settings');

    git(['tag', '-d', 'v1.0.0', 'v1.1.0']);
    expect(latestAncestorStableTag(head, directory)).toBeNull();
  });

  it('preserves TOML comments and dependency versions when updating the real root package', async () => {
    const source = await readFile(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
    const current = parseToml(source).package.version;
    const edited = editTomlVersion(source, current, '3.0.0', doc => doc.package.version);
    expect(edited.replace('version = "3.0.0"', `version = "${current}"`)).toBe(source);
    const lock = await readFile(path.join(root, 'src-tauri/Cargo.lock'), 'utf8');
    const updated = editTomlVersion(lock, current, '3.0.0', doc => doc.package.find(pkg => pkg.name === 'ShellSpan' && !pkg.source)?.version);
    expect(parseToml(updated).package.find(pkg => pkg.name === 'ShellSpan').version).toBe('3.0.0');
    expect(parseToml(updated).package.filter(pkg => pkg.name !== 'ShellSpan')).toEqual(parseToml(lock).package.filter(pkg => pkg.name !== 'ShellSpan'));
  });

  it('detects version drift using real project manifests', async () => {
    const directory = await temporaryDirectory();
    await mkdir(path.join(directory, 'src-tauri'));
    for (const file of ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock']) {
      await copyFile(path.join(root, file), path.join(directory, file));
    }
    expect(readVersions(directory)).toEqual(readVersions(root));
    const file = path.join(directory, 'src-tauri/tauri.conf.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.version = '0.0.1';
    await writeFile(file, JSON.stringify(config));
    expect(() => readVersions(directory)).toThrow(/differ/);
  });
});

describe('release publication gates', () => {
  it.skipIf(process.platform !== 'darwin')('reports the size and encoding overhead of a real macOS disk image', async () => {
    const directory = await temporaryDirectory();
    const dmg = path.join(directory, 'ShellSpan.dmg');
    const icons = path.join(root, 'src-tauri/icons');
    const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
    execFileSync('/usr/bin/hdiutil', ['create', '-srcfolder', icons, '-fs', 'HFS+', '-format', 'UDZO', dmg], options);

    const checker = path.join(root, 'scripts/release/check-macos-dmg.sh');
    const report = execFileSync('bash', [checker, dmg], options);
    expect(report).toContain(`macOS DMG size: ${(await stat(dmg)).size} bytes`);
    expect(report).toMatch(/^macOS DMG encoding overhead: \d+ bytes$/m);
    expect(report).not.toContain('::warning');

    const unreadable = execFileSync('bash', [checker, path.join(icons, 'icon.icns')], options);
    expect(unreadable).toContain('::warning title=macOS DMG encoding overhead::');
  }, 60_000);

  it.skipIf(!process.env.SHELLSPAN_DRAFT_RELEASE_TAG)('finds an existing real GitHub draft before publication', () => {
    const release = findReleaseByTag(process.env.SHELLSPAN_DRAFT_RELEASE_TAG);
    expect(release).toBeDefined();
    expect(release.tag_name).toBe(process.env.SHELLSPAN_DRAFT_RELEASE_TAG);
    expect(release.draft).toBe(true);
    expect(() => assertDraft(release)).not.toThrow();
    const byId = JSON.parse(command('gh', ['api', `repos/hi-fullmoon/ShellSpan/releases/${release.id}`]));
    expect(byId.id).toBe(release.id);
    expect(byId.draft).toBe(true);
  }, 30_000);

  it('allows drafts but refuses to replace any published release', () => {
    expect(() => assertDraft(undefined)).not.toThrow();
    expect(() => assertDraft({ draft: true })).not.toThrow();
    expect(() => assertDraft({ draft: false, prerelease: true })).toThrow(/immutable/);
    expect(() => assertDraft({ draft: false, prerelease: false })).toThrow(/immutable/);
  });

  it('runs release automatically only for tags and scopes PR quality checks to lightweight gates', async () => {
    const release = parse(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
    const quality = parse(await readFile(path.join(root, '.github/workflows/quality-gate.yml'), 'utf8'));
    const cacheWarm = parse(await readFile(path.join(root, '.github/workflows/cache-warm.yml'), 'utf8'));
    expect(release.on).toEqual({
      push: { tags: ['v*'] },
      workflow_dispatch: expect.any(Object),
    });
    expect(quality.on).toEqual({
      pull_request: null,
      workflow_dispatch: null,
    });
    expect(cacheWarm.on).toEqual({
      push: {
        branches: ['main'],
        paths: [
          'src-tauri/Cargo.lock',
          'src-tauri/Cargo.toml',
          'rust-toolchain.toml',
          'scripts/dependency-builds/**',
          'scripts/native-input/**',
          'src-tauri/native-input-adapter/**',
          'src-tauri/native-input-editors/**',
          'src-tauri/src/terminal_command/protocol.rs',
          'src-tauri/src/terminal_jobs.rs',
          'src-tauri/src/terminal_jobs.ps1',
          'src-tauri/src/terminal_job_host.cs',
          'src-tauri/src/terminal_console_signals.cs',
          '.github/workflows/cache-warm.yml',
        ],
      },
      schedule: [{ cron: '0 4 * * 1' }],
      workflow_dispatch: null,
    });
  });

  it('enforces preflight quality verification without duplicating quality gate in release and serializes publication', async () => {
    const release = parse(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
    const quality = parse(await readFile(path.join(root, '.github/workflows/quality-gate.yml'), 'utf8'));
    expect(release.jobs.quality).toBeUndefined();
    expect(release.jobs.preflight.steps.map(step => step.run)).toContain('node scripts/release/release-preflight.mjs');
    expect(release.jobs.build.needs).toEqual([
      'preflight',
      'build-frontend',
      'build-native-bash',
      'build-native-macos-editor',
      'build-remote-helper',
    ]);
    expect(release.jobs['build-native-bash'].needs).toBe('preflight');
    expect(release.jobs['build-native-macos-editor'].needs).toBe('preflight');
    expect(release.jobs['build-remote-helper'].needs).toBe('preflight');
    expect(release.jobs.release.needs).toEqual(['preflight', 'build']);
    expect(release.jobs.release.if).toBeUndefined();
    expect(release.jobs.build['continue-on-error']).toBeUndefined();
    expect(release.jobs.release.concurrency.group).toBe('publish-release');
    expect(release.concurrency.group).toContain('inputs.tag || github.ref_name');
    for (const job of Object.values(quality.jobs)) {
      expect(job.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref).toBe('${{ github.sha }}');
    }
    for (const name of ['build', 'build-frontend', 'build-native-bash', 'build-native-macos-editor', 'build-remote-helper', 'release']) {
      expect(release.jobs[name].steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref).toBe('${{ needs.preflight.outputs.sha }}');
    }
    expect(release.on.workflow_dispatch.inputs).not.toHaveProperty('release_notes');
    const scripts = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).scripts;
    expect(scripts.changelog).toBe('node scripts/release/release-notes.mjs sync');
  });

  it('builds the frontend once in either entry point and runs platform tests with the current run artifact', async () => {
    const release = parse(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
    const quality = parse(await readFile(path.join(root, '.github/workflows/quality-gate.yml'), 'utf8'));
    const artifact = 'frontend-dist';
    for (const [producer, expectedRuns] of [
      [quality.jobs['build-frontend'], ['pnpm build']],
      [release.jobs['build-frontend'], ['pnpm check:ci:static', 'pnpm build']],
    ]) {
      expect(producer['runs-on']).toBe('ubuntu-24.04');
      const uploadIndex = producer.steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'));
      expect(producer.steps.slice(0, uploadIndex).map(step => step.run)).toEqual(
        expect.arrayContaining(expectedRuns),
      );
      expect(producer.steps[uploadIndex].with).toMatchObject({ name: artifact, path: 'dist', 'if-no-files-found': 'error' });
    }
    expect(quality.jobs.frontend['runs-on']).toBe('ubuntu-24.04');
    expect(quality.jobs.frontend.steps.map(step => step.run)).toEqual(
      expect.arrayContaining(['pnpm check:ci:static', 'pnpm test']),
    );
    expect(quality.jobs['build-frontend'].if).toBeUndefined();
    expect(quality.jobs.frontend.if).toBeUndefined();
    expect(quality.jobs.security.if).toBeUndefined();
    const rust = quality.jobs.rust;
    expect(rust.needs).toBe('build-frontend');
    expect(rust.if).toBe("github.event_name != 'pull_request'");
    expect(quality.jobs['ssh-e2e'].if).toBe("github.event_name != 'pull_request'");
    expect(rust.steps.find(step => step.run === 'node scripts/checks/run-platform-vitest.mjs').if).toBeUndefined();
    expect(rust.steps.map(step => step.run)).not.toContain('pnpm build');
    const platformFiles = await discoverPlatformTestFiles(root);
    expect(platformFiles).toEqual(expect.arrayContaining([
      'scripts/__tests__/release-pipeline.test.mjs',
      'src/components/terminal/__tests__/mac-daily-input-plan.test.ts',
      'src/components/terminal/__tests__/native-job-descendant-plan.test.ts',
    ]));
    expect(platformFiles.every(file => !file.includes('.native.test.'))).toBe(true);
    const download = rust.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(download.if).toBeUndefined();
    expect(download.with).toEqual({ name: artifact, path: 'dist' });
    expect(download['continue-on-error']).toBeUndefined();
    const packageDownload = release.jobs.build.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(packageDownload.with).toEqual({ name: artifact, path: 'dist' });
    const publishDownload = release.jobs.release.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(publishDownload.with).toEqual({ pattern: 'bundle-*', path: 'src-tauri/target/releases/inputs' });
    expect(JSON.stringify(release.jobs)).not.toContain('artifacts/');
  });

  it('prepares the macOS shell fixtures before Rust tests and keeps release ZLE packaging isolated', async () => {
    const release = parse(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
    const quality = parse(await readFile(path.join(root, '.github/workflows/quality-gate.yml'), 'utf8'));
    const { strategy, steps } = quality.jobs.rust;
    expect(strategy.matrix.include).toContainEqual({ platform: 'macos', runner: 'xcode-27' });
    const preparation = steps.slice(0, steps.findIndex(step => step.name === 'Run Agent terminal contract tests'));
    const cacheBash = preparation.find(step => step.name === 'Cache pinned Bash and Readline test resources');
    expect(cacheBash.if).toBe("runner.os == 'macOS'");
    expect(cacheBash.uses).toMatch(/^actions\/cache@[a-f0-9]{40}$/);
    expect(cacheBash.with.key).toContain('bash-build-inputs.json');
    const buildBash = preparation.find(step => step.name === 'Build pinned Bash and Readline test resources');
    expect(buildBash.if).toBe("runner.os == 'macOS' && steps.cache-native-bash.outputs.cache-hit != 'true'");
    expect(buildBash.env.SHELLSPAN_NATIVE_BUILD_ROOT).toBe('artifacts/tests');
    const cacheZsh = preparation.find(step => step.name === 'Cache pinned Zsh and ZLE test resources');
    expect(cacheZsh.if).toBe("runner.os == 'macOS'");
    expect(cacheZsh.uses).toMatch(/^actions\/cache@[a-f0-9]{40}$/);
    expect(cacheZsh.with.key).toContain('scripts/dependency-builds/zsh/**');
    const build = preparation.find(step => step.name === 'Build pinned Zsh and ZLE test resources');
    expect(build.if).toBe("runner.os == 'macOS' && steps.cache-native-zsh.outputs.cache-hit != 'true'");
    expect(build.env.SHELLSPAN_NATIVE_BUILD_ROOT).toBe('artifacts/tests');
    expect(preparation.find(step => step.name === 'Download pinned Zsh and ZLE test resources')).toBeUndefined();
    expect(preparation.find(step => step.name === 'Install downloaded Zsh test resources')).toBeUndefined();
    const producer = release.jobs['build-native-macos-editor'];
    expect(producer.steps.map(step => step.run)).toContain(build.run);
    const upload = producer.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
    const buildRoot = 'src-tauri/target/native-input';
    expect(producer.steps.find(step => step.run === build.run).env.SHELLSPAN_NATIVE_BUILD_ROOT).toBe(buildRoot);
    expect(upload.with.path.trim().split('\n').every(path => path.startsWith(buildRoot + '/'))).toBe(true);
    const releaseDownload = release.jobs.build.steps.find(step => step.with?.name === upload.with.name);
    expect(releaseDownload.with.path).toBe(buildRoot);

    const cacheWarm = parse(await readFile(path.join(root, '.github/workflows/cache-warm.yml'), 'utf8'));
    for (const [warmJob, warmStepId, releaseJob, releaseStepId] of [
      ['warm', 'cache-release-macos-bash', 'build', 'cache-release-macos-bash'],
      ['warm-native-linux', 'cache-release-linux-shell', 'build-native-bash', 'cache-release-linux-shell'],
      ['warm-native-macos-editor', 'cache-release-macos-editor', 'build-native-macos-editor', 'cache-release-macos-editor'],
    ]) {
      const producerCache = cacheWarm.jobs[warmJob].steps.find(step => step.id === warmStepId);
      const consumerCache = release.jobs[releaseJob].steps.find(step => step.id === releaseStepId);
      expect(producerCache.uses).toMatch(/^actions\/cache@[a-f0-9]{40}$/);
      expect(consumerCache.uses).toMatch(/^actions\/cache\/restore@[a-f0-9]{40}$/);
      expect(consumerCache.with.key).toBe(producerCache.with.key);
      expect(consumerCache.with.path.trim()).toBe(producerCache.with.path.trim());
    }
  });

  it('checks out release source bytes without CRLF conversion on Windows', async () => {
    const release = parse(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
    const checkout = release.jobs.build.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    const directory = await temporaryDirectory();
    const env = { ...process.env, GIT_CONFIG_COUNT: '0' };
    const file = 'build_paths.py';
    const original = execFileSync('git', ['cat-file', 'blob', `HEAD:scripts/native-input/${file}`], { cwd: root });
    await writeFile(path.join(directory, file), original);
    const git = (args, overrides = {}) => execFileSync('git', args, { cwd: directory, env: { ...env, ...overrides } });
    git(['init', '--quiet']);
    git(['config', 'core.autocrlf', 'true']);
    git(['add', '--', file], checkout.env);
    git(['checkout-index', '--prefix=runner-default/', '--', file]);
    git(['checkout-index', '--prefix=release-checkout/', '--', file], checkout.env);
    expect(await readFile(path.join(directory, 'runner-default', file), 'utf8')).toContain('\r\n');
    expect(await readFile(path.join(directory, 'release-checkout', file))).toEqual(original);
  });

  it('packs x86_64 SSH resources from the amd64 producer into both release clients', async () => {
    const release = parse(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
    const producer = release.jobs['build-native-bash'];
    expect(producer.strategy.matrix.include).toEqual([
      { arch: 'arm64', runner: 'ubuntu-24.04-arm' },
      { arch: 'amd64', runner: 'ubuntu-24.04' },
    ]);
    const upload = producer.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
    const bundle = release.jobs.build;
    expect(bundle.needs).toContain('build-native-bash');
    for (const arch of ['arm64', 'amd64']) {
      const artifact = upload.with.name.replace('${{ matrix.arch }}', arch);
      const download = bundle.steps.find(step => step.with?.name === artifact);
      expect(download.with.path).toBe(upload.with.path);
      expect(download.if).toBe(arch === 'arm64' ? "runner.os == 'macOS'" : undefined);
      for (const client of arch === 'amd64' ? ['macOS', 'Windows'] : ['macOS']) {
        const pack = bundle.steps.find(step => step.name === `Build Tauri bundle on ${client}`);
        expect(bundle.steps.indexOf(download)).toBeLessThan(bundle.steps.indexOf(pack));
        expect(pack.run).toMatch(/pnpm native:prepare .*--require-ssh/);
      }
    }
    const prepareArtifact = bundle.steps.find(step => step.name === 'Prepare release artifact');
    expect(prepareArtifact.run).toContain('pnpm native:sources --target "$RUST_TARGET" --require-ssh --archive "$staging/ShellSpan-native-input-sources.tar.gz"');
    expect(ASSET_SUFFIXES).toContain('-native-input-sources.tar.gz');
  });

  it('rejects release staging when the standalone native-input source archive is missing', async () => {
    const directory = await temporaryDirectory();
    const inputs = path.join(directory, 'inputs');
    const output = path.join(directory, 'output');
    const fixtures = [
      ['bundle-darwin-aarch64', 'darwin-aarch64', '.app.tar.gz', ['bundle/macos/ShellSpan-darwin-aarch64.app.tar.gz', 'bundle/macos/ShellSpan-darwin-aarch64.app.tar.gz.sig', 'bundle/dmg/ShellSpan-darwin-aarch64.dmg']],
      ['bundle-windows-x86_64', 'windows-x86_64', '.nsis.zip', ['bundle/nsis/ShellSpan_3.0.0_x64-setup.exe', 'bundle/nsis/ShellSpan_3.0.0_x64-setup.nsis.zip', 'bundle/nsis/ShellSpan_3.0.0_x64-setup.nsis.zip.sig']],
    ];
    for (const [folder, platform, updaterArchiveSuffix, files] of fixtures) {
      await mkdir(path.join(inputs, folder), { recursive: true });
      await writeFile(path.join(inputs, folder, 'release-metadata.json'), JSON.stringify({ platform, updaterArchiveSuffix }));
      for (const file of files) {
        const target = path.join(inputs, folder, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, 'fixture');
      }
    }
    await expect(stageAssets({
      artifactsRootDir: inputs,
      outputDir: output,
      tag: 'v3.0.0',
      notes: '### 更新\n\n- 测试发布校验。',
      publicKey: 'unused-before-asset-completeness-check',
    })).rejects.toThrow('Expected exactly one -native-input-sources.tar.gz asset');
  });
});
