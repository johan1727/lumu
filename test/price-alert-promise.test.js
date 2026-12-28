const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const { createAlert } = require('../src/controllers/priceAlertController');

test('no public page sells price alerts while the daily check is off', () => {
    const pages = fs.readdirSync(path.join(__dirname, '../public')).filter(name => name.endsWith('.html')
        && !['dropship-admin.html', 'privacidad.html', 'privacy.html', 'terms.html', 'terminos.html'].includes(name));
    assert.ok(pages.length > 5);
    for (const page of pages) {
        // The alerts window stays in the page, hidden until the server turns the feature on.
        const text = read(`public/${page}`).replace(/<!-- Botón Alerta de Precio -->[\s\S]*?<\/button>/, '')
            .replace(/<!-- Modal Alertas de Precio -->[\s\S]*?id="alerts-empty-copy"[^\n]*/, '');
        assert.doesNotMatch(text, /alertas? (?:autom[aá]ticas? )?de (?:precio|ofertas)|price (?:drop )?alerts?|recib\w+ alertas/i, page);
    }
    assert.doesNotMatch(read('src/controllers/seoController.js'), /alertas de precio/i);
    const app = read('public/app.js');
    assert.doesNotMatch(app, /(?:copyHtml|benefit4|copy): '[^'\n]*(?:alertas de precio|price alerts)/i);
    assert.doesNotMatch(app, /alertas de precio ·|price alerts ·|con alertas|price drop alerts|recib\w+ alertas cuando|enable alerts/i);
});

test('the server refuses a new alert while nothing can check it', async () => {
    const saved = process.env.ALERT_SHOPPING_CHECKS;
    delete process.env.ALERT_SHOPPING_CHECKS;
    try {
        const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
        await createAlert({ userId: 'fixture', body: {} }, res);
        assert.equal(res.code, 503);
        assert.match(res.body.error, /no están disponibles/);
    } finally {
        if (saved !== undefined) process.env.ALERT_SHOPPING_CHECKS = saved;
    }
});
