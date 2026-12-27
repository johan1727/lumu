const axios = require('axios');
const cacheService = require('./cacheService');
const regionConfigService = require('./regionConfigService');
const { parseShoppingListingPrice, shoppingCurrency } = require('./priceParser');

// Every check is one paid Shopping search, so the feature stays off until the
// owner sets ALERT_SHOPPING_CHECKS=on, and each daily run has a hard ceiling.
const DEFAULT_MAX_CHECKS = 100;
const CONCURRENCY = 5;
const TIME_BUDGET_MS = 35000;
const USED = /\b(usad[oa]s?|reacondicionad[oa]s?|renewed|refurbished|pre-?owned|seminuev[oa]s?|open box)\b/i;

const isEnabled = (env = process.env) => String(env.ALERT_SHOPPING_CHECKS || '').toLowerCase() === 'on' && Boolean(env.SERPER_API_KEY);

function maxChecks(env = process.env) {
    const value = Number.parseInt(env.ALERT_SHOPPING_MAX_CHECKS, 10);
    return Number.isInteger(value) && value >= 0 ? Math.min(value, 1000) : DEFAULT_MAX_CHECKS;
}

// Only alerts created from a Google Shopping offer, with their market saved.
function planChecks(alerts, limit) {
    const groups = new Map();
    for (const alert of alerts) {
        const key = cacheService.normalizeProductUrl(alert.product_url, alert.store_name);
        const country = String(alert.country_code || '').toUpperCase();
        if (!cacheService.isListingKey(key) || !/^[A-Z]{3}$/.test(String(alert.target_currency || ''))
            || !regionConfigService.getSupportedCountries().includes(country)) continue;
        const query = String(alert.product_name || '').trim();
        if (!query) continue;
        const id = `${country}|${query.toLowerCase()}`;
        if (!groups.has(id)) groups.set(id, { country, query, allowUsed: USED.test(query), keys: new Set() });
        groups.get(id).keys.add(key);
    }
    return [...groups.values()].slice(0, limit);
}

function toProducts(rows, check, currency) {
    return (Array.isArray(rows) ? rows : [])
        .filter(row => check.allowUsed || !USED.test(`${row.title || ''} ${row.snippet || ''} ${row.price || ''} ${row.condition || ''}`))
        .map(row => ({
            titulo: row.title, tienda: row.source, urlOriginal: row.link, precio: parseShoppingListingPrice(row.price),
            currency: shoppingCurrency(row.price, currency), countryCode: check.country,
            isGoogleListing: true, resultSource: 'shopping_api', priceSource: 'shopping_api', priceConfidence: 0.58
        }))
        .filter(product => check.keys.has(cacheService.normalizeProductUrl(product.urlOriginal, product.tienda)));
}

async function refreshAlertPrices(alerts, { env = process.env, post = axios.post, now = Date.now } = {}) {
    const summary = { searches: 0, saved: 0, errors: 0 };
    if (!isEnabled(env)) return summary;
    const checks = planChecks(alerts, maxChecks(env));
    const deadline = now() + TIME_BUDGET_MS;
    const worker = async () => {
        while (checks.length > 0 && now() < deadline) {
            const check = checks.shift();
            const region = regionConfigService.getRegionConfig(check.country);
            summary.searches++;
            try {
                const response = await post('https://google.serper.dev/shopping',
                    { q: check.query, gl: region.gl, hl: region.hl, num: 40 },
                    { headers: { 'X-API-KEY': env.SERPER_API_KEY, 'Content-Type': 'application/json' }, timeout: 8000 });
                const products = toProducts(response?.data?.shopping, check, region.currency);
                summary.saved += await cacheService.savePriceSnapshot(check.query, 'global', null, null, products, check.country) || 0;
            } catch (err) {
                summary.errors++;
                console.error('[AlertPriceChecks] Search failed:', err.message);
            }
        }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return summary;
}

module.exports = { isEnabled, maxChecks, planChecks, toProducts, refreshAlertPrices };
