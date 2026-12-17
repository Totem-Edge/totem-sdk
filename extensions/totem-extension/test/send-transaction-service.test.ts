import './setup';
import { executeDAppSendTransaction, type DAppSendTransactionDeps } from '../src/core/dapp/sendTransactionService';

const ORIGIN = 'https://example.com';
const SOURCE = '0x' + '11'.repeat(32);
const RECIPIENT = '0x' + '22'.repeat(32);

function makeDeps(overrides: Partial<DAppSendTransactionDeps> = {}): DAppSendTransactionDeps & {
  showTransactionApprovalPopup: jest.Mock;
  sendViaWots: jest.Mock;
  sendMultiOutput: jest.Mock;
  recordTransaction: jest.Mock;
  recordTransactions: jest.Mock;
  updateLastUsed: jest.Mock;
  canExecuteTransaction: jest.Mock;
} {
  return {
    getSite: jest.fn().mockReturnValue({ addressIndex: 0 }),
    canExecuteTransaction: jest.fn().mockReturnValue({ allowed: true }),
    getTransactionPermission: jest.fn().mockReturnValue({ allowedIntents: ['send'] }),
    showTransactionApprovalPopup: jest.fn().mockResolvedValue(true),
    getAccountByIndex: jest.fn().mockReturnValue({ address: SOURCE, publicKey: '0x' + '55'.repeat(32) }),
    sendViaWots: jest.fn().mockResolvedValue({ result: { txpowid: 'tx-1' } }),
    sendMultiOutput: jest.fn().mockResolvedValue({ result: { txpowid: 'multi-1' } }),
    recordTransaction: jest.fn().mockResolvedValue(undefined),
    recordTransactions: jest.fn().mockResolvedValue(undefined),
    updateLastUsed: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    origin: ORIGIN,
    request: {
      version: 1,
      intent: 'send',
      outputs: [{ address: RECIPIENT, amount: '1.5' }],
      ...overrides,
    },
  };
}

