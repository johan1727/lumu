const { test, expect } = require('@playwright/test');

const MX = { personal_vip: { amount: 3900 }, personal_vip_annual: { amount: 39900 }, b2b: { amount: 19900 }, b2b_annual: { amount: 199900 } };
const none = { personal_vip: null, personal_vip_annual: null, b2b: null, b2b_annual: null };

async function open(page, region, plans, status = 200) {
    await page.addInitScript(() => localStorage.setItem('lumu_cookies', 'rejected'));
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.hostname !== '127.0.0.1') return route.abort();
        if (url.pathname === '/api/config') return route.fulfill({ json: { detectedCountry: region, supabaseUrl: '', supabaseAnonKey: '' } });
        if (url.pathname === '/api/stripe/plan-prices') return route.fulfill({ status, json: { plans } });
        if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
        return route.continue();
    });
    await page.goto(`/precios.html?region=${region}`);
}

test('Mexico shows the Stripe amount and says what is charged each year', async ({ page }) => {
    await open(page, 'MX', MX);
    await expect(page.locator('#vip-plan-price')).toHaveText('$39');
    await expect(page.locator('#btn-pricing-vip')).toBeEnabled();
    await page.locator('#btn-billing-toggle').click();
    await expect(page.locator('#vip-plan-price')).toHaveText('$33.25');
    await expect(page.locator('#vip-plan-caption')).toHaveText('Se cobran $399 MXN cada año');
    await page.waitForTimeout(400);
    const [track, dot] = [await page.locator('#btn-billing-toggle').boundingBox(), await page.locator('#billing-toggle-dot').boundingBox()];
    expect(dot.x + dot.width).toBeLessThanOrEqual(track.x + track.width);
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/precios-${test.info().project.name}.png`, fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('the United States page is in English and cannot sell without a USD price', async ({ page }) => {
    await open(page, 'US', none);
    await expect(page.locator('#vip-plan-price')).toHaveText('Not available yet');
    await expect(page.locator('#btn-pricing-vip')).toBeDisabled();
    await expect(page.locator('#btn-pricing-b2b')).toBeDisabled();
    await expect(page.locator('main')).not.toContainText(/Cancela|Pago|búsquedas|MXN|usuarios/);
});

test('a failed price lookup blocks the purchase in Spanish', async ({ page }) => {
    await open(page, 'MX', {}, 503);
    await expect(page.locator('#vip-plan-price')).toHaveText('No disponible');
    await expect(page.locator('#btn-pricing-vip')).toBeDisabled();
});

test('a subscriber can cancel from the profile and undo it', async ({ page }) => {
    await page.addInitScript(() => { localStorage.setItem('lumu_region_override', 'MX'); localStorage.setItem('lumu_onboarding_v3', 'done'); localStorage.setItem('lumu_cookies', 'rejected'); });
    let ending = false; const sent = [];
    await page.route('**/*', async route => {
        const request = route.request(); const url = new URL(request.url());
        if (url.hostname !== '127.0.0.1') return route.abort();
        if (url.pathname === '/api/config') return route.fulfill({ json: { detectedCountry: 'MX', supabaseUrl: '', supabaseAnonKey: '' } });
        if (url.pathname === '/api/stripe/subscription') {
            if (request.method() === 'POST') { const { renew } = request.postDataJSON(); sent.push(renew); ending = !renew; }
            return route.fulfill({ json: { active: true, cancelAtPeriodEnd: ending, currentPeriodEnd: '2027-01-20T12:00:00.000Z' } });
        }
        if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { deals: [], products: [], coupons: [], suggestions: [] } });
        return route.continue();
    });
    await page.goto('/');
    await page.waitForFunction(() => typeof window.openProfileModal === 'function');
    await page.evaluate(() => {
        const q = { select: () => q, eq: () => q, single: async () => ({ data: { is_premium: true, plan: 'personal_vip' } }), maybeSingle: async () => ({ data: { monthly_searches: 3 } }) };
        window.supabaseClient = { from: () => q, auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } };
        window.openProfileModal({ id: 'u1', email: 'prueba@example.com' });
    });
    const button = page.locator('#btn-subscription');
    await expect(button).toHaveText('Cancelar suscripción');
    page.once('dialog', dialog => dialog.dismiss());
    await button.click();
    expect(sent).toEqual([]);
    page.once('dialog', dialog => dialog.accept());
    await button.click();
    await expect(page.locator('#subscription-text')).toContainText('Conservas tu plan hasta el 20 de enero de 2027');
    await expect(button).toHaveText('Reactivar suscripción');
    await button.click();
    await expect(button).toHaveText('Cancelar suscripción');
    expect(sent).toEqual([false, true]);
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/perfil-${test.info().project.name}.png` });
});

test('a failed payment offers to pay, and a failed load offers to try again', async ({ page }) => {
    await page.addInitScript(() => { localStorage.setItem('lumu_region_override', 'MX'); localStorage.setItem('lumu_onboarding_v3', 'done'); localStorage.setItem('lumu_cookies', 'rejected'); });
    let down = true;
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.hostname !== '127.0.0.1') return route.abort();
        if (url.pathname === '/api/config') return route.fulfill({ json: { detectedCountry: 'MX', supabaseUrl: '', supabaseAnonKey: '' } });
        if (url.pathname === '/api/stripe/plan-prices') return route.fulfill({ status: 503, json: { plans: {} } });
        if (url.pathname === '/api/stripe/subscription') return down
            ? route.fulfill({ status: 502, json: {} })
            : route.fulfill({ json: { active: true, pastDue: true, payUrl: 'https://invoice.stripe.com/i/1', cancelAtPeriodEnd: false } });
        if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { deals: [], products: [], coupons: [], suggestions: [] } });
        return route.continue();
    });
    await page.goto('/');
    await page.waitForFunction(() => typeof window.openProfileModal === 'function');
    // With no price from Stripe the home page must not state one.
    await expect(page.locator('#pricing-title')).not.toContainText('$');
    await page.evaluate(() => {
        const q = { select: () => q, eq: () => q, single: async () => ({ data: { is_premium: false, plan: 'free' } }), maybeSingle: async () => ({ data: null }) };
        window.supabaseClient = { from: () => q, auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } };
        window.openProfileModal({ id: 'u1', email: 'prueba@example.com' });
    });
    await expect(page.locator('#btn-subscription')).toHaveText('Reintentar');
    await expect(page.locator('#subscription-pay')).toBeHidden();
    down = false;
    await page.locator('#btn-subscription').click();
    await expect(page.locator('#subscription-text')).toContainText('Tu último pago falló');
    await expect(page.locator('#subscription-pay')).toHaveAttribute('href', 'https://invoice.stripe.com/i/1');
    await expect(page.locator('#subscription-pay')).toBeVisible();
    await expect(page.locator('#btn-subscription')).toHaveText('Cancelar suscripción');
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/pago-${test.info().project.name}.png` });
});
