const { test, expect } = require('@playwright/test');

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem('lumu_region_override', 'MX');
        localStorage.setItem('lumu_onboarding_v3', 'done');
        localStorage.setItem('lumu_cookies', 'rejected');
    });
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.hostname !== '127.0.0.1') return route.abort();
        if (url.pathname === '/api/config') return route.fulfill({json:{detectedCountry:'MX',supabaseUrl:'',supabaseAnonKey:''}});
        if (url.pathname.startsWith('/api/')) return route.fulfill({json:{deals:[],products:[],coupons:[],suggestions:[]}});
        return route.continue();
    });
});

test('search is named, focusable and does not overflow on mobile', async ({ page }) => {
    const errors=[]; page.on('pageerror',error=>errors.push(error.message));
    await page.goto('/', {waitUntil:'domcontentloaded'});
    const input=page.getByRole('combobox',{name:'¿Qué producto buscas?'});
    await expect(input).toBeVisible(); await input.fill('Audífonos para trabajar');
    await expect(input).toHaveValue('Audífonos para trabajar');
    await expect(page.locator('#search-assistant-copy')).toBeVisible();
    await expect(page.locator('#ticker-msg')).toContainText('Compara el precio final');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    const buttonBox=await page.locator('#search-button').boundingBox();
    expect(buttonBox.y+buttonBox.height).toBeLessThanOrEqual(page.viewportSize().height);
    if(test.info().project.name==='tablet-local') await expect(page.locator('#btn-mobile-menu')).toBeVisible();
    await input.fill(''); await input.blur();
    await page.screenshot({path: process.env.UI_SCREENSHOT_DIR ? `${process.env.UI_SCREENSHOT_DIR}/lumu-${test.info().project.name}.png` : test.info().outputPath('home.png'),fullPage:false});
});

test('autocomplete exposes suggestions to keyboard and assistive technology', async ({ page }) => {
    await page.route('**/api/autocomplete?**', route => route.fulfill({ json: ['Audífonos Sony WH-1000XM5', 'Audífonos Sony WH-1000XM4'] }));
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const input = page.getByRole('combobox', { name: '¿Qué producto buscas?' });
    await input.fill('audífonos sony');
    const option = page.getByRole('option', { name: 'Audífonos Sony WH-1000XM5' });
    await expect(option).toBeVisible();
    await expect(input).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('ArrowDown');
    await expect(input).toHaveAttribute('aria-activedescendant', 'autocomplete-option-0');
    await expect(option).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Escape');
    await expect(input).toHaveAttribute('aria-expanded', 'false');
    await input.fill('audífonos sony');
    await expect(option).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(input).toHaveValue('Audífonos Sony WH-1000XM5');
});

test('results separate close model matches from similar alternatives', async ({ page }) => {
    await page.route('**/api/buscar', route => route.fulfill({ json: {
        tipo_respuesta: 'resultados',
        region: { country: 'MX', currency: 'MXN' },
        intencion_detectada: { busqueda: 'iPhone 15 Pro 128GB' },
        search_metadata: { search_tier: 'free', product_category: 'smartphone' },
        top_5_baratos: [
            { titulo: 'Apple iPhone 15 Pro 128GB', tienda: 'Amazon México', precio: 19999, currency: 'MXN', countryCode: 'MX', _modelMatchScore: 0.92, urlOriginal: 'https://www.amazon.com.mx/dp/B0TEST0001', urlMonetizada: 'https://www.amazon.com.mx/dp/B0TEST0001' },
            { titulo: 'Apple iPhone 15 128GB', tienda: 'Mercado Libre', precio: 16999, currency: 'MXN', countryCode: 'MX', _modelMatchScore: 0.54, urlOriginal: 'https://www.mercadolibre.com.mx/iphone-15-128gb/p/MLMTEST1', urlMonetizada: 'https://www.mercadolibre.com.mx/iphone-15-128gb/p/MLMTEST1' }
        ]
    } }));
    await page.goto('/');
    await page.getByRole('combobox', { name: '¿Qué producto buscas?' }).fill('iPhone 15 Pro 128GB');
    await page.locator('#search-button').click();
    await expect(page.locator('.result-match-section h3')).toHaveText([
        'Coincidencias más cercanas a tu búsqueda',
        'Alternativas similares'
    ]);
});

