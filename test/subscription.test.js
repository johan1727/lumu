// Money paths, against a small in-memory Stripe and database: what is sold, who
// has access, and that nobody is charged twice.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.STRIPE_SECRET_KEY = 'sk_test_unit';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_unit';
delete process.env.STRIPE_US_VIP_PRICE_ID;

let db, st;
const missing = () => Object.assign(new Error('gone'), { code: 'resource_missing' });
const stripe = {
    prices: { retrieve: async () => { if (st.priceError) throw st.priceError; return st.price; } },
    customers: {
        retrieve: async (id) => { if (!st.customers[id]) throw missing(); return st.customers[id]; },
        create: async (args, { idempotencyKey }) => {
            const id = st.keys[idempotencyKey] ||= `cus_${Object.keys(st.keys).length + 1}`;
            return st.customers[id] ||= { id, ...args };
        }
    },
    checkout: { sessions: {
        create: async (args) => { const s = { id: `cs_${st.sessions.length + 1}`, url: 'https://checkout.stripe.com/x', status: 'open', ...args }; st.sessions.push(s); return s; },
        list: async ({ customer, status }) => ({ data: st.sessions.filter(s => s.customer === customer && s.status === status) }),
        expire: async (id) => { st.sessions.find(s => s.id === id).status = 'expired'; }
    } },
    subscriptions: {
        retrieve: async (id) => { if (st.down) throw new Error('stripe down'); if (!st.subs[id]) throw missing(); return st.subs[id]; },
        list: async ({ customer }) => ({ data: Object.values(st.subs).filter(s => s.customer === customer && s.status !== 'canceled') }),
        update: async (id, patch) => Object.assign(st.subs[id], patch),
        cancel: async (id) => Object.assign(st.subs[id], { status: 'canceled' })
    },
    invoices: { retrieve: async (id) => st.invoices[id], voidInvoice: async (id) => Object.assign(st.invoices[id], { status: 'void' }) },
    webhooks: { constructEvent: (body) => body }
};
const supabase = {
    from(table) {
        const rows = db[table] ||= [];
        let action = 'select', payload, single = false, max = Infinity;
        const tests = [];
        const run = () => {
            if (db.fail === `${table}.${action}`) return { data: null, error: { message: 'db down', code: 'X' } };
            if (action === 'insert' || action === 'upsert') {
                const old = action === 'upsert' && rows.find(r => r.stripe_subscription_id === payload.stripe_subscription_id);
                if (old) Object.assign(old, payload); else rows.unshift({ ...payload });
                return { data: null, error: null };
            }
            const hit = rows.filter(r => tests.every(t => t(r))).slice(0, max);
            if (action === 'update') hit.forEach(r => Object.assign(r, payload));
            return { data: single ? hit[0] || null : hit, error: null };
        };
        const api = {
            select: () => api, order: () => api, limit: (n) => { max = n; return api; }, maybeSingle: () => { single = true; return api; },
            update: (v) => { action = 'update'; payload = v; return api; }, insert: (v) => { action = 'insert'; payload = v; return api; },
            upsert: (v) => { action = 'upsert'; payload = v; return api; },
            eq: (k, v) => { tests.push(r => r[k] === v); return api; }, ilike: (k, v) => { tests.push(r => String(r[k]).toLowerCase() === v); return api; },
            not: (k, _op, list) => { tests.push(r => !list.includes(`"${r[k]}"`)); return api; },
            then: (ok, no) => Promise.resolve().then(run).then(ok, no)
        };
        return api;
    }
};
const mock = (id, exports) => { require.cache[id] = { id, filename: id, loaded: true, exports }; };
mock(require.resolve('stripe'), () => stripe);
mock(path.resolve(__dirname, '../src/config/supabase.js'), supabase);
const controller = require('../src/controllers/stripeController');

const call = async (handler, req) => {
    const res = { code: 200, setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, send() { return this; } };
    await handler({ userId: 'u1', userEmail: 'a@b.co', headers: { 'stripe-signature': 's' }, body: {}, query: {}, protocol: 'https', get: () => 'lumu.test', ...req }, res);
    return res;
};
let n = 0;
const event = (type, object) => call(controller.handleWebhook, { body: { id: `evt_${++n}`, type, data: { object } } });
const buy = (plan = 'personal_vip', country = 'MX') => call(controller.createCheckoutSession, { body: { plan, country } });
const renew = (value) => call(controller.setSubscriptionRenewal, { body: { renew: value } });
const sub = (id, plan = 'personal_vip', patch = {}) => (st.subs[id] = {
    id, created: Object.keys(st.subs).length + 1, customer: 'cus_old', status: 'active', cancel_at_period_end: false, metadata: { plan, country: 'MX' },
    items: { data: [{ current_period_end: 1800000000, price: { id: 'p', currency: 'mxn' } }] }, ...patch
});
// A subscription our table already knows about.
const held = (id, plan, patch) => { db.subscriptions.unshift({ user_id: 'u1', stripe_subscription_id: id, stripe_customer_id: 'cus_old', status: 'active' }); return sub(id, plan, patch); };
const paid = (id) => event('checkout.session.completed', { id: `cs_${id}`, mode: 'subscription', client_reference_id: 'u1', subscription: id, customer: 'cus_old', amount_total: 3900, currency: 'mxn' });
const profile = () => db.profiles[0];

