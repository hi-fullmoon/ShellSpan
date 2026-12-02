import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  ALLOW_MARKER,
  scanContentForSecrets,
  scanRepositorySecrets,
} from '../checks/check-secrets.mjs';
import {
  evaluateCargoAuditReport,
  evaluatePnpmAuditReport,
} from '../checks/check-dependency-audit.mjs';

const root = path.resolve(import.meta.dirname, '../..');

describe('secret scan check', () => {
  it('detects common leaked credential patterns in source files', () => {
    const sample = [
      'const pem = "-----BEGIN OPENSSH PRIVATE KEY-----";',
      'const aws = "AKIAIOSFODNN7REALKEY";',
      'const gh = "ghp_9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f";',
      'const openai = "sk-proj-qW8eR7tY6uI5oP4aS3dF2gH1jK0lZ9xC8vB7";',
      'const anthropic = "sk-ant-api03-qW8eR7tY6uI5oP4aS3dF2gH1jK0lZ9xC";',
    ].join('\n');

    const findings = scanContentForSecrets(sample, 'src/config.ts');
    expect(findings.map(item => item.ruleId)).toEqual([
      'private-key-header',
      'aws-access-key-id',
      'github-token',
      'openai-api-key',
      'anthropic-api-key',
    ]);
  });

  it('respects placeholder values, inline allow markers, and Rust cfg(test) blocks', () => {
    const sample = [
      `const allowed = "AKIAIOSFODNN7REALKEY"; // ${ALLOW_MARKER}`,
      'const placeholder = "sk-proj-exampleplaceholder0000000000000000";',
      '#[cfg(test)]',
      'mod tests {',
      '    const TEST_KEY: &str = "-----BEGIN RSA PRIVATE KEY-----";',
      '}',
      'const LEAKED_AFTER_TESTS: &str = "AKIAIOSFODNN7REALKEY";',
    ].join('\n');

    const findings = scanContentForSecrets(sample, 'src-tauri/src/sample.rs');
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: 'src-tauri/src/sample.rs',
      line: 7,
      ruleId: 'aws-access-key-id',
    });
  });

  it('passes cleanly on the current tracked repository source files', async () => {
    const { scanned, findings } = await scanRepositorySecrets(root);
    expect(scanned).toBeGreaterThan(100);
    expect(findings).toEqual([]);
  }, 60_000);
});

describe('dependency audit baseline check', () => {
  it('allows explicitly baselined pnpm advisories and blocks new high/critical ones', () => {
    const baseline = {
      minSeverity: 'high',
      allowedAdvisories: [
        { id: 'GHSA-known-high', package: 'lodash', severity: 'high' },
        { id: 'GHSA-stale-item', package: 'oldpkg', severity: 'high' },
      ],
    };
    const report = {
      advisories: {
        1: {
          github_advisory_id: 'GHSA-low-only',
          severity: 'moderate',
          module_name: 'minor-pkg',
          title: 'Moderate advisory',
          findings: [{ paths: ['.>minor-pkg'] }],
        },
        2: {
          github_advisory_id: 'GHSA-known-high',
          severity: 'high',
          module_name: 'lodash',
          title: 'Known tracked advisory',
          findings: [{ paths: ['.>mammoth>argparse>lodash'] }],
        },
        3: {
          github_advisory_id: 'GHSA-new-crit',
          severity: 'critical',
          module_name: 'evil-pkg',
          title: 'New critical vulnerability',
          findings: [{ paths: ['.>evil-pkg'] }],
        },
      },
    };

    const result = evaluatePnpmAuditReport(report, baseline);
    expect(result.baselined.map(item => item.id)).toEqual(['GHSA-known-high']);
    expect(result.violations.map(item => item.id)).toEqual(['GHSA-new-crit']);
    expect(result.staleAllowances).toEqual(['GHSA-stale-item']);
  });

  it('allows explicitly baselined cargo advisories and blocks unbaselined ones', () => {
    const baseline = {
      allowedAdvisories: [{ id: 'RUSTSEC-2025-0001', package: 'legacy-crate' }],
    };
    const report = {
      vulnerabilities: {
        list: [
          {
            advisory: { id: 'RUSTSEC-2025-0001', title: 'Tracked crate issue', cvss: null },
            package: { name: 'legacy-crate' },
          },
          {
            advisory: { id: 'RUSTSEC-2026-9999', title: 'New memory bug', cvss: 'CVSS:3.1/AV:N' },
            package: { name: 'fresh-crate' },
          },
        ],
      },
    };

    const result = evaluateCargoAuditReport(report, baseline);
    expect(result.baselined.map(item => item.id)).toEqual(['RUSTSEC-2025-0001']);
    expect(result.violations.map(item => item.id)).toEqual(['RUSTSEC-2026-9999']);
    expect(result.staleAllowances).toEqual([]);
  });

  it('maintains a valid security/audit-baseline.json manifest', async () => {
    const baseline = JSON.parse(
      await readFile(path.join(root, 'security/audit-baseline.json'), 'utf8'),
    );
    expect(baseline.version).toBe(1);
    expect(baseline.pnpm.minSeverity).toBe('high');
    expect(baseline.pnpm.prodOnly).toBe(true);
    expect(Array.isArray(baseline.pnpm.allowedAdvisories)).toBe(true);
    expect(Array.isArray(baseline.cargo.allowedAdvisories)).toBe(true);
    for (const entry of baseline.pnpm.allowedAdvisories) {
      expect(entry.id).toMatch(/^GHSA-/);
      expect(entry.reason).toBeTruthy();
    }
  });
});
