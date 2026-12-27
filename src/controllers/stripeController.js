const crypto = require('node:crypto');
const { claimVipReferralIfEnabled } = require('../services/bonusService');
const supabase = require('../config/supabase');
const { invalidate: invalidateProfile } = require('../utils/profileCache');

// Stripe's default wait is longer than the time a serverless request may run.
const stripe = process.env.STRIPE_SECRET_KEY
    ? require('stripe')(process.env.STRIPE_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 1 })
    : null;

// MX uses the live Stripe prices already configured for the product. US prices
// are deliberately opt-in: never show or charge a Mexican peso price there.
const PLAN_PRICE_IDS_BY_COUNTRY = {
    MX: {
        b2b_annual: process.env.STRIPE_B2B_ANNUAL_PRICE_ID || 'price_1TEGeh1H4K5iuzsCVDKHlDXc',
        b2b: process.env.STRIPE_B2B_PRICE_ID || 'price_1T6PsM1H4K5iuzsCyYtywDPG',
        personal_vip_annual: process.env.STRIPE_VIP_ANNUAL_PRICE_ID || 'price_1TEGf71H4K5iuzsCFMZMnkmR',
        personal_vip: process.env.STRIPE_VIP_PRICE_ID || 'price_1T6HHr1H4K5iuzsCFhQKxf7R'
    },
    US: {
        personal_vip: process.env.STRIPE_US_VIP_PRICE_ID || '',
        personal_vip_annual: process.env.STRIPE_US_VIP_ANNUAL_PRICE_ID || '',
        b2b: process.env.STRIPE_US_B2B_PRICE_ID || '',
        b2b_annual: process.env.STRIPE_US_B2B_ANNUAL_PRICE_ID || ''
    }
};

const STRIPE_PRICE_PLAN_MAP = Object.fromEntries(
    Object.entries(PLAN_PRICE_IDS_BY_COUNTRY).flatMap(([country, prices]) =>
        Object.entries(prices).filter(([, priceId]) => priceId).map(([plan, priceId]) => [priceId, { plan, country }])
    )
);
const PRICE_CATALOG_TTL_MS = 5 * 60 * 1000;
const priceCatalogCache = new Map();

function normalizeCountryCode(country) {
    const code = String(country || 'MX').trim().toUpperCase();
    return code === 'US' ? 'US' : 'MX';
}

function isValidRecurringPrice(price, countryCode, plan) {
    const expectedCurrency = countryCode === 'US' ? 'usd' : 'mxn';
    const expectedInterval = plan.endsWith('_annual') ? 'year' : 'month';
    return Boolean(price?.active)
        && price.currency === expectedCurrency
        && Number.isInteger(price.unit_amount)
        && price.unit_amount > 0
        && price.recurring?.interval === expectedInterval
        && (price.recurring.interval_count || 1) === 1;
}

async function getPublicPriceCatalog(country) {
    const countryCode = normalizeCountryCode(country);
    const cached = priceCatalogCache.get(countryCode);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const entries = Object.entries(PLAN_PRICE_IDS_BY_COUNTRY[countryCode]);
    const prices = await Promise.all(entries.map(async ([plan, priceId]) => {
        if (!priceId || !stripe) return [plan, null];
        try {
            const price = await stripe.prices.retrieve(priceId);
            if (!isValidRecurringPrice(price, countryCode, plan)) {
                return [plan, null];
            }
            return [plan, {
                amount: price.unit_amount,
                currency: price.currency.toUpperCase(),
                interval: price.recurring.interval,
                intervalCount: price.recurring.interval_count || 1
            }];
        } catch (error) {
            console.warn(`[Stripe] No se pudo cargar precio ${countryCode}/${plan}:`, error.message);
            // Only a price that does not exist means "not for sale". A passing
            // Stripe failure must not be cached as if the plan were gone.
            if (error?.code !== 'resource_missing') throw error;
            return [plan, null];
        }
    }));

    const value = Object.fromEntries(prices);
    priceCatalogCache.set(countryCode, { value, expiresAt: Date.now() + PRICE_CATALOG_TTL_MS });
    return value;
}

