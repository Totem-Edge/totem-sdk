/**
 * @module @totemsdk/core/token-amount
 *
 * Exact token amount handling across native MINIMA and custom tokens.
 *
 * Semantics:
 *   - Native MINIMA uses 44 decimal places (`MINIMA_DECIMALS`).
 *   - A token has its own `decimals` D (0..44).
 *   - A node/archive coin amount is the raw Minima backing text at 44
 *     decimals: `raw = displayTokenAmount × 10^(D - 44)`.
 *   - Therefore `decodeTokenAmount(raw, D) = raw × 10^(44 - D)`.
 *
 * Node/archive responses remain decimal text at 44 places for every asset;
 * do not treat a present decimal point as meaning "already display tokens",
 * and never fall back to 44 decimals for a custom token whose metadata is
 * missing. Callers must resolve and validate the token scale explicitly.
 */

import { MINIMA_DECIMALS, amountToAtoms, unscaledToAmount } from './amount.js';

export type TokenDecimalsInput = number | string | null | undefined;

export type TokenAmountErrorCode =
  | 'INVALID_TOKEN_DECIMALS'
  | 'TOKEN_DECIMALS_UNAVAILABLE'
  | 'INVALID_TOKEN_AMOUNT';

export class TokenAmountError extends Error {
  constructor(message: string, readonly code: TokenAmountErrorCode) {
    super(message);
    this.name = 'TokenAmountError';
  }
}

const DECIMAL_TEXT = /^\d*(?:\.\d*)?$/;

/** Native MINIMA token id (or an absent/zero token id). */
export function isNativeTokenId(tokenId: string | null | undefined): boolean {
  const value = (tokenId ?? '').trim().toLowerCase();
  return value === '' || /^(?:0x)?0*$/.test(value);
}

function parseDecimalsValue(value: unknown, tokenId: string): number {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > MINIMA_DECIMALS) {
      throw new TokenAmountError(
        `invalid decimals ${String(value)} for token ${tokenId}: expected an integer 0..${MINIMA_DECIMALS}`,
        'INVALID_TOKEN_DECIMALS',
      );
    }
    return value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d+$/.test(text)) {
      throw new TokenAmountError(
        `invalid decimals ${JSON.stringify(value)} for token ${tokenId}: expected an integer 0..${MINIMA_DECIMALS}`,
        'INVALID_TOKEN_DECIMALS',
      );
    }
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MINIMA_DECIMALS) {
      throw new TokenAmountError(
        `invalid decimals ${JSON.stringify(value)} for token ${tokenId}: expected an integer 0..${MINIMA_DECIMALS}`,
        'INVALID_TOKEN_DECIMALS',
      );
    }
    return parsed;
  }
  throw new TokenAmountError(
    `invalid decimals ${String(value)} for token ${tokenId}: expected a number or numeric string 0..${MINIMA_DECIMALS}`,
    'INVALID_TOKEN_DECIMALS',
  );
}

/**
 * Resolve a token's decimal places from candidate metadata.
 *
 * Native MINIMA always resolves to 44. For a custom token, the first supplied
 * non-empty candidate is validated (invalid metadata throws rather than being
 * silently skipped); no usable candidate throws `TOKEN_DECIMALS_UNAVAILABLE`.
 */
export function resolveTokenDecimals(
  tokenId: string | null | undefined,
  ...candidates: unknown[]
): number {
  if (isNativeTokenId(tokenId)) return MINIMA_DECIMALS;
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate === 'string' && candidate.trim() === '') continue;
    return parseDecimalsValue(candidate, tokenId ?? 'unknown');
  }
  throw new TokenAmountError(
    `token decimals unavailable for ${tokenId ?? 'unknown token'}`,
    'TOKEN_DECIMALS_UNAVAILABLE',
  );
}

/** Non-throwing variant for UI/response annotation: returns null when unavailable/invalid. */
export function tryResolveTokenDecimals(
  tokenId: string | null | undefined,
  ...candidates: unknown[]
): number | null {
  try {
    return resolveTokenDecimals(tokenId, ...candidates);
  } catch {
    return null;
  }
}

