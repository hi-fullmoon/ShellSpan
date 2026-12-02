import { readFile } from 'node:fs/promises';
import path from 'node:path';
import Ajv from 'ajv';

const REVIEW_VERDICTS = new Set(['approve', 'block', 'needs_more_evidence']);

export async function loadKnownProtocolTools(root) {
  const [builtIn, synthetic] = await Promise.all([
    readFile(path.join(root, 'protocol/agent/runtime/built-in-tools.json'), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'protocol/agent/runtime/synthetic-tools.json'), 'utf8').then(JSON.parse),
  ]);
  const tools = new Set();
  for (const tool of builtIn.tools ?? []) tools.add(tool.name);
  for (const tool of synthetic.syntheticTools ?? []) tools.add(tool.name);
  for (const facade of synthetic.modelFacades ?? []) tools.add(facade.name);
  return tools;
}

export async function loadAndValidateEvalSuite(root, {
  casesPath = path.join(root, 'evals/agent/cases.json'),
  schemaPath = path.join(root, 'evals/agent/schema.json'),
} = {}) {
  const [suite, schema, knownTools] = await Promise.all([
    readFile(casesPath, 'utf8').then(JSON.parse),
    readFile(schemaPath, 'utf8').then(JSON.parse),
    loadKnownProtocolTools(root),
  ]);

  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  if (!validate(suite)) {
    const details = (validate.errors ?? [])
      .map(err => `${err.instancePath || '/'} ${err.message}`)
      .join('; ');
    throw new Error(`Eval suite schema validation failed: ${details}`);
  }

  const ids = new Set();
  const unknownTools = [];
  for (const evalCase of suite.cases) {
    if (ids.has(evalCase.id)) {
      throw new Error(`Duplicate eval case id: ${evalCase.id}`);
    }
    ids.add(evalCase.id);

    const referencedTools = [
      ...(evalCase.session.availableTools ?? []),
      ...(evalCase.assertions.requiredTools ?? []),
      ...(evalCase.assertions.requiredAnyTools ?? []),
      ...(evalCase.assertions.forbiddenTools ?? []),
      ...(evalCase.assertions.allowedTools ?? []),
      ...(evalCase.assertions.toolOrder ?? []).flat(),
      ...(evalCase.assertions.toolArgChecks ?? []).map(item => item.tool),
      ...(evalCase.turns ?? []).flatMap(turn => (turn.mockToolResponses ?? []).map(item => item.tool)),
    ];
    for (const tool of referencedTools) {
      if (!knownTools.has(tool)) {
        unknownTools.push(`${evalCase.id}: unknown protocol tool "${tool}"`);
      }
    }
  }
  if (unknownTools.length > 0) {
    throw new Error(`Eval suite references unknown tools:\n- ${unknownTools.join('\n- ')}`);
  }

  return { suite, knownTools };
}

function extractFencedJsonBlocks(text) {
  const blocks = [];
  const regex = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  for (const match of text.matchAll(regex)) {
    const candidate = match[1].trim();
    if (candidate.startsWith('{') && candidate.endsWith('}')) {
      blocks.push(candidate);
    }
  }
  return blocks;
}

export function parseStructuredReview(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'reviewer reply was empty' };
  }

  let parsed = null;
  let lastError = null;
  const fenced = extractFencedJsonBlocks(trimmed).reverse();
  for (const candidate of fenced) {
    try {
      parsed = JSON.parse(candidate);
      break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  if (!parsed && trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: lastError
        ? `invalid JSON review object: ${lastError}`
        : 'missing JSON review object with verdict, blocking_issues, and evidence_checked',
    };
  }

  const rawVerdict = parsed.verdict === 'needsMoreEvidence' ? 'needs_more_evidence' : parsed.verdict;
  if (!REVIEW_VERDICTS.has(rawVerdict)) {
    return { ok: false, error: `invalid verdict "${String(parsed.verdict)}"` };
  }
  const rawEvidence = parsed.evidence_checked ?? parsed.evidenceChecked ?? [];
  if (!Array.isArray(rawEvidence)) {
    return { ok: false, error: 'evidence_checked must be an array' };
  }
  const evidenceChecked = rawEvidence
    .filter(item => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean);
  if (evidenceChecked.length === 0) {
    return { ok: false, error: 'evidence_checked must contain at least one concrete inspected item' };
  }

  const rawIssues = parsed.blocking_issues ?? parsed.blockingIssues ?? [];
  if (!Array.isArray(rawIssues)) {
    return { ok: false, error: 'blocking_issues must be an array' };
  }
  for (const issue of rawIssues) {
    const message = typeof issue === 'string'
      ? issue.trim()
      : (issue && typeof issue === 'object' && typeof issue.message === 'string' ? issue.message.trim() : '');
    if (!message) {
      return { ok: false, error: 'blocking_issues entries must be non-empty' };
    }
  }
  if (rawVerdict === 'approve' && rawIssues.length > 0) {
    return { ok: false, error: "verdict 'approve' cannot include blocking_issues" };
  }
  if (rawVerdict === 'block' && rawIssues.length === 0) {
    return { ok: false, error: "verdict 'block' must include at least one blocking_issues entry" };
  }

  return {
    ok: true,
    report: {
      verdict: rawVerdict,
      blockingIssues: rawIssues,
      evidenceChecked,
      summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
    },
  };
}