test('untrusted product metadata cannot escape result markup or JSON-LD', async ({ page }) => {
    await page.route('**/api/buscar', route => route.fulfill({ json: {
        tipo_respuesta: 'resultados',
        region: { country: 'MX', currency: 'MXN' },
        intencion_detectada: { busqueda: 'audífonos' },
        top_5_baratos: [{
            titulo: 'Audífonos </script><img src=x onerror=window.__xss=true>',
            tienda: 'Tienda <img src=x onerror=window.__xss=true>',
            precio: 100,
            currency: 'MXN',
            countryCode: 'MX',
            urlOriginal: 'https://shop.example/item/" onpointerover="window.__xss=true',
            urlMonetizada: 'https://shop.example/item/" onpointerover="window.__xss=true'
        }]
    } }));
    await page.goto('/');
    await page.getByRole('combobox', { name: '¿Qué producto buscas?' }).fill('audífonos');
    await page.locator('#search-button').click();
    const card = page.locator('.product-card').first();
    await expect(card).toBeVisible({ timeout: 15000 });
    expect(await card.locator('img[src="x"]').count()).toBe(0);
    expect(await card.locator('img[src="x"][onerror], [onpointerover]').count()).toBe(0);
    expect(await card.locator('h3').textContent()).toContain('<img src=x');
    const structuredData = JSON.parse(await card.locator('script[type="application/ld+json"]').textContent());
    expect(structuredData.name).toContain('</script><img');
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
});

test('interpreted search can be loaded into the search box for editing', async ({ page }) => {
    await page.route('**/api/buscar', route => route.fulfill({ json: {
        tipo_respuesta: 'resultados',
        region: { country: 'MX', currency: 'MXN' },
        intencion_detectada: { busqueda: 'Audífonos Sony WH-1000XM5' },
        search_metadata: { search_tier: 'free', normalized_query: 'Audífonos Sony WH-1000XM5' },
        top_5_baratos: [{
            titulo: 'Audífonos Sony WH-1000XM5', tienda: 'Sony México', precio: 5999,
            currency: 'MXN', countryCode: 'MX', _modelMatchScore: 0.97,
            urlOriginal: 'https://www.sony.com.mx/electronics/headband-headphones/wh-1000xm5',
            urlMonetizada: 'https://www.sony.com.mx/electronics/headband-headphones/wh-1000xm5'
        }]
    } }));
    await page.goto('/');
    const input = page.getByRole('combobox', { name: '¿Qué producto buscas?' });
    await input.fill('audifons sony xm5');
    await page.locator('#search-button').click();
    const interpretedQuery = page.getByRole('button', { name: 'Editar búsqueda interpretada: Audífonos Sony WH-1000XM5' });
    await expect(interpretedQuery).toBeVisible();
    await interpretedQuery.click();
    await expect(input).toHaveValue('Audífonos Sony WH-1000XM5');
    await expect(input).toBeFocused();
});

