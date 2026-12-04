#!/usr/bin/env node
/**
 * Merge proposed mutation entries into `scripts/invariants.mutations.json`.
 *
 * Proposals arrive from a read-only pass (agents, or a human) as
 *
 *   { "AUTH-2": { "file": "...", "find": "...", "replace": "...", "test": "...", "config": "..." }, ... }
 *
 * Every entry is checked before it is written: the id must be a catalog row,
 * the file/test/config must exist, `find` must occur exactly once in the file,
 * and `replace` must differ. A proposal that fails leaves the registry
 * untouched, so a bad find-string is a merge error rather than a 40-second
 * jest run that reports "no-match".
 *
 *   node scripts/merge-mutations.mjs proposals.json
 *   node scripts/merge-mutations.mjs proposals.json --replace   # overwrite existing ids
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = join(ROOT, 'scripts', 'invariants.mutations.json');
const CATALOG = join(ROOT, 'docs', 'audit', 'INVARIANTS.md');
const REPLACE = process.argv.includes('--replace');
const source = process.argv.slice(2).find((arg) => !arg.startsWith('--'));

if (!source) {
  process.stderr.write('usage: node scripts/merge-mutations.mjs <proposals.json> [--replace]\n');
  process.exit(2);
}

const catalog = new Set(
  readFileSync(CATALOG, 'utf8')
    .split('\n')
    .map((line) => /^\|\s*([A-Z]+-\d+)\s*\|/.exec(line)?.[1])
    .filter(Boolean),
);

let proposals;
try {
  proposals = JSON.parse(readFileSync(resolve(source), 'utf8'));
} catch (error) {
  process.stderr.write(`merge-mutations: cannot read ${source} (${error.message})\n`);
  process.exit(2);
}
if (proposals.mutations) proposals = proposals.mutations;
if (!proposals || typeof proposals !== 'object' || Array.isArray(proposals)) {
  process.stderr.write('merge-mutations: expected an object keyed by invariant id\n');
  process.exit(2);
}

const registry = JSON.parse(readFileSync(REGISTRY, 'utf8'));
const problems = [];
const accepted = [];

for (const [id, entry] of Object.entries(proposals)) {
  if (!catalog.has(id)) { problems.push(`${id}: not a catalog row`); continue; }
  if (entry === null || entry?.mutation === null) { accepted.push([id, null]); continue; }
  if (!entry || typeof entry !== 'object') { problems.push(`${id}: not an object`); continue; }
  if (Object.hasOwn(registry.mutations, id) && !REPLACE) {
    problems.push(`${id}: already registered (pass --replace to overwrite)`);
    continue;
  }
  const { test, config } = entry;
  if (typeof test !== 'string' || !existsSync(join(ROOT, test))) { problems.push(`${id}: test does not exist`); continue; }
  if (typeof config !== 'string' || !existsSync(join(ROOT, config))) { problems.push(`${id}: config does not exist`); continue; }

  const edits = Array.isArray(entry.edits)
    ? entry.edits
    : [{ file: entry.file, find: entry.find, replace: entry.replace }];
  if (!Array.isArray(edits) || edits.length === 0) { problems.push(`${id}: no edits`); continue; }

  const cleanedEdits = [];
  let editProblem = null;
  for (const [index, edit] of edits.entries()) {
    const where = edits.length > 1 ? `${id} edit ${index}` : id;
    if (!edit || typeof edit !== 'object') { editProblem = `${where}: not an object`; break; }
    if (typeof edit.file !== 'string' || !existsSync(join(ROOT, edit.file))) { editProblem = `${where}: file does not exist`; break; }
    if (typeof edit.find !== 'string' || edit.find.length < 8) { editProblem = `${where}: find is too short`; break; }
    if (typeof edit.replace !== 'string' || edit.replace === edit.find) { editProblem = `${where}: replace must differ from find`; break; }
    const text = readFileSync(join(ROOT, edit.file), 'utf8');
    const first = text.indexOf(edit.find);
    const second = first < 0 ? -1 : text.indexOf(edit.find, first + edit.find.length);
    if (first < 0) { editProblem = `${where}: find does not occur in ${edit.file}`; break; }
    if (second >= 0) { editProblem = `${where}: find occurs more than once in ${edit.file}`; break; }
    cleanedEdits.push({ file: edit.file, find: edit.find, replace: edit.replace });
  }
  if (editProblem) { problems.push(editProblem); continue; }

  const cleaned = edits.length > 1
    ? { edits: cleanedEdits, test, config }
    : { ...cleanedEdits[0], test, config };
  if (typeof entry.pattern === 'string' && entry.pattern) cleaned.pattern = entry.pattern;
  accepted.push([id, cleaned]);
}

if (problems.length) {
  process.stderr.write(`merge-mutations: ${problems.length} proposal(s) rejected — registry unchanged\n`);
  for (const problem of problems) process.stderr.write(`  - ${problem}\n`);
  process.exit(1);
}

const nulls = accepted.filter(([, entry]) => entry === null).map(([id]) => id);
for (const [id, entry] of accepted) {
  if (entry !== null) registry.mutations[id] = entry;
}
registry.mutations = Object.fromEntries(
  Object.entries(registry.mutations).sort(([a], [b]) => a.localeCompare(b)),
);
writeFileSync(REGISTRY, `${JSON.stringify(registry, null, 2)}\n`);

process.stdout.write(`merge-mutations: ${accepted.length - nulls.length} registered, ${Object.keys(registry.mutations).length} total\n`);
if (nulls.length) {
  process.stdout.write(`  proposed as paper (no mutation): ${nulls.join(', ')}\n`);
}
