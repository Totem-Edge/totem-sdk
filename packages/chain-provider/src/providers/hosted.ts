/**
 * HostedProvider — wraps Axia REST + RPC API endpoints.
 *
 * Endpoint map (all require x-api-key header):
 *   GET  /v1/wallet/utxos/:address  — coin list  (totem-shared key)
 *   POST /v1/wallet/rpc             — Minima RPC commands (totem-shared key)
 *   POST /api/meg/postminedtxn      — broadcast mined TxPoW (no auth required)
 *
 * For dApp developers using custom project API keys the `/v1/wallet/*` routes
 * require x-api-key: 'totem-shared'. Use the apiKey config option accordingly.
 */

import { mapMinimaTransaction, sameCoinId } from './transaction.js';
import { ChainUnavailableError } from '../errors.js';
import type {
  ChainStateProvider,
  ChainTransaction,
  CoinsQuery,
  Coin,
  MMRProof,
  ChainTip,
  TokenInfo,
  TokenSearchQuery,
  BroadcastResult,
} from '../types.js';

export interface HostedProviderConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}

function sanitizeRpcParam(value: string, name: string): string {
  if (value.length > 1024) {
    throw new Error(`RPC parameter ${name} exceeds maximum length (1024)`);
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`RPC parameter ${name} contains control characters`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`RPC parameter ${name} is empty after trimming`);
  }
  return trimmed;
}

