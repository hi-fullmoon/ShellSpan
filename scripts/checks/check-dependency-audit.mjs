import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SEVERITY_RANK = {
  info: 0,
  low: 1,
  moderate: 2,
  medium: 2,
  high: 3,
  critical: 4,
};

export function meetsMinSeverity(severity, minSeverity = 'high') {
  const rank = SEVERITY_RANK[String(severity ?? '').toLowerCase()] ?? 0;
  const threshold = SEVERITY_RANK[String(minSeverity ?? 'high').toLowerCase()] ?? SEVERITY_RANK.high;
  return rank >= threshold;
}

export function evaluatePnpmAuditReport(report, baseline) {
  const minSeverity = baseline?.minSeverity ?? 'high';
  const allowedById = new Map(
    (baseline?.allowedAdvisories ?? []).map(entry => [entry.id, entry]),
  );
  const advisories = Object.values(report?.advisories ?? {});
  const violations = [];
  const baselined = [];
  const seenIds = new Set();

  for (const advisory of advisories) {
    const id = advisory.github_advisory_id || String(advisory.id ?? 'unknown');
    const severity = String(advisory.severity ?? 'info').toLowerCase();
    if (!meetsMinSeverity(severity, minSeverity)) continue;
    const paths = (advisory.findings ?? []).flatMap(finding => finding.paths ?? []);
    const allowed = allowedById.get(id);
    if (allowed && (!allowed.package || allowed.package === advisory.module_name)) {
      seenIds.add(id);
      baselined.push({
        id,
        severity,
        module: advisory.module_name,
        title: advisory.title,
        paths,
      });
    } else {
      violations.push({
        id,
        severity,
        module: advisory.module_name,
        title: advisory.title,
        paths,
      });
    }
  }

  const staleAllowances = [...allowedById.keys()].filter(id => !seenIds.has(id));
  return { violations, baselined, staleAllowances };
}

export function evaluateCargoAuditReport(report, baseline) {
  const allowedById = new Map(
    (baseline?.allowedAdvisories ?? []).map(entry => [entry.id, entry]),
  );
  const entries = report?.vulnerabilities?.list ?? [];
  const violations = [];
  const baselined = [];
  const seenIds = new Set();

  for (const entry of entries) {
    const id = entry?.advisory?.id ?? 'unknown';
    const pkg = entry?.package?.name ?? 'unknown';
    const title = entry?.advisory?.title ?? 'RustSec advisory';
    const cvss = entry?.advisory?.cvss ?? null;
    const allowed = allowedById.get(id);
    if (allowed && (!allowed.package || allowed.package === pkg)) {
      seenIds.add(id);
      baselined.push({ id, package: pkg, title, cvss });
    } else {
      violations.push({ id, package: pkg, title, cvss });
    }
  }

  const staleAllowances = [...allowedById.keys()].filter(id => !seenIds.has(id));
  return { violations, baselined, staleAllowances };
}

async function runJsonCommand(command, args, cwd) {
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (error?.stdout && String(error.stdout).trim().startsWith('{')) {
      return JSON.parse(String(error.stdout));
    }
    throw new Error(
      `${command} ${args.join(' ')} failed: ${error?.stderr || error?.message || String(error)}`,
      { cause: error },
    );
  }
}

export async function runDependencyAudit({ root, target = 'all', baselinePath } = {}) {
  const resolvedRoot = root ?? path.resolve(import.meta.dirname, '../..');
  const resolvedBaselinePath = baselinePath ?? path.join(resolvedRoot, 'security/audit-baseline.json');
  const baseline = JSON.parse(await readFile(resolvedBaselinePath, 'utf8'));
  const results = {};

  if (target === 'all' || target === 'pnpm') {
    const args = ['audit', '--json'];
    if (baseline.pnpm?.prodOnly !== false) args.push('--prod');
    if (baseline.pnpm?.registry) args.push(`--registry=${baseline.pnpm.registry}`);
    const report = await runJsonCommand('pnpm', args, resolvedRoot);
    results.pnpm = evaluatePnpmAuditReport(report, baseline.pnpm);
  }

  if (target === 'all' || target === 'cargo') {
    const report = await runJsonCommand(
      'cargo',
      ['audit', '--file', 'src-tauri/Cargo.lock', '--json'],
      resolvedRoot,
    );
    results.cargo = evaluateCargoAuditReport(report, baseline.cargo);
  }

  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] ?? 'all';
  if (!['all', 'pnpm', 'cargo'].includes(target)) {
    console.error(`Usage: node scripts/checks/check-dependency-audit.mjs [all|pnpm|cargo]`);
    process.exitCode = 1;
  } else {
    try {
      const results = await runDependencyAudit({ target });
      let failed = false;
      for (const [ecosystem, outcome] of Object.entries(results)) {
        if (outcome.violations.length > 0) {
          failed = true;
          console.error(`FAIL ${ecosystem} audit: ${outcome.violations.length} unbaselined advisory(ies):`);
          for (const item of outcome.violations) {
            console.error(`- ${item.id} (${item.severity ?? 'vuln'}) ${item.module ?? item.package}: ${item.title}`);
          }
        } else {
          console.log(
            `PASS ${ecosystem} audit: 0 new advisories (${outcome.baselined.length} tracked in baseline)`,
          );
        }
      }
      if (failed) process.exitCode = 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
