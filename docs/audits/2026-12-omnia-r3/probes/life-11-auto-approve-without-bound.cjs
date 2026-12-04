#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-11 — `OMNIA_FACTORY_AUTO_APPROVE=true` on its own is an unbounded,
 * any-peer authorisation for factory signing: the documented "bounded automated
 * policy" makes both of its bounds optional.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 *   lifecycle.ts:271-272  const authorizeFactory =
 *                           dependencies.factoryAuthorization
 *                           ?? createFactoryAuthorizer(config.factoryApproval ?? {});
 *   config.ts:249-257     factoryApproval = { autoApprove: OMNIA_FACTORY_AUTO_APPROVE === 'true',
 *                           ...(max only if OMNIA_FACTORY_AUTO_APPROVE_MAX set),
 *                           ...(peers only if OMNIA_FACTORY_AUTO_APPROVE_PEERS set) }
 *   factory-approval.ts:73-98  autoApprove alone is enough to allow; the peer
 *                           allowlist and the value cap are independent, optional
 *                           `if`s, and the denial message itself recommends
 *                           "opt into the bounded automated policy with
 *                           OMNIA_FACTORY_AUTO_APPROVE=true".
 *
 * The gate is deny-by-default and correct when it denies (factory-approval.ts:73),
 * but one boolean turns it into "sign any factory open/close for any peer at any
 * value", and nothing in the config layer requires a bound to accompany it. The
 * operator who follows the error message gets exactly that: `autoApprove: true`
 * with no `allowedPeers` and no `maxTotalValue`.
 *
 * Adversary: any connected peer sends FACTORY_CLOSE_PROPOSAL naming a factory
 * this host holds (or FACTORY_PROPOSAL for a factory of its choosing). With the
 * env flag set and no bound supplied, the host reserves a WOTS leaf and returns
 * the signature, for a peer that is not a participant and for any value.
 *
 * EXPECTED ON FREEZE: fails (an auto-approve with no bound approves a stranger
 * and an unbounded value).
 * EXPECTED AFTER FIX: passes (an auto-approve with neither `allowedPeers` nor
 * `maxTotalValue` refuses, or startup refuses to build such a policy).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/life-11-auto-approve-without-bound.cjs
 */

const path = require('node:path');

if (!process.env.JEST_WORKER_ID) {
  const { spawnSync } = require('node:child_process');
  const root = path.resolve(__dirname, '..', '..', '..', '..');
  const base = require(path.join(root, 'tests', 'jest', 'omnia-host.cjs'));
  const config = {
    ...base,
    rootDir: root,
    testMatch: [path.resolve(__filename)],
    moduleFileExtensions: ['ts', 'js', 'cjs'],
  };
  const jest = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js');
  const run = spawnSync(process.execPath, [jest, '--config', JSON.stringify(config), '--runInBand'], {
    stdio: 'inherit',
    cwd: root,
  });
  process.exit(run.status === null ? 1 : run.status);
}

const { loadConfigFromEnv } = require('../../../../packages/omnia-host/src/config.ts');
const { createFactoryAuthorizer } = require('../../../../packages/omnia-host/src/factory-approval.ts');

jest.setTimeout(30_000);

const STRANGER = '0x' + '99'.repeat(32);

describe('R3-HOST-11 auto-approve without a bound authorises any peer at any value', () => {
  it('refuses to build an unbounded auto-approve policy from the environment alone', async () => {
    // Exactly what a production host does: loadConfigFromEnv -> createFactoryAuthorizer.
    const config = loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'ab'.repeat(32),
      OMNIA_HOST_DB: '/tmp/omnia-r3-host11.sqlite',
      OMNIA_FACTORY_AUTO_APPROVE: 'true',
    });
    console.log('policy from env:', JSON.stringify(config.factoryApproval, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));

    const authorize = createFactoryAuthorizer(config.factoryApproval ?? {});
    const request = {
      kind: 'close',
      factoryId: 'factory-of-a-stranger',
      peerPublicKeyDigest: STRANGER, // not one of this host's counterparties
      participants: 2,
      totalValue: '100000000000000000000000000000000000000000000', // unbounded
      tokenId: '0x00',
      tokenScale: 0,
      digest: '0x' + 'ab'.repeat(32),
      summary: 'Close factory factory-of-a-stranger',
    };

    let allowed = false;
    try {
      await authorize(request);
      allowed = true;
    } catch (err) {
      console.log('denied:', err instanceof Error ? err.message : String(err));
    }

    // EXPECTED AFTER FIX: autoApprove without allowedPeers or maxTotalValue is
    // not a policy — it must refuse, or host construction must refuse to start.
    expect({ unboundedAutoApproveAllowedForStranger: allowed })
      .toEqual({ unboundedAutoApproveAllowedForStranger: false });
  });
});