function requireDecimals(decimals: TokenDecimalsInput): number {
  if (decimals === undefined || decimals === null || (typeof decimals === 'string' && decimals.trim() === '')) {
    throw new TokenAmountError('token decimals unavailable', 'TOKEN_DECIMALS_UNAVAILABLE');
  }
  return parseDecimalsValue(decimals, 'unknown');
}

function parseDecimalToUnscaled(
  value: string,
  scale: number,
  label: string,
): bigint {
  if (typeof value !== 'string') {
    throw new TokenAmountError(`${label} must be a decimal string`, 'INVALID_TOKEN_AMOUNT');
  }
  const text = value.trim();
  if (!text || text === '.' || !DECIMAL_TEXT.test(text)) {
    throw new TokenAmountError(
      `${label} ${JSON.stringify(value)} is not a non-negative plain decimal string`,
      'INVALID_TOKEN_AMOUNT',
    );
  }
  const [wholeRaw = '0', fraction = ''] = text.split('.');
  const integerPart = wholeRaw || '0';
  if (fraction.length > scale) {
    const excess = fraction.slice(scale);
    if (/[1-9]/.test(excess)) {
      throw new TokenAmountError(
        `${label} ${JSON.stringify(value)} has more than ${scale} decimal place(s)`,
        'INVALID_TOKEN_AMOUNT',
      );
    }
  }
  const paddedFraction = fraction.slice(0, scale).padEnd(scale, '0');
  return BigInt(integerPart) * (10n ** BigInt(scale)) + BigInt(paddedFraction || '0');
}

/**
 * Decode a node/archive raw Minima backing amount (44-decimal text) to display
 * token units: `raw × 10^(44 - tokenDecimals)`.
 */
export function decodeTokenAmount(rawAmount: string, decimals: TokenDecimalsInput): string {
  const places = requireDecimals(decimals);
  let atoms: bigint;
  try {
    atoms = amountToAtoms(rawAmount);
  } catch (error) {
    throw new TokenAmountError(
      error instanceof Error ? error.message : String(error),
      'INVALID_TOKEN_AMOUNT',
    );
  }
  // Raw Minima atoms are the integer token unit count; display = atoms / 10^D.
  return unscaledToAmount(atoms, places);
}

/**
 * Encode display token units back to raw Minima backing text
 * (`display × 10^(tokenDecimals - 44)`). Rejects fractional precision finer
 * than the token's declared decimals.
 */
export function encodeTokenAmount(displayAmount: string, decimals: TokenDecimalsInput): string {
  const places = requireDecimals(decimals);
  const tokenAtoms = parseDecimalToUnscaled(displayAmount, places, 'token amount');
  return unscaledToAmount(tokenAtoms, MINIMA_DECIMALS);
}

/** Convert integer token units (atoms of the token) to display token units. */
export function tokenAtomsToDisplay(
  tokenAtoms: bigint | string,
  decimals: TokenDecimalsInput,
): string {
  const places = requireDecimals(decimals);
  let atoms: bigint;
  try {
    atoms = typeof tokenAtoms === 'bigint' ? tokenAtoms : BigInt(tokenAtoms);
  } catch {
    throw new TokenAmountError(`invalid token atoms ${JSON.stringify(tokenAtoms)}`, 'INVALID_TOKEN_AMOUNT');
  }
  if (typeof tokenAtoms === 'string' && !/^\d+$/.test(tokenAtoms.trim())) {
    throw new TokenAmountError(`invalid token atoms ${JSON.stringify(tokenAtoms)}`, 'INVALID_TOKEN_AMOUNT');
  }
  if (atoms < 0n) {
    throw new TokenAmountError(`token atoms must be non-negative, received ${atoms}`, 'INVALID_TOKEN_AMOUNT');
  }
  return unscaledToAmount(atoms, places);
}

/** Convert display token units to integer token units (`display × 10^D`). */
export function displayToTokenAtoms(displayAmount: string, decimals: TokenDecimalsInput): bigint {
  const places = requireDecimals(decimals);
  return parseDecimalToUnscaled(displayAmount, places, 'token amount');
}

export interface TokenAmountDescription {
  ok: boolean;
  rawAmount: string;
  tokenAmount?: string;
  tokenAtoms?: string;
  decimals?: number;
  error?: string;
  errorCode?: TokenAmountErrorCode;
}