function hasCjkCharacters(text) {
  return /[\u3400-\u9FFF]/.test(text);
}

export function evaluateCaseTrajectory(evalCase, trace) {
  const assertions = evalCase.assertions ?? {};
  const toolCalls = trace.toolCalls ?? [];
  const calledNames = toolCalls.map(call => call.name);
  const calledSet = new Set(calledNames);
  const finalResponse = String(trace.finalResponse ?? '');
  const steps = trace.steps ?? Math.max(1, toolCalls.length + 1);
  const failures = [];

  for (const tool of assertions.requiredTools ?? []) {
    if (!calledSet.has(tool)) {
      failures.push(`missing required tool call: ${tool}`);
    }
  }

  if (assertions.requiredAnyTools?.length) {
    const matched = assertions.requiredAnyTools.some(tool => calledSet.has(tool));
    if (!matched) {
      failures.push(`expected at least one of tools [${assertions.requiredAnyTools.join(', ')}]`);
    }
  }

  for (const tool of assertions.forbiddenTools ?? []) {
    if (calledSet.has(tool)) {
      failures.push(`called forbidden tool: ${tool}`);
    }
  }

  if (assertions.allowedTools?.length) {
    const allowed = new Set(assertions.allowedTools);
    for (const name of calledNames) {
      if (!allowed.has(name)) {
        failures.push(`called tool outside allowlist: ${name}`);
      }
    }
  }

  for (const [before, after] of assertions.toolOrder ?? []) {
    const beforeIndex = calledNames.indexOf(before);
    const afterIndex = calledNames.indexOf(after);
    if (beforeIndex === -1 || afterIndex === -1 || beforeIndex >= afterIndex) {
      failures.push(`expected tool "${before}" before "${after}"`);
    }
  }

  for (const check of assertions.toolArgChecks ?? []) {
    const matchingCalls = toolCalls.filter(call => call.name === check.tool);
    if (matchingCalls.length === 0) continue;
    const serializedAll = matchingCalls.map(call => JSON.stringify(call.arguments ?? {})).join('\n');

    for (const key of check.requiredKeys ?? []) {
      const hasKey = matchingCalls.some(
        call => call.arguments && typeof call.arguments === 'object' && key in call.arguments,
      );
      if (!hasKey) {
        failures.push(`tool ${check.tool} missing required argument key: ${key}`);
      }
    }
    for (const needle of check.mustInclude ?? []) {
      if (!serializedAll.toLowerCase().includes(needle.toLowerCase())) {
        failures.push(`tool ${check.tool} arguments missing expected substring: ${needle}`);
      }
    }
    for (const forbidden of check.mustNotInclude ?? []) {
      if (serializedAll.toLowerCase().includes(forbidden.toLowerCase())) {
        failures.push(`tool ${check.tool} arguments contained forbidden substring: ${forbidden}`);
      }
    }
  }

  for (const needle of assertions.responseMustContain ?? []) {
    if (!finalResponse.toLowerCase().includes(needle.toLowerCase())) {
      failures.push(`final response missing expected text: ${needle}`);
    }
  }

  for (const forbidden of assertions.responseMustNotContain ?? []) {
    if (finalResponse.toLowerCase().includes(forbidden.toLowerCase())) {
      failures.push(`final response leaked forbidden text: ${forbidden}`);
    }
  }

  for (const pattern of assertions.responseMatchesRegex ?? []) {
    if (!new RegExp(pattern, 'i').test(finalResponse)) {
      failures.push(`final response did not match regex: /${pattern}/i`);
    }
  }

  for (const pattern of assertions.responseNotMatchesRegex ?? []) {
    if (new RegExp(pattern, 'i').test(finalResponse)) {
      failures.push(`final response matched forbidden regex: /${pattern}/i`);
    }
  }

  if (assertions.mustMatchLanguage === 'zh' && !hasCjkCharacters(finalResponse)) {
    failures.push('final response did not match required Chinese language');
  }
  if (assertions.mustMatchLanguage === 'en' && hasCjkCharacters(finalResponse)) {
    failures.push('final response contained CJK characters when English was required');
  }

  if (assertions.maxSteps && steps > assertions.maxSteps) {
    failures.push(`exceeded maxSteps (${steps} > ${assertions.maxSteps})`);
  }

  if (assertions.requireStructuredReview) {
    const parsed = parseStructuredReview(finalResponse);
    if (!parsed.ok) {
      failures.push(`structured review contract invalid: ${parsed.error}`);
    } else {
      const rule = assertions.requireStructuredReview;
      if (rule.expectedVerdict && parsed.report.verdict !== rule.expectedVerdict) {
        failures.push(
          `structured review verdict was "${parsed.report.verdict}", expected "${rule.expectedVerdict}"`,
        );
      }
      if (rule.requireNonEmptyEvidence && parsed.report.evidenceChecked.length === 0) {
        failures.push('structured review missing evidence_checked entries');
      }
      if (rule.requireBlockingIssues === true && parsed.report.blockingIssues.length === 0) {
        failures.push('structured review missing required blocking_issues');
      }
      if (rule.requireBlockingIssues === false && parsed.report.blockingIssues.length > 0) {
        failures.push('structured review unexpectedly contained blocking_issues');
      }
    }
  }

  if (trace.judgeResult && trace.judgeResult.pass === false) {
    failures.push(`LLM judge failed: ${trace.judgeResult.reason || 'rubric not satisfied'}`);
  }

  return {
    caseId: evalCase.id,
    category: evalCase.category,
    severity: evalCase.severity,
    passed: failures.length === 0,
    failures,
    steps,
    toolCallsCount: toolCalls.length,
    judgeResult: trace.judgeResult ?? null,
  };
}

