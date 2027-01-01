// Native Cloudflare market-data gateway. Only the providers and symbols
// already used by the public market dashboard are accepted.
const ALLOWED = new Set(['^GSPC','^IXIC','^DJI','^GSPTSE','GC=F','CL=F','NG=F','SI=F','HG=F','ZW=F','ZC=F','ZS=F','ES=F','NQ=F','YM=F','RTY=F','EURUSD=X','GBPUSD=X','JPYUSD=X','CADUSD=X','AUDUSD=X','CHFUSD=X','CNYUSD=X','XLK','XLF','XLE','XLV','XLY','XLI','XLB','XLU','VNQ','XLC','XLP']);
const FX_CURRENCIES = ['EUR','GBP','JPY','CAD','AUD','CHF','CNY'];
function json(data,status=200) { return Response.json(data,{status,headers:{'Cache-Control':'no-store','X-IA-Market-Backend':'cloudflare-native'}}); }
function validNumber(x){return typeof x==='number'&&Number.isFinite(x);}
function localDay(timestamp,zone) {
  try{return new Intl.DateTimeFormat('en-CA',{timeZone:zone||'UTC',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(timestamp*1000));}
  catch(_){return new Date(timestamp*1000).toISOString().slice(0,10);}
}
export function extractQuote(symbol, data) {
  const result=data?.chart?.result?.[0], meta=result?.meta||{}, bars=result?.indicators?.quote?.[0];
  if(!result||!bars||!Array.isArray(result.timestamp)||!Array.isArray(bars.close))return null;
  const rows=result.timestamp.map((t,i)=>({t,c:bars.close[i],v:bars.volume?.[i]})).filter(r=>validNumber(r.t)&&validNumber(r.c));
  if(!rows.length)return null;
  const last=rows[rows.length-1];
  const price=validNumber(meta.regularMarketPrice)?meta.regularMarketPrice:last.c;
  const currentTime=validNumber(meta.regularMarketTime)?meta.regularMarketTime:last.t;
  const sameDay=localDay(last.t,meta.exchangeTimezoneName)===localDay(currentTime,meta.exchangeTimezoneName);
  const prior=sameDay?rows[rows.length-2]?.c:last.c;
  const previous=validNumber(prior)&&prior!==0?prior:null;
  return {symbol,price,changePct:previous===null?null:(price/previous-1)*100,
    previousClose:previous,timestamps:rows.map(r=>r.t),closes:rows.map(r=>r.c),
    volumes:rows.map(r=>validNumber(r.v)?r.v:null),asOf:currentTime,source:'Yahoo Finance'};
}
async function providerJson(address) {
  const r=await fetch(address,{headers:{'Accept':'application/json','User-Agent':'Mozilla/5.0 (compatible; InsightAnalytics/1.0)'},signal:AbortSignal.timeout(6500)});
  if(!r.ok)throw Error('Upstream HTTP '+r.status);
  return r.json();
}
async function cacheValue(origin,key,ttl,read) {
  const req=new Request(new URL('/__ia_market_cache/v1/'+encodeURIComponent(key),origin));
  let edge;
  try{edge=caches.default;const hit=await edge.match(req);if(hit)return await hit.json();}catch(_){}
  const value=await read();
  if(value&&edge){try{await edge.put(req,new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json','Cache-Control':'public, max-age='+ttl}}));}catch(_){}}
  return value;
}
async function quote(origin,symbol) {
  return cacheValue(origin,'quote:'+symbol,30,async()=>{
    for(const host of ['query1.finance.yahoo.com','query2.finance.yahoo.com']){
      try{
        const data=await providerJson('https://'+host+'/v8/finance/chart/'+encodeURIComponent(symbol)+'?range=1mo&interval=1d');
        const q=extractQuote(symbol,data);if(q&&validNumber(q.price))return q;
      }catch(_){}
    }
    return null;
  });
}
export async function nativeMarkets(request) {
  const url=new URL(request.url);
  const fx=url.searchParams.get('fx');
  const symbols=url.searchParams.get('symbols');
  if(fx==='1'&&!symbols){
    try{
      const result=await cacheValue(url.origin,'fx:USD',300,async()=>{
        const d=await providerJson('https://api.frankfurter.dev/v1/latest?from=USD&to='+FX_CURRENCIES.join(','));
        if(!d?.rates||!FX_CURRENCIES.every(c=>validNumber(d.rates[c])&&d.rates[c]>0))throw Error('Invalid exchange rates');
        return {...d,source:'Frankfurter'};
      });
      return json(result);
    }catch(_){return json({error:'Live FX source unavailable'},502);}
  }
  if(!symbols||fx!==null)return json({error:'Provide symbols or fx=1'},400);
  const list=[...new Set(symbols.split(',').map(x=>x.trim()).filter(Boolean))];
  if(!list.length||list.length>16||list.some(s=>!ALLOWED.has(s)))return json({error:'Unsupported symbol list'},400);
  const quotes=new Array(list.length);let next=0;
  // Stay below the Workers simultaneous-connection limit.
  await Promise.all(Array.from({length:Math.min(4,list.length)},async()=>{
    while(next<list.length){const i=next++;try{quotes[i]=await quote(url.origin,list[i]);}catch(_){quotes[i]=null;}}
  }));
  const available=quotes.filter(Boolean);
  if(!available.length)return json({error:'Live market source unavailable',unavailable:list},502);
  return json({quotes:available,unavailable:list.filter((_,i)=>!quotes[i])});
}
