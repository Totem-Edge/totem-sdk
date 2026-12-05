#!/usr/bin/env node
/**
 * Mutation gate for the invariant catalog.
 *
 * `docs/audit/INVARIANTS.md` claims that a `proven` row is one whose cited test
 * *fails when the invariant is broken*. For rows inherited from earlier rounds
 * that claim was inferred from a finding-to-test mapping, never observed. This
 * gate observes it: apply one reviewed source edit, run the cited test, require
 * it to go red, then restore the file byte-for-byte.
 *
 * Usage:
 *   node scripts/mutate-invariants.mjs              # run every registered mutation
 *   node scripts/mutate-invariants.mjs --report     # coverage only, no source edits
 *   node scripts/mutate-invariants.mjs --strict     # fail on any unregistered or paper row
 *   node scripts/mutate-invariants.mjs --only AUTH-9,CONC-9
 *   node scripts/mutate-invariants.mjs --thorough   # also require green before the edit
 *
 * Registry: `scripts/invariants.mutations.json`. Each entry is a uniquely
 * matching `find`/`replace` pair plus the test that must fail under it. An entry
 * that does not match exactly once is a registry error, never a silent pass.
 *
 * Crash safety: the original is copied to `<file>.mutation.bak` before the edit.
 * A leftover backup on startup is restored and the run aborts, so a killed run
 * cannot leave a mutated tree behind.
 */
import { existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync, statSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = join(ROOT, 'docs', 'audit', 'INVARIANTS.md');
const REGISTRY = join(ROOT, 'scripts', 'invariants.mutations.json');
const BACKUP_SUFFIX = '.mutation.bak';
const PER_TEST_TIMEOUT_MS = 240_000;

const args = process.argv.slice(2);
const REPORT = args.includes('--report');
const STRICT = args.includes('--strict');
const THOROUGH = args.includes('--thorough');
const onlyAt = args.indexOf('--only');
const ONLY = onlyAt >= 0 ? new Set(String(args[onlyAt + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean)) : null;
const knownFlags = new Set(['--report', '--strict', '--thorough', '--only']);
const unknown = args.filter((a, i) => !knownFlags.has(a) && args[i - 1] !== '--only');
if (unknown.length) {
  process.stderr.write(`mutate-invariants: unknown argument(s): ${unknown.join(' ')}\n`);
  process.exit(2);
}

// ── catalog ──────────────────────────────────────────────────────────────────
function parseCatalog() {
  const rows = [];
  for (const line of readFileSync(CATALOG, 'utf8').split('\n')) {
    const match = /^\|\s*([A-Z]+-\d+)\s*\|/.exec(line);
    if (!match) continue;
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    const [id, , , testFile, testName, status] = cells;
    rows.push({
      id,
      file: testFile.replace(/`/g, ''),
      name: testName.replace(/`/g, ''),
      status,
    });
  }
  return rows;
}

// ── crash recovery ──────────────────────────────────────────────────────────
function findBackups(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) findBackups(full, found);
    else if (entry.name.endsWith(BACKUP_SUFFIX)) found.push(full);
  }
  return found;
}

const leftovers = findBackups(ROOT);
if (leftovers.length) {
  for (const backup of leftovers) {
    const target = backup.slice(0, -BACKUP_SUFFIX.length);
    copyFileSync(backup, target);
    unlinkSync(backup);
    process.stderr.write(`mutate-invariants: restored ${relative(ROOT, target)} from an interrupted run\n`);
  }
  process.stderr.write('mutate-invariants: aborting — re-run once the tree is clean\n');
  process.exit(2);
}

// ── registry ─────────────────────────────────────────────────────────────────
const rows = parseCatalog();
const byId = new Map(rows.map((row) => [row.id, row]));
let registry = { schemaVersion: 1, mutations: {} };
const registryErrors = [];
if (existsSync(REGISTRY)) {
  try {
    registry = JSON.parse(readFileSync(REGISTRY, 'utf8'));
  } catch (error) {
    process.stderr.write(`mutate-invariants: cannot parse ${relative(ROOT, REGISTRY)} (${error.message})\n`);
    process.exit(2);
  }
}
if (registry.schemaVersion !== 1) registryErrors.push('schemaVersion must be 1');
if (!registry.mutations || typeof registry.mutations !== 'object') registryErrors.push('"mutations" must be an object');