// FIX #1: Helper que lanza si Supabase devuelve error en operaciones críticas
function assertNoSupabaseError(error, context) {
    if (error) {
        throw new Error(`[Stripe/${context}] Supabase error: ${error.message} (code: ${error.code})`);
    }
}

async function resolveUserIdFromSession(session) {
    const directUserId = String(session?.client_reference_id || '').trim();
    if (directUserId) return directUserId;
    const candidateEmail = String(session?.customer_email || session?.customer_details?.email || '').trim().toLowerCase();
    if (!candidateEmail || !supabase) return null;
    const { data: userByEmail, error } = await supabase
        .from('profiles')
        .select('id')
        .ilike('email', candidateEmail)
        .maybeSingle();
    assertNoSupabaseError(error, 'user by email lookup');
    return userByEmail?.id || null;
}

function normalizeRequestedPlan(plan = '') {
    const normalized = String(plan || '').trim().toLowerCase();
    if (normalized === 'vip') return 'personal_vip';
    if (normalized === 'vip_annual') return 'personal_vip_annual';
    return ['personal_vip', 'personal_vip_annual', 'b2b', 'b2b_annual'].includes(normalized) ? normalized : null;
}

exports.getPublicPlanPrices = async (req, res) => {
    const country = normalizeCountryCode(req.query.country);
    try {
        const plans = await getPublicPriceCatalog(country);
        res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300');
        return res.json({ country, plans });
    } catch (error) {
        console.error('[Stripe] Error cargando catálogo público:', error.message);
        return res.status(503).json({ country, plans: {}, error: 'Precios temporalmente no disponibles.' });
    }
};

async function trackPurchaseEvent({ userId = null, session, plan }) {
    if (!supabase || !session) return;
    const purchaseEvent = {
        user_id: userId,
        event_type: 'purchase',
        product_title: '',
        store: 'stripe',
        url: '',
        search_query: '',
        is_affiliate: false,
        affiliate_network: 'none',
        device: 'server',
        referrer: 'stripe_webhook',
        country_code: null,
        canonical_key: null,
        product_category: 'subscription',
        position: null,
        result_source: 'stripe_webhook',
        store_tier: null,
        best_buy_score: null,
        session_id: session.client_reference_id || session.id || null,
        search_id: null,
        engagement_ms: null,
        action_context: plan,
        price: typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
        feedback_label: session.currency || null,
        brand: plan
    };
    const { error } = await supabase.from('click_events').insert(purchaseEvent);
    if (error) {
        console.error('[Stripe] Error registrando purchase analytics:', error.message);
    }
}

const LIVE_STATUSES = ['active', 'trialing', 'past_due'];
const PAID_STATUSES = ['active', 'trialing'];
// Best first: someone holding two plans keeps the larger one.
const PLAN_RANK = ['b2b_annual', 'b2b', 'personal_vip_annual', 'personal_vip'];

// The Stripe dashboard can also schedule the end for a date, without the flag.
const isEnding = (sub) => Boolean(sub.cancel_at_period_end || sub.cancel_at);
const isRenewing = (sub) => LIVE_STATUSES.includes(sub.status) && !isEnding(sub);

function planOf(sub) {
    const priceId = sub.items?.data?.[0]?.price?.id || '';
    return STRIPE_PRICE_PLAN_MAP[priceId]?.plan || normalizeRequestedPlan(sub.metadata?.plan) || 'personal_vip';
}

async function retrieveSubscription(id) {
    try {
        return await stripe.subscriptions.retrieve(id);
    } catch (stripeError) {
        if (stripeError?.code === 'resource_missing') return null;
        throw stripeError;
    }
}