describe('executeDAppSendTransaction', () => {
  test('multi-output send checks every token total and executes through the multi-output executor', async () => {
    const deps = makeDeps();
    const result = await executeDAppSendTransaction(request({
      outputs: [
        { address: RECIPIENT, amount: '1' },
        { address: SOURCE, amount: '2' },
        { address: RECIPIENT, amount: '0.5', tokenId: '0x' + 'aa'.repeat(32) },
      ],
    }), deps);

    expect(result).toEqual({ success: true, txpowid: 'multi-1', status: 'submitted' });
    expect(deps.canExecuteTransaction).toHaveBeenCalledWith(ORIGIN, 'send', '0x00', '3');
    expect(deps.canExecuteTransaction).toHaveBeenCalledWith(
      ORIGIN,
      'send',
      '0x' + 'aa'.repeat(32),
      '0.5'
    );
    const approved = deps.showTransactionApprovalPopup.mock.calls[0][0];
    expect(approved.outputs).toEqual([
      { address: RECIPIENT, amount: '1', tokenId: '0x00' },
      { address: SOURCE, amount: '2', tokenId: '0x00' },
      { address: RECIPIENT, amount: '0.5', tokenId: '0x' + 'aa'.repeat(32) },
    ]);
    expect(deps.sendViaWots).not.toHaveBeenCalled();
    expect(deps.sendMultiOutput).toHaveBeenCalledWith(
      expect.objectContaining({ outputs: expect.any(Array) }),
      { addressIndex: 0 },
      expect.objectContaining({ address: SOURCE })
    );
    expect(deps.recordTransactions).toHaveBeenCalledWith(ORIGIN, [
      { tokenId: '0x00', amount: '3' },
      { tokenId: '0x' + 'aa'.repeat(32), amount: '0.5' },
    ]);
    expect(deps.recordTransaction).not.toHaveBeenCalled();
  });

  test('multi-output send denies when any output token is not permitted, before approval', async () => {
    const tokenA = '0x' + 'aa'.repeat(32);
    const deps = makeDeps({
      canExecuteTransaction: jest.fn((_origin, _intent, tokenId) =>
        tokenId === tokenA ? { allowed: false, reason: 'Token not allowlisted' } : { allowed: true }),
    });
    const result = await executeDAppSendTransaction(request({
      outputs: [
        { address: RECIPIENT, amount: '1' },
        { address: RECIPIENT, amount: '0.5', tokenId: tokenA },
      ],
    }), deps);

    expect(result).toMatchObject({
      success: false,
      errorCode: 'PERMISSION_DENIED',
      error: 'Token not allowlisted',
    });
    expect(deps.showTransactionApprovalPopup).not.toHaveBeenCalled();
    expect(deps.sendMultiOutput).not.toHaveBeenCalled();
    expect(deps.recordTransactions).not.toHaveBeenCalled();
  });

  test('denies before approval when permission is missing and reports request details', async () => {
    const deps = makeDeps({
      canExecuteTransaction: jest.fn().mockReturnValue({ allowed: false, reason: 'no permission' }),
      getTransactionPermission: jest.fn().mockReturnValue(undefined),
    });
    const result = await executeDAppSendTransaction(request(), deps);

    expect(result).toMatchObject({
      success: false,
      errorCode: 'PERMISSION_DENIED',
      requiresApproval: true,
      requestedToken: '0x00',
      requestedAmount: '1.5',
    });
    expect(deps.showTransactionApprovalPopup).not.toHaveBeenCalled();
    expect(deps.sendViaWots).not.toHaveBeenCalled();
  });

  test('records nothing when the user rejects approval', async () => {
    const deps = makeDeps({ showTransactionApprovalPopup: jest.fn().mockResolvedValue(false) });
    const result = await executeDAppSendTransaction(request(), deps);

    expect(result).toMatchObject({ success: false, errorCode: 'USER_REJECTED' });
    expect(deps.sendViaWots).not.toHaveBeenCalled();
    expect(deps.recordTransaction).not.toHaveBeenCalled();
  });

  test('approved outputs exactly equal executed WOTS_SEND params and recorded amount', async () => {
    const deps = makeDeps();
    const result = await executeDAppSendTransaction(request({
      outputs: [{ address: RECIPIENT, amount: '2.25', tokenId: '0x' + 'cd'.repeat(32) }],
    }), deps);

    expect(result).toEqual({ success: true, txpowid: 'tx-1', status: 'submitted' });
    const approved = deps.showTransactionApprovalPopup.mock.calls[0][0];
    const executed = deps.sendViaWots.mock.calls[0][0];
    expect(approved.outputs).toEqual([{
      address: executed.to,
      amount: approved.amount,
      tokenId: executed.tokenid,
    }]);
    expect(approved.amount).toBe('2.25');
    expect(executed.sourceAddress).toBe(SOURCE);
    expect(executed.amount).toBe('225000000000000000000000000000000000000000000');
    expect(deps.recordTransaction).toHaveBeenCalledWith(ORIGIN, executed.tokenid, approved.amount);
    expect(deps.updateLastUsed).toHaveBeenCalledWith(ORIGIN);
  });

  test('maps execution failure to BUILD_FAILED without recording', async () => {
    const deps = makeDeps({ sendViaWots: jest.fn().mockResolvedValue({ error: 'no coins' }) });
    const result = await executeDAppSendTransaction(request(), deps);

    expect(result).toMatchObject({ success: false, error: 'no coins', errorCode: 'BUILD_FAILED' });
    expect(deps.recordTransaction).not.toHaveBeenCalled();
    expect(deps.updateLastUsed).not.toHaveBeenCalled();
  });

  test('rejects missing origin and disconnected sites before planning', async () => {
    expect(await executeDAppSendTransaction({ request: {} }, makeDeps()))
      .toMatchObject({ success: false, errorCode: 'INVALID_REQUEST' });
    const deps = makeDeps({ getSite: jest.fn().mockReturnValue(undefined) });
    expect(await executeDAppSendTransaction(request(), deps))
      .toMatchObject({ success: false, errorCode: 'SITE_NOT_CONNECTED' });
  });
});
