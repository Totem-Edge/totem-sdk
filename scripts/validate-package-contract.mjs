#!/usr/bin/env node
/**
 * RFC-063 E4 — package consistency contract.
 *
 * "Package consistency audit: exports, types, source maps, metadata, `files`,
 * provenance — all public packages pass one contract."
 *
 * This complements (does not replace) `validate-pkg-meta.mjs`, which checks
 * author/license/repository/homepage/bugs/keywords and LICENSE/NOTICE presence.
 * This script checks the *published entry contract* and the E3 maturity→dist-tag
 * mapping.
 *
 * Usage:
 *   node scripts/validate-package-contract.mjs            # report + warnings
 *   node scripts/validate-package-contract.mjs --strict   # warnings become errors
 *   node scripts/validate-package-contract.mjs --built    # also require built files to exist
 *   node scripts/validate-package-contract.mjs --json     # machine-readable
 *
 * Exit codes: 0 = no errors, 1 = contract errors (or warnings under --strict).
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = join(ROOT, 'packages');
const config = JSON.parse(readFileSync(join(ROOT, 'scripts', 'workspace-gates.config.json'), 'utf8'));

const argv = new Set(process.argv.slice(2));
const STRICT = argv.has('--strict');
const BUILT = argv.has('--built');
const JSON_OUT = argv.has('--json');

/** RFC-063 §3.1 — maturity level to npm dist-tag. */
const EXPECTED_TAG = { v1: 'latest', rc: 'next', beta: 'beta', alpha: 'alpha', preview: 'preview' };
const PUBLISHABLE_STATUS = 'publishable';

const results = [];
const errors = [];
const warnings = [];