// Every subscription of this user that is still running, newest first. Our table
// says which ones are theirs; Stripe says what state each one is in.
async function liveSubscriptions(userId) {
    const { data, error } = await supabase
        .from('subscriptions')
        .select('stripe_subscription_id, created_at')
        .eq('user_id', userId)
        .not('status', 'in', '("cancelled","canceled","incomplete_expired")')
        .order('created_at', { ascending: false })
        .limit(20);
    assertNoSupabaseError(error, 'live subscription lookup');

    const live = [];
    for (const row of data || []) {
        if (!row.stripe_subscription_id) continue;
        const sub = await retrieveSubscription(row.stripe_subscription_id);
        if (sub && LIVE_STATUSES.includes(sub.status)) live.push(sub);
    }
    return live;
}

// One that will renew matters more than one that is already ending.
const mainSubscription = (subs) => subs.find(isRenewing) || subs[0] || null;

// The only place that grants or removes paid access. It looks at everything the
// user holds, so ending one plan never removes another that is paid.
async function syncAccess(userId) {
    const plans = (await liveSubscriptions(userId)).filter(sub => PAID_STATUSES.includes(sub.status)).map(planOf);
    const plan = PLAN_RANK.find(candidate => plans.includes(candidate)) || 'free';
    const { error } = await supabase
        .from('profiles')
        .update({ is_premium: plan !== 'free', plan })
        .eq('id', userId);
    assertNoSupabaseError(error, 'profile access update');
    invalidateProfile(userId);
}

// Columns copied from Stripe. Events can arrive late or out of order, so this is
// always built from the current subscription and not from the event.
function subscriptionColumns(sub) {
    const plan = planOf(sub);
    const price = sub.items?.data?.[0]?.price;
    const country = STRIPE_PRICE_PLAN_MAP[price?.id]?.country || normalizeCountryCode(sub.metadata?.country);
    return {
        status: sub.status === 'canceled' ? 'cancelled' : sub.status,
        cancel_at_period_end: isEnding(sub),
        plan,
        plan_code: plan,
        billing_country: country,
        presentment_currency: String(price?.currency || (country === 'US' ? 'usd' : 'mxn')).toLowerCase(),
        updated_at: new Date().toISOString()
    };
}

async function syncSubscription(subscriptionId) {
    const sub = await retrieveSubscription(subscriptionId);
    const { data, error } = await supabase
        .from('subscriptions')
        .update(sub ? subscriptionColumns(sub) : { status: 'cancelled', updated_at: new Date().toISOString() })
        .eq('stripe_subscription_id', subscriptionId)
        .select('user_id')
        .maybeSingle();
    assertNoSupabaseError(error, 'subscription sync');
    // No row yet: checkout.session.completed creates it with the state of that moment.
    if (data?.user_id) await syncAccess(data.user_id);
}

function invoiceSubscriptionId(invoice) {
    // Stripe moved this field in the 2025-03-31 API version.
    const ref = invoice.parent?.subscription_details?.subscription || invoice.subscription;
    return typeof ref === 'string' ? ref : ref?.id || null;
}

// Two checkouts paid at almost the same time would renew forever. Keep the newest
// and let the others run out; nobody loses time already paid. The choice does not
// depend on which event arrives first, so two events cannot stop each other's plan.
async function keepOneRenewal(userId) {
    const [keep, ...others] = (await liveSubscriptions(userId)).filter(isRenewing)
        .sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
    for (const sub of others) {
        await stopRenewal(sub);
        console.error(`[Stripe] REVISAR: ${userId} pagó ${keep.id} mientras ${sub.id} seguía activa. Se detuvo la renovación de ${sub.id}; valora un reembolso.`);
    }
}

