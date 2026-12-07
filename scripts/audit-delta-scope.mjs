#!/usr/bin/env node
/**
 * Delta-audit scope generator.
 *
 * Lists the trust-boundary files changed since the last audit integration
 * commit, groups them by the R3 team shape, flags new packages and shared audit
 * files, and prints (or writes) a `SCOPE.md` skeleton.
 *
 * This is a planning aid, not a gate and not a finding generator. It tells an
 * auditor where to look; it does not decide whether anything is wrong.
 *
 * Usage:
 *   node scripts/audit-delta-scope.mjs
 *   node scripts/audit-delta-scope.mjs --since <rev>
 *   node scripts/audit-delta-scope.mjs --since <rev> --out docs/audits/2027-01-omnia/SCOPE.md
 *   node scripts/audit-delta-scope.mjs --json
 *   node scripts/audit-delta-scope.mjs --all
 *   node scripts/audit-delta-scope.mjs --fail-on-delta
 *
 * Default baseline: the last commit that touched the newest audit's
 * `findings.json` (normally the ledger close-out / integration commit). Pass
 * `--since` explicitly when preparing a release train from another baseline.
 *
 * Exit codes: 0 no error (or no trust-boundary delta), 1 with
 * `--fail-on-delta` when a trust-boundary file changed, 2 usage/git error.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AUDITS_DIR = join(ROOT, 'docs', 'audits');

const GROUPS = [
  { id: 'T1', name: 'Anchoring', packages: ['proof-anchor', 'proofgraph'] },
  { id: 'T2', name: 'Authorization', packages: ['omnia-splice', 'omnia-relay'] },
  { id: 'T3', name: 'Host trust', packages: ['omnia-host'] },
  { id: 'T4', name: 'Dependency boundary', packages: ['core', 'minima-rpc', 'tx-builder', 'chain-provider'] },
  {
    id: 'T5',
    name: 'Omnia / VTXO core',
    packages: [
      'omnia', 'vtxo', 'omnia-factory', 'omnia-pool', 'omnia-router',
      'claim', 'agent-policy', 'wots-lease', 'identity', 'manifest',
      'storage', 'statechain',
    ],
  },
  {
    id: 'T6',
    name: 'Edge / transport',
    packages: [
      'edge', 'edge-adapters', 'edge-mesh', 'edge-mqtt', 'edge-lorawan',
      'edge-ble', 'lookup-protocol', 'stream-transport', 'p2p-hub', 'provider-bond',
    ],
  },
];

const SHARED_FILES = [
  'docs/audit/INVARIANTS.md',
  'scripts/invariants.mutations.json',
  'scripts/wiring-allowlist.json',
  'scripts/port-allocations.json',
  'SDK_MANIFEST.json',
  'pnpm-lock.yaml',
];

function usage(exitCode = 2) {
  process.stderr.write(
    'audit-delta-scope: usage: node scripts/audit-delta-scope.mjs '
    + '[--since <rev>] [--out <path>] [--json] [--all] [--fail-on-delta]\n',
  );
  process.exit(exitCode);
}

function parseArgs(argv) {
  const opts = {
    since: undefined,
    out: undefined,
    json: false,
    all: false,
    failOnDelta: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--since') {
      opts.since = argv[++i];
      if (!opts.since) usage();
    } else if (arg === '--out') {
      opts.out = argv[++i];
      if (!opts.out) usage();
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--all') {
      opts.all = true;
    } else if (arg === '--fail-on-delta') {
      opts.failOnDelta = true;
    } else if (arg === '--help' || arg === '-h') {
      usage(0);
    } else {
      process.stderr.write(`audit-delta-scope: unknown argument "${arg}"\n`);
      usage();
    }
  }
  return opts;
}

function git(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function gitOrNull(args) {
  try {
    return git(args);
  } catch {
    return null;
  }
}

function latestAudit() {
  if (!existsSync(AUDITS_DIR)) return null;
  const names = readdirSync(AUDITS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const name of names) {
    const file = join(AUDITS_DIR, name, 'findings.json');
    if (!existsSync(file)) continue;
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8'));
      return { audit: name, doc };
    } catch {
      // A malformed ledger is the audit-ledger gate's problem, not this one.
    }
  }
  return null;
}

function resolveBaseline(explicit) {
  if (explicit) {
    const full = gitOrNull(['rev-parse', '--verify', `${explicit}^{commit}`]);
    if (!full) {
      process.stderr.write(`audit-delta-scope: cannot resolve baseline "${explicit}"\n`);
      process.exit(2);
    }
    return { commit: full, source: `--since ${explicit}` };
  }
  const latest = latestAudit();
  if (!latest) {
    process.stderr.write('audit-delta-scope: no docs/audits/*/findings.json found; pass --since <rev>\n');
    process.exit(2);
  }
  const ledgerPath = `docs/audits/${latest.audit}/findings.json`;
  const lastTouch = gitOrNull(['log', '-1', '--format=%H', '--', ledgerPath]);
  const commit = lastTouch || latest.doc.commit;
  if (!commit) {
    process.stderr.write(`audit-delta-scope: ${ledgerPath} has no recorded commit; pass --since <rev>\n`);
    process.exit(2);
  }
  const full = gitOrNull(['rev-parse', '--verify', `${commit}^{commit}`]);
  if (!full) {
    process.stderr.write(`audit-delta-scope: baseline ${commit} is not in this checkout\n`);
    process.exit(2);
  }
  return {
    commit: full,
    source: `last audit ledger touch (${latest.audit})`,
  };
}

