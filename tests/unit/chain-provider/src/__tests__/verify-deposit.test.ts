import {
  MMRTree,
  amountToAtoms,
  bytesToHex,
  createMMRDataLeafNode,
  javaHashAllObjects,
  minimaCoinFromJson,
  parseDecimalToMiniNumber,
  serializeCoin,
  writeMiniData,
  writeMiniNumber,
} from '@totemsdk/core';
import {
  depositAddressFor,
  evaluateDeposit,
  verifyDeposit,
  verifyDepositMmrProof,
  withDepositVerifier,
} from '../verify-deposit';
import { confirmationDepth } from '../chain-confirmation';
import { MinimaRpcProvider } from '../providers/minima-rpc';
import type { ChainStateProvider } from '../types';
import type { MinimaRpcClient } from '@totemsdk/minima-rpc';

const baseCoin = {
  coinid: '0xC1',
  amount: '250000',
  address: 'MxLP',
  tokenid: '0x00',
  spent: false,
  mmrentry: '5',
};

function providerWith(coin: unknown): Pick<ChainStateProvider, 'getCoin'> {
  return { getCoin: jest.fn().mockResolvedValue(coin) };
}

describe('R3-DEP-6 the amount gate uses the strict parser', () => {
  it('rejects a non-canonical coin amount instead of reading its prefix', () => {
    const result = evaluateDeposit(
      { ...baseCoin, amount: '1e6' } as never,
      false,
      { ownerAddress: baseCoin.address, claimedAmount: '1' },
    );
    expect(result.amountSufficient).toBe(false);
    expect(result.valid).toBe(false);
  });

  it('rejects a negative claimed amount instead of treating it as zero', () => {
    const result = evaluateDeposit(
      { ...baseCoin, amount: '1' } as never,
      false,
      { ownerAddress: baseCoin.address, claimedAmount: '-1' },
    );
    expect(result.amountSufficient).toBe(false);
  });

  it('still accepts a canonical amount at or above the claim', () => {
    const result = evaluateDeposit(
      { ...baseCoin, amount: '2.5' } as never,
      false,
      { ownerAddress: baseCoin.address, claimedAmount: '2.5' },
    );
    expect(result.amountSufficient).toBe(true);
  });
});