// A paid plan ends with its period. An unpaid one has no period left to keep, so
// it ends now and its open invoice is voided to keep the card from being retried.
async function stopRenewal(sub) {
    if (sub.status !== 'past_due') return stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
    const ended = await stripe.subscriptions.cancel(sub.id);
    const invoice = await latestOpenInvoice(sub);
    if (invoice) await stripe.invoices.voidInvoice(invoice.id);
    return ended;
}

async function latestOpenInvoice(sub) {
    const id = typeof sub.latest_invoice === 'string' ? sub.latest_invoice : sub.latest_invoice?.id;
    if (!id) return null;
    const invoice = await stripe.invoices.retrieve(id);
    return invoice.status === 'open' ? invoice : null;
}

// One Stripe customer per user, so every checkout and subscription can be found.
async function customerFor(userId, email) {
    const { data, error } = await supabase
        .from('subscriptions')
        .select('stripe_customer_id')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(1);
    assertNoSupabaseError(error, 'customer lookup');
    const known = data?.[0]?.stripe_customer_id;
    if (known) {
        try {
            const customer = await stripe.customers.retrieve(known);
            if (!customer.deleted) return customer.id;
        } catch (stripeError) {
            if (stripeError?.code !== 'resource_missing') throw stripeError;
        }
    }
    // The same key returns the same customer while an earlier checkout can be open.
    const key = crypto.createHash('sha256').update(`${userId}|${email || ''}`).digest('hex');
    const customer = await stripe.customers.create(
        { ...(email ? { email } : {}), metadata: { user_id: userId } },
        { idempotencyKey: `lumu-customer-${key}` }
    );
    return customer.id;
}

async function describeSubscription(sub) {
    if (!sub) return { active: false };
    // Newer Stripe API versions report the period on the subscription item.
    const periodEnd = sub.cancel_at || sub.current_period_end || sub.items?.data?.[0]?.current_period_end || null;
    const pastDue = sub.status === 'past_due';
    return {
        active: true,
        pastDue,
        payUrl: pastDue ? (await latestOpenInvoice(sub))?.hosted_invoice_url || null : null,
        cancelAtPeriodEnd: isEnding(sub),
        currentPeriodEnd: periodEnd ? new Date(periodEnd * 1000).toISOString() : null
    };
}

exports.getSubscription = async (req, res) => {
    if (!stripe || !supabase) return res.status(503).json({ error: 'Suscripciones temporalmente no disponibles.' });
    if (!req.userId) return res.status(401).json({ error: 'Inicia sesión.' });
    try {
        res.setHeader('Cache-Control', 'private, no-store');
        const subs = await liveSubscriptions(req.userId);
        // Opening the profile repairs the plan if two events crossed. Accounts
        // without a subscription are left alone: some were given access by hand.
        if (subs.length) await syncAccess(req.userId);
        return res.json(await describeSubscription(mainSubscription(subs)));
    } catch (error) {
        console.error('[Stripe] Error leyendo suscripción:', error.message);
        return res.status(502).json({ error: 'No se pudo consultar tu suscripción.' });
    }
};

// Cancels at the end of the paid period, or undoes that before it ends.
exports.setSubscriptionRenewal = async (req, res) => {
    if (!stripe || !supabase) return res.status(503).json({ error: 'Suscripciones temporalmente no disponibles.' });
    if (!req.userId) return res.status(401).json({ error: 'Inicia sesión.' });
    if (typeof req.body?.renew !== 'boolean') return res.status(400).json({ error: 'Solicitud inválida.' });
    try {
        // The ids come from this user's own rows, never from the request.
        const subs = await liveSubscriptions(req.userId);
        const main = mainSubscription(subs);
        if (!main) return res.status(404).json({ error: 'No tienes una suscripción activa.' });
        if (req.body.renew) {
            if (!isRenewing(main)) await stripe.subscriptions.update(main.id, main.cancel_at_period_end ? { cancel_at_period_end: false } : { cancel_at: '' });
        } else {
            // "Cancel" has to mean that nothing else will be charged.
            for (const sub of subs) if (isRenewing(sub) || sub.status === 'past_due') await stopRenewal(sub);
        }
        for (const sub of subs) await syncSubscription(sub.id);
        return res.json(await describeSubscription(mainSubscription(await liveSubscriptions(req.userId))));
    } catch (error) {
        console.error('[Stripe] Error cambiando la renovación:', error.message);
        return res.status(502).json({ error: 'No se pudo completar el cambio. Intenta de nuevo.' });
    }
};

