import { parseDecimalUnits, type OmniaLspOpenQuote } from '@totemsdk/omnia-lsp';
import type {
  OmniaLspChannelSettlementEvidence,
  OmniaLspHostCloseResult,
  OmniaLspHostOpenInput,
  OmniaLspHostOpenResult,
  OmniaLspProviderHost,
} from './provider.js';

export type OmniaHostHandler = (params: unknown) => Promise<unknown> | unknown;

export interface OmniaHostMethodMap {
  get(name: string): OmniaHostHandler | undefined;
}

/**
 * OMN-R5-03: explicit funding-source model for the reference LSP host.
 *
 * The channel is funded by one provider-wallet coin, so the provider fronts
 * the whole channel total. `provider-credit` and `provider-subsidy` are the
 * only modes that may leave a positive consumer balance without independent
 * consumer funding; `verified-external` requires an external payment verifier.
 */
export type OmniaLspHostFundingMode =
  | 'provider-funded-liquidity'
  | 'consumer-funded'
  | 'dual-funded'
  | 'provider-credit'
  | 'provider-subsidy'
  | 'verified-external';

export interface OmniaLspHostFundingAuthorization {
  /** How the consumer-side channel balance is funded. */
  mode: 'provider-credit' | 'provider-subsidy' | 'verified-external';
  /** Optional ceiling for provider-funded consumer balance (decimal units). */
  maxConsumerBalance?: string;
  /** Required for `verified-external`; must confirm the external payment. */
  verifyExternalPayment?: (input: {
    quote: OmniaLspOpenQuote;
    evidence: string;
  }) => boolean | Promise<boolean>;
}

export interface CreateOmniaHostProviderHostOptions {
  /** `createHostMethods(context)` map (or any Map-like handler registry). */
  methods: OmniaHostMethodMap | Map<string, OmniaHostHandler>;
  openMethod?: string;
  closeMethod?: string;
  /** Optional operation id prefix. Default: omnia-lsp. */
  operationIdPrefix?: string;
  /**
   * Explicit authorization for provider-wallet funding of the consumer-side
   * channel balance. Without it the adapter refuses to use a provider coin
   * covering the consumer allocation.
   */
  fundingAuthorization?: OmniaLspHostFundingAuthorization;
}

async function fundingContributionError(
  input: OmniaLspHostOpenInput,
  authorization?: OmniaLspHostFundingAuthorization,
): Promise<string | undefined> {
  const local = parseDecimalUnits(input.quote.localAmount);
  if (!local.ok) return `quote consumer amount is invalid: ${local.error}`;
  const remote = parseDecimalUnits(input.quote.remoteAmount);
  if (!remote.ok) return `quote provider amount is invalid: ${remote.error}`;
  if (local.units === 0n) return undefined;
  if (!authorization) {
    return (
      'provider host cannot fund the consumer channel balance without explicit '
      + 'credit/subsidy authorization or independently verified consumer funding'
    );
  }
  if (authorization.mode === 'verified-external') {
    if (!authorization.verifyExternalPayment) {
      return 'verified-external funding requires a verifyExternalPayment callback';
    }
    const evidence = input.externalPaymentEvidence;
    if (typeof evidence !== 'string' || evidence.trim().length === 0) {
      return 'verified-external funding requires externalPaymentEvidence';
    }
    let verified = false;
    try {
      verified = await authorization.verifyExternalPayment({ quote: input.quote, evidence });
    } catch {
      verified = false;
    }
    if (!verified) return 'external consumer funding evidence did not verify';
  }
  if (authorization.maxConsumerBalance !== undefined) {
    const cap = parseDecimalUnits(authorization.maxConsumerBalance, { allowZero: true });
    if (!cap.ok) return `funding authorization maxConsumerBalance: ${cap.error}`;
    if (local.units > cap.units) {
      return `consumer channel balance ${input.quote.localAmount} exceeds authorized provider-funded limit ${authorization.maxConsumerBalance}`;
    }
  }
  return undefined;
}

function handlerFor(
  methods: OmniaHostMethodMap | Map<string, OmniaHostHandler>,
  name: string,
): OmniaHostHandler | undefined {
  return typeof (methods as OmniaHostMethodMap).get === 'function'
    ? (methods as OmniaHostMethodMap).get(name)
    : undefined;
}

interface HostOpenResponse {
  success?: boolean;
  channelId?: string;
  fundingTxId?: string;
  error?: string;
  errorCode?: string;
  published?: boolean;
  retryable?: boolean;
}