export class HostedProvider implements ChainStateProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(config: HostedProviderConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    if (!this.baseUrl.startsWith('https://')) {
      throw new Error('HostedProvider requires HTTPS — credentials sent via x-api-key header');
    }
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs ?? 30_000;
  }

  private async fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          'x-api-key': this.apiKey,
          'Content-Type': 'application/json',
          ...((init?.headers as Record<string, string>) ?? {}),
        },
      });
      if (!res.ok) {
        throw new Error(`HostedProvider HTTP ${res.status} for ${path}`);
      }
      return res.json() as Promise<T>;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Send a Minima command to POST /v1/wallet/rpc.
   * Returns the `response` field of the Minima envelope.
   */
  private async rpc<T = any>(command: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/v1/wallet/rpc`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'text/plain',
          'x-api-key': this.apiKey,
        },
        body: command,
      });
      if (!res.ok) throw new Error(`HostedProvider RPC "${command}" HTTP ${res.status}`);
      const json = await res.json() as { status?: boolean; response?: T; error?: string };
      if (json.status === false) throw new Error(`RPC "${command}" failed: ${json.error ?? 'unknown'}`);
      return json.response as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Get coins (UTXOs) for an address.
   * Maps GET /v1/wallet/utxos/:address → Coin[].
   */
  async getCoins(query: CoinsQuery): Promise<Coin[]> {
    if (!query.address && !query.coinId) return [];

    if (query.coinId) {
      const coin = await this.getCoin(query.coinId);
      return coin ? [coin] : [];
    }

    const data = await this.fetchJson<{ utxos?: any[] }>(
      `/v1/wallet/utxos/${encodeURIComponent(query.address!)}`,
    );
    const raw = data.utxos ?? [];

    return raw
      .filter((u: any) => {
        if (query.tokenId && u.tokenid !== query.tokenId) return false;
        if (query.sendable !== undefined && !!u.spent !== !query.sendable) return false;
        return true;
      })
      .map((u: any): Coin => ({
        // R3-DEP-1: do not stamp the queried identity onto a response that did
        // not carry one. An absent address must stay absent so the caller's
        // owner check can reject it.
        coinid:      u.coinid ?? u.id ?? '',
        amount:      String(u.amount ?? '0'),
        address:     u.address ?? '',
        miniaddress: u.miniaddress,
        tokenid:     u.tokenid ?? '0x00',
        token:       u.token,
        storestate:  u.storestate,
        state:       u.state,
        spent:       !!u.spent,
        mmrentry:    u.mmrentry,
        created:     u.created,
      }));
  }

  async getCoin(coinId: string): Promise<Coin | null> {
    try {
      const clean = sanitizeRpcParam(coinId, 'coinId');
      const coins = await this.rpc<any[]>(`coins coinid:${clean}`);
      const u = Array.isArray(coins) ? coins[0] : null;
      if (!u) return null;
      const upstreamId = typeof u.coinid === 'string' ? u.coinid : '';
      // R3-DEP-1: a reply for a different coin is not the requested coin.
      if (upstreamId && !sameCoinId(upstreamId, coinId)) return null;
      return {
        coinid:      upstreamId,
        amount:      String(u.amount ?? '0'),
        address:     u.address ?? '',
        miniaddress: u.miniaddress,
        tokenid:     u.tokenid ?? '0x00',
        token:       u.token,
        storestate:  u.storestate,
        state:       u.state,
        spent:       !!u.spent,
        mmrentry:    u.mmrentry,
        created:     u.created,
      };
    } catch {
      return null;
    }
  }

  /**
   * Get MMR proof for a coin via Minima `coinproof` RPC command.
   */
  async getProof(coinId: string): Promise<MMRProof> {
    const clean = sanitizeRpcParam(coinId, 'coinId');
    const data = await this.rpc<any>(`coinproof coinid:${clean}`);
    // R3-DEP-1: the proof's identity comes from the reply, not the request.
    const upstreamId = typeof data?.coinid === 'string' ? data.coinid : '';
    return { coinid: upstreamId, data };
  }

  /**
   * Get the chain tip.
   *
   * The old implementation posted the raw `status` command to
   * `/v1/wallet/rpc`, which the current Axia API rejects with HTTP 400
   * (that route accepts only `txpow_getHistory`/`minima_coins` JSON-RPC).
   * The public portfolio route already returns the live `chainTip`; use it
   * with the burn address so no wallet-specific data is required.
   */
  async getTip(): Promise<ChainTip> {
    const burnAddress = `0x${'0'.repeat(64)}`;
    const data = await this.fetchJson<{ chainTip?: number | null; mmrBlock?: number | null }>(
      `/v1/portfolio/${burnAddress}`,
    );
    return {
      block: data.chainTip ?? 0,
      hash:  '',
    };
  }

  /**
   * Full transaction body by TxPoW id (OMN-074).
   *
   * Axia proxies Minima commands through `/v1/wallet/rpc` (the same route
   * `coinproof` and `tokens` use). If the hosted build does not expose `txpow`
   * on that route, this returns null and callers must fail closed; the
   * address-scoped `txpow_getHistory` route is not sufficient to prove that a
   * specific coin was created by a specific transaction.
   */
  async getTransaction(txpowid: string): Promise<ChainTransaction | null> {
    let raw: unknown;
    try {
      const clean = sanitizeRpcParam(txpowid, 'txpowid');
      raw = await this.rpc<unknown>(`txpow txpowid:${clean}`);
    } catch (error) {
      throw new ChainUnavailableError('transaction lookup', { cause: error });
    }
    return mapMinimaTransaction(txpowid, raw);
  }

  /**
   * Get token info via Minima `tokens tokenid:X` RPC command.
   */
  async getToken(tokenId: string): Promise<TokenInfo> {
    const clean = sanitizeRpcParam(tokenId, 'tokenId');
    const data = await this.rpc<any[]>(`tokens tokenid:${clean}`);
    const t = Array.isArray(data) ? data[0] : data;
    if (!t) throw new Error(`Token not found: ${tokenId}`);
    return this._mapToken(t);
  }

  /**
   * Search tokens via Minima `tokens` RPC command, then filter client-side.
   */
  async searchTokens(query: TokenSearchQuery): Promise<TokenInfo[]> {
    const data = await this.rpc<any[]>('tokens');
    const all: any[] = Array.isArray(data) ? data : [];
    return all
      .filter((t: any) => {
        if (t.tokenid === '0x00') return false; // skip native Minima
        if (query.name) {
          const n = typeof t.name === 'object' ? (t.name?.name ?? '') : String(t.name ?? '');
          if (!n.toLowerCase().includes(query.name.toLowerCase())) return false;
        }
        return true;
      })
      .slice(query.offset ?? 0, query.limit ? (query.offset ?? 0) + query.limit : undefined)
      .map(this._mapToken);
  }

  async getTokensByCreator(address: string): Promise<TokenInfo[]> {
    return this.searchTokens({ creatorAddress: address });
  }

  /**
   * Broadcast a mined TxPoW hex.
   * Uses POST /api/meg/postminedtxn (the correct Axia MEG broadcast bridge).
   */
  async broadcastTxPoW(txpowHex: string): Promise<BroadcastResult> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let result: any;
      try {
        const res = await fetch(`${this.baseUrl}/api/meg/postminedtxn`, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: txpowHex }),
        });
        result = await res.json();
        if (!res.ok) return { success: false, message: `HTTP ${res.status}: ${result?.error ?? ''}` };
      } finally {
        clearTimeout(timer);
      }
      return { success: true, txpowid: result?.txpowid, message: result?.message };
    } catch (e) {
      return { success: false, message: String(e) };
    }
  }

  private _mapToken(t: any): TokenInfo {
    return {
      tokenid:     t.tokenid ?? '',
      name:        typeof t.name === 'object' ? t.name : { name: String(t.name ?? '') },
      total:       t.total,
      confirmed:   t.confirmed,
      sendable:    t.sendable,
      coins:       t.coins,
      script:      t.script,
      description: t.description,
    };
  }
}
