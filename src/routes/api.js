const express = require('express');
const router = express.Router();
const searchController = require('../controllers/searchController');
const { validateBody } = require('../middleware/validateRequest');
const authMiddleware = require('../middleware/authMiddleware');
const { requireAuth } = require('../middleware/authMiddleware');
const { searchProductSchema, bulkSearchSchema, visionSchema, memorySchema, feedbackSchema, priceAlertSchema, trackEventSchema, searchFeedbackSchema, productClickSchema } = require('../schemas/searchSchemas');
const imageProxy = require('../controllers/imageProxy');

const memoryController = require('../controllers/memoryController');
const feedbackController = require('../controllers/feedbackController');
const priceAlertController = require('../controllers/priceAlertController');
const alertPriceChecks = require('../services/alertPriceChecks');
const dropshipController = require('../controllers/dropshipController');
const analyticsController = require('../controllers/analyticsController');
const priceHistoryController = require('../controllers/priceHistoryController');
const buyTimingController = require('../controllers/buyTimingController');
const autocompleteController = require('../controllers/autocompleteController');
const personalizationController = require('../controllers/personalizationController');
const stripeController = require('../controllers/stripeController');
const supplierChecker = require('../services/supplierChecker');
const meliService = require('../services/meliService');

// --- Anti-burst rate limiter por IP (in-memory, serverless-safe) ---
// Bloquea IPs que envían más de BURST_MAX requests en BURST_WINDOW_MS a /api/buscar
const BURST_MAX = 20;           // max requests per window
const BURST_WINDOW_MS = 60000;  // 1 minute
const _burstLog = new Map();

function burstRateLimiter(req, res, next) {
    if (process.env.NODE_ENV !== 'production') return next();
    const ip = req.headers['x-vercel-forwarded-for']?.split(',')[0]?.trim()
        || req.headers['x-real-ip']
        || req.headers['x-forwarded-for']?.split(',').pop()?.trim()
        || req.ip || 'unknown';
    const now = Date.now();
    const routeKey = `${req.path || 'unknown'}:${ip}`;
    let entry = _burstLog.get(routeKey);
    if (!entry || now - entry.windowStart > BURST_WINDOW_MS) {
        entry = { windowStart: now, count: 0 };
        _burstLog.set(routeKey, entry);
    }
    entry.count++;
    if (entry.count > BURST_MAX) {
        const retryAfter = Math.ceil((entry.windowStart + BURST_WINDOW_MS - now) / 1000);
        console.warn(`[Burst Limiter] IP ${ip} blocked on ${req.path}: ${entry.count} reqs in window`);
        return res.status(429).json({
            error: 'Demasiadas solicitudes. Por favor espera un momento.',
            retry_after: retryAfter
        });
    }
    // Periodic cleanup (1% chance per request)
    if (Math.random() < 0.01) {
        for (const [k, v] of _burstLog.entries()) {
            if (now - v.windowStart > BURST_WINDOW_MS * 2) _burstLog.delete(k);
        }
    }
    next();
}

// --- Rate limiter para endpoints de personalización (más permisivo) ---
const PERSONALIZATION_MAX = 60;     // 60 requests per minute
const PERSONALIZATION_WINDOW_MS = 60000;
const _personalizationLog = new Map();

function personalizationRateLimiter(req, res, next) {
    if (process.env.NODE_ENV !== 'production') return next();
    // Usar userId si ya fue verificado por authMiddleware, o IP como fallback seguro (no el token completo)
    const ip = req.headers['x-vercel-forwarded-for']?.split(',')[0]?.trim()
        || req.headers['x-real-ip']
        || req.headers['x-forwarded-for']?.split(',').pop()?.trim()
        || req.ip || 'unknown';
    const userId = req.userId || ip;
    const now = Date.now();
    let entry = _personalizationLog.get(userId);
    if (!entry || now - entry.windowStart > PERSONALIZATION_WINDOW_MS) {
        entry = { windowStart: now, count: 0 };
        _personalizationLog.set(userId, entry);
    }
    entry.count++;
    if (entry.count > PERSONALIZATION_MAX) {
        const retryAfter = Math.ceil((entry.windowStart + PERSONALIZATION_WINDOW_MS - now) / 1000);
        console.warn(`[Personalization Limiter] User ${userId.slice(0, 8)}... blocked: ${entry.count} reqs`);
        return res.status(429).json({
            error: 'Límite de personalización alcanzado. Espera un momento.',
            retry_after: retryAfter
        });
    }
    // Cleanup ocasional
    if (Math.random() < 0.01) {
        for (const [k, v] of _personalizationLog.entries()) {
            if (now - v.windowStart > PERSONALIZATION_WINDOW_MS * 2) _personalizationLog.delete(k);
        }
    }
    next();
}

