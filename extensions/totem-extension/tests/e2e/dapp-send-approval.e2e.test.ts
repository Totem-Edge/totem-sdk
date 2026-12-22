import {
  test,
  expect,
  TEST_MNEMONIC,
  TEST_PASSWORD,
  waitForOnboarding,
  chooseAxiaProvider,
} from './fixtures';
import type { BrowserContext, Page } from '@playwright/test';

const DAPP_ORIGIN = 'http://dapp.test';

async function importWallet(page: Page): Promise<void> {
  await waitForOnboarding(page);
  await chooseAxiaProvider(page);

  await page.getByRole('button', { name: /IMPORT EXISTING WALLET/i }).click();
  await expect(page.getByText(/IMPORT.*WALLET/i)).toBeVisible({ timeout: 10000 });

  const words = TEST_MNEMONIC.split(' ');
  const wordInputs = page.locator('input[type="text"]');
  const inputCount = await wordInputs.count();

  if (inputCount >= 24) {
    for (let i = 0; i < 24; i++) {
      await wordInputs.nth(i).fill(words[i]);
      await page.waitForTimeout(30);
    }
  } else {
    const textarea = page.locator('textarea');
    if ((await textarea.count()) > 0) {
      await textarea.fill(TEST_MNEMONIC);
    } else {
      await page
        .locator('input[placeholder*="seed"], input[placeholder*="phrase"], input[placeholder*="mnemonic"]')
        .fill(TEST_MNEMONIC);
    }
  }

  const continueButton = page.getByRole('button', { name: /CONTINUE|NEXT|IMPORT/i });
  await expect(continueButton).toBeEnabled({ timeout: 5000 });
  await continueButton.click();

  await expect(page.locator('input[type="password"]').first()).toBeVisible({ timeout: 10000 });
  const passwordInputs = page.locator('input[type="password"]');
  await passwordInputs.first().fill(TEST_PASSWORD);
  await passwordInputs.nth(1).fill(TEST_PASSWORD);

  const finishButton = page.getByRole('button', { name: /CREATE|FINISH|COMPLETE|IMPORT/i });
  await expect(finishButton).toBeEnabled({ timeout: 5000 });
  await finishButton.click();

  const home = page.locator('[data-testid="home-balance"], .balance-display');
  const minima = page.getByText(/MINIMA/i);
  await expect(home.or(minima).first()).toBeVisible({ timeout: 180000 });
}

async function waitForProvider(page: Page): Promise<void> {
  await expect
    .poll(async () => page.evaluate(() => Boolean((window as any).__totemProvider)), { timeout: 15000 })
    .toBe(true);
}

async function startRequest(
  page: Page,
  key: string,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  await page.evaluate(
    ({ key, method, params }) => {
      const w = window as any;
      const provider = w.__totemProvider;
      if (!provider) throw new Error('Totem provider was not announced');
      delete w[`${key}Result`];
      provider
        .request({ method, params })
        .then((result: unknown) => {
          w[`${key}Result`] = { ok: true, result };
        })
        .catch((error: Error) => {
          w[`${key}Result`] = { ok: false, error: error.message };
        });
    },
    { key, method, params },
  );
}

async function waitForRequestResult(page: Page, key: string): Promise<any> {
  await expect
    .poll(async () => page.evaluate((k) => Boolean((window as any)[`${k}Result`]), key), {
      timeout: 20000,
    })
    .toBe(true);
  return page.evaluate((k) => (window as any)[`${k}Result`], key);
}

async function openApprovalPopup(
  context: BrowserContext,
  trigger: () => Promise<void>,
  urlSuffix: string,
): Promise<Page> {
  let popupPromise = context.waitForEvent('page', { timeout: 15000 });
  await trigger();

  for (let attempt = 0; attempt < 3; attempt++) {
    const popup = await popupPromise;
    await popup.waitForURL((url) => url.href.includes(urlSuffix) || url.href.includes('/unlock.html'), {
      timeout: 15000,
    });
    const href = popup.url();

    if (href.includes(urlSuffix)) {
      await popup.waitForLoadState('domcontentloaded');
      return popup;
    }

    // Session may have locked while the extension page was closed; unlock and
    // wait for the original approval popup to open next.
    if (href.includes('/unlock.html')) {
      const passwordInput = popup.locator('input[type="password"]');
      await expect(passwordInput).toBeVisible({ timeout: 10000 });
      await passwordInput.fill(TEST_PASSWORD);
      popupPromise = context.waitForEvent('page', { timeout: 15000 });
      await popup.getByRole('button', { name: 'UNLOCK', exact: true }).click();
    }
  }

  throw new Error(`Approval popup ${urlSuffix} did not open`);
}

