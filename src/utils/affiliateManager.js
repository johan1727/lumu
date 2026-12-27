const sanitizeAffiliateValue = (value = '') => {
    const normalized = String(value || '').trim();
    // A sample value copied from a template credits the commission to nobody.
    return !normalized || /^(pending|todo|n\/a|null|undefined)$|^(?:tu|your|my)[_-](?:tag|affiliate|afiliado)/i.test(normalized) ? '' : normalized;
};
const onDomain = (host, domain) => host === domain || host.endsWith(`.${domain}`);
const amazonTags = {
    'amazon.com.mx': sanitizeAffiliateValue(process.env.AMAZON_AFFILIATE_TAG_MX || process.env.AMAZON_AFFILIATE_TAG),
    'amazon.com': sanitizeAffiliateValue(process.env.AMAZON_AFFILIATE_TAG_US)
};
function parseHttp(value) {
    try {
        const url = new URL(String(value || '').trim());
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
        return url;
    } catch { return null; }
}
function isGoogleHost(host) {
    return ['google.com', 'google.com.mx', 'google.co.uk', 'google.cl', 'google.com.co', 'google.com.ar', 'google.com.pe']
        .some(domain => onDomain(host, domain));
}
// Google Shopping's own offer page. It is not a merchant URL, so it is only ever
// shown together with the store and price Google listed on that same page.
function isGoogleListingUrl(value) {
    const url = parseHttp(value);
    return Boolean(url && url.protocol === 'https:' && isGoogleHost(url.hostname)
        && ((url.pathname === '/search' && url.searchParams.get('ibp') === 'oshop')
            || /^\/shopping\/product\/\d+/.test(url.pathname)));
}
// Google gives each product a stable catalog number. That number plus the store
// identifies one offer across searches; the full listing URL changes every time.
function googleListingKey(value, store = '') {
    if (!isGoogleListingUrl(value)) return '';
    const url = parseHttp(value);
    const saved = url.pathname.match(/^\/shopping\/product\/(\d+)/)?.[1];
    if (saved && url.hash.length > 1 && !store) return `https://www.google.com/shopping/product/${saved}${url.hash.toLowerCase()}`;
    const id = saved || String(url.searchParams.get('prds') || '').match(/(?:^|,)catalogid:(\d+)/)?.[1];
    const slug = String(store || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return id && slug ? `https://www.google.com/shopping/product/${id}#${slug}` : '';
}
function resolveDirectProductUrl(originalUrl) {
    let url = parseHttp(originalUrl);
    if (!url) return '';
    // Decode only the nested target, never the entire URL: signed affiliate URLs
    // may contain escaped separators that must survive normalization unchanged.
    for (let hop = 0; hop < 3 && isGoogleHost(url.hostname); hop++) {
        let target;
        for (const key of ['url','q','adurl','u']) {
            const value = url.searchParams.get(key);
            if (!value) continue;
            target = parseHttp(value);
            if (!target) { try { target = parseHttp(decodeURIComponent(value)); } catch {} }
            if (target) break;
            if (/^(?:javascript|data|vbscript):/i.test(value)) return '';
        }
        if (!target) break;
        url = target;
    }
    return isGoogleHost(url.hostname) ? '' : url.toString();
}
function generateAffiliateLink(originalUrl) {
    const resolved = resolveDirectProductUrl(originalUrl);
    const url = parseHttp(resolved);
    if (!url) return '';
    for (const [domain, tag] of Object.entries(amazonTags)) {
        if (onDomain(url.hostname, domain) && tag) {
            url.searchParams.set('tag', tag);
            return url.toString();
        }
    }
    // Preserve official generated links for Mercado Libre, AliExpress, CJ/Impact
    // and other networks. Adding guessed re_id/aff_id parameters does not establish
    // attribution. Import provider-issued links once the account/feed is approved.
    return resolved;
}
module.exports = { isGoogleListingUrl, googleListingKey, resolveDirectProductUrl, generateAffiliateLink };