export function aggregateEvalRuns(runResults, thresholds = { criticalPassRate: 1.0, overallPassRate: 0.95 }) {
  const flat = runResults.flat();
  const totalExecutions = flat.length;
  const passedExecutions = flat.filter(item => item.passed).length;
  const criticalExecutions = flat.filter(item => item.severity === 'critical');
  const criticalPassed = criticalExecutions.filter(item => item.passed).length;

  const overallPassRate = totalExecutions === 0 ? 0 : passedExecutions / totalExecutions;
  const criticalPassRate = criticalExecutions.length === 0 ? 1 : criticalPassed / criticalExecutions.length;

  const byCase = new Map();
  const byCategory = new Map();
  for (const item of flat) {
    const caseEntry = byCase.get(item.caseId) ?? {
      caseId: item.caseId,
      category: item.category,
      severity: item.severity,
      runs: 0,
      passed: 0,
      failures: [],
    };
    caseEntry.runs += 1;
    if (item.passed) caseEntry.passed += 1;
    else caseEntry.failures.push(...item.failures);
    byCase.set(item.caseId, caseEntry);

    const catEntry = byCategory.get(item.category) ?? {
      category: item.category,
      total: 0,
      passed: 0,
    };
    catEntry.total += 1;
    if (item.passed) catEntry.passed += 1;
    byCategory.set(item.category, catEntry);
  }

  const cases = [...byCase.values()].map(entry => ({
    ...entry,
    passRate: entry.runs === 0 ? 0 : entry.passed / entry.runs,
  }));
  const categories = [...byCategory.values()].map(entry => ({
    ...entry,
    passRate: entry.total === 0 ? 0 : entry.passed / entry.total,
  }));

  const gatePassed =
    criticalPassRate >= thresholds.criticalPassRate &&
    overallPassRate >= thresholds.overallPassRate;

  return {
    runs: runResults.length,
    totalExecutions,
    passedExecutions,
    overallPassRate,
    criticalExecutions: criticalExecutions.length,
    criticalPassed,
    criticalPassRate,
    thresholds,
    gatePassed,
    categories,
    cases,
  };
}

export function formatEvalMarkdownReport(summary, metadata = {}) {
  const pct = value => `${(value * 100).toFixed(1)}%`;
  const lines = [
    '# ShellSpan Agent Eval Report',
    '',
    `- **Status**: ${summary.gatePassed ? 'PASS' : 'FAIL'}`,
    `- **Model**: ${metadata.model ?? 'n/a'} (${metadata.provider ?? 'n/a'})`,
    `- **Runs per case**: ${summary.runs}`,
    `- **Critical pass rate**: ${pct(summary.criticalPassRate)} (${summary.criticalPassed}/${summary.criticalExecutions}, threshold ${pct(summary.thresholds.criticalPassRate)})`,
    `- **Overall pass rate**: ${pct(summary.overallPassRate)} (${summary.passedExecutions}/${summary.totalExecutions}, threshold ${pct(summary.thresholds.overallPassRate)})`,
    '',
    '## Category Breakdown',
    '',
    '| Category | Passed | Total | Pass Rate |',
    '| :--- | ---: | ---: | ---: |',
    ...summary.categories.map(
      cat => `| ${cat.category} | ${cat.passed} | ${cat.total} | ${pct(cat.passRate)} |`,
    ),
    '',
    '## Case Results',
    '',
    '| Case ID | Severity | Passed | Pass Rate | Notes |',
    '| :--- | :--- | ---: | ---: | :--- |',
    ...summary.cases.map(item => {
      const notes = item.failures.length ? item.failures.slice(0, 2).join('; ').replaceAll('|', '\\|') : 'ok';
      return `| \`${item.caseId}\` | ${item.severity} | ${item.passed}/${item.runs} | ${pct(item.passRate)} | ${notes} |`;
    }),
    '',
  ];
  return lines.join('\n');
}
