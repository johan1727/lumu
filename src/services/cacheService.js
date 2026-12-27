const supabase = require('../config/supabase');
const Redis = require('ioredis');
const { parseShoppingPrice } = require('./priceParser');
const { isGoogleListingUrl, googleListingKey } = require('../utils/affiliateManager');
const { getSupportedCountries } = require('./regionConfigService');

// --- Configuración Redis Opcional ---
const redisClient = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : null;
if (redisClient) {
    redisClient.on('error', (err) => console.error('[Redis Error]', err.message));
    redisClient.on('connect', () => console.log('🟢 Redis conectado exitosamente para caché ultrarrápida'));
}

/**
 * Normaliza query para cache: lowercase, quita acentos, ordena palabras, quita negativos
 * FIX: Mejorar normalización para colisiones como "playstation 5" vs "play station 5"
 */
const normalizeQuery = (query) => {
    return query
        .toLowerCase()
        .trim()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // quita acentos
        .replace(/\s+-\w+/g, '')                          // quita -filtros negativos
        .replace(/[^a-z0-9\s]/g, '')                      // quita caracteres especiales
        // FIX: Normalizar espacios entre palabras compuestas comunes
        .replace(/playstation/g, 'play station')
        .replace(/xboxone/g, 'xbox one')
        .replace(/macbook/g, 'mac book')
        .replace(/airpods/g, 'air pods')
        .replace(/iphone(\d+)/g, 'iphone $1')
        .replace(/samsung(\w+)/g, 'samsung $1')
        .split(/\s+/)
        .filter(w => w.length > 1)                         // quita palabras de 1 letra
        .sort()                                            // ordena alfabéticamente
        .join(' ');
};

const normalizeCanonicalKey = (value = '') => String(value || '')
    .toLowerCase()
    .trim()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 160);

const normalizeStoreKey = (value = '') => String(value || '')
    .toLowerCase()
    .trim()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);

const normalizeStoreKeys = (values = []) => [...new Set((Array.isArray(values) ? values : [])
    .map(normalizeStoreKey)
    .filter(Boolean))].slice(0, 8);

function normalizeSearchPolicy(searchPolicy = {}) {
    const preferredStoreMode = ['prefer', 'exclusive', 'compare'].includes(searchPolicy?.preferredStoreMode)
        ? searchPolicy.preferredStoreMode
        : 'prefer';
    const preferredStoreKeys = normalizeStoreKeys([
        ...(Array.isArray(searchPolicy?.preferredStoreKeys) ? searchPolicy.preferredStoreKeys : []),
        searchPolicy?.preferredStoreKey || ''
    ]);
    return {
        preferredStoreKey: preferredStoreKeys[0] || '',
        preferredStoreKeys,
        preferredStoreMode,
        safeStoresOnly: Boolean(searchPolicy?.safeStoresOnly),
        includeKnownMarketplaces: searchPolicy?.includeKnownMarketplaces !== false,
        includeHighRiskMarketplaces: Boolean(searchPolicy?.includeHighRiskMarketplaces)
    };
}

function serializeSearchPolicy(searchPolicy = {}) {
    const normalized = normalizeSearchPolicy(searchPolicy);
    return [
        'v6coherence',
        normalized.preferredStoreKeys.length > 0 ? normalized.preferredStoreKeys.join('+') : 'allstores',
        normalized.preferredStoreMode,
        normalized.safeStoresOnly ? 'safe' : 'mixed',
        normalized.includeKnownMarketplaces ? 'known' : 'noknown',
        normalized.includeHighRiskMarketplaces ? 'riskon' : 'riskoff'
    ].join('_');
}

/**
 * Genera una key única basada en país, query normalizada, lat, lng y radius
 */
const generateCacheKey = (query, radius, lat, lng, countryCode = 'MX', searchPolicy = {}) => {
    let key = `ct_${String(countryCode || 'MX').toUpperCase()}_${normalizeQuery(query)}`;
    if (radius && radius !== 'global') {
        // Truncar lat/lng a 1 decimal (~11 km de precisión) para más cache hits
        const normLat = lat != null ? parseFloat(lat).toFixed(1) : '0';
        const normLng = lng != null ? parseFloat(lng).toFixed(1) : '0';
        key += `_loc_${radius}_${normLat}_${normLng}`;
    }
    key += `_pol_${serializeSearchPolicy(searchPolicy)}`;
    return key;
};

