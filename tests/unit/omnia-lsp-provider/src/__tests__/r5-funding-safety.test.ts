import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OmniaLspManifest } from '@totemsdk/omnia-lsp';
import {
  createOmniaLspProvider,
  evaluateOpenRequest,
} from '../index';

const VECTORS = join(__dirname, '../../../../../packages/omnia-lsp/test-vectors');
function manifest(): OmniaLspManifest {
  return JSON.parse(readFileSync(join(VECTORS, 'manifest.valid.json'), 'utf8')) as OmniaLspManifest;
}
const baseRequest = {
  providerId: 'prov-moka-launch-1',
  consumerAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  consumerPartyId: 'party-consumer-1',
  consumerPublicKeyDigest: `0x${'55'.repeat(32)}`,
  consumerSettlementAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  tokenId: '0x00',
  localAmount: '100',
  remoteAmount: '400',
  direction: 'both' as const,
};

describe('R5 LSP funding-source reconciliation', () => {
  it('charges provider-funded consumer balance against availableProviderFunds', () => {
    const req = { ...baseRequest };
    const withoutCredit = evaluateOpenRequest(manifest(), req, {
      availableProviderFunds: '450',
      providerFundsConsumerBalance: false,
    });
    expect(withoutCredit.allowed).toBe(true);
    const withCredit = evaluateOpenRequest(manifest(), req, {
      availableProviderFunds: '450',
      providerFundsConsumerBalance: true,
    });
    expect(withCredit.allowed).toBe(false);
  });

  it('does not reserve redeemable capacity after FUNDING_PUBLISHED', async () => {
    const host = {
      openChannel: jest.fn(async () => ({
        success: false,
        outcome: 'published' as const,
        published: true,
        errorCode: 'FUNDING_PUBLISHED',
        error: 'funding transaction published but acknowledgement failed',
      })),
    };
    const provider = createOmniaLspProvider({
      manifest: manifest(),
      host,
      signQuote: () => '0xsigned',
      verifyQuoteSignature: () => true,
      requireConsumerBinding: false,
    });
    const quote = await provider.quote({ ...baseRequest, remoteAmount: '100' });
    const first = await provider.openQuote(quote, '0xcoin');
    expect(first.success).toBe(false);
    expect((first as { outcome?: string }).outcome).toBe('published');
    const second = await provider.openQuote(quote, '0xcoin');
    expect(second.success).toBe(false);
    expect(String((second as { errorCode?: string }).errorCode)).toMatch(/ALREADY_CONSUMED/);
    expect(host.openChannel).toHaveBeenCalledTimes(1);
  });

  it('does not release capacity for an unknown host outcome', async () => {
    const host = {
      openChannel: jest.fn(async () => ({
        success: false,
        outcome: 'unknown' as const,
        error: 'connection reset',
        errorCode: 'HOST_OPEN_FAILED',
      })),
    };
    const provider = createOmniaLspProvider({
      manifest: manifest(),
      host,
      signQuote: () => '0xsigned',
      verifyQuoteSignature: () => true,
      requireConsumerBinding: false,
    });
    const quote = await provider.quote({ ...baseRequest, remoteAmount: '100' });
    expect((await provider.openQuote(quote, '0xcoin')).success).toBe(false);
    const second = await provider.openQuote(quote, '0xcoin');
    expect(second.success).toBe(false);
    expect(String((second as { errorCode?: string }).errorCode)).toMatch(/ALREADY_CONSUMED/);
    expect(host.openChannel).toHaveBeenCalledTimes(1);
  });
});
