const {test}=require('node:test');const assert=require('node:assert/strict');
const {availabilityOf,hasFreshInStockEvidence,assessResult}=require('../src/services/resultQuality');
const {createProviderRequest}=require('../src/services/providerRequest');
const {trackEventSchema}=require('../src/schemas/searchSchemas');
test('offer issue reports are accepted by the tracking API schema',()=>{
 assert.equal(trackEventSchema.safeParse({event_type:'offer_issue',feedback_label:'wrong_variant'}).success,true);
});
test('stock separates terminal listings from verification failures and unknowns',()=>{
 assert.equal(availabilityOf({productHttpStatus:404}),'removed');
 assert.equal(availabilityOf({availability:'https://schema.org/OutOfStock'}),'out_of_stock');
 assert.equal(availabilityOf({available_quantity:0}),'out_of_stock');
 assert.equal(availabilityOf({productHttpStatus:403,availability:'OutOfStock'}),'unknown');
 assert.equal(availabilityOf({verificationError:'timeout'}),'unknown');
 assert.equal(availabilityOf({snippet:'Envío no disponible para tu código postal'}),'unknown');
 assert.equal(availabilityOf({availability:'https://schema.org/InStock'}),'in_stock');
 assert.equal(availabilityOf({snippet:'Producto agotado'}),'possibly_unavailable');
});
test('only recent, sourced in-stock evidence qualifies for automatic alerts',()=>{
 const now=Date.now();
 const evidence={available_quantity:2,availabilitySource:'mercadolibre_api',availabilityObservedAt:new Date(now-60_000).toISOString()};
 assert.equal(hasFreshInStockEvidence(evidence,{now}),true);
 assert.equal(hasFreshInStockEvidence({...evidence,availabilityObservedAt:new Date(now-7*60*60*1000).toISOString()},{now}),false);
 assert.equal(hasFreshInStockEvidence({...evidence,availabilityObservedAt:new Date(now+60_000).toISOString()},{now}),false);
 assert.equal(hasFreshInStockEvidence({...evidence,availabilitySource:''},{now}),false);
 assert.equal(hasFreshInStockEvidence({availabilityObservedAt:evidence.availabilityObservedAt,availabilitySource:evidence.availabilitySource},{now}),false);
});
test('specific devices exclude wrong generation and accessory listings but retain intended accessories',()=>{
 assert.equal(assessResult({title:'Funda para iPhone 15'},'iPhone 15').qualityRejected,true);
 assert.equal(assessResult({title:'Apple iPhone 14 128GB'},'iPhone 15').qualityRejected,true);
 assert.equal(assessResult({title:'Apple iPhone 15 128GB'},'iPhone 15').qualityRejected,false);
 assert.equal(assessResult({title:'Funda transparente iPhone 15'},'funda iPhone 15').qualityRejected,false);
 assert.ok(assessResult({title:'Sony audífonos inalámbricos'},'audífonos Sony').relevanceScore>assessResult({title:'Monitor LG 27 pulgadas'},'audífonos Sony').relevanceScore);
});
test('provider deduplicates bursts, limits cache freshness and preserves result isolation',async()=>{
 let calls=0,time=0;const fetch=createProviderRequest(async()=>{calls++;return {status:200,data:{shopping:[{title:'Phone'}]}}},{now:()=>time,ttl:30});
 const config={url:'https://google.serper.dev/shopping',method:'POST',data:{q:'phone',gl:'mx'}};
 const results=await Promise.all(Array.from({length:5},()=>fetch(config)));
 assert.equal(calls,1);results[0].data.shopping[0].title='changed';assert.equal(results[1].data.shopping[0].title,'Phone');
 await fetch(config);assert.equal(calls,1);time=31;await fetch(config);assert.equal(calls,2);
 await fetch({...config,data:{q:'phone',gl:'us'}});assert.equal(calls,3);
});
test('429 respects cooldown, authentication errors do not retry and 5xx retries are bounded',async()=>{
 let calls=0,time=0;const fetch=createProviderRequest(async()=>{calls++;const e=new Error('quota');e.response={status:429,headers:{'retry-after':'10'}};throw e},{now:()=>time,sleep:async()=>{}});
 const config={url:'https://google.serper.dev/shopping'};
 await assert.rejects(fetch(config));await assert.rejects(fetch(config));assert.equal(calls,1);
 time=10001;await assert.rejects(fetch(config));assert.equal(calls,2);
 for(const [status,expected] of [[401,1],[500,2]]){let n=0;const f=createProviderRequest(async()=>{n++;throw Object.assign(new Error('fail'),{response:{status}})},{sleep:async()=>{}});await assert.rejects(f(config,1));assert.equal(n,expected);}
});
test('cancelling one search does not cancel a coalesced caller',async()=>{
 let finish,calls=0;const request=createProviderRequest(async()=>{calls++;return new Promise(resolve=>{finish=()=>resolve({status:200,data:{shopping:[]}});});});
 const a=new AbortController(),b=new AbortController();const config={url:'https://google.serper.dev/shopping',data:'same'};
 const first=request({...config,signal:a.signal});const second=request({...config,signal:b.signal});a.abort();await assert.rejects(first,{code:'ERR_CANCELED'});finish();assert.deepEqual((await second).data,{shopping:[]});assert.equal(calls,1);
});
test('live reference: Google Shopping rows keep their own store, price and Google page',()=>{
 const sample=require('./fixtures/google-shopping-reference.json');
 for(const item of sample){
  const result=assessResult(item,'iPhone 15 128GB');
  assert.equal(result.qualityRejected,false,item.title);assert.equal(result.isGoogleListing,true);
  assert.equal(result.url,item.url);assert.equal(result.price,item.price);assert.equal(result.source,item.source);
  // Without its own store, its own price or the Shopping source, the page proves nothing.
  for(const change of [{source:''},{source:'Tienda Desconocida'},{price:null},{resultSource:'direct_web'},{url:'https://www.google.com/search?q=iPhone+15'},{url:item.url.replace('https:','http:')},{url:item.url.replace('www.google.com','google.com.evil.example')+'#'}]){
   const changed=assessResult({...item,...change},'iPhone 15 128GB');assert.equal(changed.isGoogleListing,false,JSON.stringify(change));
  }
 }
 const cached=assessResult({titulo:'iPhone 15 128GB',precio:7749,tienda:'Amazon MX',resultSource:'shopping_api',urlOriginal:sample[0].url,urlMonetizada:sample[0].url},'iPhone 15 128GB');
 assert.equal(cached.isGoogleListing,true);
 const direct=assessResult({title:'iPhone 15',url:'https://www.google.com/url?q=https%3A%2F%2Fwww.amazon.com.mx%2Fdp%2FB012345678'},'iPhone 15');assert.equal(direct.qualityRejected,false);assert.equal(new URL(direct.url).hostname,'www.amazon.com.mx');
});
test('capacity, variant and stated condition are explicit constraints',()=>{
 for(const [title,query,reason] of [['iPhone 15 256GB','iPhone 15 128GB','different_capacity'],['iPhone 15','iPhone 15 128GB','missing_capacity'],['iPhone 15 Pro 128GB','iPhone 15 128GB','different_variant'],['iPhone 15 usado','iPhone 15 nuevo','different_condition']]) assert.equal(assessResult({title},query).qualityReason,reason);
 assert.equal(assessResult({title:'iPhone 15 1TB'},'iPhone 15 1024GB').qualityRejected,false);
});
test('totals require complete explicit costs, and commission cannot affect order',()=>{
 const {rankOffers,offerEvidence}=require('../src/services/resultQuality');
 const a={title:'Phone A',price:100,currency:'MXN',shippingCost:0,additionalFees:0,costsComplete:true};
 assert.equal(offerEvidence(a).totalCost,100);
 for(const change of [{shippingCost:null},{additionalFees:undefined},{costsComplete:false},{currency:null},{shippingCost:''}]) assert.equal(offerEvidence({...a,...change}).totalCost,null);
 assert.equal(offerEvidence(a).availabilityEvidence.observedAt,null);
 const b={...a,title:'Phone B',price:80};
 assert.deepEqual(rankOffers([a,b],'Phone').map(x=>x.title),['Phone B','Phone A']);
 assert.deepEqual(rankOffers([{...a,commission:999,affiliatePriorityRank:0,affiliateCapBoost:99},{...b,commission:0}],'Phone').map(x=>x.title),['Phone B','Phone A']);
});
test('provider negative operators are exclusions, not requested condition or accessories',()=>{
 const q='iPhone 15 128GB -funda -case -usado -reacondicionado -refurbished -"open box"';
 assert.equal(assessResult({title:'iPhone 15 128GB',condition:'new'},q).qualityRejected,false);
 assert.equal(assessResult({title:'Funda iPhone 15 128GB'},q).qualityReason,'accessory_for_device');
 assert.equal(assessResult({title:'iPhone 15 128GB',condition:'refurbished'},'iPhone 15 128GB nuevo').qualityReason,'different_condition');
});
test('explicit new condition filters refurbished references even after UI title normalization',()=>{
 const {rankOffers}=require('../src/services/resultQuality');
 const rows=rankOffers([{title:'Apple iPhone 15 128GB (Reacondicionado)',titulo:'iPhone 15 128GB',isMerchantReference:true},{title:'Apple iPhone 15 128GB',isMerchantReference:true}],'iPhone 15 128GB',{conditionMode:'new'});
 assert.equal(rows.length,1);assert.equal(rows[0].title,'Apple iPhone 15 128GB');
 assert.equal(assessResult({title:'iPhone 15 128GB nuevo'},'iPhone 15',{conditionMode:'used'}).qualityRejected,true);
 assert.equal(assessResult({title:'iPhone 15 128GB reacondicionado'},'iPhone 15',{conditionMode:'used'}).qualityRejected,false);
});