beforeEach(() => {
    db = { profiles: [{ id: 'u1', email: 'a@b.co', is_premium: false, plan: 'free' }], subscriptions: [] };
    st = { subs: {}, customers: { cus_old: { id: 'cus_old' } }, keys: {}, sessions: [], invoices: {}, price: { active: true, currency: 'mxn', unit_amount: 3900, recurring: { interval: 'month', interval_count: 1 } } };
});

test('US checkout stays closed without a USD price, and a wrong currency is refused', async () => {
    assert.equal((await buy('personal_vip', 'US')).code, 409);
    st.price.currency = 'usd';
    assert.equal((await buy()).code, 409);
    assert.equal(st.sessions.length, 0);
});

test('opening a second checkout closes the first one', async () => {
    assert.equal((await buy()).code, 200);
    assert.equal((await buy('b2b')).code, 200);
    assert.deepEqual(st.sessions.map(s => s.status), ['expired', 'open']);
    assert.equal(st.sessions[0].customer, st.sessions[1].customer);
});

test('someone who pays, or owes, cannot start another purchase', async () => {
    held('sub_1');
    assert.equal((await buy('b2b')).code, 409);
    Object.assign(st.subs.sub_1, { status: 'past_due', cancel_at_period_end: true });
    assert.equal((await buy('b2b')).code, 409);
    assert.equal(st.sessions.length, 0);
});

test('a payment our table has not seen yet also blocks a second purchase', async () => {
    held('sub_ended', 'personal_vip', { status: 'canceled' });
    sub('sub_seconds_ago');
    assert.equal((await buy()).code, 409);
});

test('someone whose plan is already ending can choose another', async () => {
    held('sub_1', 'personal_vip', { cancel_at_period_end: true });
    assert.equal((await buy()).code, 200);
});

test('a payment gives access, and a retry of the event finishes the job once', async () => {
    sub('sub_1', 'b2b');
    db.fail = 'profiles.update';
    assert.equal((await paid('sub_1')).code, 500);
    db.fail = null;
    assert.equal((await paid('sub_1')).code, 200);
    assert.equal(db.subscriptions.length, 1);
    assert.deepEqual([profile().is_premium, profile().plan], [true, 'b2b']);
});

test('two plans paid at once leave only the last one renewing', async () => {
    held('sub_1');
    sub('sub_2', 'personal_vip_annual');
    await paid('sub_2');
    assert.equal(st.subs.sub_1.cancel_at_period_end, true);
    assert.equal(st.subs.sub_2.cancel_at_period_end, false);
});

test('a late event for a plan that is ending does not stop the current one', async () => {
    held('sub_new');
    sub('sub_old', 'personal_vip', { cancel_at_period_end: true });
    await paid('sub_old');
    assert.equal(st.subs.sub_new.cancel_at_period_end, false);
});

test('two purchase events in either order keep the same plan', async () => {
    held('sub_1'); held('sub_2');
    await Promise.all([paid('sub_2'), paid('sub_1')]);
    assert.deepEqual([st.subs.sub_1.cancel_at_period_end, st.subs.sub_2.cancel_at_period_end], [true, false]);
});

test('an end date set in the Stripe dashboard counts as ending and can be undone', async () => {
    held('sub_1', 'personal_vip', { cancel_at: 1790000000 });
    const res = await call(controller.getSubscription, {});
    assert.deepEqual([res.body.cancelAtPeriodEnd, res.body.currentPeriodEnd], [true, new Date(1790000000000).toISOString()]);
    assert.equal((await renew(true)).body.cancelAtPeriodEnd, false);
});

test('opening the profile repairs a paid plan and leaves a gifted one alone', async () => {
    Object.assign(profile(), { is_premium: true, plan: 'b2b' });
    await call(controller.getSubscription, {});
    assert.equal(profile().plan, 'b2b');
    held('sub_1');
    Object.assign(profile(), { is_premium: false, plan: 'free' });
    await call(controller.getSubscription, {});
    assert.equal(profile().plan, 'personal_vip');
});

