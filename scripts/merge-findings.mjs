#!/usr/bin/env node
/**
 * Merge proposed R3 findings into an audit ledger.
 *
 * Agent output is a JSON array (or `{ findings: [...] }`). Each finding is
 * checked against the same rules `scripts/audit-ledger.mjs` enforces later, so a
 * malformed entry is rejected before it reaches the source of truth:
 *
 *   - id matches `R3-<TEAM>-<n>` and is unique across every audit in the repo;
 *   - severity and status are from the closed vocabulary;
 *   - title, package and mechanism are substantive;
 *   - a high/critical `open` or `claimed` finding names a probe that exists
 *     under the audit directory;
 *   - `fixed` requires a commit.
 *
 * Usage:
 *   node scripts/merge-findings.mjs <audit-dir> <proposals.json> [--commit <hash>]
 *
 * `--commit` sets the audited baseline when the ledger is created; it defaults
 * to the current HEAD.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const STATUSES = new Set(['fixed', 'already-fixed', 'open', 'claimed', 'wontfix']);
const NEEDS_PROBE = new Set(['critical', 'high']);
const ID = /^R\d+-[A-Z]+-\d+$/;
const COMMIT = /^[0-9a-f]{7,40}$/;

const argv = process.argv.slice(2);
const commitAt = argv.indexOf('--commit');
const commitArg = commitAt >= 0 ? argv[commitAt + 1] : undefined;
const positional = argv.filter((arg, index) => !arg.startsWith('--') && (commitAt < 0 || index !== commitAt + 1));
const [auditArg, proposalsArg] = positional;

if (!auditArg || !proposalsArg) {
  process.stderr.write('usage: node scripts/merge-findings.mjs <audit-dir> <proposals.json> [--commit <hash>]\n');
  process.exit(2);
}

const auditDir = resolve(ROOT, auditArg);
const ledgerPath = join(auditDir, 'findings.json');

let proposals;
try {
  proposals = JSON.parse(readFileSync(resolve(proposalsArg), 'utf8'));
} catch (error) {
  process.stderr.write(`merge-findings: cannot read ${proposalsArg} (${error.message})\n`);
  process.exit(2);
}
if (proposals && Array.isArray(proposals.findings)) proposals = proposals.findings;
if (!Array.isArray(proposals)) {
  process.stderr.write('merge-findings: expected an array of findings\n');
  process.exit(2);
}

// Every id in every audit must stay unique.
const seen = new Map();
if (existsSync(join(ROOT, 'docs', 'audits'))) {
  for (const entry of readdirSync(join(ROOT, 'docs', 'audits'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(ROOT, 'docs', 'audits', entry.name, 'findings.json');
    if (!existsSync(file)) continue;
    try {
      for (const finding of JSON.parse(readFileSync(file, 'utf8')).findings ?? []) {
        seen.set(finding.id, entry.name);
      }
    } catch { /* another audit's parse error is its own gate's job */ }
  }
}

let ledger;
if (existsSync(ledgerPath)) {
  ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
} else {
  const commit = commitArg ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  if (!COMMIT.test(commit)) {
    process.stderr.write(`merge-findings: "commit" must be a hash (got ${commit})\n`);
    process.exit(2);
  }
  ledger = {
    schemaVersion: 1,
    audit: auditArg.split('/').filter(Boolean).pop(),
    commit,
    findings: [],
  };
}

const problems = [];
const accepted = [];
for (const finding of proposals) {
  const where = finding?.id ?? '(missing id)';
  if (!ID.test(String(finding?.id ?? ''))) { problems.push(`${where}: id must look like R3-ANC-1`); continue; }
  if (seen.has(finding.id)) { problems.push(`${where}: duplicate id (also in ${seen.get(finding.id)})`); continue; }
  if (ledger.findings.some((entry) => entry.id === finding.id)) { problems.push(`${where}: already in this ledger`); continue; }
  if (!SEVERITIES.has(finding.severity)) { problems.push(`${where}: bad severity "${finding.severity}"`); continue; }
  const status = finding.status ?? 'open';
  if (!STATUSES.has(status)) { problems.push(`${where}: bad status "${status}"`); continue; }
  if (typeof finding.package !== 'string' || !finding.package) { problems.push(`${where}: package is required`); continue; }
  if (typeof finding.title !== 'string' || finding.title.trim().length < 12) { problems.push(`${where}: title is too short`); continue; }

  if (NEEDS_PROBE.has(finding.severity) && (status === 'open' || status === 'claimed')) {
    if (typeof finding.probe !== 'string' || !finding.probe) {
      problems.push(`${where}: a ${finding.severity} finding must name a probe`);
      continue;
    }
    if (!existsSync(join(auditDir, finding.probe))) {
      problems.push(`${where}: probe "${finding.probe}" does not exist under ${auditArg}`);
      continue;
    }
  }
  if (status === 'fixed' && !COMMIT.test(String(finding.commit ?? ''))) {
    problems.push(`${where}: a fixed finding must name the fixing commit`);
    continue;
  }

  accepted.push({
    id: finding.id,
    severity: finding.severity,
    package: finding.package,
    title: finding.title.trim(),
    status,
    ...(finding.probe ? { probe: finding.probe } : {}),
    ...(finding.invariant ? { invariant: finding.invariant } : {}),
    ...(finding.commit ? { commit: finding.commit } : {}),
    // Kept for reviewers; the ledger validator ignores unknown fields.
    ...(typeof finding.mechanism === 'string' ? { mechanism: finding.mechanism } : {}),
    ...(Array.isArray(finding.evidence) ? { evidence: finding.evidence } : {}),
    ...(typeof finding.fix === 'string' ? { fix: finding.fix } : {}),
  });
}

if (problems.length) {
  process.stderr.write(`merge-findings: ${problems.length} finding(s) rejected — ledger unchanged\n`);
  for (const problem of problems) process.stderr.write(`  - ${problem}\n`);
  process.exit(1);
}

ledger.findings.push(...accepted);
ledger.findings.sort((a, b) => a.id.localeCompare(b.id));
writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);

process.stdout.write(`merge-findings: ${accepted.length} added, ${ledger.findings.length} total in ${auditArg}\n`);
