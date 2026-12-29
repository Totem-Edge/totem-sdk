/**
 * PandaPools fork: a full lock screen for the wallet popup.
 *
 * Upstream showed balances, addresses and history while the wallet was locked and asked for the
 * password only at a send. This gate renders nothing of the wallet until the background reports
 * it unlocked. It hides the wallet from someone looking at the screen; the addresses are still
 * stored unencrypted by the extension, so it is not protection against reading Chrome's files.
 */
import React, { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Typography, Button, Card } from '../../components/atoms';
import '../../theme/axia-tokens.css';
import { gateStateFromResponse } from '../../../core/autoLock';

type GateState = 'unknown' | 'locked' | 'unlocked';

const POLL_MS = 2000;

export function LockGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<GateState>('unknown');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const failures = useRef(0);
  const current = useRef<GateState>('unknown');
  current.current = state;

  const refresh = useCallback(async () => {
    try {
      const response = await chrome.runtime.sendMessage({ method: 'wallet:getState' });
      failures.current = 0;
      setState(gateStateFromResponse(response));
    } catch {
      // The background did not answer. Do not show the wallet on a guess: one missed answer is
      // tolerated while already unlocked, anything more shows the lock screen.
      failures.current += 1;
      if (current.current !== 'unlocked' || failures.current >= 2) setState('locked');
    }
  }, []);

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome?.runtime?.id) {
      setState('locked');
      return;
    }
    refresh();
    const interval = setInterval(refresh, POLL_MS);
    const onMessage = (msg: any) => {
      if (msg?.method === 'wallet:sessionExpired') setState('locked');
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => {
      clearInterval(interval);
      chrome.runtime.onMessage.removeListener(onMessage);
    };
  }, [refresh]);

  const unlock = useCallback(async () => {
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await chrome.runtime.sendMessage({ method: 'wallet:unlock', params: [password] });
      if (response?.ok && response?.result === true) {
        setPassword('');
        await refresh();
      } else if (response?.error) {
        setError(response.error.message || response.error || 'Unlock failed');
      } else {
        setError('Invalid password');
      }
    } catch (e: any) {
      setError(e?.message || 'Failed to unlock wallet');
    }
    setBusy(false);
  }, [password, busy, refresh]);

  if (state === 'unlocked') return <>{children}</>;

  if (state === 'unknown') {
    return <div style={{ width: '100%', height: '100%', background: 'var(--bg-base)' }} />;
  }

  return (
    <div style={{
      width: '100%',
      height: '100%',
      background: 'var(--bg-base)',
      color: 'var(--text-primary)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 'var(--space-2)',
      boxSizing: 'border-box',
    }}>
      <Card style={{
        width: '100%',
        maxWidth: '320px',
        background: 'var(--bg-surface)',
        border: '2px solid var(--border-default)',
      }}>
        <div style={{ marginBottom: 'var(--space-2)' }}>
          <Typography variant="h3" color="accent">
            WALLET LOCKED
          </Typography>
          <Typography variant="caption" color="muted" style={{ display: 'block', marginTop: 'var(--space-1)' }}>
            Enter your password to see and use your wallet.
          </Typography>
        </div>

        {error && (
          <div style={{
            padding: 'var(--space-1)',
            marginBottom: 'var(--space-2)',
            background: 'rgba(255, 107, 107, 0.1)',
            border: '1px solid var(--error)',
            borderRadius: '4px',
          }}>
            <Typography variant="caption" color="danger">
              {error}
            </Typography>
          </div>
        )}

        <div style={{ marginBottom: 'var(--space-2)' }}>
          <Typography variant="caption" color="muted" uppercase style={{ marginBottom: 'var(--space-1)', display: 'block' }}>
            Password
          </Typography>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') unlock(); }}
            placeholder="Enter your wallet password"
            autoFocus
            disabled={busy}
            style={{
              width: '100%',
              padding: 'var(--space-1-5)',
              background: 'var(--bg-base)',
              border: '2px solid var(--border-default)',
              color: 'var(--text-primary)',
              fontFamily: 'var(--font-mono)',
              fontSize: 'var(--text-sm)',
              outline: 'none',
              boxSizing: 'border-box',
            }}
          />
        </div>

        <Button variant="primary" onClick={unlock} disabled={!password || busy} style={{ width: '100%' }}>
          {busy ? 'UNLOCKING...' : 'UNLOCK'}
        </Button>
      </Card>
    </div>
  );
}