function packageOf(file) {
  const match = /^packages\/([^/]+)\//.exec(file);
  return match ? match[1] : null;
}

function groupOf(packageName) {
  return GROUPS.find((group) => group.packages.includes(packageName)) ?? null;
}

function statusLabel(status) {
  if (status === 'A') return 'added';
  if (status === 'D') return 'deleted';
  if (status.startsWith('R')) return 'renamed';
  if (status === 'M') return 'modified';
  return status;
}

function shortStat(since, head) {
  const raw = gitOrNull(['diff', '--shortstat', `${since}..${head}`]);
  if (!raw) return { files: 0, insertions: 0, deletions: 0, text: 'no changes' };
  const files = Number((/(\d+) files? changed/.exec(raw) ?? [])[1] ?? 0);
  const insertions = Number((/(\d+) insertions?\(\+\)/.exec(raw) ?? [])[1] ?? 0);
  const deletions = Number((/(\d+) deletions?\(-\)/.exec(raw) ?? [])[1] ?? 0);
  return { files, insertions, deletions, text: raw };
}

function renderMarkdown(data, opts) {
  const lines = [];
  lines.push(`# Delta audit scope — ${data.headDate}`);
  lines.push('');
  lines.push(`- **Baseline:** \`${data.baseline.slice(0, 12)}\` (${data.baselineSource})`);
  lines.push(`- **Head:** \`${data.head.slice(0, 12)}\`${data.dirty ? ' (working tree has uncommitted changes; this scope covers committed history only)' : ''}`);
  lines.push(`- **Delta:** ${data.commits} commit(s), ${data.stats.files} file(s) changed (+${data.stats.insertions}/−${data.stats.deletions})`);
  lines.push(`- **Trust-boundary files changed:** ${data.trustBoundaryCount}`);
  lines.push('');
  lines.push('## Trigger');
  lines.push('');
  lines.push(`- [${data.newPackages.length > 0 ? 'x' : ' '}] New package: ${data.newPackages.length > 0 ? data.newPackages.join(', ') : 'none'}`);
  lines.push(`- [${data.trustBoundaryCount > 0 ? 'x' : ' '}] Trust-boundary package change`);
  lines.push(`- [${data.stats.files >= 100 ? 'x' : ' '}] Large delta (${data.stats.files} files; R3 used 343)`);
  lines.push('- [ ] Protocol / wire / signing / settlement / custody / persistence format change');
  lines.push('- [ ] Fix-induced regression or incident');
  lines.push('- [ ] Release candidate or mainnet preparation');
  lines.push('');
  lines.push('## Suggested teams');
  lines.push('');
  let anyGroup = false;
  for (const group of data.groups) {
    if (group.files.length === 0) continue;
    anyGroup = true;
    lines.push(`### ${group.id} — ${group.name}`);
    lines.push('');
    const shown = opts.all ? group.files : group.files.slice(0, 25);
    for (const entry of shown) lines.push(`- \`${entry.file}\` (${statusLabel(entry.status)})`);
    if (!opts.all && group.files.length > shown.length) {
      lines.push(`- … and ${group.files.length - shown.length} more`);
    }
    lines.push('');
  }
  if (!anyGroup) {
    lines.push('_No files under the configured trust-boundary packages._');
    lines.push('');
  }
  if (data.newPackages.length > 0) {
    lines.push('## New packages');
    lines.push('');
    for (const pkg of data.newPackages) lines.push(`- \`packages/${pkg}\` — new package: add a threat model and scope row before Wave 1.`);
    lines.push('');
  }
  if (data.sharedFiles.length > 0) {
    lines.push('## Shared audit files');
    lines.push('');
    for (const entry of data.sharedFiles) lines.push(`- \`${entry.file}\` (${statusLabel(entry.status)})`);
    lines.push('');
  }
  if (data.otherPackages.length > 0) {
    lines.push('## Other changed packages (not in a configured trust-boundary group)');
    lines.push('');
    for (const entry of data.otherPackages) {
      lines.push(`- \`packages/${entry.package}\` — ${entry.files} file(s)`);
    }
    lines.push('');
  }
  if (opts.all && data.allFiles.length > 0) {
    lines.push('## All changed files');
    lines.push('');
    for (const entry of data.allFiles) lines.push(`- \`${entry.file}\` (${statusLabel(entry.status)})`);
    lines.push('');
  }
  lines.push('## Round checklist');
  lines.push('');
  lines.push(`- [ ] Freeze the tree at \`${data.head.slice(0, 12)}\` and record it in \`findings.json\`.`);
  lines.push('- [ ] Run Wave 0: mutation-verify every `proven` invariant row.');
  lines.push('- [ ] Triage this scope into teams; one owner per file.');
  lines.push('- [ ] One failing probe per finding; no high/critical without a probe.');
  lines.push('- [ ] Fix, then attack the fix with a second probe.');
  lines.push('- [ ] Red-before-green for every fix; add/refresh invariant + mutation rows.');
  lines.push('- [ ] Run the strict gates and the full suite on the integration commit.');
  lines.push('- [ ] Exit only with no open critical/high; mediums fixed or in `ACCEPTED-RISKS.md`.');
  lines.push('');
  lines.push('## Regenerate');
  lines.push('');
  lines.push('```sh');
  lines.push(`node scripts/audit-delta-scope.mjs --since ${data.baseline.slice(0, 12)}`);
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const baseline = resolveBaseline(opts.since);
  const head = git(['rev-parse', 'HEAD']);
  const headDate = git(['show', '-s', '--format=%cs', head]);
  const dirty = gitOrNull(['status', '--porcelain']) !== '';
  const commits = Number(gitOrNull(['rev-list', '--count', `${baseline.commit}..${head}`]) ?? 0);
  const stats = shortStat(baseline.commit, head);

  const raw = gitOrNull(['diff', '--name-status', '--find-renames', `${baseline.commit}..${head}`]) ?? '';
  const allFiles = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const parts = line.split('\t');
      return { status: parts[0] ?? '?', file: parts[parts.length - 1] ?? '' };
    })
    .filter((entry) => entry.file.length > 0);

  const groups = GROUPS.map((group) => ({ ...group, files: [] }));
  const sharedFiles = [];
  const otherByPackage = new Map();
  const trustBoundary = [];

  for (const entry of allFiles) {
    if (SHARED_FILES.includes(entry.file) || entry.file.startsWith('.github/workflows/')) {
      sharedFiles.push(entry);
      trustBoundary.push(entry);
      continue;
    }
    const pkg = packageOf(entry.file);
    if (!pkg) continue;
    const group = groupOf(pkg);
    if (group) {
      groups.find((candidate) => candidate.id === group.id).files.push(entry);
      trustBoundary.push(entry);
    } else {
      const current = otherByPackage.get(pkg) ?? { package: pkg, files: 0 };
      current.files += 1;
      otherByPackage.set(pkg, current);
    }
  }

  const newPackages = (gitOrNull([
    'diff', '--diff-filter=A', '--name-only', `${baseline.commit}..${head}`,
    '--', 'packages/*/package.json',
  ]) ?? '')
    .split('\n')
    .filter(Boolean)
    .map((file) => file.split('/')[1])
    .filter(Boolean);

  const data = {
    baseline: baseline.commit,
    baselineSource: baseline.source,
    head,
    headDate,
    dirty,
    commits,
    stats,
    groups,
    sharedFiles,
    otherPackages: [...otherByPackage.values()].sort((a, b) => b.files - a.files || a.package.localeCompare(b.package)),
    newPackages,
    trustBoundaryCount: trustBoundary.length,
    allFiles,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    const markdown = renderMarkdown(data, opts);
    if (opts.out) {
      const target = resolve(ROOT, opts.out);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, markdown);
      process.stderr.write(`audit-delta-scope: wrote ${opts.out}\n`);
    } else {
      process.stdout.write(markdown);
    }
  }

  if (opts.failOnDelta && data.trustBoundaryCount > 0) process.exit(1);
}

main();