function isAllowedFrontendRequest(req, options = {}) {
    const origin = req.headers.origin || '';
    const referer = req.headers.referer || '';
    const allowedOrigins = req.app?.locals?.allowedOrigins || [];
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const requestHost = (forwardedHost || req.hostname || '').trim().toLowerCase();
    const allowHostFallback = options.allowHostFallback === true;

    let originHost = '';
    try { originHost = new URL(origin).hostname; } catch { }
    let refererHost = '';
    try { refererHost = new URL(referer).hostname; } catch { }

    const allowedHosts = allowedOrigins
        .map(o => { try { return new URL(o).hostname; } catch { return ''; } })
        .filter(Boolean);

    if (process.env.NODE_ENV !== 'production') {
        return true;
    }

    if (allowedOrigins.length === 0 || allowedHosts.length === 0) {
        return false;
    }

    const explicitOriginAllowed = origin && allowedOrigins.includes(origin);
    const sameHostByOrigin = originHost && allowedHosts.includes(originHost);
    const sameHostByReferer = refererHost && allowedHosts.includes(refererHost);
    const sameHostByRequestHost = requestHost && allowedHosts.includes(requestHost);

    return explicitOriginAllowed || sameHostByOrigin || sameHostByReferer || (allowHostFallback && sameHostByRequestHost);
}

function requireFrontendRequest(req, res, next) {
    if (!isAllowedFrontendRequest(req)) {
        return res.status(403).json({ error: 'Acceso denegado' });
    }
    next();
}

// Image Proxy route to bypass CORS for product images
router.get('/img-proxy', imageProxy.proxyImage);

// POST /api/track — Conversion analytics (public, lightweight, validated)
router.post('/track', authMiddleware, validateBody(trackEventSchema), analyticsController.trackEvent);

// GET /api/price-history — Public price trends (cached)
router.get('/price-history', burstRateLimiter, priceHistoryController.getPriceHistory);

// GET /api/buy-timing — AI-powered buy timing prediction
router.get('/buy-timing', burstRateLimiter, buyTimingController.getBuyTiming);
router.post('/buy-timing/batch', burstRateLimiter, authMiddleware, authMiddleware.requireAuth, buyTimingController.getBatchTiming);

// Fallback: caídas de precio reales detectadas por Lumu en price_history.
// Cubre cuando MELI no devuelve ofertas (su API de búsqueda ya exige OAuth).
// Las ofertas del home son merchandising: solo productos principales, nunca
// accesorios (fundas/micas/cables), aunque existan en price_history.
const DEALS_ACCESSORY_PATTERN = /\b(funda|fundas|case|cases|cover|carcasa|protector|protectores|mica|micas|templado|holder|correa|strap|cable|cargador|charger|adaptador|repuesto|sleeve|sleeves)\b/i;

async function getPriceDropDeals(limit = 8) {
    const supabase = require('../config/supabase');
    if (!supabase) return [];
    const { data, error } = await supabase.rpc('get_price_drop_deals', {
        p_days: 30,
        p_min_drop: 0.10,
        // Pedimos extra porque el filtro de accesorios puede descartar filas
        p_limit: limit * 2
    });
    if (error || !Array.isArray(data)) {
        if (error) console.warn('[Deals API] price-drop fallback error:', error.message);
        return [];
    }
    return data.filter(row => !DEALS_ACCESSORY_PATTERN.test(String(row.product_title || ''))).slice(0, limit).map((row, i) => ({
        id: `lumu-drop-${i}`,
        title: String(row.product_title || '').slice(0, 140),
        price: Number(row.current_price),
        originalPrice: Number(row.max_price),
        discountPct: Number(row.discount_pct) || 1,
        image: '',
        url: '#',
        source: row.store_name || 'Lumu',
        shipping: '',
        currencyCode: 'MXN'
    }));
}