test('exact model requires evidence in original title, not a normalized UI label',()=>{
 const {rankOffers}=require('../src/services/resultQuality');
 const rows=rankOffers([
  {title:'Samsung Galaxy A23 5G Dual SIM 128 GB azul asombroso',titulo:'iPhone 15 128GB (5G)',isMerchantReference:true},
  {title:'Apple iPhone 15 (128 GB) - Negro : Amazon.com.mx',isMerchantReference:true},
  {title:'Apple smartphone 128 GB',titulo:'iPhone 15 128GB',isMerchantReference:true}
 ],'iPhone 15 128GB',{conditionMode:'new'});
 assert.equal(rows.length,1);assert.match(rows[0].title,/Apple iPhone 15/);
});

test('spare parts for headphones do not pass as the headphones',()=>{
 const q='audifonos sony wh-1000xm5';
 assert.equal(assessResult({title:'SOULWIT Almohadillas de Repuesto para Sony WH-1000XM5'},q).qualityReason,'accessory_for_device');
 for(const title of ['Audífonos Sony WH-1000XM5 con estuche','Audífonos inalámbricos Sony WH-1000XM5 para viaje']) assert.equal(assessResult({title},q).qualityRejected,false,title);
 assert.equal(assessResult({title:'Almohadillas para Sony WH-1000XM5'},'almohadillas audifonos sony wh-1000xm5').qualityRejected,false);
});
test('equal matches with unknown totals order by listed price only inside one currency',()=>{
 const {rankOffers}=require('../src/services/resultQuality');
 const row=(title,price,currency)=>({title,price,currency});
 assert.deepEqual(rankOffers([row('Phone A',300,'MXN'),row('Phone B',100,'MXN'),row('Phone C',200,'MXN')],'Phone').map(x=>x.price),[100,200,300]);
 assert.deepEqual(rankOffers([row('Phone A',300,'MXN'),row('Phone B',100,'USD')],'Phone').map(x=>x.price),[300,100]);
});
test('offers with an unconfirmed currency follow confirmed ones and the order is stable',()=>{
 const {rankOffers}=require('../src/services/resultQuality');
 const row=(title,price,currency)=>({title,price,currency});
 const rows=[row('Phone A',749,null),row('Phone Z',300,'MXN'),row('Phone M',50,null),row('Phone C',200,'MXN')];
 for(const input of [rows,[...rows].reverse()]) assert.deepEqual(rankOffers(input,'Phone').map(x=>x.price),[200,300,749,50]);
});
test('an advertised saving is never read as the price',()=>{
 const {resolvePriceMetadata,extractSnippetPrice}=require('../src/services/shoppingService');
 const text='con descuento 4999 pesos, precio original: 8999 pesos. $4,999. $8,999. Ahorro 4000 pesos. Ahorro $4,000. Ahorra hasta $4,000.00';
 const meta=resolvePriceMetadata({primaryPrice:extractSnippetPrice(text),text,sourceType:'broad_web'});
 assert.equal(meta.price,4999); assert.ok(!meta.observedPrices.includes(4000));
 assert.equal(extractSnippetPrice('Ahorra $500. Precio $1,500'),1500);
 assert.equal(extractSnippetPrice('Save $50 now $199.99'),199.99);
});

