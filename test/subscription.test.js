// Money paths: price selection, double purchase and self-service cancellation.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.STRIPE_SECRET_KEY = 'sk_test_unit';
delete process.env.STRIPE_US_VIP_PRICE_ID;

const state = { rows: [], subs: {}, price: null, checkouts: [], updates: [], lookups: [] };
const stripe = {
    prices: { retrieve: async () => state.price },
    checkout: { sessions: { create: async (args) => { state.checkouts.push(args); return { id: 'cs_1', url: 'https://checkout.stripe.com/x' }; } } },
    subscriptions: {
        retrieve: async (id) => { if (!state.subs[id]) throw Object.assign(new Error('gone'), { code: 'resource_missing' }); return state.subs[id]; },
        update: async (id, patch) => { state.updates.push([id, patch]); return Object.assign(state.subs[id], patch); }
    }
};
const supabase = {
    from() {
        const q = { filters: {} };
        const api = {
            select: () => api, update: () => api, order: () => api,
            eq: (k, v) => { q.filters[k] = v; return api; }, in: () => api,
            limit: async () => { state.lookups.push(q.filters.user_id); return { data: state.rows.filter(r => r.user_id === q.filters.user_id), error: null }; },
            then: (ok) => ok({ data: null, error: null })
        };
        return api;
    }
};
const mock = (id, exports) => { require.cache[id] = { id, filename: id, loaded: true, exports }; };
mock(require.resolve('stripe'), () => stripe);
mock(path.resolve(__dirname, '../src/config/supabase.js'), supabase);
const controller = require('../src/controllers/stripeController');

const call = async (handler, req) => {
    const res = { code: 200, setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await handler({ userId: 'u1', body: {}, query: {}, protocol: 'https', get: () => 'lumu.test', ...req }, res);
    return res;
};
const sub = (id, patch = {}) => ({ id, status: 'active', cancel_at_period_end: false, items: { data: [{ current_period_end: 1800000000 }] }, ...patch });

beforeEach(() => Object.assign(state, {
    rows: [], subs: {}, checkouts: [], updates: [], lookups: [],
    price: { active: true, currency: 'mxn', unit_amount: 3900, recurring: { interval: 'month', interval_count: 1 } }
}));

test('a new customer in Mexico reaches checkout', async () => {
    const res = await call(controller.createCheckoutSession, { body: { plan: 'personal_vip', country: 'MX' } });
    assert.equal(res.code, 200);
    assert.equal(state.checkouts.length, 1);
});

test('US checkout stays closed without a USD price and never falls back to pesos', async () => {
    const res = await call(controller.createCheckoutSession, { body: { plan: 'personal_vip', country: 'US' } });
    assert.equal(res.code, 409);
    assert.equal(state.checkouts.length, 0);
});

test('a price in the wrong currency is refused', async () => {
    state.price.currency = 'usd';
    const res = await call(controller.createCheckoutSession, { body: { plan: 'personal_vip', country: 'MX' } });
    assert.equal(res.code, 409);
    assert.equal(state.checkouts.length, 0);
});

test('someone who already pays cannot be charged twice', async () => {
    state.rows = [{ user_id: 'u1', stripe_subscription_id: 'sub_1' }];
    state.subs.sub_1 = sub('sub_1');
    const res = await call(controller.createCheckoutSession, { body: { plan: 'b2b', country: 'MX' } });
    assert.equal(res.code, 409);
    assert.equal(state.checkouts.length, 0);
});

test('someone whose plan is already ending can choose another', async () => {
    state.rows = [{ user_id: 'u1', stripe_subscription_id: 'sub_1' }];
    state.subs.sub_1 = sub('sub_1', { cancel_at_period_end: true });
    const res = await call(controller.createCheckoutSession, { body: { plan: 'personal_vip', country: 'MX' } });
    assert.equal(res.code, 200);
});

test('cancel keeps access until the period ends, and can be undone', async () => {
    state.rows = [{ user_id: 'u1', stripe_subscription_id: 'sub_1' }];
    state.subs.sub_1 = sub('sub_1');
    let res = await call(controller.setSubscriptionRenewal, { body: { renew: false } });
    assert.deepEqual(state.updates.at(-1), ['sub_1', { cancel_at_period_end: true }]);
    assert.equal(res.body.cancelAtPeriodEnd, true);
    assert.equal(res.body.currentPeriodEnd, new Date(1800000000000).toISOString());
    res = await call(controller.setSubscriptionRenewal, { body: { renew: true } });
    assert.deepEqual(state.updates.at(-1), ['sub_1', { cancel_at_period_end: false }]);
    assert.equal(res.body.cancelAtPeriodEnd, false);
});

test('a request cannot name another person\'s subscription', async () => {
    state.rows = [{ user_id: 'victim', stripe_subscription_id: 'sub_victim' }];
    state.subs.sub_victim = sub('sub_victim');
    const res = await call(controller.setSubscriptionRenewal, { body: { renew: false, subscription_id: 'sub_victim', userId: 'victim' } });
    assert.equal(res.code, 404);
    assert.equal(state.updates.length, 0);
    assert.deepEqual(state.lookups, ['u1']);
});

test('the renewing subscription is the one offered for cancellation', async () => {
    state.rows = [{ user_id: 'u1', stripe_subscription_id: 'sub_old' }, { user_id: 'u1', stripe_subscription_id: 'sub_gone' }, { user_id: 'u1', stripe_subscription_id: 'sub_new' }];
    state.subs.sub_old = sub('sub_old', { cancel_at_period_end: true });
    state.subs.sub_new = sub('sub_new');
    await call(controller.setSubscriptionRenewal, { body: { renew: false } });
    assert.equal(state.updates[0][0], 'sub_new');
});

test('signed-out visitors and malformed requests are refused', async () => {
    assert.equal((await call(controller.getSubscription, { userId: null })).code, 401);
    assert.equal((await call(controller.setSubscriptionRenewal, { body: {} })).code, 400);
    assert.deepEqual((await call(controller.getSubscription, {})).body, { active: false });
});