router.get('/deals', async (req, res) => {
    try {
        const country = String(req.query.country || req.app?.locals?.detectedCountry || 'MX').trim().toUpperCase();
        let deals = await meliService.getFlashDeals(country, 8);
        let source = 'meli';
        if (!Array.isArray(deals) || deals.length === 0) {
            // Historical rows do not establish country, currency or current stock.
            deals = [];
            source = 'unavailable';
        }
        res.set('Cache-Control', 'public, max-age=1800');
        res.json({
            ok: true,
            country,
            source,
            deals
        });
    } catch (error) {
        console.error('[Deals API] Error loading deals:', error.message);
        res.status(500).json({ ok: false, deals: [], error: 'No se pudieron cargar las ofertas.' });
    }
});

// GET /api/stats — Public live counters for homepage social proof (cached 5 min)
let _statsCache = null;
let _statsCacheAt = 0;
const STATS_CACHE_TTL_MS = 5 * 60 * 1000;
router.get('/stats', async (req, res) => {
    try {
        const now = Date.now();
        if (!_statsCache || (now - _statsCacheAt) > STATS_CACHE_TTL_MS) {
            const supabase = require('../config/supabase');
            if (!supabase) return res.status(503).json({ ok: false });
            const [prices, searches, clicks] = await Promise.all([
                supabase.from('price_history').select('*', { count: 'exact', head: true }),
                supabase.from('searches').select('*', { count: 'exact', head: true }),
                supabase.from('click_events').select('*', { count: 'exact', head: true })
            ]);
            _statsCache = {
                ok: true,
                prices_tracked: prices.count || 0,
                searches: searches.count || 0,
                clicks: clicks.count || 0
            };
            _statsCacheAt = now;
        }
        res.set('Cache-Control', 'public, max-age=300');
        res.json(_statsCache);
    } catch (error) {
        console.error('[Stats API] Error:', error.message);
        res.status(500).json({ ok: false });
    }
});

// POST /api/buscar — authMiddleware verifies JWT and sets req.userId
router.post('/buscar', burstRateLimiter, authMiddleware, validateBody(searchProductSchema), searchController.searchProduct);

// POST /api/vision (IA identifica producto de una imagen)
router.post('/vision', burstRateLimiter, validateBody(visionSchema), searchController.analyzeImage);

// GET /api/autocomplete (Fase 6: Auto-completar inteligente)
router.get('/autocomplete', burstRateLimiter, autocompleteController.getSuggestions);

// POST /api/bulk-search (B2B Plan Revendedor)
router.post('/bulk-search', burstRateLimiter, authMiddleware, requireAuth, validateBody(bulkSearchSchema), searchController.bulkSearch);

// POST /api/feedback (requires auth)
router.post('/feedback', burstRateLimiter, authMiddleware, requireAuth, validateBody(feedbackSchema), feedbackController.submitFeedback);

// Price Alerts (requires auth)
router.get('/price-alerts', authMiddleware, requireAuth, priceAlertController.listAlerts);
router.post('/price-alerts', authMiddleware, requireAuth, validateBody(priceAlertSchema), priceAlertController.createAlert);
router.delete('/price-alerts/:id', authMiddleware, requireAuth, priceAlertController.deleteAlert);

// Push notification subscription (requires auth)
router.post('/push-subscribe', authMiddleware, requireAuth, priceAlertController.savePushSubscription);

// Stripe Checkout Session (requires auth)
router.get('/stripe/plan-prices', burstRateLimiter, (req, res, next) => {
    if (!isAllowedFrontendRequest(req, { allowHostFallback: true })) {
        return res.status(403).json({ error: 'Acceso denegado' });
    }
    next();
}, stripeController.getPublicPlanPrices);
router.post('/stripe/create-checkout-session', authMiddleware, requireAuth, requireFrontendRequest, stripeController.createCheckoutSession);

router.get('/stripe/subscription', burstRateLimiter, authMiddleware, requireAuth, stripeController.getSubscription);
router.post('/stripe/subscription', burstRateLimiter, authMiddleware, requireAuth, requireFrontendRequest, stripeController.setSubscriptionRenewal);

// Rewarded Ads: Claim bonus searches
router.post('/claim-reward', authMiddleware, requireAuth, requireFrontendRequest, searchController.claimReward);
router.post('/signup-bonus', authMiddleware, requireFrontendRequest, searchController.claimSignupBonus);

// Referral Program: 5+5 búsquedas, 1 mes VIP si el amigo paga
router.get('/referral/code', authMiddleware, requireAuth, searchController.getReferralCode);
router.post('/referral/claim', authMiddleware, requireAuth, requireFrontendRequest, searchController.claimReferral);

