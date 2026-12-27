const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseShoppingPrice } = require('../src/services/priceParser');

test('parses common US and Latin American price separators without changing magnitude', () => {
    for (const [value, expected] of [
        ['$1,299.00 MXN', 1299],
        ['MXN 1.299,00', 1299],
        ['$1.299', 1299],
        ['$1,299', 1299],
        ['12,99', 12.99],
        ['12.99', 12.99],
        ['1.299.999', 1299999],
        ['1,299,999', 1299999],
        [1299, 1299]
    ]) assert.equal(parseShoppingPrice(value), expected, String(value));
});

test('rejects empty, nonpositive, malformed and ranged provider prices', () => {
    for (const value of ['', 'sin precio', '$0', '-10', '-$10', '$-10', '$29.99 - $39.99', 'MXN 1,299 a 1,599']) {
        assert.equal(parseShoppingPrice(value), null, String(value));
    }
});

test('Shopping prices: monthly plans are rejected and currency is never guessed',()=>{
 const {parseShoppingListingPrice,shoppingCurrency}=require('../src/services/priceParser');
 for(const plan of ['$599.00/mes','$27.77/mo','$599 al mes','$599.00 x 24','$99 now + $20/mo','$499 mensuales']) assert.equal(parseShoppingListingPrice(plan),null,plan);
 assert.equal(parseShoppingListingPrice('$5,499.00'),5499);
 for(const [text,market,expected] of [['$5,499.00','MXN','MXN'],['MX$5,499.00','MXN','MXN'],['US$299.00','MXN','USD'],['$299.00','USD','USD'],['€299','MXN',null],['CA$299','MXN',null],['S/ 299.00','PEN','PEN'],['$299','PEN',null],['$ 899.990','CLP','CLP'],[299,'MXN',null],['','MXN',null]]) assert.equal(shoppingCurrency(text,market),expected,String(text));
});
