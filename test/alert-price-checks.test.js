const { test } = require('node:test');
const assert = require('node:assert/strict');
const { googleListingKey: key } = require('../src/utils/affiliateManager');
const cache = require('../src/services/cacheService');
const checks = require('../src/services/alertPriceChecks');

const CAT = '616451758542646188';
const link = (gpcid = 1, cat = CAT) => `https://www.google.com/search?ibp=oshop&q=x${gpcid}&prds=localAnnotatedOfferId:1,catalogid:${cat},gpcid:${gpcid}&gl=mx`;
const alert = (patch = {}) => ({ product_name: 'Sony WH-1000XM5', product_url: link(), store_name: 'Office Depot', country_code: 'MX', target_currency: 'MXN', ...patch });
const row = (patch = {}) => ({ title: 'Sony WH-1000XM5', source: 'Office Depot', price: '$5,099.00', link: link(9), ...patch });
const on = { ALERT_SHOPPING_CHECKS: 'on', SERPER_API_KEY: 'fixture' };

test('one product at one store keeps one key across searches', () => {
    assert.equal(key(link(1), 'Office Depot'), `https://www.google.com/shopping/product/${CAT}#office-depot`);
    assert.equal(key(link(1), 'Office Depot'), key(link(2), 'OFFICE DEPOT'));
    assert.notEqual(key(link(1), 'Office Depot'), key(link(1), 'Coppel'));
    assert.notEqual(key(link(1), 'Coppel'), key(link(1, '7'), 'Coppel'));
    assert.equal(key(link(1), ''), '');
    assert.equal(key('https://www.google.com/search?ibp=oshop&q=x', 'Coppel'), '');
    const saved = key(link(1), 'Office Depot');
    assert.equal(cache.normalizeProductUrl(saved), saved);
    assert.equal(cache.isListingKey(saved), true);
    assert.equal(cache.isListingKey('https://www.google.com/shopping/product/1'), false);
});

test('a listing snapshot keeps the lowest price per store and only a confirmed currency', () => {
    const offer = (precio, patch = {}) => ({ titulo: 'Sony', tienda: 'Amazon', precio, currency: 'MXN', countryCode: 'MX', urlOriginal: link(), isGoogleListing: true, priceSource: 'shopping_api', priceConfidence: 0.58, ...patch });
    const rows = cache.buildPriceSnapshotRows([offer(12399), offer(11950.61), offer(5099, { tienda: 'Office Depot' }), offer(100, { currency: null }), offer(50, { isGoogleListing: false }), offer(40, { priceSource: 'shopping_api_snippet' })], 'q', 'MX');
    assert.deepEqual(rows.map(r => [r.store_name, r.price]), [['Amazon', 11950.61], ['Office Depot', 5099]]);
});

test('paid checks are off by default and never exceed the daily ceiling', async () => {
    let calls = 0;
    const post = async () => { calls++; return { data: { shopping: [] } }; };
    for (const env of [{}, { SERPER_API_KEY: 'x' }, { ALERT_SHOPPING_CHECKS: 'on' }]) await checks.refreshAlertPrices([alert()], { env, post });
    assert.equal(calls, 0);
    const many = Array.from({ length: 12 }, (_, i) => alert({ product_name: `Sony ${i}` }));
    await checks.refreshAlertPrices(many, { env: { ...on, ALERT_SHOPPING_MAX_CHECKS: '3' }, post });
    assert.equal(calls, 3);
    assert.equal(checks.maxChecks({ ALERT_SHOPPING_MAX_CHECKS: '0' }), 0);
    assert.equal(checks.maxChecks({ ALERT_SHOPPING_MAX_CHECKS: 'abc' }), 100);
});

test('the same product watched by several people costs one search', () => {
    assert.equal(checks.planChecks([alert(), alert({ store_name: 'Coppel' }), alert()], 100).length, 1);
    const bad = [alert({ country_code: null }), alert({ target_currency: null }), alert({ store_name: null }), alert({ product_url: 'https://coppel.com/p' }), alert({ country_code: 'ZZ' })];
    assert.equal(checks.planChecks(bad, 100).length, 0);
});

test('a check keeps only the watched product, store and condition', () => {
    const [check] = checks.planChecks([alert()], 1);
    const kept = checks.toProducts([row(), row({ source: 'Coppel' }), row({ link: link(1, '7') }), row({ title: 'Sony WH-1000XM5 Reacondicionado', price: '$2,000' })], check, 'MXN');
    assert.deepEqual(kept.map(p => p.precio), [5099]);
    assert.equal(cache.buildPriceSnapshotRows(checks.toProducts([row({ price: '$299/mes' })], check, 'MXN'), 'q', 'MX').length, 0);
    assert.equal(cache.buildPriceSnapshotRows(checks.toProducts([row({ price: 'US$ 200' })], check, 'MXN'), 'q', 'MX')[0].currency, 'USD');
});

test('one failed search does not stop the rest and time is bounded', async () => {
    let calls = 0;
    const post = async () => { if (++calls === 1) throw new Error('down'); return { data: { shopping: [] } }; };
    const result = await checks.refreshAlertPrices([alert({ product_name: 'A1' }), alert({ product_name: 'B2' })], { env: on, post });
    assert.deepEqual([result.searches, result.errors], [2, 1]);
    let clock = 0;
    const late = await checks.refreshAlertPrices([alert()], { env: on, post, now: () => (clock += 40000) });
    assert.equal(late.searches, 0);
});

test('history shows earlier days, one price each, and a database failure is harmless', async () => {
    const product = { titulo: 'Sony', tienda: 'Office Depot', precio: 5099, currency: 'MXN', urlOriginal: link(5), priceTrend: { direction: 'up' } };
    const k = key(link(), 'Office Depot'), today = new Date().toISOString();
    const load = async () => ({ [k]: [{ price: 5099, created_at: today }, { price: 6200, created_at: '2026-12-02T09:00:00Z' }, { price: 6000, created_at: '2026-12-02T20:00:00Z' }, { price: 5500, created_at: '2026-12-01T20:00:00Z' }] });
    const [out] = await cache.attachPriceTrends([product], 'MX', { load });
    assert.deepEqual(out.priceTrend, { direction: 'down', percent: 15, history: [{ date: '2026-12-02', price: 6000 }, { date: '2026-12-01', price: 5500 }] });
    for (const bad of [async () => { throw new Error('x'); }, () => new Promise(() => {}), async () => ({ [k]: [{ price: 5099, created_at: today }] })]) {
        assert.equal((await cache.attachPriceTrends([product], 'MX', { load: bad, timeoutMs: 20 }))[0].priceTrend, undefined);
    }
});