// GET /api/config
const regionConfigService = require('../services/regionConfigService');
router.get('/config', (req, res, next) => {
    if (!isAllowedFrontendRequest(req, { allowHostFallback: true })) {
        return res.status(403).json({ error: 'Acceso denegado' });
    }
    next();
}, (req, res) => {
    const detectedCountry = regionConfigService.resolveCountry(req);
    const regionConfig = regionConfigService.getRegionConfig(detectedCountry);
    // Only expose public-safe keys (never SERVICE_ROLE_KEY)
    res.json({
        supabaseUrl: process.env.SUPABASE_URL || '',
        supabaseAnonKey: process.env.SUPABASE_ANON_KEY || '',
        googleAnalyticsId: /^G-[A-Z0-9]+$/.test(process.env.GA_MEASUREMENT_ID || 'G-808KHQ0BMD') ? (process.env.GA_MEASUREMENT_ID || 'G-808KHQ0BMD') : '',
        clarityProjectId: /^[a-z0-9]{6,16}$/i.test(process.env.CLARITY_PROJECT_ID || '') ? process.env.CLARITY_PROJECT_ID : '',
        vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
        rewardedAdTagUrl: process.env.REWARDED_AD_TAG_URL || '',
        priceAlertsEnabled: alertPriceChecks.isEnabled(),
        detectedCountry: detectedCountry,
        currency: regionConfig.currency,
        locale: regionConfig.locale,
        currencySymbol: regionConfig.currencySymbol,
        regionLabel: regionConfig.regionLabel,
        supportedCountries: regionConfigService.getSupportedCountries()
    });
});

// GET /api/scraper-health — Ver si algún scraper está siendo bloqueado
const scraperMonitor = require('../services/scraperMonitor');
router.get('/scraper-health', (req, res) => {
    // Protección: requiere API key o mismo host en producción
    if (process.env.NODE_ENV === 'production') {
        const crypto = require('crypto');
        const authKey = req.headers['x-admin-key'];
        const adminKey = process.env.ADMIN_API_KEY;
        if (!adminKey || !authKey) {
            return res.status(403).json({ error: 'Acceso denegado. Se requiere x-admin-key.' });
        }
        // SECURITY FIX: Hash both keys to prevent length leak via timing
        const authHash = crypto.createHmac('sha256', 'lumu-admin').update(String(authKey)).digest();
        const adminHash = crypto.createHmac('sha256', 'lumu-admin').update(String(adminKey)).digest();
        if (!crypto.timingSafeEqual(authHash, adminHash)) {
            return res.status(403).json({ error: 'Acceso denegado. Se requiere x-admin-key.' });
        }
    }
    // Si el cliente es un navegador (Accept: text/html), redirigir al dashboard UI
    const acceptsHtml = req.headers.accept && req.headers.accept.includes('text/html');
    if (acceptsHtml) {
        return res.redirect('/scraper-dashboard.html');
    }
    const report = scraperMonitor.getHealthReport();
    res.json({
        timestamp: new Date().toISOString(),
        scrapers: report,
        recommendation: Object.values(report).some(s => parseInt(s.blockRate) > 50)
            ? '🔴 ACCIÓN REQUERIDA: Uno o más scrapers están siendo bloqueados. Considera activar proxies o esperar 1 hora.'
            : '🟢 Todos los scrapers parecen funcionar correctamente.'
    });
});

// NUEVO: Fase 6 - Lumu Coins endpoint
router.get('/me/coins', authMiddleware, authMiddleware.requireAuth, searchController.getCoins);

// ============================================================
// Personalización Predictiva (Fase 8)
// ============================================================
router.get('/me/profile', authMiddleware, authMiddleware.requireAuth, personalizationRateLimiter, personalizationController.getMyProfile);
router.get('/me/profile/full', authMiddleware, authMiddleware.requireAuth, (req, res, next) => {
    const ADMIN_EMAILS_FULL = ['jhonatanvillagomez38@gmail.com', 'gastrolbg@gmail.com'];
    if (!req.userEmail || !ADMIN_EMAILS_FULL.includes(req.userEmail)) {
        return res.status(403).json({ error: 'Acceso restringido a administradores' });
    }
    next();
}, personalizationController.getFullProfile);
router.put('/me/profile', authMiddleware, authMiddleware.requireAuth, personalizationRateLimiter, personalizationController.updatePreferences);
router.post('/me/personalization/toggle', authMiddleware, authMiddleware.requireAuth, personalizationRateLimiter, personalizationController.togglePersonalization);
router.get('/recommendations/personalized', authMiddleware, authMiddleware.requireAuth, personalizationRateLimiter, personalizationController.getPersonalizedRecommendations);
router.post('/me/search-feedback', authMiddleware, authMiddleware.requireAuth, personalizationRateLimiter, validateBody(searchFeedbackSchema), personalizationController.recordSearchFeedback);
router.post('/me/product-click', authMiddleware, authMiddleware.requireAuth, personalizationRateLimiter, validateBody(productClickSchema), personalizationController.recordProductClick);

