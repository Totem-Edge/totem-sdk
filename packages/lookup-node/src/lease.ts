/**
 * LeaseCoordinator — server-side WOTS lease coordination.
 *
 * Bridges the lookup protocol LEASE_RESERVE / LEASE_COMMIT / LEASE_BURN
 * messages to a LocalLeaseProvider from @totemsdk/wots-lease.
 *
 * Issues signed LeaseCertificates on successful reservations.
 * Uses the StorageAdapter from config (or in-memory if omitted) for the
 * wots-lease journal; SQLite-level persistence for the lookup-node layer is
 * handled by the LookupNode's SqliteStore (not needed here since wots-lease
 * already persists to its own StorageAdapter).
 */

import { LocalLeaseProvider } from '@totemsdk/wots-lease';
import {
  createPerAddressTreeKey,
  serializeTreeSignature,
  bytesToHex,
  sha3_256,
} from '@totemsdk/core';
import type { StorageAdapter } from '@totemsdk/core';
import type { TreeKey } from '@totemsdk/core';
import type {
  LeaseReserveMessage,
  LeaseCommitMessage,
  LeaseBurnMessage,
} from '@totemsdk/lookup-protocol';
import type { LeaseCertificate } from '@totemsdk/wots-lease';
import type { SendFn } from './handlers.js';
import type { LeaseConfig } from './types.js';

// ---------------------------------------------------------------------------
// In-memory StorageAdapter (fallback when no external storage is configured)
// ---------------------------------------------------------------------------

class MemoryStorageAdapter implements StorageAdapter {
  private _store = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | null> {
    return (this._store.get(key) as T) ?? null;
  }
  async set<T>(key: string, value: T): Promise<void> {
    this._store.set(key, value);
  }
  async remove(key: string): Promise<boolean> {
    return this._store.delete(key);
  }
  async clear(): Promise<void> {
    this._store.clear();
  }
  async keys(): Promise<string[]> {
    return [...this._store.keys()];
  }
  async has(key: string): Promise<boolean> {
    return this._store.has(key);
  }
}

// ---------------------------------------------------------------------------
// LeaseCoordinator
// ---------------------------------------------------------------------------

export class LeaseCoordinator {
  private readonly _provider: LocalLeaseProvider;
  private _initialized = false;
  private _nodeId: string;
  /** RFC-032: post-quantum (WOTS/TreeKey) node identity for cert issuance. */
  private _nodeKey?: TreeKey;
  private _signFn?: (data: Uint8Array) => Uint8Array;
  /** Track burned reservations to reject commit-after-burn */
  private readonly _burnedReservations = new Set<string>();
  /** treeId → authorised controller public key hex */
  private readonly _treeOwners = new Map<string, string>();
  /** reservationId → controller public key hex */
  private readonly _reservationOwners = new Map<string, string>();

  constructor(nodeId: string, config: LeaseConfig) {
    const storage: StorageAdapter = config.storage ?? new MemoryStorageAdapter();
    this._provider = new LocalLeaseProvider(storage);
    this._nodeId = nodeId;
  }

  /**
   * Register a tree as owned by a specific authenticated controller.
   * Called on first LEASE_RESERVE for a tree, or externally during setup.
   */
  registerTreeOwner(treeId: string, controllerPublicKeyHex: string): void {
    const existing = this._treeOwners.get(treeId);
    if (existing && existing !== controllerPublicKeyHex) {
      throw new Error(`Tree ${treeId} is already owned by ${existing.slice(0, 16)}…`);
    }
    this._treeOwners.set(treeId, controllerPublicKeyHex);
  }

  /**
   * Verify that a controller is authorised to operate on a tree.
   * If the tree has no registered owner, the first controller to reserve it becomes the owner.
   */
  private _authoriseTree(treeId: string, controllerPublicKeyHex: string): void {
    const existing = this._treeOwners.get(treeId);
    if (!existing) {
      this._treeOwners.set(treeId, controllerPublicKeyHex);
      return;
    }
    if (existing !== controllerPublicKeyHex) {
      throw new Error(`Tree ${treeId} is owned by ${existing.slice(0, 16)}…, not ${controllerPublicKeyHex.slice(0, 16)}…`);
    }
  }

  private _authoriseReservation(reservationId: string, controllerPublicKeyHex: string): void {
    const existing = this._reservationOwners.get(reservationId);
    if (!existing) {
      this._reservationOwners.set(reservationId, controllerPublicKeyHex);
      return;
    }
    if (existing !== controllerPublicKeyHex) {
      throw new Error(`Reservation ${reservationId} is owned by ${existing.slice(0, 16)}…, not ${controllerPublicKeyHex.slice(0, 16)}…`);
    }
  }

  async initialize(): Promise<void> {
    if (this._initialized) return;
    await this._provider.initialize();
    // RFC-032: derive a post-quantum (WOTS/TreeKey) node identity for cert
    // issuance. The seed is derived from the node id so certs are verifiable
    // against the published node identity; production deployments persist the
    // use counter via @totemsdk/wots-lease (see RFC-032 §9 Q1).
    try {
      const seed = sha3_256(new TextEncoder().encode(`lookup-node-identity:${this._nodeId}`));
      const treeKey = createPerAddressTreeKey(seed, 0);
      this._nodeKey = treeKey;
      this._nodeId = bytesToHex(treeKey.getPublicKey());
      this._signFn = (data: Uint8Array) => {
        const digest = sha3_256(data);
        return serializeTreeSignature(treeKey.sign(digest));
      };
    } catch {
      // Identity construction failed — certs will have placeholder sig
    }
    this._initialized = true;
  }

