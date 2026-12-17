import './setup';
import {
  createExtensionApprovalPort,
  resolveExtensionApprovalPlan,
} from '../src/core/connect/approvalPlan';

const ORIGIN = 'https://trusted.example';
const UNSIGNED_HEX = '0x01020304';

describe('shared-runtime approval plan', () => {
  test('requires the host-resolved origin and never trusts params.origin', () => {
    const plan = resolveExtensionApprovalPlan({
      method: 'totem_signTransaction',
      params: { origin: 'https://evil.example', unsignedHex: UNSIGNED_HEX, inputAddresses: ['MxOne'] },
    });
    expect(plan.kind).toBe('reject');
    if (plan.kind === 'reject') expect(plan.reason).toMatch(/verified origin/i);
  });

  test('rejects unknown methods fail-closed', () => {
    const plan = resolveExtensionApprovalPlan({ method: 'totem_unknownMethod', params: {}, origin: ORIGIN });
    expect(plan.kind).toBe('reject');
    expect(resolveExtensionApprovalPlan({ method: '', params: {}, origin: ORIGIN }).kind).toBe('reject');
  });

  test('builds a full signTransaction approval plan', () => {
    const plan = resolveExtensionApprovalPlan({
      method: 'totem_signTransaction',
      origin: ORIGIN,
      params: { unsignedHex: UNSIGNED_HEX, inputAddresses: ['MxOne', 'MxTwo'] },
    });
    expect(plan).toEqual({
      kind: 'transaction',
      origin: ORIGIN,
      to: 'Sign transaction (2 inputs): MxOne, MxTwo',
      amount: '2',
      tokenId: '0x00',
      intent: 'sign_transaction',
    });
  });

  test.each([
    [{ unsignedHex: 'not-hex', inputAddresses: ['MxOne'] }],
    [{ unsignedHex: '0x123', inputAddresses: ['MxOne'] }],
    [{ unsignedHex: UNSIGNED_HEX, inputAddresses: [] }],
    [{ unsignedHex: UNSIGNED_HEX, inputAddresses: [42] }],
  ])('rejects malformed signTransaction params %#', (params) => {
    const plan = resolveExtensionApprovalPlan({ method: 'totem_signTransaction', origin: ORIGIN, params });
    expect(plan.kind).toBe('reject');
  });

  test('rejects signing inputs outside the connected account before approval', () => {
    const plan = resolveExtensionApprovalPlan(
      {
        method: 'totem_signTransaction',
        origin: ORIGIN,
        params: { unsignedHex: UNSIGNED_HEX, inputAddresses: ['MxOne', 'MxForeign'] },
      },
      { authorizeInput: (_origin, address) => address === 'MxOne' },
    );
    expect(plan.kind).toBe('reject');
    if (plan.kind === 'reject') {
      expect(plan.reason).toMatch(/ADDRESS_NOT_AUTHORIZED/);
      expect(plan.reason).toMatch(/MxForeign/);
    }
  });

  test.each([
    ['totem_omniaOpenChannel', 'open-channel'],
    ['totem_omniaPay', 'pay'],
    ['totem_omniaSettle', 'settle'],
    ['totem_omniaCloseChannel', 'close-channel'],
    ['totem_omniaPayMultiHop', 'pay-multi-hop'],
    ['totem_omniaCreateFactory', 'create-factory'],
    ['totem_omniaOpenVirtualChannel', 'open-virtual-channel'],
    ['totem_omniaCloseFactory', 'close-factory'],
    ['totem_omniaSpliceIn', 'splice-in'],
    ['totem_omniaSpliceOut', 'splice-out'],
  ])('maps %s to the %s Omnia approval popup', (method, operation) => {
    const plan = resolveExtensionApprovalPlan({
      method,
      origin: ORIGIN,
      params: {
        origin: 'https://evil.example',
        channelId: 'chan-1',
        factoryId: 'fac-1',
        spliceId: 'spl-1',
        proposer: 'MxPeer',
      },
    });

    expect(plan).toMatchObject({
      kind: 'omnia',
      origin: ORIGIN,
      operation,
      channelId: 'chan-1',
      factoryId: 'fac-1',
      spliceId: 'spl-1',
      proposer: 'MxPeer',
    });
  });
});