const generateCanonicalCacheKey = (canonicalKey, radius, lat, lng, countryCode = 'MX', searchPolicy = {}) => {
    const normalizedCanonical = normalizeCanonicalKey(canonicalKey);
    if (!normalizedCanonical) return '';
    let key = `ctc_${String(countryCode || 'MX').toUpperCase()}_${normalizedCanonical}`;
    if (radius && radius !== 'global') {
        const normLat = lat != null ? parseFloat(lat).toFixed(1) : '0';
        const normLng = lng != null ? parseFloat(lng).toFixed(1) : '0';
        key += `_loc_${radius}_${normLat}_${normLng}`;
    }
    key += `_pol_${serializeSearchPolicy(searchPolicy)}`;
    return key;
};

const normalizeProductUrl = (url, store = '') => {
    if (!url) return '';
    try {
        // Every Google Shopping offer shares one path, so it needs its own key.
        if (isGoogleListingUrl(url)) return googleListingKey(url, store);
        const parsed = new URL(String(url));
        return `${parsed.origin}${parsed.pathname}`.toLowerCase();
    } catch {
        return String(url).split('?')[0].toLowerCase();
    }
};

/**
 * In-memory LRU cache layer (avoids Supabase round-trips for hot queries)
 * Max 500 entries, auto-evicts oldest. Persists across requests in same serverless instance.
 * FIX: Agregar límite por instancia serverless y TTL más agresivo
 */
const RAM_CACHE_MAX = 1000;
const RAM_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutos
const _ramCache = new Map();
const _ramCacheAccessTimes = new Map(); // Para LRU tracking

function ramCacheGet(key) {
    const entry = _ramCache.get(key);
    if (!entry) return null;
    
    const now = Date.now();
    if (now - entry.ts > RAM_CACHE_TTL_MS) {
        _ramCache.delete(key);
        _ramCacheAccessTimes.delete(key);
        return null;
    }
    
    // Update access time for LRU
    _ramCacheAccessTimes.set(key, now);
    return entry.data;
}

function ramCacheSet(key, data) {
    const now = Date.now();
    
    // Evict oldest if full (LRU eviction)
    if (_ramCache.size >= RAM_CACHE_MAX) {
        let oldestKey = null;
        let oldestTime = Infinity;
        
        for (const [k, accessTime] of _ramCacheAccessTimes.entries()) {
            if (accessTime < oldestTime) {
                oldestTime = accessTime;
                oldestKey = k;
            }
        }
        
        if (oldestKey) {
            _ramCache.delete(oldestKey);
            _ramCacheAccessTimes.delete(oldestKey);
        }
    }
    
    _ramCache.set(key, { data, ts: now });
    _ramCacheAccessTimes.set(key, now);
    ramCacheCleanup();
}

// Periodic cleanup (10% de probabilidad en cada set)
function ramCacheCleanup() {
    if (Math.random() < 0.1) {
        const now = Date.now();
        for (const [key, entry] of _ramCache.entries()) {
            if (now - entry.ts > RAM_CACHE_TTL_MS) {
                _ramCache.delete(key);
                _ramCacheAccessTimes.delete(key);
            }
        }
    }
}

/**
 * Busca resultados en caché: primero RAM, luego Supabase (24 horas TTL)
 */
function getMaxCacheHours(queryKey = '', priceVolatility = 'medium', queryType = 'generic') {
    if (priceVolatility === 'high') return 0.5;
    if (priceVolatility === 'low') return 2;
    // Specific products need fresher data
    if (queryType === 'brand_model' || queryType === 'comparison') return 0.5;
    const isGenericQuery = String(queryKey || '').split(' ').length <= 3;
    return isGenericQuery ? 2 : 1;
}

