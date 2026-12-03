import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOW_MARKER = 'shellspan:allow-secret-fixture';

export const SECRET_RULES = [
  {
    id: 'private-key-header',
    description: 'Private key PEM header',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
  },
  {
    id: 'aws-access-key-id',
    description: 'AWS Access Key ID',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    id: 'github-token',
    description: 'GitHub Personal Access or Fine-Grained Token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82})\b/g,
  },
  {
    id: 'openai-api-key',
    description: 'OpenAI API key',
    regex: /\bsk-(?!ant-)(?:proj-|svcacct-|live-)?[A-Za-z0-9_-]{32,}\b/g,
  },
  {
    id: 'anthropic-api-key',
    description: 'Anthropic API key',
    regex: /\bsk-ant-(?:api03-)?[A-Za-z0-9_-]{24,}\b/g,
  },
  {
    id: 'slack-token',
    description: 'Slack API token',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  },
  {
    id: 'google-api-key',
    description: 'Google API key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    id: 'stripe-live-key',
    description: 'Stripe live secret key',
    regex: /\bsk_live_[0-9a-zA-Z]{24,}\b/g,
  },
];

const IGNORED_PATH_PATTERNS = [
  /^pnpm-lock\.yaml$/,
  /^src-tauri\/Cargo\.lock$/,
  /^artifacts\//,
  /^dist\//,
  /^node_modules\//,
  /^src-tauri\/target\//,
  /^src-tauri\/gen\//,
  /\.(?:png|jpg|jpeg|gif|webp|ico|icns|pdf|zip|tar|gz|zst|wasm|ttf|woff2?|eot|dmg|exe|msi|bin)$/i,
];

// Synthetic test/fixture files that intentionally embed non-production test
// strings to verify redaction, SSH key parsing, or E2E Docker fixtures.
const ALLOWED_TEST_FIXTURE_PATTERNS = [
  /(?:^|\/)__tests__\//,
  /(?:^|\/)tests\//,
  /(?:^|\/)tests\.rs$/,
  /(?:^|\/)testdata\//,
  /(?:^|\/)fixtures\//,
  /\.test\.(?:ts|tsx|js|mjs|cjs)$/,
  /_tests\.rs$/,
  /^src-tauri\/src\/tests\//,
  /^src-tauri\/src\/agent_runtime\/tests\//,
];

// Files whose production code intentionally declares literal PEM header strings
// solely for secret redaction detection (still scanned for all other rules).
const REDACTION_MARKER_FILES = new Set([
  'src-tauri/src/redaction.rs',
]);

const PLACEHOLDER_TOKENS = [
  'example',
  'dummy',
  'placeholder',
  'redacted',
  'fixture',
  'sample',
  'fake',
  'test',
  '00000000',
  '12345678',
  'xxxxxxxx',
  'aaaaaaaa',
];

function isPlaceholderMatch(value) {
  const lowered = value.toLowerCase();
  return PLACEHOLDER_TOKENS.some(token => lowered.includes(token));
}

export function shouldSkipPath(relativePath) {
  const normalized = relativePath.split(path.sep).join('/');
  return IGNORED_PATH_PATTERNS.some(pattern => pattern.test(normalized));
}

export function isTestFixturePath(relativePath) {
  const normalized = relativePath.split(path.sep).join('/');
  return ALLOWED_TEST_FIXTURE_PATTERNS.some(pattern => pattern.test(normalized));
}

function countBraces(line) {
  let delta = 0;
  for (const ch of line) {
    if (ch === '{') delta += 1;
    else if (ch === '}') delta -= 1;
  }
  return delta;
}

export function scanContentForSecrets(content, relativePath = '<memory>', { includeTests = false } = {}) {
  if (content.includes('\u0000')) return [];
  const normalizedPath = relativePath.split(path.sep).join('/');
  if (!includeTests && isTestFixturePath(normalizedPath)) return [];

  const isRust = normalizedPath.endsWith('.rs');
  const findings = [];
  const lines = content.split(/\r?\n/);
  let pendingCfgTest = false;
  let cfgTestBraceDepth = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (isRust && !includeTests) {
      if (cfgTestBraceDepth > 0) {
        cfgTestBraceDepth += countBraces(line);
        if (cfgTestBraceDepth <= 0) cfgTestBraceDepth = 0;
        continue;
      }
      if (/^\s*#\[cfg\(test\)\]/.test(line)) {
        pendingCfgTest = true;
        continue;
      }
      if (pendingCfgTest) {
        if (/^\s*(?:#\[|\/\/|$)/.test(line)) continue;
        if (line.includes('{')) {
          cfgTestBraceDepth = Math.max(1, countBraces(line));
          pendingCfgTest = false;
          continue;
        }
        pendingCfgTest = false;
      }
    }
    if (line.includes(ALLOW_MARKER)) continue;
    for (const rule of SECRET_RULES) {
      if (rule.id === 'private-key-header' && REDACTION_MARKER_FILES.has(normalizedPath)) continue;
      rule.regex.lastIndex = 0;
      for (const match of line.matchAll(rule.regex)) {
        const matched = match[0];
        if (rule.id !== 'private-key-header' && isPlaceholderMatch(matched)) continue;
        findings.push({
          file: normalizedPath,
          line: index + 1,
          ruleId: rule.id,
          description: rule.description,
        });
      }
    }
  }
  return findings;
}

export function listTrackedFiles(root) {
  const stdout = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.split('\0').filter(Boolean);
}

const SCAN_READ_CONCURRENCY = 32;

export async function scanRepositorySecrets(root, { files } = {}) {
  const tracked = files ?? listTrackedFiles(root);
  const candidates = tracked.filter(
    relativePath => !shouldSkipPath(relativePath) && !isTestFixturePath(relativePath),
  );
  const findings = [];
  let scanned = 0;

  for (let offset = 0; offset < candidates.length; offset += SCAN_READ_CONCURRENCY) {
    const batch = candidates.slice(offset, offset + SCAN_READ_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async relativePath => {
        const absolutePath = path.join(root, relativePath);
        try {
          const content = await readFile(absolutePath, 'utf8');
          return { relativePath, content };
        } catch {
          return null;
        }
      }),
    );

    for (const entry of results) {
      if (!entry) continue;
      scanned += 1;
      findings.push(...scanContentForSecrets(entry.content, entry.relativePath));
    }
  }

  return { scanned, findings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(import.meta.dirname, '../..');
  const { scanned, findings } = await scanRepositorySecrets(root);
  if (findings.length > 0) {
    console.error(`FAIL secret scan: ${findings.length} potential secret(s) detected across ${scanned} file(s):`);
    for (const finding of findings) {
      console.error(`- ${finding.file}:${finding.line} [${finding.ruleId}] ${finding.description}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`PASS secret scan: ${scanned} tracked source file(s) clean`);
  }
}