test('keyboard skip link reaches main content; filters open', async ({ page }) => {
    await page.goto('/', {waitUntil:'domcontentloaded'});
    await page.keyboard.press('Tab');
    await expect(page.locator('.skip-link')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main-content')).toBeFocused();
    await page.locator('#btn-toggle-filters').click();
    await expect(page.locator('#btn-toggle-filters')).toHaveAttribute('aria-expanded','true');
});

 test('store choices disclose by keyboard; consent controls GA events; motion stays reduced', async ({page})=>{
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.goto('/');
    const options=page.locator('#store-options');
    await expect(options).not.toHaveAttribute('open','');
    await page.locator('#store-options-label').focus();await page.keyboard.press('Enter');
    await expect(options).toHaveAttribute('open','');
    await expect(page.locator('#store-focus-chip-bar')).toBeVisible();
    await page.evaluate(()=>{window.dataLayer=[];trackProductClick('Phone','Amazon',100,'MXN');});
    expect(await page.evaluate(()=>window.dataLayer.length)).toBe(0);
    const events=await page.evaluate(()=>{localStorage.setItem('lumu_cookies','accepted');trackProductClick('Phone','Amazon',100,'MXN');return window.dataLayer.map(x=>Array.from(x));});
    expect(events.map(x=>x[1])).toEqual(['select_item','affiliate_click']);
    expect(events[0][2].items[0].item_name).toBe('Phone');
    expect(events.some(x=>x[1]==='purchase')).toBe(false);
    expect(await page.locator('#search-button').evaluate(el=>getComputedStyle(el).transitionDuration)).toBe('0s');
 });

test('offer cards disclose unknown cost, availability and affiliate commission',async({page})=>{
 await page.route('**/api/buscar',route=>route.fulfill({json:{tipo_respuesta:'resultados',region:{country:'MX',currency:'MXN'},top_5_baratos:[{titulo:'iPhone 15 128GB',tienda:'Amazon',precio:10000,urlOriginal:'https://amazon.com.mx/dp/TEST',urlMonetizada:'https://amazon.com.mx/dp/TEST',availabilityEvidence:{state:'unknown',source:null,observedAt:null},totalCost:null,affiliateDisclosure:'Algunos enlaces pueden generar una comisión para Lumu. La comisión no determina el orden.'}]}}));
 await page.goto('/');await page.getByRole('combobox',{name:'¿Qué producto buscas?'}).fill('iPhone 15 128GB');await page.locator('#search-button').click();
 await expect(page.getByText('Disponibilidad sin confirmar.',{exact:true}).first()).toBeVisible({timeout:15000});
 await expect(page.getByText('Envío y cargos: total sin confirmar.',{exact:true}).first()).toBeVisible();
 await expect(page.getByText('Algunos enlaces pueden generar una comisión para Lumu. La comisión no determina el orden.',{exact:true}).first()).toBeVisible();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
test('direct merchant reference survives missing price without inventing a bargain',async({page})=>{
 await page.route('**/api/buscar',route=>route.fulfill({json:{tipo_respuesta:'resultados',region:{country:'MX',currency:'MXN'},top_5_baratos:[{titulo:'iPhone 15 128GB',tienda:'Telcel',precio:null,isMerchantReference:true,urlOriginal:'https://www.telcel.com/tienda/producto/telefonos-y-smartphones/apple-iphone-15-black-128gb/70022695',availabilityEvidence:{state:'unknown'},totalCost:null}]}}));
 await page.goto('/');await page.getByRole('combobox',{name:'¿Qué producto buscas?'}).fill('iPhone 15 128GB');await page.locator('#search-button').click();
 await expect(page.getByText('Página del producto — confirma el precio en la tienda',{exact:true}).first()).toBeVisible({timeout:15000});
 await expect(page.getByText('Precio no disponible',{exact:true}).first()).toBeVisible();
 await expect(page.locator('#best-option-summary')).toBeHidden();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
test('featured offers do not fabricate verification or translate paid shipping to free',async({page})=>{
 await page.route('**/api/deals**',route=>route.fulfill({json:{deals:[{title:'Producto observado',source:'Tienda',price:100,currencyCode:'MXN',shipping:'Envío calculado en tienda'}]}}));
 await page.goto('/');
 await expect(page.locator('#flash-deals-grid')).toContainText('Envío calculado en tienda');
 await expect(page.locator('#flash-deals-grid')).not.toContainText('Oferta verificada');
 // The page may load the offers twice; let it finish before drawing by hand.
 await page.waitForLoadState('networkidle');
 await page.evaluate(()=>renderFlashDeals([{title:'Producto observado',source:'Tienda',price:100,currencyCode:'MXN'}]));
 await expect(page.locator('#flash-deals-grid')).toContainText('Confirma precio y stock en la tienda');
});


test('English CTA selects US despite stored and detected Mexico', async ({page})=>{
 await page.goto('/?region=US');
 await expect(page.locator('html')).toHaveAttribute('lang', /^en/);
 expect(await page.evaluate(()=>currentRegion)).toBe('US');
});

test('English guides expose consistent metadata and working US CTA without overflow',async({page})=>{
 const paths=['index','blog','best-price-iphone-16','compare-prices-laptops','best-budget-headphones','best-time-to-buy-a-laptop','amazon-vs-walmart-electronics','compare-total-cost','new-vs-refurbished-electronics','how-lumu-compares-prices'];
 const titles=new Set();
 for(const slug of paths){
  await page.goto('/en/'+slug+'.html');
  await expect(page.locator('h1')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang','en-US');
  const title=await page.title();expect(titles.has(title)).toBe(false);titles.add(title);
  expect(await page.locator('link[rel=canonical]').getAttribute('href')).toContain('/en/');
  expect(await page.locator('meta[name=description]').getAttribute('content')).toBeTruthy();
  const schema=JSON.parse(await page.locator('script[type="application/ld+json"]').first().textContent());expect(schema.url).toContain('/en/');
  if(slug!=='index'){const crumbs=JSON.parse(await page.locator('script[type="application/ld+json"]').nth(1).textContent());expect(crumbs['@type']).toBe('BreadcrumbList');expect(crumbs.itemListElement.at(-1).item).toBe(schema.url);await expect(page.getByRole('navigation',{name:'Breadcrumb',exact:true})).toBeVisible();}
  expect(await page.locator('a[href="/?region=US"]').count()).toBeGreaterThan(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 }
 await page.screenshot({path:test.info().outputPath('english-guide.png'),fullPage:true});
});

test('Google Shopping offers show store and price, and say where the button goes', async ({ page }) => {
    const listing = id => `https://www.google.com/search?ibp=oshop&q=sony&prds=productid:${id}&gl=mx`;
    const offer = (titulo, tienda, precio, id) => ({ titulo, tienda, precio, currency: 'MXN', countryCode: 'MX', _modelMatchScore: 0.95,
        resultSource: 'shopping_api', isGoogleListing: true, priceConfidence: 0.58, urlOriginal: listing(id), urlMonetizada: listing(id) });
    await page.route('**/api/buscar', route => route.fulfill({ json: {
        tipo_respuesta: 'resultados', region: { country: 'MX', currency: 'MXN' },
        intencion_detectada: { busqueda: 'audífonos sony wh-1000xm5' },
        top_5_baratos: [offer('Audífonos Sony WH-1000XM5 Negro', 'Coppel', 5499, 1), offer('Audífonos Sony WH-1000XM5 Plata', 'Liverpool', 6299, 2),
            { titulo: 'Sony WH-1000XM5', tienda: 'Amazon MX', precio: 6499, currency: 'MXN', countryCode: 'MX', _modelMatchScore: 0.95, priceConfidence: 0.9,
              urlOriginal: 'https://www.amazon.com.mx/dp/B0TEST0001', urlMonetizada: 'https://www.amazon.com.mx/dp/B0TEST0001' }]
    } }));
    await page.goto('/');
    await page.getByRole('combobox', { name: '¿Qué producto buscas?' }).fill('audífonos sony wh-1000xm5');
    await page.locator('#search-button').click();
    const card = page.locator('.product-card').first();
    await expect(card).toContainText('Coppel');
    await expect(card).toContainText('5,499');
    await expect(card).toContainText('Precio visto en Google Shopping');
    const open = card.locator('.btn-open-offer');
    await expect(open).toContainText('Ver en Google Shopping');
    await expect(open).toHaveAttribute('data-target-url', listing(1));
    // Without the daily check no offer has an alert button, and the bell stays hidden.
    await expect(card.locator('.btn-quick-alert, .btn-view-history, script[type="application/ld+json"]')).toHaveCount(0);
    const direct = page.locator('.product-card').nth(2);
    await expect(direct.locator('.btn-open-offer')).toContainText('Ver Oferta');
    await expect(page.locator('.btn-quick-alert')).toHaveCount(0);
    await expect(page.locator('#btn-price-alert')).toHaveClass(/(^| )hidden( |$)/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env.UI_SCREENSHOT_DIR) await card.screenshot({ path: `${process.env.UI_SCREENSHOT_DIR}/oferta-${test.info().project.name}.png` });
});

test('a tracked Google offer shows its alert button and real price history', async ({ page }) => {
    const url = 'https://www.google.com/search?ibp=oshop&q=sony&prds=catalogid:616451758542646188,gpcid:1&gl=mx';
    await page.route('**/api/config', route => route.fulfill({ json: { detectedCountry: 'MX', supabaseUrl: '', supabaseAnonKey: '', priceAlertsEnabled: true } }));
    await page.route('**/api/buscar', route => route.fulfill({ json: {
        tipo_respuesta: 'resultados', region: { country: 'MX', currency: 'MXN' }, intencion_detectada: { busqueda: 'sony wh-1000xm5' },
        top_5_baratos: [{ titulo: 'Sony WH-1000XM5', tienda: 'Office Depot', precio: 5099, currency: 'MXN', countryCode: 'MX', _modelMatchScore: 0.95,
            resultSource: 'shopping_api', isGoogleListing: true, canTrackPrice: true, priceConfidence: 0.58, urlOriginal: url, urlMonetizada: url,
            priceTrend: { direction: 'down', percent: 15, history: [{ date: '2026-12-26', price: 5999 }, { date: '2026-12-25', price: 6199 }] } }]
    } }));
    await page.goto('/');
    await page.getByRole('combobox', { name: '¿Qué producto buscas?' }).fill('sony wh-1000xm5');
    await page.locator('#search-button').click();
    const card = page.locator('.product-card').first();
    await expect(card.locator('.btn-quick-alert')).toHaveCount(1);
    // The bell sits in the desktop menu, so on phones only its own state can be checked.
    await expect(page.locator('#btn-price-alert')).not.toHaveClass(/(^| )hidden( |$)/);
    await expect(card.locator('.btn-quick-alert')).toHaveAttribute('data-alert-url', url);
    await card.locator('.btn-view-history').click();
    await expect(page.locator('#history-modal-title')).toContainText('Sony WH-1000XM5');
    await expect(page.locator('#history-list')).toContainText('6,199');
    await expect(page.locator('#history-list')).toContainText('2026-12-25');
    if (process.env.UI_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.UI_SCREENSHOT_DIR}/historial-${test.info().project.name}.png` });
    await page.locator('#close-history-modal').click();
    await page.evaluate(() => window.openHistoryModal());
    await expect(page.locator('#history-modal-title')).toHaveText('Mis Búsquedas');
    await expect(page.locator('#history-list')).not.toContainText('6,199');
});

test('the lowest-price label stays on the searched product, not on a cheaper lookalike', async ({ page }) => {
    const offer = (titulo, tienda, precio, score, extra = {}) => ({ titulo, tienda, precio, currency: 'MXN', countryCode: 'MX', _modelMatchScore: score,
        resultSource: 'broad_web', canTrackPrice: false, urlOriginal: `https://www.${tienda.toLowerCase()}.com.mx/p/${precio}`, urlMonetizada: `https://www.${tienda.toLowerCase()}.com.mx/p/${precio}`, ...extra });
    await page.route('**/api/buscar', route => route.fulfill({ json: {
        tipo_respuesta: 'resultados', region: { country: 'MX', currency: 'MXN' }, intencion_detectada: { busqueda: 'sony wh-1000xm5' },
        top_5_baratos: [offer('Audífonos Sony WH-1000XM5', 'Sanborns', 4799, 0.95), offer('Sony WH-1000XM5', 'Amazon', 10398, 0.95), offer('Audífonos In-Ear genéricos', 'Liverpool', 749, 0.2)]
    } }));
    await page.goto('/');
    await page.getByRole('combobox', { name: '¿Qué producto buscas?' }).fill('sony wh-1000xm5');
    await page.locator('#search-button').click();
    const cards = page.locator('.product-card');
    await expect(cards).toHaveCount(3);
    await expect(cards.filter({ hasText: 'MENOR PRECIO LISTADO' })).toHaveCount(1);
    await expect(cards.filter({ hasText: 'MENOR PRECIO LISTADO' })).toContainText('4,799');
    await expect(page.locator('.product-card .btn-quick-alert')).toHaveCount(0);
});
