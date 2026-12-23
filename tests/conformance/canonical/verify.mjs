/**
 * Independent JavaScript runner for the canonical JSON strict-v2 vectors.
 *
 * Implements the encoder directly with the JS runtime's UTF-16 key ordering
 * and Node's OpenSSL SHA3-256, then compares against the committed fixture.
 * This intentionally does NOT import @totemsdk/core so the vectors are checked
 * independently of the shipped implementation.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, '../../..', 'packages/core/test-vectors/canonical-json-strict-v1.json');

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  const obj = value;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',') + '}';
}

function digest(domain, canonical) {
  return createHash('sha3-256').update(domain + canonical, 'utf8').digest('hex');
}

const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));
let failures = 0;

for (const vector of fixture.vectors) {
  const encoded = canonicalJson(vector.value);
  const hash = digest(vector.domain, encoded);
  if (encoded !== vector.canonicalJson) {
    failures += 1;
    console.error(`FAIL ${vector.name}: canonical JSON mismatch`);
    console.error(`  expected: ${vector.canonicalJson}`);
    console.error(`  actual:   ${encoded}`);
  }
  if (hash !== vector.sha3_256) {
    failures += 1;
    console.error(`FAIL ${vector.name}: SHA3-256 mismatch`);
    console.error(`  expected: ${vector.sha3_256}`);
    console.error(`  actual:   ${hash}`);
  }
}

if (failures > 0) {
  console.error(`${failures} failure(s) across ${fixture.vectors.length} vector(s)`);
  process.exit(1);
}
console.log(`OK: ${fixture.vectors.length} canonical JSON vectors (JS/Node)`);
