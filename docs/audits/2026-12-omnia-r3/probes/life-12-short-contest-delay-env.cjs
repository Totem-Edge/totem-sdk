#!/usr/bin/env node
'use strict';
/**
 * R3-HOST-12 — `allowShortContestDelay` is a test/dev escape hatch, but it is
 * reachable from a bare environment variable on the production host path.
 *
 * Freeze commit 3c2e686f. Read-only probe.
 *
 *   lifecycle.ts:1410-1452  createOmniaIntegration(...) is built without an
 *                           `allowShortContestDelay` key, so the integration
 *                           falls back to its own default.
 *   omnia/integration.ts:482-483, 652-653
 *                           allowShortContestDelay:
 *                             config.allowShortContestDelay
 *                             ?? process.env.OMNIA_ALLOW_SHORT_CONTEST_DELAY === '1'
 *   config.ts:195-258       loadConfigFromEnv() has no key for it: the setting
 *                           never appears in the operator's config, is not
 *                           logged, and is not tied to readOnly/test mode.
 *
 * The sibling hatches (`allowUnverifiedChannelProposal`, `allowLegacyV1Proposal`)
 * are dependency-only and are not forwarded by lifecycle at all;
 * `allowLocalOnlyPay` is dependency-only too (the CLI never sets it). This one
 * is different: an environment variable alone changes what a network-facing
 * host will accept from a peer.
 *
 * What it weakens: the contest-delay is embedded in the channel's eltoo script,
 * so accepting 1 block instead of the 256-block floor means an old state
 * published by a counterparty can be contested for one block only — the eltoo
 * safety window, chosen by the peer, on a host whose operator merely had the
 * variable exported in its unit file.
 *
 * Adversary: a counterparty sends CHANNEL_PROPOSAL with contestDelayBlocks: 1.
 * On a host started with OMNIA_ALLOW_SHORT_CONTEST_DELAY=1 (an operator who
 * copied a test rig's environment), the proposal clears the safety floor check
 * with no config entry, log line or readOnly coupling.
 *
 * EXPECTED ON FREEZE: fails (with only the env var set, the host no longer
 * refuses a 1-block contest delay).
 * EXPECTED AFTER FIX: passes (lifecycle passes `allowShortContestDelay: false`
 * unless an explicit, logged dependency/config field enables it).
 *
 * Run: node docs/audits/2026-12-omnia-r3/probes/life-12-short-contest-delay-env.cjs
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

const os = require('node:os');
const { bytesToHex, createUnifiedChildTreeKey, serializeTreeSignature } = require('@totemsdk/core');
const { signChannelProposal } = require('../../../../packages/omnia/src/channel.ts');
const { buildEltooScript } = require('../../../../packages/omnia/src/script.ts');
const { loadConfigFromEnv } = require('../../../../packages/omnia-host/src/config.ts');
const { createHostSigning } = require('../../../../packages/omnia-host/src/signing.ts');
const { createOmniaHost } = require('../../../../packages/omnia-host/src/lifecycle.ts');

jest.setTimeout(120_000);

const HEX_SEED = '0x' + 'ab'.repeat(32);
const ENV_KEY = 'OMNIA_ALLOW_SHORT_CONTEST_DELAY';

function fakeChainAdapter() {
  return {
    // The delay floor is checked before any chain read; a throwing lookup keeps
    // the second half of the probe fast and distinguishable.
    getCoins: async () => { throw new Error('probe chain: getCoins not used'); },
    getCoin: async () => { throw new Error('probe chain: getCoin not used'); },
    getProof: async () => null,
    getTip: async () => ({ block: 1 }),
    getToken: async () => null,
    broadcastTxPoW: async () => ({ success: true, txpowid: '00' }),
    subscribe: () => () => {},
    close: () => {},
  };
}

describe('R3-HOST-12 contest-delay floor is decided by a bare environment variable', () => {
  it('still refuses a sub-floor contest delay when only OMNIA_ALLOW_SHORT_CONTEST_DELAY is set', async () => {
    delete process.env[ENV_KEY];

    const dbPath = path.join(os.tmpdir(), `omnia-r3-host12-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    const signing = createHostSigning(loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath }));

    // A proposer identity, so the proposal carries a real OMN-162 signature.
    const proposerTree = createUnifiedChildTreeKey(new Uint8Array(32).fill(21), 1);
    const proposerPkd = `0x${bytesToHex(proposerTree.getPublicKey()).toLowerCase()}`;
    const proposerSigner = {
      publicKeyDigest: proposerPkd,
      async sign(payload, indices) {
        proposerTree.setUses(indices.l1 * 64 + indices.l2);
        return serializeTreeSignature(proposerTree.sign(payload));
      },
    };
    let leaf = 0;
    const proposerLease = {
      async reserveKeyUse() {
        leaf += 1;
        return { reservationId: `r-${leaf}`, indices: { addressIndex: 1, l1: 0, l2: leaf }, expiresAt: Date.now() + 60_000 };
      },
      async commitKeyUse() {},
      async burnReservation() {},
    };

    const channelId = '0x' + '77'.repeat(32);
    const TRANSPORT = '0x' + '99'.repeat(32);
    const localParty = {
      partyId: 'bob',
      publicKeyDigest: proposerPkd,
      addressIndex: 1,
      settlementAddress: '0x' + '55'.repeat(32),
      transportPubkey: TRANSPORT,
    };
    const remoteParty = {
      partyId: 'alice',
      publicKeyDigest: signing.publicKeyDigest,
      addressIndex: 0,
      settlementAddress: '0x' + '44'.repeat(32),
    };
    const proposal = await signChannelProposal({
      channelId,
      localParty,
      remoteParty,
      localAmount: 400n,
      remoteAmount: 600n,
      tokenId: '0x00',
      fundingScript: buildEltooScript([localParty, remoteParty], 1, { domainId: channelId }),
      programId: 'eltoo-payment',
      programVersion: 1,
      fundingTxId: '0x' + 'ff'.repeat(32),
      fundingCoinId: '0x' + 'ee'.repeat(32),
      contestDelayBlocks: 1,
    }, proposerSigner, proposerLease);

    let listener;
    const swarm = {
      advertise() {},
      connectToPeer() { throw new Error('no peers in this probe'); },
      listenForChannels: (cb) => { listener = cb; return () => {}; },
      broadcast() {},
      close: async () => undefined,
    };
    const replies = [];
    const peer = {
      pubkey: TRANSPORT,
      channelId,
      sendMessage: async (msg) => { replies.push(msg); },
      onMessage: () => () => {},
      onReconnected: () => () => {},
      disconnect() {},
      isConnected: () => true,
    };

    const host = createOmniaHost(
      loadConfigFromEnv({
        OMNIA_HOST_SEED: HEX_SEED,
        OMNIA_HOST_DB: dbPath,
        OMNIA_LOCAL_SETTLEMENT_ADDRESS: '0x' + '44'.repeat(32),
      }),
      {
        swarm,
        chainAdapter: fakeChainAdapter(),
        channelStore: new Map(),
        operationStore: { close() {} },
        controlServer: { listen: async () => undefined, close: async () => undefined },
        signer: signing.signer,
        leaseProvider: signing.leaseProvider,
        localParticipant: { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      },
    );

    const send = async (nonce) => {
      replies.length = 0;
      listener(peer, { type: 'CHANNEL_PROPOSAL', channelId, nonce, payload: proposal });
      for (let i = 0; i < 40; i += 1) await new Promise((r) => setTimeout(r, 10));
      const error = replies.find((m) => m.type === 'ERROR' && m.payload && m.payload.error);
      return error ? String(error.payload.error) : '';
    };

    try {
      await host.start();
      expect(typeof listener).toBe('function');

      const withoutEnv = await send(1);
      process.env[ENV_KEY] = '1';
      const withEnv = await send(2);

      console.log('no env  ->', withoutEnv.slice(0, 120));
      console.log('env=1   ->', withEnv.slice(0, 120));

      // EXPECTED AFTER FIX: both runs refuse the sub-floor delay.
      expect({
        refusedWithoutEnv: /below the \d+-block minimum/i.test(withoutEnv),
        refusedWithEnvOnly: /below the \d+-block minimum/i.test(withEnv),
      }).toEqual({ refusedWithoutEnv: true, refusedWithEnvOnly: true });
    } finally {
      delete process.env[ENV_KEY];
      await host.close();
    }
  });
});