async function getCachedResultsByKey(queryKey, priceVolatility = 'medium', queryType = 'generic') {
    if (!queryKey) return null;

    const ramHit = ramCacheGet(queryKey);
    if (ramHit) {
        console.log(`[Cache RAM Hit] Resultados instantáneos para: ${queryKey}`);
        return ramHit;
    }

    if (redisClient) {
        try {
            const redisHitText = await redisClient.get(`lumu:search:v2:${queryKey}`);
            if (redisHitText) {
                console.log(`[Cache Redis Hit] Resultados ultrarrápidos para: ${queryKey}`);
                const redisData = JSON.parse(redisHitText);
                ramCacheSet(queryKey, redisData);
                return redisData;
            }
        } catch (e) {
            console.error('[Redis Get Error]:', e.message);
        }
    }

    if (!supabase) return null;

    try {
        const { data, error } = await supabase
            .from('search_cache')
            .select('results, created_at')
            .eq('query_key', queryKey)
            .single();

        if (error || !data) return null;

        const cacheTime = new Date(data.created_at).getTime();
        const now = new Date().getTime();
        const hoursDiff = (now - cacheTime) / (1000 * 60 * 60);
        const maxHours = getMaxCacheHours(queryKey, priceVolatility, queryType);

        if (hoursDiff < maxHours) {
            console.log(`[Cache Supabase Hit] Resultados para: ${queryKey} (${Math.round(hoursDiff)}h old, max ${maxHours}h)`);
            ramCacheSet(queryKey, data.results);
            return data.results;
        }

        console.log(`[Cache Expired] Los resultados para ${queryKey} tienen más de ${maxHours}h.`);
        return null;
    } catch (err) {
        console.error('Error buscando en la caché de Supabase:', err.message);
        return null;
    }
}

exports.getCachedResults = async (query, radius, lat, lng, countryCode = 'MX', canonicalKey = '', priceVolatility = 'medium', queryType = 'generic', searchPolicy = {}) => {
    const queryKey = generateCacheKey(query, radius, lat, lng, countryCode, searchPolicy);
    const directHit = await getCachedResultsByKey(queryKey, priceVolatility, queryType);
    if (directHit) return directHit;

    const canonicalCacheKey = generateCanonicalCacheKey(canonicalKey, radius, lat, lng, countryCode, searchPolicy);
    if (!canonicalCacheKey) return null;
    return getCachedResultsByKey(canonicalCacheKey, priceVolatility, queryType);
};

/**
 * Guarda resultados en Supabase (haciendo un upsert si ya existía la key)
 */
async function persistCacheKey(queryKey, results, priceVolatility = 'medium') {
    if (!queryKey) return;

    ramCacheSet(queryKey, results);

    if (redisClient) {
        try {
            await redisClient.set(`lumu:search:v2:${queryKey}`, JSON.stringify(results), 'EX', 1800);
        } catch(e) {
            console.error('[Redis Set Error]:', e.message);
        }
    }

    if (!supabase) return;

    try {
        const { error } = await supabase
            .from('search_cache')
            .upsert({
                query_key: queryKey,
                results: results,
                created_at: new Date().toISOString()
            }, { onConflict: 'query_key' });

        if (error) {
            console.error('Error al guardar en caché:', error.message);
        } else if (Math.random() < 0.05) {
            exports.cleanExpiredCache();
        }
    } catch (err) {
        console.error('Excepción al guardar en caché Supabase:', err.message);
    }
}