for (const [id, entry] of Object.entries(registry.mutations ?? {})) {
  if (!byId.has(id)) { registryErrors.push(`${id}: not a row in the catalog`); continue; }
  if (typeof entry.test !== 'string' || !existsSync(join(ROOT, entry.test))) {
    registryErrors.push(`${id}: "test" does not exist (${String(entry.test)})`);
  }
  if (typeof entry.config !== 'string' || !existsSync(join(ROOT, entry.config))) {
    registryErrors.push(`${id}: "config" does not exist (${String(entry.config)})`);
  }
  const edits = Array.isArray(entry.edits)
    ? entry.edits
    : [{ file: entry.file, find: entry.find, replace: entry.replace }];
  for (const [index, edit] of edits.entries()) {
    const where = edits.length > 1 ? `${id} edit ${index}` : id;
    if (typeof edit.file !== 'string' || !existsSync(join(ROOT, edit.file))) {
      registryErrors.push(`${where}: "file" does not exist (${String(edit.file)})`);
    }
    if (typeof edit.find !== 'string' || edit.find.length < 8) {
      registryErrors.push(`${where}: "find" must be a concrete string (at least 8 characters)`);
    }
    if (typeof edit.replace !== 'string' || edit.find === edit.replace) {
      registryErrors.push(`${where}: "replace" must differ from "find"`);
    }
  }
}
if (registryErrors.length) {
  process.stderr.write(`mutate-invariants: registry problems in ${relative(ROOT, REGISTRY)}\n`);
  for (const message of registryErrors) process.stderr.write(`  - ${message}\n`);
  process.exit(2);
}

const proven = rows.filter((row) => row.status === 'proven');
const selected = ONLY ? proven.filter((row) => ONLY.has(row.id)) : proven;
const registered = proven.filter((row) => registry.mutations?.[row.id]);
const unregistered = proven.filter((row) => !registry.mutations?.[row.id]);

// ── report mode ─────────────────────────────────────────────────────────────
if (REPORT) {
  const width = Math.max(...proven.map((row) => row.id.length));
  for (const row of proven) {
    const mark = registry.mutations?.[row.id] ? 'mutation' : 'UNREGISTERED';
    process.stdout.write(`  ${row.id.padEnd(width)}  ${mark}\n`);
  }
  process.stdout.write(
    `\nmutate-invariants: ${proven.length} proven row(s), ${registered.length} registered, ${unregistered.length} without a mutation\n`,
  );
  process.exit(STRICT && unregistered.length > 0 ? 1 : 0);
}

// ── one mutation ─────────────────────────────────────────────────────────────
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Last `describe > it` segment: matches jest's test name without the separator. */
function patternFor(row, entry) {
  if (typeof entry.pattern === 'string' && entry.pattern) return entry.pattern;
  const segments = row.name.split(' > ');
  return segments[segments.length - 1] ?? row.name;
}

function runTest(entry, pattern) {
  const result = spawnSync(
    process.execPath,
    [
      join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js'),
      '--config', entry.config,
      entry.test,
      '--testNamePattern', pattern,
      '--runInBand',
      '--silent',
    ],
    { cwd: ROOT, encoding: 'utf8', timeout: PER_TEST_TIMEOUT_MS, env: { ...process.env, CI: '1' } },
  );
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const totalMatch = /Tests:\s+[^\n]*?,\s*(\d+) total/.exec(output);
  const total = totalMatch ? Number(totalMatch[1]) : 0;
  // A pattern that matches nothing exits 0 with "Tests: 0 total". That is a
  // broken registry entry, not a test that survived the mutation.
  const ranSuite = total > 0 && !/Test suite failed to run/.test(output);
  const failed = /Tests:.*\bfailed\b/.test(output);
  return { status: result.status, output, ranSuite, failed, total };
}

const results = [];

/** A row may need more than one edit when the property is enforced twice. */
function editsOf(entry) {
  return Array.isArray(entry.edits)
    ? entry.edits
    : [{ file: entry.file, find: entry.find, replace: entry.replace }];
}