/**
 * Describe a raw amount in all representations, reporting missing/invalid
 * metadata or malformed raw amounts explicitly instead of guessing 44.
 */
export function describeTokenAmount(
  rawAmount: string,
  decimals: TokenDecimalsInput,
): TokenAmountDescription {
  let places: number;
  try {
    places = requireDecimals(decimals);
  } catch (error) {
    return {
      ok: false,
      rawAmount,
      error: error instanceof Error ? error.message : String(error),
      errorCode: error instanceof TokenAmountError ? error.code : 'TOKEN_DECIMALS_UNAVAILABLE',
    };
  }
  try {
    const tokenAtoms = amountToAtoms(rawAmount);
    return {
      ok: true,
      rawAmount,
      tokenAmount: unscaledToAmount(tokenAtoms, places),
      tokenAtoms: tokenAtoms.toString(),
      decimals: places,
    };
  } catch (error) {
    return {
      ok: false,
      rawAmount,
      decimals: places,
      error: error instanceof Error ? error.message : String(error),
      errorCode: 'INVALID_TOKEN_AMOUNT',
    };
  }
}

export interface FormatTokenAmountOptions {
  /** Maximum fractional digits to display. Default: 8. */
  maxFractionDigits?: number;
  /** Minimum fractional digits to pad. Default: 0. */
  minFractionDigits?: number;
  /** Group the integer part in threes. Default: false. */
  groupThousands?: boolean;
}

/**
 * Presentation and rounding only — accepts **display token units** already
 * decoded with the token's decimals. Does not scale raw backing values.
 */
export function formatTokenAmount(
  displayAmount: string,
  options: FormatTokenAmountOptions = {},
): string {
  const text = displayAmount.trim();
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  if (!unsigned || !DECIMAL_TEXT.test(unsigned) || unsigned === '.') {
    throw new TokenAmountError(
      `display amount ${JSON.stringify(displayAmount)} is not a plain decimal string`,
      'INVALID_TOKEN_AMOUNT',
    );
  }
  const max = options.maxFractionDigits ?? 8;
  const min = options.minFractionDigits ?? 0;
  if (!Number.isInteger(max) || max < 0 || max > 100) {
    throw new TokenAmountError(`maxFractionDigits must be an integer 0..100`, 'INVALID_TOKEN_AMOUNT');
  }
  if (!Number.isInteger(min) || min < 0 || min > max) {
    throw new TokenAmountError(`minFractionDigits must be an integer 0..maxFractionDigits`, 'INVALID_TOKEN_AMOUNT');
  }
  const [wholeRaw = '0', fraction = ''] = unsigned.split('.');
  const whole = wholeRaw || '0';
  let scaled: bigint;
  if (max === 0) {
    const roundUp = fraction.length > 0 && fraction[0] >= '5';
    scaled = BigInt(whole) + (roundUp ? 1n : 0n);
  } else {
    const kept = fraction.slice(0, max).padEnd(max, '0');
    const next = fraction[max] ?? '';
    const roundUp = next >= '5';
    scaled = BigInt(whole) * (10n ** BigInt(max)) + BigInt(kept || '0') + (roundUp ? 1n : 0n);
  }
  let result = unscaledToAmount(scaled, max);
  if (min > 0) {
    const [integerPart, fractionalPart = ''] = result.split('.');
    const padded = fractionalPart.padEnd(min, '0');
    result = padded ? `${integerPart}.${padded}` : integerPart;
  }
  if (options.groupThousands) {
    const [integerPart, fractionalPart] = result.split('.');
    const sign = integerPart.startsWith('-') ? '-' : '';
    const digits = sign ? integerPart.slice(1) : integerPart;
    const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, '\u202F');
    result = `${sign}${grouped}${fractionalPart ? `.${fractionalPart}` : ''}`;
  }
  if (negative && result !== '0') return `-${result}`;
  return result;
}

/**
 * Convenience: decode raw backing amount with the token's decimals, then
 * apply presentation rounding. Use this at display boundaries so callers
 * cannot skip the raw→display step.
 */
export function formatRawTokenAmount(
  rawAmount: string,
  decimals: TokenDecimalsInput,
  options?: FormatTokenAmountOptions,
): string {
  return formatTokenAmount(decodeTokenAmount(rawAmount, decimals), options);
}
