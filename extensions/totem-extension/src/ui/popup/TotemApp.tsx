/**
 * AXIA TOTEM WALLET - TOTEM APP SHELL
 * Complete rebuild with flat totem design system
 */

import React, { useEffect, useState, useRef } from 'react';
import { TotemHeader, TotemNavigation, NavTab, SplashScreen } from '../components/organisms';
import { Typography } from '../components/atoms';
import { TotemOnboard } from './pages/TotemOnboard';
import { isDesignerMode } from '../../config/constants';
import { CONNECTION_STATUS_KEY, ConnectionState } from '../../core/connectivity';
import '../theme/axia-tokens.css';

// Import totem pages
import { TotemHome } from './pages/TotemHome';
import { TotemSend } from './pages/TotemSend';
import { TotemActivity } from './pages/TotemActivity';
import { TotemReceive } from './pages/TotemReceive';
import { TotemSettings } from './pages/TotemSettings';
import { TotemTokenDetail, TokenDetailData } from './pages/TotemTokenDetail';
import { TotemTxDetail } from './pages/TotemTxDetail';

// Import unlock modal components
import { UnlockProvider, useUnlock } from './contexts/UnlockContext';
import { UnlockModal } from './components/UnlockModal';
import { LockGate } from './components/LockGate';

// Import dev-only components
import { DebugPanel } from '../components/debug/DebugPanel';

function SessionExpiryDetector() {
  const { openUnlock, isOpen } = useUnlock();
  const hasTriggered = useRef(false);

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome?.runtime?.id) return;

    const checkSession = async () => {
      if (isOpen || hasTriggered.current) return;
      try {
        const response = await chrome.runtime.sendMessage({ method: 'wallet:getState' });
        const state = response?.result;
        if (state && state.locked === true && state.sessionExpired === true) {
          console.log('[SessionExpiryDetector] Session expired - showing unlock prompt');
          hasTriggered.current = true;
          openUnlock('Your wallet session expired. Please enter your password to continue.');
        }
      } catch (e) {
        // background not ready yet
      }
    };

    checkSession();
    const interval = setInterval(checkSession, 5000);

    const handleMessage = (msg: any) => {
      if (msg?.method === 'wallet:sessionExpired' && !isOpen && !hasTriggered.current) {
        console.log('[SessionExpiryDetector] Received session expired broadcast');
        hasTriggered.current = true;
        openUnlock('Your wallet session expired. Please enter your password to continue.');
      }
    };
    chrome.runtime.onMessage.addListener(handleMessage);

    return () => {
      clearInterval(interval);
      chrome.runtime.onMessage.removeListener(handleMessage);
    };
  }, [openUnlock, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      hasTriggered.current = false;
    }
  }, [isOpen]);

  // PandaPools fork: a click or key press in the wallet counts as use, which moves the auto-lock
  // time forward. Sent at most every 10 seconds. Merely leaving the window open does not count.
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome?.runtime?.id) return;
    let last = 0;
    const onUse = () => {
      const now = Date.now();
      if (now - last < 10_000) return;
      last = now;
      chrome.runtime.sendMessage({ method: 'wallet:activity' }).catch(() => undefined);
    };
    window.addEventListener('pointerdown', onUse, true);
    window.addEventListener('keydown', onUse, true);
    return () => {
      window.removeEventListener('pointerdown', onUse, true);
      window.removeEventListener('keydown', onUse, true);
    };
  }, []);

  return null;
}