for (const row of selected) {
  const entry = registry.mutations?.[row.id];
  if (!entry) {
    results.push({ id: row.id, outcome: 'unregistered' });
    continue;
  }

  const pattern = escapeRegExp(patternFor(row, entry));
  const applied = [];
  let editError = null;

  try {
    if (THOROUGH) {
      const green = runTest(entry, pattern);
      if (!green.ranSuite || green.failed || green.status !== 0) {
        results.push({ id: row.id, outcome: 'not-green', detail: tail(green.output) });
        continue;
      }
    }

    // Group by file: several edits may target one file, and each file gets
    // exactly one backup so the restore cannot race itself.
    const byFile = new Map();
    for (const edit of editsOf(entry)) {
      const absolute = join(ROOT, edit.file);
      const text = readFileSync(absolute, 'utf8');
      const first = text.indexOf(edit.find);
      const second = first < 0 ? -1 : text.indexOf(edit.find, first + edit.find.length);
      if (first < 0 || second >= 0) {
        editError = {
          outcome: first < 0 ? 'no-match' : 'ambiguous-match',
          detail: `${edit.file}${first < 0 ? '' : ' (find is not unique)'}`,
        };
        break;
      }
      if (!byFile.has(absolute)) {
        const original = readFileSync(absolute);
        const backup = `${absolute}${BACKUP_SUFFIX}`;
        copyFileSync(absolute, backup);
        byFile.set(absolute, { absolute, backup, hash: sha256(original) });
        applied.push(byFile.get(absolute));
      }
      writeFileSync(
        absolute,
        text.slice(0, first) + edit.replace + text.slice(first + edit.find.length),
      );
    }

    if (editError) {
      results.push({ id: row.id, ...editError });
      continue;
    }

    const red = runTest(entry, pattern);
    if (!red.ranSuite) {
      results.push({
        id: row.id,
        outcome: red.total === 0 ? 'no-tests' : 'suite-error',
        detail: red.total === 0 ? `pattern matched nothing: ${pattern}` : tail(red.output),
      });
    } else if (red.failed || red.status !== 0) {
      results.push({ id: row.id, outcome: 'red', detail: firstFailure(red.output) });
    } else {
      results.push({ id: row.id, outcome: 'paper', detail: 'test still passed under the mutation' });
    }
  } finally {
    let mismatch = null;
    for (const item of applied.reverse()) {
      copyFileSync(item.backup, item.absolute);
      unlinkSync(item.backup);
      if (sha256(readFileSync(item.absolute)) !== item.hash) {
        mismatch = `${item.absolute} did not restore byte-identically`;
      }
    }
    if (mismatch) results.push({ id: row.id, outcome: 'restore-mismatch', detail: mismatch });
  }
}

function tail(output) {
  return output.trim().split('\n').slice(-4).join('\n    ');
}

function firstFailure(output) {
  const line = output.split('\n').find((l) => /●|✕|Expected|Received|error TS/.test(l));
  return (line ?? '').trim();
}

// ── output ───────────────────────────────────────────────────────────────────
const width = Math.max(4, ...results.map((r) => r.id.length));
for (const result of results) {
  const mark = result.outcome === 'red' ? '✓' : result.outcome === 'unregistered' ? '·' : '✗';
  const label = result.outcome === 'red' ? 'red' : result.outcome;
  process.stdout.write(`${mark} ${result.id.padEnd(width)}  ${label}${result.detail ? ` — ${result.detail}` : ''}\n`);
}

const counts = results.reduce((acc, r) => {
  acc[r.outcome] = (acc[r.outcome] ?? 0) + 1;
  return acc;
}, {});
const bad = results.filter((r) => !['red', 'unregistered'].includes(r.outcome));
const summary = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ');

process.stdout.write(`\nmutate-invariants: ${results.length} run — ${summary}\n`);
if (bad.length) {
  process.stderr.write(`\n${bad.length} row(s) did not go red. A \`proven\` row that stays green under its mutation is not proven.\n`);
  process.exit(1);
}
if (STRICT && unregistered.length) {
  process.stderr.write(`\n${unregistered.length} proven row(s) have no mutation: ${unregistered.map((r) => r.id).join(', ')}\n`);
  process.exit(1);
}
process.exit(0);
