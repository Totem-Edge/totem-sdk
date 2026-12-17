/**
 * Exact decimal token totals for dApp transaction outputs.
 *
 * Uses BigInt-backed decimal arithmetic (never floating point) so approvals,
 * permission checks, and transaction recording agree on every output amount.
 */

export interface DAppTokenTotal {
  tokenId: string;
  amount: string;
}

interface ExactAmount {
  units: bigint;
  scale: number;
}

const NON_NEGATIVE_DECIMAL = /^\d+(?:\.\d+)?$/;

function parseExactAmount(value: string): ExactAmount | null {
  if (typeof value !== 'string' || !NON_NEGATIVE_DECIMAL.test(value)) return null;
  const [wholePart, fracPart = ''] = value.split('.');
  const units = BigInt(wholePart + fracPart);
  return { units, scale: fracPart.length };
}

function addExactAmounts(a: ExactAmount, b: ExactAmount): ExactAmount {
  if (a.scale === b.scale) {
    return { units: a.units + b.units, scale: a.scale };
  }
  if (a.scale < b.scale) {
    return {
      units: a.units * (10n ** BigInt(b.scale - a.scale)) + b.units,
      scale: b.scale,
    };
  }
  return {
    units: a.units + b.units * (10n ** BigInt(a.scale - b.scale)),
    scale: a.scale,
  };
}

function formatExactAmount(amount: ExactAmount): string {
  if (amount.units === 0n) return '0';
  if (amount.scale === 0) return amount.units.toString();
  const padded = amount.units.toString().padStart(amount.scale + 1, '0');
  const whole = padded.slice(0, padded.length - amount.scale);
  const frac = padded.slice(padded.length - amount.scale).replace(/0+$/, '');
  return frac.length > 0 ? `${whole}.${frac}` : whole;
}

export interface TokenTotalsResult {
  ok: boolean;
  totals?: DAppTokenTotal[];
  error?: string;
}

export function computeExactTokenTotals(
  outputs: Array<{ amount: string; tokenId?: string }>
): TokenTotalsResult {
  const tokenTotals = new Map<string, ExactAmount>();
  for (let i = 0; i < outputs.length; i++) {
    const output = outputs[i];
    const parsedAmount = parseExactAmount(output.amount);
    if (!parsedAmount) {
      return { ok: false, error: `outputs[${i}].amount must be a non-negative decimal string` };
    }
    const tokenId = output.tokenId || '0x00';
    const existing = tokenTotals.get(tokenId);
    tokenTotals.set(tokenId, existing ? addExactAmounts(existing, parsedAmount) : parsedAmount);
  }
  const totals: DAppTokenTotal[] = [];
  for (const [tokenId, total] of tokenTotals.entries()) {
    totals.push({ tokenId, amount: formatExactAmount(total) });
  }
  return { ok: true, totals };
}