// ============================================================
// Admin Routes (private — requires ADMIN_API_KEY + allowed email)
// ============================================================
const ADMIN_EMAILS = ['jhonatanvillagomez38@gmail.com', 'gastrolbg@gmail.com'];

function requireCuratedMemoryAccess(req, res, next) {
    if (!req.userEmail || !ADMIN_EMAILS.includes(req.userEmail.toLowerCase())) {
        return res.status(403).json({ error: 'La memoria compartida solo admite contenido curado.' });
    }
    next();
}

router.post('/memory', authMiddleware, requireAuth, requireCuratedMemoryAccess, validateBody(memorySchema), memoryController.saveMemory);

function requireAdmin(req, res, next) {
    const crypto = require('crypto');
    const authKey = req.headers['x-admin-key'];
    const adminKey = process.env.ADMIN_API_KEY;
    if (!adminKey || !authKey) {
        return res.status(403).json({ error: 'Acceso denegado. Se requiere x-admin-key.' });
    }
    // SECURITY FIX: Hash both keys before comparison to prevent length leak
    const authHash = crypto.createHmac('sha256', 'lumu-admin').update(String(authKey)).digest();
    const adminHash = crypto.createHmac('sha256', 'lumu-admin').update(String(adminKey)).digest();
    if (!crypto.timingSafeEqual(authHash, adminHash)) {
        return res.status(403).json({ error: 'Acceso denegado. Se requiere x-admin-key.' });
    }
    next();
}

// Products
router.get('/admin/dropship/products', requireAdmin, dropshipController.listProducts);
router.post('/admin/dropship/products', requireAdmin, dropshipController.createProduct);
router.put('/admin/dropship/products/:id', requireAdmin, dropshipController.updateProduct);
router.delete('/admin/dropship/products/:id', requireAdmin, dropshipController.deleteProduct);

// Orders
router.get('/admin/dropship/orders', requireAdmin, dropshipController.listOrders);
router.post('/admin/dropship/orders', requireAdmin, dropshipController.createOrder);
router.put('/admin/dropship/orders/:id', requireAdmin, dropshipController.updateOrder);

// Dashboard Stats
router.get('/admin/dropship/stats', requireAdmin, dropshipController.getStats);

// Conversion Analytics (admin only)
router.get('/admin/analytics', requireAdmin, analyticsController.getAnalytics);
router.get('/admin/business-stats', requireAdmin, analyticsController.getBusinessStats);
router.get('/admin/llm-logs', requireAdmin, analyticsController.getLLMLogs);
router.get('/admin/scraper-health', requireAdmin, analyticsController.getScraperHealth);

// Supplier Auto-Check (admin only)
router.post('/admin/supplier-check', requireAdmin, async (req, res) => {
    try {
        const result = await supplierChecker.runFullCheck();
        res.json(result);
    } catch (err) {
        console.error('[SupplierCheck] Error:', err);
        res.status(500).json({ error: 'Error running supplier check' });
    }
});
router.post('/admin/supplier-check/:id', requireAdmin, async (req, res) => {
    try {
        const result = await supplierChecker.checkSingleProduct(req.params.id);
        res.json(result);
    } catch (err) {
        console.error('[SupplierCheck] Error:', err);
        res.status(500).json({ error: 'Error checking product' });
    }
});