test('a peso price on a Mexican store page is confirmed and ranks before dearer listings',()=>{
 const {snippetCurrency}=require('../src/services/shoppingService');
 const {rankOffers}=require('../src/services/resultQuality');
 assert.equal(snippetCurrency('Precio oferta $4799.00 M.N','https://www.sanborns.com.mx/producto/283141/x','MX'),'MXN');
 assert.equal(snippetCurrency('Sony · $4,999','https://www.coppel.com/pdp/x','MX'),'MXN');
 assert.equal(snippetCurrency('Now $199.99','https://www.bestbuy.com/site/x','US'),'USD');
 for(const [text,url,country] of [
  ['a $6200 MXN','https://www.tiktok.com/@x/video/1','MX'],['$199','https://www.aliexpress.com/item/1','MX'],
  ['$199','https://www.temu.com/x','MX'],['US$199','https://www.sanborns.com.mx/x','MX'],['$199 USD','https://www.coppel.com/x','MX'],
  ['$199','https://notcoppel.com/x','MX'],['$199','https://coppel.com.evil.io/x','MX'],['$199','https://www.amazon.com/x','MX'],
  ['4999','https://www.coppel.com/x','MX'],['$199','not a url','MX'],['$199','https://www.temu.com/x','US']
 ]) assert.equal(snippetCurrency(text,url,country),null,url+' '+text);
 const ranked=rankOffers([{title:'Phone A',price:10398,currency:'MXN'},{title:'Phone B',price:4799,currency:'MXN'}],'Phone');
 assert.equal(ranked[0].price,4799);
});