interface HostCloseResponse {
  success?: boolean;
  error?: string;
  errorCode?: string;
  settlement?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * R2-LSP-3: normalise the settlement evidence a host method reports for a
 * close. This adapter only shapes the evidence — it never decides that it is
 * true. `closeChannel` binds the evidence to the channel id it was asked to
 * close, so a host cannot return evidence for a different channel, and the
 * provider facade still verifies the transaction against the chain before it
 * releases capacity. A malformed or absent settlement leaves the field off, so
 * the release fails closed.
 */
function closeEvidence(
  channelId: string,
  raw: unknown,
): OmniaLspChannelSettlementEvidence | undefined {
  if (!isRecord(raw)) return undefined;
  const settlementTxId = text(raw.settlementTxId);
  const confirmations = raw.confirmations;
  if (!settlementTxId) return undefined;
  if (typeof confirmations !== 'number' || !Number.isFinite(confirmations)) return undefined;
  return { channelId, settlementTxId, confirmations };
}

/**
 * Adapt an `omnia-host` method registry (`createHostMethods(context)`) to the
 * LSP provider host port.
 *
 * The quote is written from the consumer's perspective: `localAmount` is the
 * consumer side and `remoteAmount` is the provider side. The host is the provider,
 * so those sides are swapped when calling `totem_omniaOpenChannel`.
 */
export function createOmniaHostProviderHost(
  options: CreateOmniaHostProviderHostOptions,
): OmniaLspProviderHost {
  const openMethod = options.openMethod ?? 'totem_omniaOpenChannel';
  const closeMethod = options.closeMethod ?? 'totem_omniaCloseChannel';
  const prefix = options.operationIdPrefix ?? 'omnia-lsp';

  return {
    async openChannel({
      quote,
      fundingAddress,
      fundingCoinId,
      fundingPubkey,
      fundingScript,
      fundingCoinProofsHex,
      contestDelayBlocks,
      externalPaymentEvidence,
    }: OmniaLspHostOpenInput): Promise<OmniaLspHostOpenResult> {
      const handler = handlerFor(options.methods, openMethod);
      if (!handler) {
        return {
          success: false,
          outcome: 'rejected',
          error: `${openMethod} is not registered on this omnia-host`,
          errorCode: 'UNSUPPORTED',
        };
      }

      const contributionError = await fundingContributionError(
        {
          quote,
          fundingAddress,
          fundingCoinId,
          fundingPubkey,
          fundingScript,
          fundingCoinProofsHex,
          contestDelayBlocks,
          externalPaymentEvidence,
        },
        options.fundingAuthorization,
      );
      if (contributionError) {
        // Proven pre-broadcast refusal: host method is not invoked.
        return {
          success: false,
          outcome: 'rejected',
          error: contributionError,
          errorCode: 'FUNDING_CONTRIBUTION_UNVERIFIED',
        };
      }

      try {
        const result = (await handler({
          remotePartyId: quote.consumerPartyId,
          remotePublicKeyDigest: quote.consumerPublicKeyDigest,
          ...(quote.consumerSettlementAddress
            ? { remoteSettlementAddress: quote.consumerSettlementAddress }
            : {}),
          ...(quote.consumerTransportPubkey
            ? { remoteTransportPubkey: quote.consumerTransportPubkey }
            : {}),
          localAmount: quote.remoteAmount,
          remoteAmount: quote.localAmount,
          tokenId: quote.tokenId,
          ...(fundingAddress ? { fundingAddress } : {}),
          ...(fundingCoinId ? { fundingCoinId } : {}),
          ...(fundingPubkey ? { fundingPubkey } : {}),
          ...(fundingScript ? { fundingScript } : {}),
          ...(fundingCoinProofsHex !== undefined ? { fundingCoinProofsHex } : {}),
          ...(contestDelayBlocks !== undefined ? { contestDelayBlocks } : {}),
          operationId: `${prefix}-open-${quote.quoteId}`,
        })) as HostOpenResponse;

        // OMN-070: require explicit, operation-specific evidence. An undefined,
        // non-object, `{}` or error-only response is a failure, and success
        // without a channelId is not a successful open.
        if (!isRecord(result)) {
          return {
            success: false,
            outcome: 'unknown',
            error: `${openMethod} returned no structured result`,
            errorCode: 'HOST_PROTOCOL_ERROR',
          };
        }
        const channelId = text(result.channelId);
        if (result.success !== true) {
          const errorCode = text(result.errorCode) ?? 'HOST_OPEN_FAILED';
          const published = result.published === true || errorCode === 'FUNDING_PUBLISHED';
          return {
            success: false,
            outcome: published ? 'published' : 'unknown',
            ...(published ? { published: true, retryable: false } : {}),
            error: text(result.error) ?? `${openMethod} reported failure`,
            errorCode,
          };
        }
        if (!channelId) {
          return {
            success: false,
            outcome: 'unknown',
            error: `${openMethod} reported success without a channelId`,
            errorCode: 'HOST_PROTOCOL_ERROR',
          };
        }
        return {
          success: true,
          outcome: 'confirmed',
          channelId,
          ...(text(result.fundingTxId) ? { fundingTxId: text(result.fundingTxId)! } : {}),
        };
      } catch (error) {
        // A host call exception cannot prove that nothing was broadcast (the
        // channel may exist and only the response failed). Keep it unknown.
        return {
          success: false,
          outcome: 'unknown',
          error: error instanceof Error ? error.message : String(error),
          errorCode: 'HOST_OPEN_FAILED',
        };
      }
    },

    async closeChannel(channelId: string): Promise<OmniaLspHostCloseResult> {
      const handler = handlerFor(options.methods, closeMethod);
      if (!handler) {
        return {
          success: false,
          error: `${closeMethod} is not registered on this omnia-host`,
          errorCode: 'UNSUPPORTED',
        };
      }

      try {
        const result = (await handler({
          channelId,
          operationId: `${prefix}-close-${channelId}`,
        })) as HostCloseResponse;
        // OMN-070: an undefined or malformed close response is not a success.
        if (!isRecord(result) || result.success !== true) {
          return {
            success: false,
            error: isRecord(result) && text(result.error)
              ? text(result.error)!
              : `${closeMethod} did not confirm the close`,
            errorCode: isRecord(result) && text(result.errorCode)
              ? text(result.errorCode)!
              : 'HOST_CLOSE_FAILED',
          };
        }
        // R2-LSP-3: pass settlement evidence through when the host reports it.
        // Only the facade's verifier decides whether it proves the close.
        const settlement = closeEvidence(channelId, result.settlement);
        return {
          success: true,
          ...(settlement ? { settlement } : {}),
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
          errorCode: 'HOST_CLOSE_FAILED',
        };
      }
    },
  };
}