test('changes to an old plan never remove or lower a plan that is paid', async () => {
    held('sub_new', 'b2b');
    held('sub_old', 'personal_vip', { status: 'past_due', cancel_at_period_end: true });
    await event('customer.subscription.updated', { id: 'sub_old' });
    assert.equal(profile().plan, 'b2b');
    st.subs.sub_old.status = 'canceled';
    await event('customer.subscription.deleted', { id: 'sub_old' });
    assert.equal(profile().plan, 'b2b');
});

test('access ends when the last plan ends, and an old event cannot bring it back', async () => {
    held('sub_1', 'personal_vip', { status: 'canceled' });
    Object.assign(profile(), { is_premium: true, plan: 'personal_vip' });
    await event('customer.subscription.deleted', { id: 'sub_1' });
    assert.deepEqual([profile().is_premium, profile().plan], [false, 'free']);
    await event('customer.subscription.updated', { id: 'sub_1', status: 'active' });
    await event('invoice.payment_succeeded', { subscription: 'sub_1' });
    assert.equal(profile().is_premium, false);
});

test('a failed renewal pauses access and paying restores it, in both invoice formats', async () => {
    held('sub_1', 'personal_vip', { status: 'past_due' });
    Object.assign(profile(), { is_premium: true, plan: 'personal_vip' });
    await event('invoice.payment_failed', { parent: { subscription_details: { subscription: 'sub_1' } } });
    assert.equal(profile().is_premium, false);
    st.subs.sub_1.status = 'active';
    await event('invoice.payment_succeeded', { subscription: 'sub_1' });
    assert.equal(profile().is_premium, true);
});

test('a database or Stripe failure never removes access; Stripe is asked to retry', async () => {
    held('sub_1');
    Object.assign(profile(), { is_premium: true, plan: 'personal_vip' });
    db.fail = 'subscriptions.select';
    assert.equal((await event('customer.subscription.updated', { id: 'sub_1' })).code, 500);
    db.fail = null; st.down = true;
    assert.equal((await event('customer.subscription.updated', { id: 'sub_1' })).code, 500);
    assert.equal(profile().is_premium, true);
});

test('cancel keeps access until the period ends, and can be undone', async () => {
    held('sub_1');
    let res = await renew(false);
    assert.equal(st.subs.sub_1.cancel_at_period_end, true);
    assert.equal(res.body.cancelAtPeriodEnd, true);
    assert.equal(res.body.currentPeriodEnd, new Date(1800000000000).toISOString());
    assert.equal(profile().is_premium, true);
    res = await renew(true);
    assert.equal(res.body.cancelAtPeriodEnd, false);
});

test('cancel stops every plan that would renew', async () => {
    held('sub_1'); held('sub_2', 'b2b');
    await renew(false);
    assert.ok(Object.values(st.subs).every(s => s.cancel_at_period_end));
});

test('an unpaid renewal shows where to pay, and canceling it drops the debt', async () => {
    held('sub_1', 'personal_vip', { status: 'past_due', latest_invoice: 'in_1' });
    st.invoices.in_1 = { id: 'in_1', status: 'open', hosted_invoice_url: 'https://invoice.stripe.com/i/1' };
    const res = await call(controller.getSubscription, {});
    assert.deepEqual([res.body.pastDue, res.body.payUrl], [true, 'https://invoice.stripe.com/i/1']);
    assert.deepEqual((await renew(false)).body, { active: false });
    assert.equal(st.invoices.in_1.status, 'void');
    assert.equal((await buy()).code, 200);
});

test('a request cannot name another person\'s subscription', async () => {
    held('sub_victim'); db.subscriptions[0].user_id = 'victim';
    const res = await call(controller.setSubscriptionRenewal, { body: { renew: false, subscription_id: 'sub_victim', userId: 'victim' } });
    assert.equal(res.code, 404);
    assert.equal(st.subs.sub_victim.cancel_at_period_end, false);
});

test('signed-out visitors and malformed requests are refused', async () => {
    assert.equal((await call(controller.getSubscription, { userId: null })).code, 401);
    assert.equal((await call(controller.setSubscriptionRenewal, { body: {} })).code, 400);
    assert.deepEqual((await call(controller.getSubscription, {})).body, { active: false });
});

test('a passing Stripe failure is reported and not remembered as "no price"', async () => {
    const list = () => call(controller.getPublicPlanPrices, { query: { country: 'MX' } });
    st.priceError = new Error('timeout');
    assert.equal((await list()).code, 503);
    st.priceError = null;
    assert.equal((await list()).body.plans.personal_vip.amount, 3900);
});