function issue(level, pkg, check, message) {
  (level === 'error' ? errors : warnings).push({ pkg, check, message });
  results.push({ pkg, check, level, message });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Resolve a tsconfig's effective compilerOptions, following relative `extends`
 * so an inherited `sourceMap` counts. Non-relative extends (node_modules) are
 * not resolved and simply contribute nothing — the check then fails closed.
 */
function resolveCompilerOptions(path, seen = new Set()) {
  if (seen.has(path) || !existsSync(path)) return {};
  seen.add(path);
  const cfg = readJson(path);
  let base = {};
  if (typeof cfg.extends === 'string' && cfg.extends.startsWith('.')) {
    base = resolveCompilerOptions(join(dirname(path), cfg.extends), seen);
  }
  return { ...base, ...(cfg.compilerOptions ?? {}) };
}

/** Collect every path declared by exports/main/types/bin, tagged by origin. */
function declaredPaths(pkg) {
  const out = [];
  const walk = (node) => {
    if (typeof node === 'string') out.push({ path: node, fromExports: true });
    else if (node && typeof node === 'object') Object.values(node).forEach(walk);
  };
  walk(pkg.exports);
  for (const key of ['main', 'module', 'types', 'typings']) {
    if (typeof pkg[key] === 'string') out.push({ path: pkg[key], fromExports: false });
  }
  if (typeof pkg.bin === 'string') out.push({ path: pkg.bin, fromExports: false });
  else if (pkg.bin && typeof pkg.bin === 'object') {
    for (const v of Object.values(pkg.bin)) out.push({ path: v, fromExports: false });
  }
  return out;
}

function packageConfig(pkg) {
  // workspace-gates.config.json is keyed by relative directory.
  const dir = pkg.__dir;
  return config.packages[`packages/${dir}`] ?? null;
}

const pkgDirs = readdirSync(PACKAGES).filter((d) => {
  if (d === 'sdk-tests') return false;
  try { return statSync(join(PACKAGES, d)).isDirectory(); } catch { return false; }
});

for (const dir of pkgDirs) {
  const pkgPath = join(PACKAGES, dir, 'package.json');
  if (!existsSync(pkgPath)) {
    issue('error', dir, 'package.json', 'missing package.json');
    continue;
  }

  const pkg = readJson(pkgPath);
  pkg.__dir = dir;
  const cfg = packageConfig(pkg);
  const name = pkg.name ?? dir;
  const publishable = cfg?.status === PUBLISHABLE_STATUS;
  const maturity = cfg?.maturity;

  // ---- E3: maturity present and mappable --------------------------------
  if (publishable) {
    if (!maturity) {
      issue('error', name, 'E3.maturity', 'publishable package has no maturity in workspace-gates.config.json');
    } else if (!EXPECTED_TAG[maturity]) {
      issue('error', name, 'E3.maturity', `maturity "${maturity}" has no RFC-063 dist-tag mapping`);
    }
    if (pkg.private === true) {
      issue('error', name, 'E3.private', 'marked publishable but package.json is private');
    }
  } else if (pkg.private !== true) {
    issue('warn', name, 'E3.private', `status is "${cfg?.status ?? 'unknown'}" but package.json is not private`);
  }

  if (!publishable) continue;

  // ---- E4: publish config ----------------------------------------------
  if (pkg.publishConfig?.access !== 'public') {
    issue('error', name, 'E4.access', 'publishConfig.access must be "public"');
  }
  if (pkg.publishConfig?.tag && maturity && EXPECTED_TAG[maturity] && pkg.publishConfig.tag !== EXPECTED_TAG[maturity]) {
    issue('error', name, 'E4.tag', `publishConfig.tag "${pkg.publishConfig.tag}" contradicts maturity "${maturity}" (expected "${EXPECTED_TAG[maturity]}")`);
  }

  // ---- E4: entry contract ----------------------------------------------
  const exp = pkg.exports;
  if (!exp || typeof exp !== 'object') {
    issue('error', name, 'E4.exports', 'missing exports map');
  } else {
    const root = exp['.'] ?? exp;
    if (!root || typeof root !== 'object') {
      issue('error', name, 'E4.exports.root', 'exports["."] must be a conditions object');
    } else {
      const conditions = { ...root };
      if (!conditions.types && !conditions.import?.types && !conditions.require?.types) {
        issue('error', name, 'E4.exports.types', 'no "types" condition reachable from exports["."]');
      }
      if (!conditions.import && !conditions.require && !conditions.default) {
        issue('warn', name, 'E4.exports.runtime', 'exports["."] declares no runtime condition');
      }
    }
  }

  if (!pkg.types && !pkg.typings) {
    issue('error', name, 'E4.types', 'no top-level type entry');
  }

  for (const { path: p, fromExports } of declaredPaths(pkg)) {
    // exports subpaths must be "./"-prefixed; main/types/bin are plain paths.
    if (fromExports && !p.startsWith('./')) {
      issue('error', name, 'E4.path', `exports path "${p}" must start with "./"`);
      continue;
    }
    if (BUILT && !existsSync(join(PACKAGES, dir, p))) {
      issue('error', name, 'E4.path.missing', `declared path "${p}" does not exist after build`);
    }
  }

  if (!pkg.main) issue('warn', name, 'E4.main', 'no top-level main entry');

  // ---- E4: files contract ----------------------------------------------
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  for (const required of ['README.md', 'LICENSE', 'NOTICE']) {
    if (!files.includes(required)) {
      issue('error', name, 'E4.files', `files[] must include "${required}"`);
    }
  }
  // Artefact root: `dist` for tsc packages, `pkg*` for wasm packages.
  const ARTEFACT_ROOTS = ['dist', 'pkg', 'pkg-node', 'pkg-web'];
  if (!ARTEFACT_ROOTS.some(r => files.includes(r) || files.some(f => f.startsWith(`${r}/`)))) {
    issue('error', name, 'E4.files', `files[] must include an artefact root (${ARTEFACT_ROOTS.join(' | ')})`);
  }

  // ---- E4: source maps (resolve `extends`, so inherited options count) ----
  const tsconfigs = ['tsconfig.json', 'tsconfig.cjs.json'].filter(f => existsSync(join(PACKAGES, dir, f)));
  const filesForRoots = Array.isArray(pkg.files) ? pkg.files : [];
  const wasmBuild = filesForRoots.some(f => f.startsWith('pkg'));
  if (tsconfigs.length === 0) {
    // Rust/WASM packages (pkg*/ artefact roots) do not build with tsc.
    if (!wasmBuild) issue('warn', name, 'E4.sourcemap', 'no tsconfig found');
  } else {
    const missing = tsconfigs.filter((f) => {
      const opts = resolveCompilerOptions(join(PACKAGES, dir, f));
      return !(opts.sourceMap === true && opts.declarationMap === true);
    });
    if (missing.length > 0) {
      const level = STRICT ? 'error' : 'warn';
      issue(level, name, 'E4.sourcemap', `sourceMap+declarationMap missing (after extends) in: ${missing.join(', ')}`);
    }
    if (BUILT && existsSync(join(PACKAGES, dir, 'dist'))) {
      const maps = readdirSync(join(PACKAGES, dir, 'dist'), { recursive: true }).filter(f => String(f).endsWith('.js.map'));
      if (maps.length === 0) issue('error', name, 'E4.sourcemap.built', 'no .js.map emitted in dist/');
    }
  }

  // ---- E4: module hygiene ----------------------------------------------
  if (pkg.sideEffects === undefined) {
    issue('warn', name, 'E4.sideEffects', 'sideEffects not declared (bundler tree-shaking)');
  }
  if (!pkg.engines?.node) {
    issue('warn', name, 'E4.engines', 'engines.node not declared');
  }
}

// ---- E4: provenance wiring ---------------------------------------------
const publishWorkflow = join(ROOT, '.github/workflows/publish-totemsdk.yml');
if (existsSync(publishWorkflow)) {
  const text = readFileSync(publishWorkflow, 'utf8');
  if (!/NPM_CONFIG_PROVENANCE:\s*'true'/.test(text)) {
    issue('error', 'publish-workflow', 'E4.provenance', 'publish workflow does not set NPM_CONFIG_PROVENANCE=true');
  }
  if (!/--tag\s+"?\$\{\{\s*matrix\.dist_tag/.test(text)) {
    issue('error', 'publish-workflow', 'E3.disttag', 'publish workflow does not pass the maturity-derived --tag');
  }
} else {
  issue('warn', 'publish-workflow', 'E4.provenance', 'publish workflow not found');
}

// ---- Report -------------------------------------------------------------
if (JSON_OUT) {
  console.log(JSON.stringify({ errors: errors.length, warnings: warnings.length, results }, null, 2));
} else {
  const byPkg = new Map();
  for (const e of errors) {
    if (!byPkg.has(e.pkg)) byPkg.set(e.pkg, []);
    byPkg.get(e.pkg).push(`  ✗ [${e.check}] ${e.message}`);
  }
  for (const [pkg, lines] of [...byPkg].sort()) {
    console.log(pkg);
    console.log(lines.join('\n'));
  }
  if (warnings.length) {
    const counts = {};
    for (const w of warnings) counts[w.check] = (counts[w.check] ?? 0) + 1;
    console.log('\nWarnings by check:', JSON.stringify(counts, null, 0));
  }
  console.log(`\n${errors.length} error(s), ${warnings.length} warning(s) across ${pkgDirs.length} package(s).`);
  if (errors.length === 0) console.log('RFC-063 E4: contract satisfied.');
}

process.exit(errors.length > 0 ? 1 : 0);