  private async _issueCertificate(
    reservationId: string,
    treeId: string,
    expiresAt: number,
    indices: { addressIndex: number; l1: number; l2: number },
    binding: {
      branchId?: string;
      deviceId?: string;
      purpose?: string;
      payloadHash?: string;
    } = {},
  ): Promise<LeaseCertificate> {
    const issuedAt = Date.now();
    const cert: LeaseCertificate = {
      reservationId,
      treeId,
      indices,
      ...(binding.branchId !== undefined ? { branchId: binding.branchId } : {}),
      ...(binding.deviceId !== undefined ? { deviceId: binding.deviceId } : {}),
      ...(binding.purpose !== undefined ? { purpose: binding.purpose } : {}),
      ...(binding.payloadHash !== undefined ? { payloadHash: binding.payloadHash } : {}),
      issuedBy: this._nodeId,
      issuedAt,
      expiresAt,
      signature: '',
    };

    if (this._signFn) {
      const certBytes = new TextEncoder().encode(
        JSON.stringify({ ...cert, signature: undefined }),
      );
      const sigBytes = await this._signFn(certBytes);
      cert.signature = Array.from(sigBytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
    return cert;
  }

  async handleReserve(msg: LeaseReserveMessage, sendFn: SendFn, controllerPublicKeyHex?: string): Promise<void> {
    if (!this._initialized) await this.initialize();
    try {
      if (controllerPublicKeyHex) {
        this._authoriseTree(msg.payload.treeId, controllerPublicKeyHex);
      }
      const reservation = msg.payload.indices
        ? await this._provider.reserveSpecificKeyUse(
            {
              treeId: msg.payload.treeId,
              branchId: msg.payload.branchId,
              deviceId: msg.payload.deviceId,
              ttlMs: msg.payload.ttlMs,
              payloadHash: msg.payload.payloadHash,
              purpose: msg.payload.purpose,
            },
            msg.payload.indices,
          )
        : await this._provider.reserveKeyUse({
            treeId: msg.payload.treeId,
            branchId: msg.payload.branchId,
            deviceId: msg.payload.deviceId,
            ttlMs: msg.payload.ttlMs,
            payloadHash: msg.payload.payloadHash,
            purpose: msg.payload.purpose,
          });

      if (controllerPublicKeyHex) {
        this._reservationOwners.set(reservation.reservationId, controllerPublicKeyHex);
      }

      const cert = await this._issueCertificate(
        reservation.reservationId,
        msg.payload.treeId,
        reservation.expiresAt,
        reservation.indices,
        {
          ...(msg.payload.branchId !== undefined ? { branchId: msg.payload.branchId } : {}),
          ...(msg.payload.deviceId !== undefined ? { deviceId: msg.payload.deviceId } : {}),
          ...(msg.payload.purpose !== undefined ? { purpose: msg.payload.purpose } : {}),
          ...(msg.payload.payloadHash !== undefined ? { payloadHash: msg.payload.payloadHash } : {}),
        },
      );

      sendFn({
        type: 'LEASE_RESPONSE',
        version: 1,
        id: msg.id,
        payload: {
          action: 'reserved',
          reservation: { ...reservation, certificate: cert },
          certificate: cert,
        },
      });
    } catch (err) {
      sendFn({
        type: 'ERROR',
        version: 1,
        id: msg.id,
        payload: { code: 'LEASE_RESERVE_FAILED', message: String(err), requestId: msg.id },
      });
    }
  }

  async handleCommit(msg: LeaseCommitMessage, sendFn: SendFn, controllerPublicKeyHex?: string): Promise<void> {
    if (!this._initialized) await this.initialize();
    if (controllerPublicKeyHex) {
      this._authoriseReservation(msg.payload.reservationId, controllerPublicKeyHex);
    }
    if (this._burnedReservations.has(msg.payload.reservationId)) {
      sendFn({
        type: 'ERROR',
        version: 1,
        id: msg.id,
        payload: { code: 'LEASE_COMMIT_FAILED', message: 'reservation already burned', requestId: msg.id },
      });
      return;
    }
    try {
      await this._provider.commitKeyUse(msg.payload.reservationId, msg.payload.txId);
      sendFn({
        type: 'LEASE_RESPONSE',
        version: 1,
        id: msg.id,
        payload: { action: 'committed' },
      });
    } catch (err) {
      sendFn({
        type: 'ERROR',
        version: 1,
        id: msg.id,
        payload: { code: 'LEASE_COMMIT_FAILED', message: String(err), requestId: msg.id },
      });
    }
  }

  async handleBurn(msg: LeaseBurnMessage, sendFn: SendFn, controllerPublicKeyHex?: string): Promise<void> {
    if (!this._initialized) await this.initialize();
    if (controllerPublicKeyHex) {
      this._authoriseReservation(msg.payload.reservationId, controllerPublicKeyHex);
    }
    try {
      await this._provider.burnReservation(msg.payload.reservationId, msg.payload.reason);
      this._burnedReservations.add(msg.payload.reservationId);
      sendFn({
        type: 'LEASE_RESPONSE',
        version: 1,
        id: msg.id,
        payload: { action: 'burned' },
      });
    } catch (err) {
      sendFn({
        type: 'ERROR',
        version: 1,
        id: msg.id,
        payload: { code: 'LEASE_BURN_FAILED', message: String(err), requestId: msg.id },
      });
    }
  }
}