test.describe('dApp send approval hardening (browser)', () => {
  test('shows every multi-output on the approval popup and records nothing when rejected', async ({
    context,
    popupPage,
  }) => {
    test.setTimeout(300000);

    await importWallet(popupPage);
    await popupPage.close();

    await context.route(`${DAPP_ORIGIN}/**`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><head><title>dapp</title></head><body><h1>dapp</h1></body></html>',
      });
    });

    const dappPage = await context.newPage();
    await dappPage.addInitScript(() => {
      (window as any).__totemProvider = null;
      window.addEventListener('totem:announce', (event) => {
        const detail = (event as CustomEvent).detail;
        if (detail && detail.provider) (window as any).__totemProvider = detail.provider;
      });
    });
    await dappPage.goto(`${DAPP_ORIGIN}/`);
    await waitForProvider(dappPage);

    // 1. Connect the dApp through the real connect approval popup.
    const connectPopup = await openApprovalPopup(
      context,
      () => startRequest(dappPage, '__connect', 'TOTEM_CONNECT', {}),
      '/connect.html',
    );
    await expect(connectPopup.getByText(DAPP_ORIGIN, { exact: true })).toBeVisible({ timeout: 10000 });
    const connectButton = connectPopup.getByRole('button', { name: 'CONNECT', exact: true });
    await expect(connectButton).toBeVisible({ timeout: 10000 });
    if (await connectButton.isDisabled()) {
      await connectPopup.getByText('#0', { exact: true }).click();
    }
    await connectButton.click();

    const connectResult = await waitForRequestResult(dappPage, '__connect');
    expect(connectResult.ok).toBe(true);
    expect(connectResult.result.connected).toBe(true);
    const connectedAddress: string = connectResult.result.address;
    expect(connectedAddress).toMatch(/^Mx/);

    // 2. Grant transaction permission through the real permissions popup.
    const permissionsPopup = await openApprovalPopup(
      context,
      () =>
        startRequest(dappPage, '__grant', 'TOTEM_GRANT_TX_PERMISSION', {
          config: {
            allowedIntents: ['send'],
            expiresInDays: 30,
            tokenLimits: [
              {
                tokenId: '0x00',
                tokenSymbol: 'MINIMA',
                maxAmountPerTx: '100',
                maxDailyAmount: '1000',
              },
            ],
          },
        }),
      '/approval/permissions.html',
    );
    await expect(permissionsPopup.locator('#origin')).toHaveText(DAPP_ORIGIN);
    await expect(permissionsPopup.locator('#intent-table')).toContainText('send');
    await permissionsPopup.locator('#approve-btn').click();

    const grantResult = await waitForRequestResult(dappPage, '__grant');
    expect(grantResult).toMatchObject({ ok: true, result: { success: true } });

    // 3. Request a multi-output send and verify every output is displayed on
    // the real tx approval popup, then reject it.
    const txPopup = await openApprovalPopup(
      context,
      () =>
        startRequest(dappPage, '__send', 'TOTEM_SEND_TRANSACTION', {
          request: {
            version: 1,
            intent: 'send',
            outputs: [
              { address: connectedAddress, amount: '1' },
              { address: connectedAddress, amount: '2.5' },
            ],
          },
        }),
      '/approval/tx.html',
    );

    const truncatedAddress = `${connectedAddress.slice(0, 12)}...${connectedAddress.slice(-8)}`;
    await expect(txPopup.locator('#origin')).toHaveText(DAPP_ORIGIN);
    await expect(txPopup.locator('#amount')).toHaveText('3.5');
    await expect(txPopup.getByText('Outputs (2)')).toBeVisible();
    await expect(txPopup.getByText(`#0 ${truncatedAddress}`)).toBeVisible();
    await expect(txPopup.getByText(`#1 ${truncatedAddress}`)).toBeVisible();
    await expect(txPopup.getByText('1 MINIMA', { exact: true })).toBeVisible();
    await expect(txPopup.getByText('2.5 MINIMA', { exact: true })).toBeVisible();

    await txPopup.locator('#reject-btn').click();

    const sendResult = await waitForRequestResult(dappPage, '__send');
    expect(sendResult).toMatchObject({
      ok: true,
      result: {
        success: false,
        error: 'Transaction rejected by user',
        errorCode: 'USER_REJECTED',
      },
    });

    // 4. Rejection must not record a transaction against the site's limits.
    await startRequest(dappPage, '__permissions', 'TOTEM_GET_TX_PERMISSIONS', {});
    const permissionsResult = await waitForRequestResult(dappPage, '__permissions');
    expect(permissionsResult.ok).toBe(true);
    expect(permissionsResult.result).toHaveLength(1);
    expect(permissionsResult.result[0]).toMatchObject({
      origin: DAPP_ORIGIN,
      permissions: { totalTransactions: 0 },
    });
  });
});