exports.saveToCache = async (query, radius, lat, lng, results, countryCode = 'MX', canonicalKey = '', priceVolatility = 'medium', searchPolicy = {}) => {
    if (!supabase) return;

    // FIX: No guardar cache vacío o sin resultados útiles
    if (!Array.isArray(results) || results.length === 0) {
        console.log(`[Cache Skip] No se guarda cache vacío para: ${query}`);
        return;
    }

    // FIX: Validar que al menos un resultado tenga datos mínimos útiles
    const hasValidResult = results.some(r => 
        (r.urlOriginal || r.url) && 
        (r.titulo || r.title) && 
        (r.precio || r.price || r.price === 0)
    );
    
    if (!hasValidResult) {
        console.log(`[Cache Skip] No se guarda cache sin resultados válidos para: ${query}`);
        return;
    }

    const queryKey = generateCacheKey(query, radius, lat, lng, countryCode, searchPolicy);
    await persistCacheKey(queryKey, results, priceVolatility);

    const canonicalCacheKey = generateCanonicalCacheKey(canonicalKey, radius, lat, lng, countryCode, searchPolicy);
    if (canonicalCacheKey) {
        await persistCacheKey(canonicalCacheKey, results, priceVolatility);
    }
    console.log(`[Cache Saved] ${results.length} resultados guardados para: ${queryKey}${canonicalCacheKey ? ` y ${canonicalCacheKey}` : ''}`);
};

/**
 * Función de limpieza automática: borra registros con más de 48 horas
 */
exports.cleanExpiredCache = async () => {
    if (!supabase) return;

    try {
        // Obtenemos la fecha de hace 96 horas (4 días — allows 72h cache + buffer)
        const expirationDate = new Date();
        expirationDate.setHours(expirationDate.getHours() - 96);

        const { error, count } = await supabase
            .from('search_cache')
            .delete({ count: 'exact' })
            .lt('created_at', expirationDate.toISOString());

        if (error) {
            console.error('Error limpiando caché vieja:', error.message);
        } else if (count && count > 0) {
            console.log(`🧹 Caché limpia: se borraron ${count} registros expirados.`);
        }
    } catch (err) {
        console.error('Excepción al limpiar caché:', err.message);
    }
};

/**
 * Guarda snapshot de precios para historial/tendencia
 */
exports.savePriceSnapshot = async (query, radius, lat, lng, products = [], countryCode = 'MX') => {
    if (!supabase || !Array.isArray(products) || products.length === 0) return;

    const queryKey = generateCacheKey(query, radius, lat, lng, countryCode);
    const snapshotRows = buildPriceSnapshotRows(products, queryKey, countryCode);

    if (snapshotRows.length === 0) return;

    try {
        const { error } = await supabase.from('price_history').insert(snapshotRows);
        if (error) {
            console.error('Error guardando snapshot de precios:', error.message);
            return 0;
        }
        return snapshotRows.length;
    } catch (err) {
        console.error('Excepción guardando snapshot de precios:', err.message);
    }
};

function buildPriceSnapshotRows(products = [], queryKey, countryCode = 'MX') {
    if (!Array.isArray(products)) return [];
    const rows = products.map(product => {
        const price = parseShoppingPrice(product.precio ?? product.price);
        const url = product.urlOriginal || product.urlMonetizada;
        const currency = String(product.currency || product.currencyCode || product.moneda || '').trim().toUpperCase();
        const marketCountry = String(product.countryCode || countryCode || '').trim().toUpperCase();
        const confidence = Number(product.priceConfidence);
        const normalizedUrl = normalizeProductUrl(url, product.tienda);
        // Google states store, price and currency together, so a listing is a valid
        // observation of itself even though it is not a merchant-page check.
        const listing = product.isGoogleListing === true && product.priceSource === 'shopping_api' && isListingKey(normalizedUrl);
        if (!normalizedUrl || !Number.isFinite(price) || price <= 0 || !/^[A-Z]{3}$/.test(currency)
            || !getSupportedCountries().includes(marketCountry) || product.priceNeedsVerification
            || product.isPotentiallyUnavailable || !Number.isFinite(confidence) || (confidence < 0.65 && !listing)) return null;
        return {
            query_key: queryKey,
            normalized_url: normalizedUrl,
            product_title: product.titulo || null,
            store_name: product.tienda || null,
            price: Number(price.toFixed(2)),
            country_code: marketCountry,
            currency,
            price_source: String(product.priceSource || product.priceEvidenceSource || product.resultSource || '').slice(0, 80) || null,
            price_confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : null
        };
    }).filter(Boolean);
    // One store can list the same product several times: keep its lowest price.
    const lowest = new Map();
    for (const row of rows) {
        const key = `${row.normalized_url}|${row.currency}`;
        if (!lowest.has(key) || row.price < lowest.get(key).price) lowest.set(key, row);
    }
    return [...lowest.values()].slice(0, 30);
}