describe('extension approval port', () => {
  test('routes transaction requests to the transaction popup and returns its decision', async () => {
    const showTransactionApproval = jest.fn().mockResolvedValue(true);
    const showOmniaApproval = jest.fn();
    const port = createExtensionApprovalPort({ showTransactionApproval, showOmniaApproval });

    const approved = await port.request<boolean>({
      method: 'totem_signTransaction',
      origin: ORIGIN,
      params: { unsignedHex: UNSIGNED_HEX, inputAddresses: ['MxOne'] },
    });

    expect(approved).toBe(true);
    expect(showTransactionApproval).toHaveBeenCalledWith(expect.objectContaining({
      origin: ORIGIN,
      intent: 'sign_transaction',
    }));
    expect(showOmniaApproval).not.toHaveBeenCalled();
  });

  test('routes Omnia mutations to the Omnia popup with trusted origin', async () => {
    const showTransactionApproval = jest.fn();
    const showOmniaApproval = jest.fn().mockResolvedValue(true);
    const port = createExtensionApprovalPort({ showTransactionApproval, showOmniaApproval });

    const approved = await port.request<boolean>({
      method: 'totem_omniaPay',
      origin: ORIGIN,
      params: { origin: 'https://evil.example', channelId: 'chan-1' },
    });

    expect(approved).toBe(true);
    expect(showOmniaApproval).toHaveBeenCalledWith({
      kind: 'omnia',
      origin: ORIGIN,
      operation: 'pay',
      channelId: 'chan-1',
    });
    expect(showTransactionApproval).not.toHaveBeenCalled();
  });

  test('rejects unknown requests without opening a popup and reports the reason', async () => {
    const showTransactionApproval = jest.fn();
    const showOmniaApproval = jest.fn();
    const onReject = jest.fn();
    const port = createExtensionApprovalPort({ showTransactionApproval, showOmniaApproval, onReject });

    const approved = await port.request<boolean>({ method: 'totem_omiaPay', origin: ORIGIN, params: {} });

    expect(approved).toBe(false);
    expect(showTransactionApproval).not.toHaveBeenCalled();
    expect(showOmniaApproval).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledWith(expect.objectContaining({
      method: 'totem_omiaPay',
      reason: expect.stringMatching(/no approval surface/i),
    }));
  });

  test('fails closed without popup when origin is missing or signal is aborted', async () => {
    const showTransactionApproval = jest.fn();
    const showOmniaApproval = jest.fn();
    const port = createExtensionApprovalPort({ showTransactionApproval, showOmniaApproval });

    expect(await port.request<boolean>({
      method: 'totem_signTransaction',
      params: { unsignedHex: UNSIGNED_HEX, inputAddresses: ['MxOne'] },
    })).toBe(false);

    const aborted = new AbortController();
    aborted.abort();
    expect(await port.request<boolean>({
      method: 'totem_signTransaction',
      origin: ORIGIN,
      signal: aborted.signal,
      params: { unsignedHex: UNSIGNED_HEX, inputAddresses: ['MxOne'] },
    })).toBe(false);

    expect(showTransactionApproval).not.toHaveBeenCalled();
    expect(showOmniaApproval).not.toHaveBeenCalled();
  });

  test('input authorization rejects unauthorized sign inputs without opening a popup', async () => {
    const showTransactionApproval = jest.fn().mockResolvedValue(true);
    const port = createExtensionApprovalPort({
      showTransactionApproval,
      showOmniaApproval: jest.fn(),
      authorizeInput: (_origin, address) => address === 'MxOne',
    });

    const approved = await port.request<boolean>({
      method: 'totem_signTransaction',
      origin: ORIGIN,
      params: { unsignedHex: UNSIGNED_HEX, inputAddresses: ['MxForeign'] },
    });

    expect(approved).toBe(false);
    expect(showTransactionApproval).not.toHaveBeenCalled();
  });

  test('fails closed when a popup throws', async () => {
    const port = createExtensionApprovalPort({
      showTransactionApproval: jest.fn().mockRejectedValue(new Error('popup failed')),
      showOmniaApproval: jest.fn(),
    });

    expect(await port.request<boolean>({
      method: 'totem_signTransaction',
      origin: ORIGIN,
      params: { unsignedHex: UNSIGNED_HEX, inputAddresses: ['MxOne'] },
    })).toBe(false);
  });
});