describe('confirmationDepth (OMN-124 shared definition)', () => {
  it('is zero in the creation block and n at created + n', () => {
    expect(confirmationDepth(100, 100)).toBe(0);
    expect(confirmationDepth(100, 101)).toBe(1);
    expect(confirmationDepth(100, 106)).toBe(6);
  });

  it('treats created=0 as not yet mined (R2-SET-3)', () => {
    // A node reports `created: 0` for a transaction still in the mempool; using
    // `tip - 0` would report every unmined coin as fully confirmed.
    expect(confirmationDepth(0, 100)).toBeNull();
    expect(confirmationDepth('0', 100)).toBeNull();
    // Only at genesis is block 0 the tip block, where depth is legitimately 0.
    expect(confirmationDepth(0, 0)).toBe(0);
  });

  it('fails closed when depth cannot be proven', () => {
    expect(confirmationDepth(undefined, 100)).toBeNull();
    expect(confirmationDepth(null, 100)).toBeNull();
    expect(confirmationDepth('nonsense', 100)).toBeNull();
    expect(confirmationDepth(101, 100)).toBeNull();
    expect(confirmationDepth(100, Number.NaN)).toBeNull();
  });

  it('applies the same depth to the deposit gate at the boundary', async () => {
    const inCreationBlock = await verifyDeposit(
      providerWith({ ...baseCoin, created: '100' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', chainTip: 100, minConfirmations: 1 },
    );
    expect(inCreationBlock.confirmations).toBe(0);
    expect(inCreationBlock.valid).toBe(false);

    const oneDeep = await verifyDeposit(
      providerWith({ ...baseCoin, created: '100' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', chainTip: 101, minConfirmations: 1 },
    );
    expect(oneDeep.confirmations).toBe(1);
    expect(oneDeep.valid).toBe(true);
  });

  it('ignores a positive mmrentry as confirmation when a tip is supplied', async () => {
    const result = await verifyDeposit(
      providerWith({ ...baseCoin, created: '100', mmrentry: '9999' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', chainTip: 100, requireConfirmed: true },
    );
    expect(result.confirmed).toBe(false);
    expect(result.valid).toBe(false);
  });
});

describe('verifyDeposit', () => {
  it('passes all gates for an unspent, owned, sufficiently funded coin', async () => {
    const result = await verifyDeposit(
      providerWith(baseCoin),
      { coinId: '0xC1', ownerAddress: 'MxLP', tokenId: '0x00', claimedAmount: '100000' },
    );
    expect(result).toEqual(expect.objectContaining({
      valid: true,
      exists: true,
      unspent: true,
      ownedByOwner: true,
      tokenMatches: true,
      amountSufficient: true,
    }));
  });

  it('rejects a spent coin', async () => {
    const result = await verifyDeposit(
      providerWith({ ...baseCoin, spent: true }),
      { coinId: '0xC1', ownerAddress: 'MxLP' },
    );
    expect(result.valid).toBe(false);
    expect(result.unspent).toBe(false);
  });

  it('rejects a coin owned by a different address', async () => {
    const result = await verifyDeposit(
      providerWith({ ...baseCoin, address: 'MxATTACKER' }),
      { coinId: '0xC1', ownerAddress: 'MxLP' },
    );
    expect(result.valid).toBe(false);
    expect(result.ownedByOwner).toBe(false);
  });

  it('rejects a token mismatch', async () => {
    const result = await verifyDeposit(
      providerWith({ ...baseCoin, tokenid: '0xUSDT' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', tokenId: '0x00' },
    );
    expect(result.valid).toBe(false);
    expect(result.tokenMatches).toBe(false);
  });

  it('rejects an insufficient amount and accepts base token when none requested', async () => {
    const short = await verifyDeposit(
      providerWith({ ...baseCoin, amount: '99' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', claimedAmount: '100' },
    );
    expect(short.valid).toBe(false);
    expect(short.amountSufficient).toBe(false);

    const baseOk = await verifyDeposit(
      providerWith(baseCoin),
      { coinId: '0xC1', ownerAddress: 'MxLP', claimedAmount: '100' },
    );
    expect(baseOk.tokenMatches).toBe(true);
    expect(baseOk.valid).toBe(true);
  });

  it('compares fractional MiniNumber amounts by scaling, not string length', async () => {
    const result = await verifyDeposit(
      providerWith({ ...baseCoin, amount: '250000.00000000' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', claimedAmount: '0.50000000' },
    );
    expect(result.amountSufficient).toBe(true);
    expect(result.valid).toBe(true);
  });

  it('never rounds a higher-precision claim down into passing (AUD-038)', async () => {
    const underfunded = await verifyDeposit(
      providerWith({ ...baseCoin, amount: '100.00000000' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', claimedAmount: '100.000000001' },
    );
    expect(underfunded.amountSufficient).toBe(false);
    expect(underfunded.valid).toBe(false);

    const exact = await verifyDeposit(
      providerWith({ ...baseCoin, amount: '100.000000001' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', claimedAmount: '100.00000000' },
    );
    expect(exact.amountSufficient).toBe(true);

    const roundedDown = await verifyDeposit(
      providerWith({ ...baseCoin, amount: '99.999999999' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', claimedAmount: '100' },
    );
    expect(roundedDown.amountSufficient).toBe(false);
  });

  it('flags mempool coins as unconfirmed and enforces requireConfirmed', async () => {
    const mempool = await verifyDeposit(
      providerWith({ ...baseCoin, mmrentry: '0' }),
      { coinId: '0xC1', ownerAddress: 'MxLP' },
    );
    expect(mempool.confirmed).toBe(false);
    expect(mempool.valid).toBe(true);

    const gated = await verifyDeposit(
      providerWith({ ...baseCoin, mmrentry: '0' }),
      { coinId: '0xC1', ownerAddress: 'MxLP', requireConfirmed: true },
    );
    expect(gated.valid).toBe(false);
  });

  it('reports missing coin as exists:false', async () => {
    const result = await verifyDeposit(providerWith(null), { coinId: '0xC1', ownerAddress: 'MxLP' });
    expect(result.exists).toBe(false);
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/not found/);
  });

  it('reports unavailable when the provider throws', async () => {
    const result = await verifyDeposit(
      { getCoin: jest.fn().mockRejectedValue(new Error('disconnected')) },
      { coinId: '0xC1', ownerAddress: 'MxLP' },
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('unable to reach chain provider');
  });
});

describe('depositAddressFor', () => {
  it('is deterministic and domain-scoped', () => {
    const a = depositAddressFor('MxLP');
    expect(a).toBe(depositAddressFor('MxLP'));
    expect(a.startsWith('Mx')).toBe(true);
    expect(depositAddressFor('MxLP')).not.toBe(depositAddressFor('MxOTHER'));
    expect(depositAddressFor('MxLP', { poolId: 'pool-1' })).not.toBe(
      depositAddressFor('MxLP', { poolId: 'pool-2' }),
    );
    expect(depositAddressFor('MxLP', { tokenId: '0xUSDT' })).not.toBe(depositAddressFor('MxLP'));
  });
});

describe('withDepositVerifier', () => {
  it('delegates verifyDeposit and exposes the verifier port', async () => {
    const provider = {
      ...providerWith(baseCoin),
      getProof: jest.fn(),
      getTip: jest.fn(),
      getToken: jest.fn(),
      searchTokens: jest.fn(),
      getTokensByCreator: jest.fn(),
      broadcastTxPoW: jest.fn(),
      getCoins: jest.fn(),
    };
    const verifier = withDepositVerifier(provider);
    const result = await verifier.verifyDeposit({ coinId: '0xC1', ownerAddress: 'MxLP' });
    expect(result.valid).toBe(true);
    expect(await verifier.getMmrRoot()).toBeNull();
    expect(typeof verifier.depositAddressFor('MxLP')).toBe('string');
  });

  it('delegates to a provider that can attest the coin proof (R3-DEP-7)', async () => {
    const proofCoin = {
      ...baseCoin,
      coinid: PROOF_COIN_ID,
      address: PROOF_OWNER,
      miniaddress: PROOF_OWNER,
      created: '100',
    };
    const { proof, root } = proofForCoin(proofCoin);
    const verifier = withDepositVerifier(new MinimaRpcProvider(proofClient(proofCoin, proof)));

    const result = await verifier.verifyDeposit({
      coinId: PROOF_COIN_ID,
      ownerAddress: PROOF_OWNER,
      claimedAmount: '100000',
      expectedMmrRoot: root,
      chainTip: 101,
      minConfirmations: 1,
    });

    expect(result.valid).toBe(true);
    expect(await verifier.getMmrRoot()).toBe('0xROOT');
  });

  it('keeps class prototype methods and `this` reachable (AUD-039)', async () => {
    class ClassProvider {
      constructor(
        private readonly coin: unknown,
        private readonly tag: string,
      ) {}
      async getCoin(): Promise<unknown> {
        return this.tag === 'ok' ? this.coin : null;
      }
    }

    const verifier = withDepositVerifier(
      new ClassProvider(baseCoin, 'ok') as unknown as ChainStateProvider,
    );

    expect(typeof verifier.getCoin).toBe('function');
    expect(await verifier.getCoin('0xC1')).toEqual(baseCoin);

    const result = await verifier.verifyDeposit({ coinId: '0xC1', ownerAddress: 'MxLP' });
    expect(result.valid).toBe(true);
  });
});

const PROOF_COIN_ID = `0x${'11'.repeat(32)}`;
const PROOF_OWNER = `0x${'55'.repeat(32)}`;
const SIBLING_COIN_ID = `0x${'22'.repeat(32)}`;
const SIBLING_ADDRESS = `0x${'66'.repeat(32)}`;

/** The MMR leaf Minima hashes for a coin proof: serialized coin + amount. */
function coinLeaf(coin: Record<string, unknown>) {
  const minimaCoin = minimaCoinFromJson(coin);
  return createMMRDataLeafNode(serializeCoin(minimaCoin), amountToAtoms(minimaCoin.amount));
}

/** Build the coinproof payload a node would return for a coin in a two-leaf MMR. */
function proofForCoin(coin: Record<string, unknown>): { proof: unknown; root: string } {
  const tree = new MMRTree();
  tree.addLeaf(coinLeaf(coin));
  tree.addLeaf(coinLeaf({
    ...coin,
    coinid: SIBLING_COIN_ID,
    address: SIBLING_ADDRESS,
    amount: '1',
    mmrentry: '2',
  }));
  const root = tree.getRoot();
  if (!root) throw new Error('MMR tree has no root');
  return { proof: tree.getProof(0), root: bytesToHex(root.data) };
}

function proofClient(coin: Record<string, unknown>, proof: unknown): MinimaRpcClient {
  return {
    coinExport: jest.fn().mockResolvedValue({
      coinid: coin.coinid,
      data: '',
      coinproof: { coin, proof },
    }),
    megammr: jest.fn().mockResolvedValue({ size: '8', block: 42, hash: '0xROOT' }),
  } as unknown as MinimaRpcClient;
}

describe('R3-DEP-7 deposit verification uses the coin proof', () => {
  const coin = {
    ...baseCoin,
    coinid: PROOF_COIN_ID,
    address: PROOF_OWNER,
    miniaddress: PROOF_OWNER,
    created: '100',
  };

  it('accepts a coin whose proof verifies against the caller-supplied MMR root', async () => {
    const { proof, root } = proofForCoin(coin);
    const client = proofClient(coin, proof);
    const provider = new MinimaRpcProvider(client);

    const result = await provider.verifyDeposit({
      coinId: PROOF_COIN_ID,
      ownerAddress: PROOF_OWNER,
      claimedAmount: '100000',
      expectedMmrRoot: root,
      chainTip: 101,
      minConfirmations: 1,
    });

    expect(result.valid).toBe(true);
    expect(result.confirmed).toBe(true);
    expect(client.coinExport).toHaveBeenCalledWith(PROOF_COIN_ID);
    expect(await provider.getMmrRoot()).toBe('0xROOT');
    expect(provider.depositAddressFor('MxLP').startsWith('Mx')).toBe(true);
  });

  it('verifies the serialized CoinProof at the amount scale the JSON view strips', async () => {
    const jsonCoin = { ...coin, amount: '0.5' };
    const serializedCoin = { ...coin, amount: '0.500' };
    const minimaCoin = minimaCoinFromJson(serializedCoin);
    const amount = parseDecimalToMiniNumber(minimaCoin.amount);
    const coinBytes = serializeCoin(minimaCoin);
    const root = bytesToHex(javaHashAllObjects(
      new Uint8Array([0x00, 0x01, 0x00]),
      coinBytes,
      writeMiniNumber(amount.unscaledValue, amount.scale),
    ));
    // Coin bytes + empty MMRProof (blocktime 0, zero chunks).
    const serialized = new Uint8Array([
      ...coinBytes,
      ...writeMiniNumber(0n, 0),
      ...writeMiniNumber(0n, 0),
    ]);
    const client = {
      coinExport: jest.fn().mockResolvedValue({
        coinid: jsonCoin.coinid,
        data: bytesToHex(serialized),
        coinproof: { coin: jsonCoin },
      }),
      megammr: jest.fn().mockResolvedValue({ size: '8', block: 42, hash: '0xROOT' }),
    } as unknown as MinimaRpcClient;
    const provider = new MinimaRpcProvider(client);

    const result = await provider.verifyDeposit({
      coinId: PROOF_COIN_ID,
      ownerAddress: PROOF_OWNER,
      claimedAmount: '0.5',
      expectedMmrRoot: root,
      chainTip: 101,
      minConfirmations: 1,
    });

    expect(result.valid).toBe(true);
    expect(result.confirmed).toBe(true);
  });

  it('verifies a multi-chunk proof and sums fractional values at the widest scale', async () => {
    const jsonCoin = { ...coin, amount: '0.5' };
    const sibling = {
      ...coin,
      coinid: SIBLING_COIN_ID,
      address: SIBLING_ADDRESS,
      amount: '0.25',
      mmrentry: '2',
    };
    const left = minimaCoinFromJson({ ...coin, amount: '0.500' });
    const right = minimaCoinFromJson(sibling);
    const leftBytes = serializeCoin(left);
    const rightBytes = serializeCoin(right);
    const leftAmount = parseDecimalToMiniNumber(left.amount);
    const rightAmount = parseDecimalToMiniNumber(right.amount);
    const leftLeaf = javaHashAllObjects(
      new Uint8Array([0x00, 0x01, 0x00]),
      leftBytes,
      writeMiniNumber(leftAmount.unscaledValue, leftAmount.scale),
    );
    const rightLeaf = javaHashAllObjects(
      new Uint8Array([0x00, 0x01, 0x00]),
      rightBytes,
      writeMiniNumber(rightAmount.unscaledValue, rightAmount.scale),
    );
    const sumScale = Math.max(leftAmount.scale, rightAmount.scale);
    const sumUnscaled = leftAmount.unscaledValue * 10n ** BigInt(sumScale - leftAmount.scale)
      + rightAmount.unscaledValue * 10n ** BigInt(sumScale - rightAmount.scale);
    const root = bytesToHex(javaHashAllObjects(
      new Uint8Array([0x00, 0x01, 0x01]),
      writeMiniData(leftLeaf),
      writeMiniData(rightLeaf),
      writeMiniNumber(sumUnscaled, sumScale),
    ));
    const serialized = new Uint8Array([
      ...leftBytes,
      ...writeMiniNumber(0n, 0), // blocktime
      ...writeMiniNumber(1n, 0), // one chunk
      0, // sibling is on the right
      ...writeMiniData(rightLeaf),
      ...writeMiniNumber(rightAmount.unscaledValue, rightAmount.scale),
    ]);
    const client = {
      coinExport: jest.fn().mockResolvedValue({
        coinid: jsonCoin.coinid,
        data: bytesToHex(serialized),
        coinproof: { coin: jsonCoin },
      }),
      megammr: jest.fn().mockResolvedValue({ size: '8', block: 42, hash: '0xROOT' }),
    } as unknown as MinimaRpcClient;
    const provider = new MinimaRpcProvider(client);

    const result = await provider.verifyDeposit({
      coinId: PROOF_COIN_ID,
      ownerAddress: PROOF_OWNER,
      claimedAmount: '0.5',
      expectedMmrRoot: root,
      chainTip: 101,
      minConfirmations: 1,
    });

    expect(result.valid).toBe(true);
  });

  it('rejects a fabricated coin whose coinproof is unusable', async () => {
    const provider = new MinimaRpcProvider(proofClient(coin, { chunks: [] }));
    const result = await provider.verifyDeposit({
      coinId: PROOF_COIN_ID,
      ownerAddress: PROOF_OWNER,
      claimedAmount: '100000',
      expectedMmrRoot: `0x${'00'.repeat(32)}`,
      chainTip: 101,
      minConfirmations: 1,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/proof/i);
  });

  it('rejects a fabricated coin whose coinproof has no proof at all', async () => {
    const provider = new MinimaRpcProvider(proofClient(coin, undefined));
    const result = await provider.verifyDeposit({
      coinId: PROOF_COIN_ID,
      ownerAddress: PROOF_OWNER,
      claimedAmount: '100000',
      expectedMmrRoot: `0x${'00'.repeat(32)}`,
      chainTip: 101,
      minConfirmations: 1,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/proof/i);
  });

  it('fails closed when no independent MMR root is supplied', async () => {
    const { proof } = proofForCoin(coin);
    const provider = new MinimaRpcProvider(proofClient(coin, proof));
    const result = await provider.verifyDeposit({
      coinId: PROOF_COIN_ID,
      ownerAddress: PROOF_OWNER,
      claimedAmount: '100000',
      chainTip: 101,
      minConfirmations: 1,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/MMR root/i);
  });

  it('rejects a proof that verifies against a different root', async () => {
    const { proof } = proofForCoin(coin);
    const provider = new MinimaRpcProvider(proofClient(coin, proof));
    const result = await provider.verifyDeposit({
      coinId: PROOF_COIN_ID,
      ownerAddress: PROOF_OWNER,
      claimedAmount: '100000',
      expectedMmrRoot: `0x${'33'.repeat(32)}`,
      chainTip: 101,
      minConfirmations: 1,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/proof/i);
  });
});

describe('verifyDepositMmrProof', () => {
  it('verifies a real chunk proof against the tree root', () => {
    const pubkeys = [0, 1, 2, 3].map((i) => new Uint8Array([i, i, i, i]));
    const tree = MMRTree.fromPublicKeys(pubkeys);
    const root = tree.getRoot();
    const proof = tree.getProof(1);
    expect(root).not.toBeNull();

    expect(verifyDepositMmrProof(pubkeys[1], proof as never, root!.data as never)).toBe(true);
    const forgery = new Uint8Array(root!.data.length).fill(0xff);
    expect(verifyDepositMmrProof(pubkeys[1], proof as never, forgery)).toBe(false);
    expect(verifyDepositMmrProof(pubkeys[2], proof as never, root!.data as never)).toBe(false);
  });
});