exports.createCheckoutSession = async (req, res) => {
    if (!stripe) {
        return res.status(500).json({ error: 'Stripe no está configurado.' });
    }
    if (!supabase) return res.status(503).json({ error: 'Suscripciones temporalmente no disponibles.' });
    if (!req.userId) {
        return res.status(401).json({ error: 'Inicia sesión para suscribirte.' });
    }

    const country = normalizeCountryCode(req.body?.country || req.body?.region);
    const plan = normalizeRequestedPlan(req.body?.plan);
    const priceId = plan ? PLAN_PRICE_IDS_BY_COUNTRY[country]?.[plan] : null;
    if (!plan) {
        return res.status(400).json({ error: 'Plan inválido.' });
    }
    if (!priceId) return res.status(409).json({ error: 'Este plan todavía no está disponible en tu mercado.' });

    try {
        const origin = process.env.PUBLIC_APP_URL
            || process.env.NEXT_PUBLIC_APP_URL
            || `${req.protocol}://${req.get('host')}`;
        const userEmail = req.userEmail || req.body?.email || undefined;

        const verifiedPrice = await stripe.prices.retrieve(priceId);
        if (!isValidRecurringPrice(verifiedPrice, country, plan)) {
            return res.status(409).json({ error: 'El precio de este plan no está configurado para tu mercado.' });
        }

        const customer = await customerFor(req.userId, userEmail);
        // An older tab must not be payable after this one opens.
        const open = await stripe.checkout.sessions.list({ customer, status: 'open', limit: 100 });
        for (const old of open.data) await stripe.checkout.sessions.expire(old.id);

        // Ask Stripe too: a payment made seconds ago may not be in our table yet.
        const recent = await stripe.subscriptions.list({ customer, limit: 100 });
        const held = [...await liveSubscriptions(req.userId), ...recent.data];
        if (held.some(sub => isRenewing(sub) || sub.status === 'past_due')) {
            return res.status(409).json({
                error: country === 'US'
                    ? 'You already have a subscription. Pay or cancel it from your profile before choosing another plan.'
                    : 'Ya tienes una suscripción. Págala o cancélala desde tu perfil antes de elegir otro plan.'
            });
        }

        const session = await stripe.checkout.sessions.create({
            mode: 'subscription',
            line_items: [{ price: priceId, quantity: 1 }],
            client_reference_id: req.userId,
            customer,
            success_url: `${origin}/?checkout=success&plan=${encodeURIComponent(plan)}`,
            cancel_url: `${origin}/?checkout=cancelled`,
            metadata: {
                user_id: req.userId,
                plan,
                country
            },
            subscription_data: {
                metadata: {
                    user_id: req.userId,
                    plan,
                    country
                }
            }
        });

        return res.json({ url: session.url, id: session.id });
    } catch (error) {
        console.error('[Stripe] Error creando checkout session:', error.message);
        return res.status(500).json({ error: 'No se pudo iniciar el checkout.' });
    }
};