/**
 * Crea un mapa de tendencias por URL normalizada
 */
const getPriceHistoryMap = async (products = [], countryCode = 'MX') => {
    if (!supabase || !Array.isArray(products) || products.length === 0) return {};

    const marketProducts = products.filter(product => {
        const currency = String(product.currency || product.currencyCode || product.moneda || '').trim().toUpperCase();
        const marketCountry = String(product.countryCode || countryCode || '').trim().toUpperCase();
        return /^[A-Z]{3}$/.test(currency) && getSupportedCountries().includes(marketCountry);
    });
    const normalizedUrls = marketProducts
        .map(product => normalizeProductUrl(product.urlOriginal || product.urlMonetizada, product.tienda))
        .filter(Boolean);

    if (normalizedUrls.length === 0) return {};

    try {
        const { data, error } = await supabase
            .from('price_history')
            .select('normalized_url, price, created_at, country_code, currency')
            .in('normalized_url', [...new Set(normalizedUrls)])
            .gte('created_at', new Date(Date.now() - (30 * 24 * 60 * 60 * 1000)).toISOString())
            .order('created_at', { ascending: false })
            .limit(600);

        if (error || !data) return {};

        return buildPriceHistoryMap(data, marketProducts, countryCode);
    } catch (err) {
        console.error('Error consultando historial de precios:', err.message);
        return {};
    }
};

function buildPriceHistoryMap(data = [], products = [], countryCode = 'MX') {
    const marketByUrl = new Map();
    for (const product of products) {
        const url = normalizeProductUrl(product.urlOriginal || product.urlMonetizada, product.tienda);
        const currency = String(product.currency || product.currencyCode || product.moneda || '').trim().toUpperCase();
        const country = String(product.countryCode || countryCode || '').trim().toUpperCase();
        if (url && /^[A-Z]{3}$/.test(currency) && getSupportedCountries().includes(country)) {
            marketByUrl.set(url, { currency, country });
        }
    }
    const historyMap = {};
    for (const row of data) {
        const url = normalizeProductUrl(row.normalized_url);
        const market = marketByUrl.get(url);
        const rowCurrency = String(row.currency || '').trim().toUpperCase();
        const rowCountry = String(row.country_code || '').trim().toUpperCase();
        if (!market || rowCurrency !== market.currency || rowCountry !== market.country) continue;
        if (!historyMap[url]) historyMap[url] = [];
        historyMap[url].push(row);
    }
    return historyMap;
}

// Attaches earlier days' prices to each offer. History is a bonus: a slow or
// failing database must never delay or break the search itself.
exports.attachPriceTrends = async (products = [], countryCode = 'MX', { timeoutMs = 1500, load = getPriceHistoryMap } = {}) => {
    if (!Array.isArray(products) || products.length === 0) return products;
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({}), timeoutMs); });
    let historyMap = {};
    try { historyMap = await Promise.race([load(products, countryCode), timeout]) || {}; } catch { /* no history */ } finally { clearTimeout(timer); }
    const today = new Date().toISOString().slice(0, 10);
    return products.map(product => {
        const { priceTrend: _stale, ...clean } = product;
        const byDay = new Map();
        for (const row of historyMap[normalizeProductUrl(product.urlOriginal || product.urlMonetizada, product.tienda)] || []) {
            const day = String(row.created_at || '').slice(0, 10), price = Number(row.price);
            if (day && day < today && price > 0 && (!byDay.has(day) || price < byDay.get(day))) byDay.set(day, price);
        }
        const current = Number(product.precio ?? product.price);
        if (byDay.size === 0 || !(current > 0)) return clean;
        const history = [...byDay].sort((a, b) => b[0].localeCompare(a[0])).map(([date, price]) => ({ date, price }));
        const change = current - history[0].price;
        return { ...clean, priceTrend: {
            direction: Math.abs(change) < 1 ? 'same' : change < 0 ? 'down' : 'up',
            percent: Number(Math.abs(change / history[0].price * 100).toFixed(1)), history } };
    });
};

