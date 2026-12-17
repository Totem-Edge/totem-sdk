import './setup';
import { ConnectedSitesStore, type ConnectedSite } from '../src/core/stores/ConnectedSitesStore';

const ORIGIN = 'https://example.com';
const TOKEN_A = '0x' + 'aa'.repeat(32);

function siteWithLimits(tokenLimits: Array<Record<string, string>>, allowedIntents: string[] = ['complex_send']): ConnectedSite {
  return {
    origin: ORIGIN,
    addressIndex: 0,
    minimaAddress: 'MxTest',
    connectedAt: Date.now(),
    lastUsedAt: Date.now(),
    permissions: {
      canConnect: true,
      canVerify: true,
      canRequestSignature: false,
      canSendTransaction: true,
    },
    transactionPermissions: {
      grantedAt: Date.now(),
      expiresAt: Date.now() + 86400000,
      allowedIntents: allowedIntents as any,
      tokenLimits: tokenLimits as any,
      totalTransactions: 0,
    },
  };
}

function makeStore(site: ConnectedSite): ConnectedSitesStore {
  const store = new ConnectedSitesStore();
  (store as any).sites.set(ORIGIN, site);
  return store;
}

describe('ConnectedSitesStore limited-spend permission checks', () => {
  test('accepts a complex intent when any candidate intent is allowed, per token limit', () => {
    const store = makeStore(siteWithLimits([{
      tokenId: '0x00',
      tokenSymbol: 'MINIMA',
      maxAmountPerTx: '1',
      maxDailyAmount: '10',
      dailyUsed: '0',
      lastResetDate: new Date().toISOString().split('T')[0],
    }]));

    const allowed = store.canExecuteTransactionForIntents(
      ORIGIN,
      ['complex_send', 'contract_call'],
      '0x00',
      '0.5'
    );
    expect(allowed.allowed).toBe(true);

    const tooLarge = store.canExecuteTransactionForIntents(
      ORIGIN,
      ['complex_send', 'contract_call'],
      '0x00',
      '1.00000000000000000000000000000000000000000001'
    );
    expect(tooLarge.allowed).toBe(false);
    expect(tooLarge.reason).toMatch(/per-transaction limit/i);
  });

  test('denies a token not present in the allowlist', () => {
    const store = makeStore(siteWithLimits([]));

    const denied = store.canExecuteTransactionForIntents(ORIGIN, ['complex_send'], TOKEN_A, '0.1');
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toMatch(/not in allowlist/i);
  });

  test('enforces candidate intents for both single and complex checks', () => {
    const store = makeStore(siteWithLimits([]));

    const deniedMultiple = store.canExecuteTransactionForIntents(ORIGIN, ['contract_call', 'swap'], '0x00', '0.1');
    expect(deniedMultiple.allowed).toBe(false);
    expect(deniedMultiple.reason).toMatch(/None of the requested intents/i);

    const deniedSingle = store.canExecuteTransactionForIntents(ORIGIN, ['contract_call'], '0x00', '0.1');
    expect(deniedSingle.allowed).toBe(false);
    expect(deniedSingle.reason).toBe('Intent "contract_call" not allowed for this site');

    const legacy = store.canExecuteTransaction(ORIGIN, 'send', '0x00', '0.1');
    expect(legacy.allowed).toBe(false);
    expect(legacy.reason).toBe('Intent "send" not allowed for this site');
  });

  test('records one transaction and exact per-token totals without dropping precision', async () => {
    const today = new Date().toISOString().split('T')[0];
    const site = siteWithLimits([
      {
        tokenId: '0x00',
        tokenSymbol: 'MINIMA',
        maxAmountPerTx: '2',
        maxDailyAmount: '10',
        dailyUsed: '0',
        lastResetDate: today,
      },
      {
        tokenId: TOKEN_A,
        tokenSymbol: 'TOKA',
        maxAmountPerTx: '2',
        maxDailyAmount: '10',
        dailyUsed: '0',
        lastResetDate: today,
      },
    ]);
    const store = makeStore(site);

    await store.recordTransactions(ORIGIN, [
      { tokenId: '0x00', amount: '0.12345678901234567890123456789012345678901234' },
      { tokenId: TOKEN_A, amount: '0.2' },
    ]);

    const txPerm = site.transactionPermissions!;
    expect(txPerm.totalTransactions).toBe(1);
    expect(txPerm.tokenLimits.find((l) => l.tokenId === '0x00')?.dailyUsed)
      .toBe('0.12345678901234567890123456789012345678901234');
    expect(txPerm.tokenLimits.find((l) => l.tokenId === TOKEN_A)?.dailyUsed).toBe('0.2');
    expect(typeof txPerm.lastTransactionAt).toBe('number');
  });
});
