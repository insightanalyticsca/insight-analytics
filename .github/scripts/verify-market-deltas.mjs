import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeDailyQuote } from '../../site-worker/market-normalization.js';
const cases=[
 ['NG=F',2.697,2.747999906539917,2.688999891281128,-20.27785988767366,-2.15],
 ['HG=F',6.026,5.432499885559082,5.981500148773193,10.325887953130723,10.11],
 ['CL=F',80.64,76.36000061035156,80.87000274658203,-2.1359223300970935,5.91],
 ['GC=F',3588.9,3533.60009765625,3596.699951171875,-2.0977685634786427,1.79],
 ['ES=F',7306,7391.5,7315.5,-.6121616106652157,-1.03],
 ['NQ=F',27471,27819.25,27493.25,1.3671334477223667,-1.17]
];
const keys=['natGas','copper','crudeOil','gold','esFuture','nqFuture'];
const liveData={};
for(const [i,[symbol,price,previous,latest,invalid,expected]] of cases.entries()){
 const q=normalizeDailyQuote({symbol,price,changePct:invalid,timestamps:[1798606800,1798693200],closes:[previous,latest]});
 assert.equal(Number(q.changePct.toFixed(2)),expected,symbol);
 assert.equal(q.price,latest);assert.equal(q.lastPrice,price);
 assert.equal(q.dailyDate,'2026-12-31');assert.equal(q.changeBasis,'reported-daily-bars');
 liveData[keys[i]]={price:q.price,change:q.changePct,basis:'daily-bar',asOf:q.dailyDate};
 console.log(symbol, q.changePct.toFixed(2)+'%');
}
assert.equal(normalizeDailyQuote({symbol:'NG=F',price:2.697,changePct:-20,timestamps:[1798693200],closes:[2.689]}).changePct,null);
assert.equal(normalizeDailyQuote({price:2,changePct:100,timestamps:[1798693200,1798693201],closes:[1,2]}).changePct,null);
assert.equal(normalizeDailyQuote({price:2,timestamps:[1798606800,1798693200],closes:[0,2]}).changePct,null);
const js=fs.readFileSync('js/blog-markets-dashboard.js','utf8');
new Function(js);
const take=(start,end)=>js.slice(js.indexOf('  function '+start+'('),js.indexOf('  function '+end+'('));
const cells=Object.fromEntries(['happened','why','expect','do'].map(key=>['bmd-ai-'+key,{textContent:'',classList:{remove(){}}}]));
const document={getElementById:id=>cells[id]};
const fn=new Function('liveData','document',take('buildSummary','getTradingSessionState')+take('parseBrief','resizeAllCharts')+';return {buildSummary,renderMarketFacts,parseBrief};')(liveData,document);
fn.renderMarketFacts();
assert.match(cells['bmd-ai-happened'].textContent,/Natural gas: -2\.15%/);
assert.match(cells['bmd-ai-happened'].textContent,/Crude oil: \+5\.91%/);
assert.match(cells['bmd-ai-happened'].textContent,/NASDAQ futures: -1\.17%/);
const facts=cells['bmd-ai-happened'].textContent;
fn.parseBrief('WHAT HAPPENED: Natural gas fell 20%.\nWHY IT MATTERS: Gas fell 20%.\nWHAT TO EXPECT: Supply risks may matter.\nWHAT TO DO: Monitor exposure.');
assert.equal(cells['bmd-ai-happened'].textContent,facts);
assert.match(cells['bmd-ai-why'].textContent,/unavailable/);
assert.equal(cells['bmd-ai-expect'].textContent,'Supply risks may matter.');
console.log('PASS: daily deltas, missing/duplicate bars, factual summary and model numerical guard.');
if(process.env.SITE_URL){
 const url=process.env.SITE_URL+'/api/markets-proxy?symbols='+cases.map(x=>encodeURIComponent(x[0])).join(',');
 const response=await fetch(url,{signal:AbortSignal.timeout(60000)});
 assert.equal(response.status,200);assert.equal(response.headers.get('x-ia-delta-basis'),'reported-daily-bars');
 const data=await response.json();
 for(const [symbol] of cases){
  const q=data.quotes.find(q=>q.symbol===symbol);
  assert.ok(q,symbol+' missing');
  assert.equal(q.changeBasis,'reported-daily-bars');
  const ref=normalizeDailyQuote(q);
  assert.ok(Number.isFinite(q.changePct)&&Math.abs(ref.changePct-q.changePct)<1e-9,symbol+' mismatched delta');
  console.log('LIVE',symbol,q.price,q.changePct.toFixed(2)+'%',q.dailyDate);
 }
 console.log('PASS: deployed endpoint returns only validated daily-bar deltas.');
}