test('real search 2026-12-27: a brandless lookalike never beats the searched headphones',()=>{
 const {rankOffers,lacksQueryBrand,matchText}=require('../src/services/resultQuality');
 const q='audifonos sony wh-1000xm5 originales';
 const fake={title:'Audífonos In-Ear Wh-1000Xm5 alámbricos e inalámbricos ...',price:749,currency:'MXN',url:'https://www.liverpool.com.mx/tienda/pdp/aud%C3%ADfonos-in-ear-wh-1000xm5-al%C3%A1mbricos/1121502172'};
 const coppel={title:'Audífonos Inalámbricos Sony Noise Cancelling WH- ...',price:4999,currency:'MXN',url:'https://www.coppel.com/pdp/audifonos-inalambricos-sony-noise-cancelling-wh-1000xm5-pm-2815643'};
 const elektra={title:'Audífonos Sony wh-1000xm5 wireless',price:7089,currency:'MXN',url:'https://www.elektra.com.mx/p/1'};
 assert.deepEqual(rankOffers([fake,elektra,coppel],q).map(x=>x.price),[4999,7089,749]);
 assert.equal(lacksQueryBrand(matchText(fake),q),true); assert.equal(lacksQueryBrand(matchText(coppel),q),false);
 for(const [title,query] of [['Consola PS5 Slim','playstation 5'],['iPhone15 128GB','apple iphone 15'],['Moto G84','motorola g84'],['Audífonos X','audifonos baratos'],['Galaxy S24','samsung s24']]) assert.equal(lacksQueryBrand(title,query),false,title);
});
test('a list price is not the selling price',()=>{
 const {extractSnippetPrice}=require('../src/services/shoppingService');
 assert.equal(extractSnippetPrice('Precio de lista: $7,499.00Precio de lista: $7,499.00$7,499.00. El Precio listado es el precio sugerido'),null);
 assert.equal(extractSnippetPrice('$4,699.00 con un ahorro del 37%$4,699.00. Precio de lista: $7,499.00$7,499.00'),4699);
 assert.equal(extractSnippetPrice('Precio original: $8,999. Ahora $4,999'),4999);
 assert.equal(extractSnippetPrice('List Price: $399.99 $299.99'),299.99);
});