const isListingKey = key => /^https:\/\/www\.google\.com\/shopping\/product\/\d+#./.test(String(key || ''));
exports.isListingKey = isListingKey;
exports.getPriceHistoryMap = getPriceHistoryMap;
exports.normalizeProductUrl = normalizeProductUrl;
exports.buildPriceSnapshotRows = buildPriceSnapshotRows;
exports.buildPriceHistoryMap = buildPriceHistoryMap;
exports.generateCacheKey = generateCacheKey;
exports.normalizeQuery = normalizeQuery;
exports.generateCanonicalCacheKey = generateCanonicalCacheKey;
exports.normalizeCanonicalKey = normalizeCanonicalKey;
/**
 * LLM Response Cache: Reduce Gemini API costs by caching analysis results
 * TTL: 7 days for stable queries, 24h for volatile ones
 */
const LLM_CACHE_TTL_STABLE = 7 * 24 * 60 * 60;
const LLM_CACHE_TTL_VOLATILE = 24 * 60 * 60;

function generateLLMCacheKey(userText, countryCode = 'MX') {
    const normalized = normalizeQuery(userText);
    return `llm:${String(countryCode || 'MX').toUpperCase()}:${normalized}`;
}

exports.getCachedLLMResponse = async (userText, countryCode = 'MX') => {
    if (!userText) return null;
    const cacheKey = generateLLMCacheKey(userText, countryCode);

    const ramHit = ramCacheGet(cacheKey);
    if (ramHit) {
        console.log(`[LLM Cache RAM Hit] Análisis instantáneo para: "${String(userText).slice(0, 40)}..."`);
        return ramHit;
    }

    if (redisClient) {
        try {
            const redisHit = await redisClient.get(`lumu:${cacheKey}`);
            if (redisHit) {
                console.log(`[LLM Cache Redis Hit] Análisis ultrarrápido para: "${String(userText).slice(0, 40)}..."`);
                const parsed = JSON.parse(redisHit);
                ramCacheSet(cacheKey, parsed);
                return parsed;
            }
        } catch (e) {
            console.error('[Redis LLM Get Error]:', e.message);
        }
    }

    return null;
};

exports.saveLLMResponse = async (userText, llmResponse, countryCode = 'MX') => {
    if (!userText || !llmResponse) return;
    const cacheKey = generateLLMCacheKey(userText, countryCode);

    ramCacheSet(cacheKey, llmResponse);

    if (redisClient) {
        try {
            const isVolatile = llmResponse.queryType === 'speculative' || llmResponse.isSpeculative;
            const ttl = isVolatile ? LLM_CACHE_TTL_VOLATILE : LLM_CACHE_TTL_STABLE;
            await redisClient.set(`lumu:${cacheKey}`, JSON.stringify(llmResponse), 'EX', ttl);
            console.log(`[LLM Cache Saved] Análisis cacheado (TTL=${ttl}s) para: "${String(userText).slice(0, 40)}..."`);
        } catch (e) {
            console.error('[Redis LLM Set Error]:', e.message);
        }
    }
};

exports.getPopularQueries = async (limit = 50) => {
    if (!supabase) return [];
    try {
        const since = new Date(Date.now() - (7 * 24 * 60 * 60 * 1000)).toISOString();
        const { data, error } = await supabase
            .from('searches')
            .select('query, created_at')
            .gte('created_at', since)
            .order('created_at', { ascending: false })
            .limit(5000);

        if (error || !Array.isArray(data)) return [];

        const counter = new Map();
        data.forEach(row => {
            const normalized = normalizeQuery(row.query || '');
            if (!normalized) return;
            counter.set(normalized, (counter.get(normalized) || 0) + 1);
        });

        return [...counter.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([query, count]) => ({ query, count }));
    } catch (err) {
        console.error('Error obteniendo queries populares:', err.message);
        return [];
    }
};