export function TotemApp() {
  const [inited, setInited] = useState<boolean | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [selectedToken, setSelectedToken] = useState<TokenDetailData | null>(null);
  const [selectedTxId, setSelectedTxId] = useState<string | null>(null);
  const [sendToken, setSendToken] = useState<TokenDetailData | null>(null);
  const [showSplash, setShowSplash] = useState(true);
  const [accountAddress, setAccountAddress] = useState<string | undefined>();
  const [activeAccountIndex, setActiveAccountIndex] = useState<number>(0);
  const [walletAccounts, setWalletAccounts] = useState<{ address: string; index: number; name?: string }[]>([]);
  const [networkStatus, setNetworkStatus] = useState<'online' | 'offline'>('offline');
  const [wotsHealth, setWotsHealth] = useState<'healthy' | 'warning' | 'critical'>('healthy');

  // Deep links: the popup is a single page, so a transaction lives at
  // #/0x<txid>. Parsed on mount (survives refresh/shared links) and on
  // hashchange so the browser back button works.
  useEffect(() => {
    const parseHash = () => {
      const match = window.location.hash.match(/^#\/?(0x[0-9a-fA-F]{64})$/);
      if (match) {
        setSelectedTxId(match[1]);
        setActiveTab('tx-detail');
      }
    };
    parseHash();
    window.addEventListener('hashchange', parseHash);
    return () => window.removeEventListener('hashchange', parseHash);
  }, []);

  const openTransaction = (txpowid: string) => {
    setSelectedTxId(txpowid);
    setActiveTab('tx-detail');
    window.location.hash = `#/${txpowid}`;
  };

  const closeTransaction = () => {
    setSelectedTxId(null);
    setActiveTab('activity');
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  };

  useEffect(() => {
    console.log('[TotemApp] Initializing...');

    // Check if we're in extension context
    if (typeof chrome === 'undefined' || !chrome?.runtime?.id) {
      console.error('[TotemApp] Not in Chrome extension context!');
      setInited(false);
      setShowSplash(false);
      return;
    }

    // Extended timeout for MV3 service worker cold-start delays
    // Increased to 45s to handle case where service worker is busy with TreeKey generation
    // from an interrupted wallet setup (TreeKey takes ~40s)
    const timeout = setTimeout(async () => {
      console.warn('[TotemApp] Background communication timeout - checking storage directly');
      
      // Fallback: check storage directly instead of giving up
      try {
        const stored = await chrome.storage.local.getTyped('encryptedSeed');
        const hasWallet = !!(stored.encryptedSeed?.iv && stored.encryptedSeed?.ct);
        console.log(`[TotemApp] Storage fallback check: hasWallet=${hasWallet}`);
        setInited(hasWallet);
      } catch (e) {
        console.error('[TotemApp] Storage fallback failed:', e);
        setInited(false);
      }
      setShowSplash(false);
    }, 5000); // 5s timeout with storage fallback

    // Hide splash after delay for smooth UX
    const splashTimer = setTimeout(() => {
      setShowSplash(false);
    }, 1500);

    try {
      chrome.runtime.sendMessage(
        { method: 'ui:isInitialized', id: 'totem-popup-init' },
        (response) => {
          clearTimeout(timeout);
          console.log('[TotemApp] Background response:', response);

          if (chrome.runtime.lastError) {
            console.error('[TotemApp] Chrome runtime error:', chrome.runtime.lastError);
            // Fresh install or service worker not responding - show onboarding
            setInited(false);
          } else {
            const hasEncryptedSeed = !!response?.result?.ok;
            console.log(`[TotemApp] Encrypted seed exists: ${hasEncryptedSeed}`);
            setInited(hasEncryptedSeed);
            // NOTE: Address loading happens in the post-init effect (lines 92-99)
            // to ensure wallet is unlocked before calling wallet:getState
          }
        }
      );
    } catch (error) {
      clearTimeout(timeout);
      console.error('[TotemApp] Error sending message to background:', error);
      setInited(false);
    }

    return () => {
      clearTimeout(timeout);
      clearTimeout(splashTimer);
    };
  }, []);

  // Load wallet data when initialized (e.g., after onboarding completes)
  useEffect(() => {
    if (inited !== true || accountAddress) return;

    console.log('[TotemApp] Wallet initialized - loading active account and WOTS health...');
    let cancelled = false;

    const tryLoadActiveAccount = async () => {
      // Fast path: read from storage directly
      try {
        const stored = await chrome.storage.local.getTyped(['walletAddresses', 'selectedAccountIndex']);
        const accounts: { address: string; index: number; name?: string }[] = stored.walletAddresses || [];
        if (!cancelled && accounts.length > 0) {
          const idx = (stored.selectedAccountIndex as number) ?? 0;
          const safeIdx = Math.min(idx, accounts.length - 1);
          setWalletAccounts(accounts);
          setActiveAccountIndex(safeIdx);
          setAccountAddress(accounts[safeIdx].address);
          console.log(`[TotemApp] Active account #${safeIdx + 1}:`, accounts[safeIdx].address);
          return;
        }
      } catch (e) {
        console.warn('[TotemApp] Fast path storage read failed:', e);
      }

      // Fallback: background script with retries
      let retries = 0;
      const maxRetries = 8;
      const attemptBackground = async () => {
        if (cancelled) return;
        try {
          const response = await chrome.runtime.sendMessage({ method: 'wallet:getActiveAccount' });
          if (response?.account) {
            const idx = response.index ?? 0;
            // Also load full account list
            const stored2 = await chrome.storage.local.getTyped('walletAddresses');
            const accounts2: { address: string; index: number; name?: string }[] = stored2.walletAddresses || [];
            if (!cancelled) {
              setWalletAccounts(accounts2.length > 0 ? accounts2 : [response.account]);
              setActiveAccountIndex(idx);
              setAccountAddress(response.account.address);
              console.log(`[TotemApp] Background: active account #${idx + 1}:`, response.account.address);
            }
            return;
          }
        } catch (e) {
          console.warn('[TotemApp] Background getActiveAccount failed:', e);
        }
        retries++;
        if (retries < maxRetries && !cancelled) {
          setTimeout(attemptBackground, 500);
        }
      };
      attemptBackground();
    };

    tryLoadActiveAccount();
    loadWotsHealth();

    return () => { cancelled = true; };
  }, [inited, accountAddress]);

  useEffect(() => {
    console.log('[TotemApp] Setting up connection status monitoring...');

    chrome.storage.local.getTyped([CONNECTION_STATUS_KEY], (result) => {
      const connectionState = result[CONNECTION_STATUS_KEY] as ConnectionState | undefined;
      if (connectionState) {
        updateNetworkStatus(connectionState);
      }
    });

    const handleStorageChange = (changes: { [key: string]: chrome.storage.StorageChange }) => {
      if (changes[CONNECTION_STATUS_KEY]) {
        const newState = changes[CONNECTION_STATUS_KEY].newValue as ConnectionState;
        console.log('[TotemApp] Connection status changed:', newState.status);
        updateNetworkStatus(newState);
      }
    };

    chrome.storage.onChanged.addListener(handleStorageChange);

    const handleConnectionMessage = (msg: any) => {
      if (msg?.method === 'connection:statusChanged' && msg?.status) {
        console.log('[TotemApp] Connection status message:', msg.status.status);
        updateNetworkStatus(msg.status);
      }
    };

    chrome.runtime.onMessage.addListener(handleConnectionMessage);

    return () => {
      chrome.storage.onChanged.removeListener(handleStorageChange);
      chrome.runtime.onMessage.removeListener(handleConnectionMessage);
    };
  }, []);

  const updateNetworkStatus = (connectionState: ConnectionState) => {
    const isOnline = connectionState.status === 'online';
    setNetworkStatus(isOnline ? 'online' : 'offline');
    console.log(`[TotemApp] Network status updated: ${isOnline ? 'online' : 'offline'} (reason: ${connectionState.reason || 'none'})`);
  };

  // Switch active account — called by header account switcher
  const handleAccountSwitch = async (index: number) => {
    try {
      await chrome.runtime.sendMessage({ method: 'wallet:setActiveAccount', index });
      const stored = await chrome.storage.local.getTyped(['walletAddresses', 'selectedAccountIndex']);
      const accounts: { address: string; index: number; name?: string }[] = stored.walletAddresses || [];
      const safeIdx = Math.min(index, accounts.length - 1);
      setActiveAccountIndex(safeIdx);
      setAccountAddress(accounts[safeIdx]?.address ?? '');
    } catch (error) {
      console.error('[TotemApp] Failed to switch account:', error);
    }
  };

  // Called from Settings when a new address is added
  const handleAccountsUpdated = async () => {
    try {
      const stored = await chrome.storage.local.getTyped(['walletAddresses', 'selectedAccountIndex']);
      const accounts: { address: string; index: number; name?: string }[] = stored.walletAddresses || [];
      setWalletAccounts(accounts);
    } catch (e) {
      console.warn('[TotemApp] Failed to refresh accounts after add:', e);
    }
  };

  // Load WOTS health status from blockchain
  const loadWotsHealth = async () => {
    try {
      console.log('[TotemApp] Loading WOTS health...');
      
      const response = await chrome.runtime.sendMessage({
        method: 'wallet:getWotsHealth'
      });

      console.log('[TotemApp] WOTS health response:', response);

      if (response?.result?.health) {
        const health = response.result.health;
        console.log(`[TotemApp] ✓ WOTS health: ${health}`);
        setWotsHealth(health);
      } else {
        console.warn('[TotemApp] ⚠️ Invalid WOTS health response:', response);
      }
    } catch (error) {
      console.error('[TotemApp] ❌ Failed to load WOTS health:', error);
    }
  };

  // Splash Screen - shows before wallet init with full branding
  if (inited === null || showSplash) {
    return <SplashScreen isLoading={true} />;
  }

  // Onboarding
  if (!inited) {
    return <TotemOnboard onDone={() => setInited(true)} />;
  }

  // Main App. PandaPools fork: nothing of the wallet is shown while it is locked.
  return (
    <LockGate>
    <UnlockProvider>
      <div style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--bg-base)',
        color: 'var(--text-primary)',
        overflow: 'hidden',
      }}>
        {/* Header */}
        <TotemHeader
          accountAddress={accountAddress}
          activeAccountIndex={activeAccountIndex}
          accounts={walletAccounts}
          wotsHealth={wotsHealth}
          networkStatus={networkStatus}
          onAccountSwitch={handleAccountSwitch}
          onWotsClick={() => setActiveTab('settings')}
          onSettingsClick={() => setActiveTab('settings')}
        />

        {/* Content Area */}
        <main style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overflowX: 'hidden',
          paddingBottom: '72px',
        }}>
          {activeTab === 'home' && <TotemHome activeAccountAddress={accountAddress} onNavigate={setActiveTab} onSelectToken={(token) => { setSelectedToken(token); setActiveTab('token-detail'); }} />}
          {activeTab === 'send' && <TotemSend activeAccountIndex={activeAccountIndex} initialToken={sendToken} onTokenConsumed={() => setSendToken(null)} />}
          {activeTab === 'receive' && <TotemReceive accountAddress={accountAddress} accounts={walletAccounts} />}
          {activeTab === 'activity' && <TotemActivity activeAccountAddress={accountAddress} onSelectTx={openTransaction} />}
          {activeTab === 'tx-detail' && selectedTxId && <TotemTxDetail txpowid={selectedTxId} activeAccountAddress={accountAddress} onBack={closeTransaction} />}
          {activeTab === 'settings' && <TotemSettings onAccountsUpdated={handleAccountsUpdated} />}
          {activeTab === 'token-detail' && selectedToken && <TotemTokenDetail token={selectedToken} activeAccountAddress={accountAddress} onNavigate={setActiveTab} onSendToken={(token) => { setSendToken(token); setActiveTab('send'); }} onBack={() => setActiveTab('home')} />}
        </main>

        {/* Bottom Navigation */}
        <TotemNavigation
          activeTab={activeTab}
          onTabChange={(tab) => {
            if (tab === 'send') setSendToken(null);
            setActiveTab(tab);
          }}
        />

        {/* Unlock Modal - appears when wallet needs password */}
        <UnlockModal />

        {/* Detects session expiry and auto-triggers unlock modal */}
        <SessionExpiryDetector />

      </div>

      {/* Development-only tools */}
      {isDesignerMode() && (
        <>
          <DebugPanel />
        </>
      )}
    </UnlockProvider>
    </LockGate>
  );
}