// GET /api/health — Diagnostico de servicios en tiempo real (requiere ADMIN_API_KEY en produccion)
router.get('/health', async (req, res) => {
    if (process.env.NODE_ENV === 'production') {
        const crypto = require('crypto');
        const authKey = req.headers['x-admin-key'];
        const adminKey = process.env.ADMIN_API_KEY;
        if (!adminKey || !authKey) {
            return res.status(403).json({ error: 'Se requiere x-admin-key para health check en produccion.' });
        }
        const authHash = crypto.createHmac('sha256', 'lumu-admin').update(String(authKey)).digest();
        const adminHash = crypto.createHmac('sha256', 'lumu-admin').update(String(adminKey)).digest();
        if (!crypto.timingSafeEqual(authHash, adminHash)) {
            return res.status(403).json({ error: 'Acceso denegado.' });
        }
    }

    const fetchWithTimeout = require('../utils/fetchWithTimeout');
    const checks = {};

    // 1. Gemini API
    try {
        const geminiKey = process.env.GEMINI_API_KEY;
        const geminiModel = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
        if (!geminiKey) {
            checks.gemini = { ok: false, error: 'GEMINI_API_KEY no configurada' };
        } else {
            const r = await fetchWithTimeout(
                `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent`,
                { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey }, body: JSON.stringify({ contents: [{ parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 5 } }) },
                8000
            );
            checks.gemini = { ok: r.ok, status: r.status, model: geminiModel };
            if (!r.ok) {
                const err = await r.json().catch(() => ({}));
                checks.gemini.error = err?.error?.message || `HTTP ${r.status}`;
            }
        }
    } catch (e) {
        checks.gemini = { ok: false, error: e.message };
    }

    // 2. Serper API
    try {
        const serperKey = process.env.SERPER_API_KEY;
        if (!serperKey) {
            checks.serper = { ok: false, error: 'SERPER_API_KEY no configurada' };
        } else {
            const r = await fetchWithTimeout(
                'https://google.serper.dev/shopping',
                { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-KEY': serperKey }, body: JSON.stringify({ q: 'iphone', num: 1, gl: 'mx' }) },
                8000
            );
            checks.serper = { ok: r.ok, status: r.status };
            if (!r.ok) {
                const err = await r.json().catch(() => ({}));
                checks.serper.error = err?.message || `HTTP ${r.status}`;
            }
        }
    } catch (e) {
        checks.serper = { ok: false, error: e.message };
    }

    // 3. Supabase
    try {
        const supabase = require('../config/supabase');
        if (!supabase) {
            checks.supabase = { ok: false, error: 'SUPABASE_URL o SUPABASE keys no configuradas' };
        } else {
            const { error } = await supabase.from('profiles').select('id').limit(1);
            checks.supabase = { ok: !error, error: error?.message || null };
        }
    } catch (e) {
        checks.supabase = { ok: false, error: e.message };
    }

    // 4. Env vars presentes (solo indica si están seteadas, no los valores)
    checks.env_vars = {
        GEMINI_API_KEY: !!process.env.GEMINI_API_KEY,
        GEMINI_MODEL: process.env.GEMINI_MODEL || '(default: gemini-2.5-flash)',
        SERPER_API_KEY: !!process.env.SERPER_API_KEY,
        SUPABASE_URL: !!process.env.SUPABASE_URL,
        SUPABASE_ANON_KEY: !!process.env.SUPABASE_ANON_KEY,
        SUPABASE_SERVICE_ROLE_KEY: !!process.env.SUPABASE_SERVICE_ROLE_KEY,
        STRIPE_SECRET_KEY: !!process.env.STRIPE_SECRET_KEY,
        ADMIN_API_KEY: !!process.env.ADMIN_API_KEY
    };

    const allOk = checks.gemini?.ok && checks.serper?.ok && checks.supabase?.ok;
    res.status(allOk ? 200 : 503).json({
        status: allOk ? 'ok' : 'degraded',
        timestamp: new Date().toISOString(),
        checks
    });
});

// ============================================================
// Telegram Bot Integration
// ============================================================
const telegramController = require('../controllers/telegramController');
const alertCheckController = require('../controllers/alertCheckController');

// Daily Vercel Cron (see vercel.json "crons") — auth via CRON_SECRET header
router.get('/cron/check-alerts', alertCheckController.checkAlerts);

// Webhook called by Telegram — no auth, validated by TELEGRAM_WEBHOOK_SECRET header
router.post('/telegram/webhook', telegramController.handleWebhook);

// User-facing: generate magic link to connect Telegram account
router.post('/telegram/connect', authMiddleware, requireAuth, telegramController.generateLinkToken);

// User-facing: check if Telegram is connected
router.get('/telegram/status', authMiddleware, requireAuth, telegramController.getStatus);

// User-facing: disconnect Telegram
router.delete('/telegram/disconnect', authMiddleware, requireAuth, telegramController.disconnect);

module.exports = router;