exports.handleWebhook = async (req, res) => {
    if (!stripe) {
        console.error('STRIPE_SECRET_KEY not configured');
        return res.status(500).json({ error: 'Stripe not configured' });
    }
    if (!supabase) {
        console.error('Database not available');
        return res.status(503).json({ error: 'Database unavailable' });
    }
    const sig = req.headers['stripe-signature'];
    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

    let event;

    try {
        if (!sig || !endpointSecret) {
            throw new Error('Falta stripe-signature o STRIPE_WEBHOOK_SECRET en producción.');
        }
        event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
    } catch (err) {
        console.error('Webhook signature verification failed:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
        // FIX #2: Idempotencia — skip solo si processed_at ya existe (procesado completo)
        const { data: existing } = await supabase
            .from('webhook_events')
            .select('event_id, processed_at')
            .eq('event_id', event.id)
            .maybeSingle();

        if (existing?.processed_at) {
            console.log(`[Stripe] Evento ya procesado (idempotent skip): ${event.id}`);
            return res.status(200).send('Already processed');
        }

        // Claim el evento (INSERT); si ya existe sin processed_at, continuar (retry válido)
        if (!existing) {
            const { error: insertErr } = await supabase
                .from('webhook_events')
                .insert({ event_id: event.id, event_type: event.type, payload: { object_id: event.data?.object?.id } });

            if (insertErr) {
                if (insertErr.code === '23505') {
                    console.log(`[Stripe] Evento reclamado por otro worker: ${event.id}`);
                    return res.status(200).send('Already processed');
                }
                console.error('[Stripe] Error registrando evento:', insertErr.message);
            }
        }

        // Handle the event
        switch (event.type) {
            case 'checkout.session.completed': {
                const session = event.data.object;
                if (session.mode && session.mode !== 'subscription') break;
                const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
                if (!subscriptionId) throw new Error(`Checkout ${session.id} sin suscripción`);

                const userId = await resolveUserIdFromSession(session);
                const sub = await retrieveSubscription(subscriptionId);
                if (!sub) throw new Error(`Suscripción ${subscriptionId} no encontrada en Stripe`);
                const plan = planOf(sub);

                // Upsert: Stripe retries this event, and a retry must finish the job.
                const { error: saveErr } = await supabase
                    .from('subscriptions')
                    .upsert({
                        user_id: userId,
                        stripe_customer_id: session.customer,
                        stripe_subscription_id: subscriptionId,
                        stripe_payment_intent_id: session.payment_intent || null,
                        amount_paid: session.amount_total,
                        currency: session.currency,
                        ...subscriptionColumns(sub),
                        ...(userId ? {} : { status: 'pending_user_link' })
                    }, { onConflict: 'stripe_subscription_id' });
                assertNoSupabaseError(saveErr, 'checkout/subscription save');

                if (!userId) {
                    console.error(`[Stripe] REVISAR: pago sin usuario. Sesión ${session.id}, cliente ${session.customer}.`);
                    break;
                }
                await syncAccess(userId);
                await keepOneRenewal(userId);
                await claimVipReferralIfEnabled(supabase, userId);
                await trackPurchaseEvent({ userId, session, plan });
                break;
            }

            case 'customer.subscription.updated':
            case 'customer.subscription.deleted':
                await syncSubscription(event.data.object.id);
                break;

            case 'invoice.payment_failed':
            case 'invoice.payment_succeeded': {
                const subscriptionId = invoiceSubscriptionId(event.data.object);
                if (subscriptionId) await syncSubscription(subscriptionId);
                break;
            }

            case 'charge.refunded':
                // A refund does not stop a subscription in Stripe. Cancel it there too:
                // customer.subscription.deleted is what removes the access.
                console.error(`[Stripe] REVISAR: cargo ${event.data.object.id} reembolsado. Cancela también la suscripción en Stripe para quitar el acceso.`);
                break;

            default:
                console.log(`Unhandled event type ${event.type}`);
        }

        // FIX #2: Marcar evento como completamente procesado DESPUÉS de terminar
        await supabase
            .from('webhook_events')
            .update({ processed_at: new Date().toISOString() })
            .eq('event_id', event.id);

    } catch (err) {
        console.error(`Error procesando webhook Stripe (${event.type}):`, err.message);
        return res.status(500).send('Internal Server Error processing Webhook');
    }

    res.send();
};
