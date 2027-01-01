import assert from 'node:assert/strict';
const site=process.env.SITE_URL;
const requests=[['fx=1',null],['symbols=%5EGSPC,%5EIXIC,GC%3DF,CL%3DF', ['^GSPC','^IXIC','GC=F','CL=F']],['symbols=EURUSD%3DX,GBPUSD%3DX,JPYUSD%3DX',['EURUSD=X','GBPUSD=X','JPYUSD=X']],['symbols=XLK,XLF,ES%3DF',['XLK','XLF','ES=F']]];
let failed=false;
for(const [query,symbols] of requests){
 const responses=await Promise.all(['markets-proxy','markets-native'].map(async path=>{try{const r=await fetch(site+'/api/'+path+'?'+query,{signal:AbortSignal.timeout(65000)});return {status:r.status,data:await r.json(),backend:r.headers.get('x-ia-market-backend')};}catch(e){return {status:0,data:{error:e.message}};}}));
 const [old,native]=responses;
 console.log(query,'old HTTP',old.status,'native HTTP',native.status,'backend',native.backend);
 try{
  assert.equal(native.status,200);assert.equal(native.backend,'cloudflare-native');
  if(symbols){
   console.log('original shape',JSON.stringify(old.data.quotes?.[0]&&Object.keys(old.data.quotes[0])));
   for(const sym of symbols){
    const q=native.data.quotes.find(x=>x.symbol===sym);assert.ok(q&&Number.isFinite(q.price)&&Number.isFinite(q.changePct),sym+' missing or invalid');
    assert.ok(q.closes.length>1&&q.closes.length===q.timestamps.length&&q.closes.length===q.volumes.length,sym+' history invalid');
    const prior=old.data.quotes?.find(x=>x.symbol===sym);
    console.log(sym,JSON.stringify({nativePrice:q.price,nativeChange:q.changePct,nativeBars:q.closes.length,oldPrice:prior?.price,oldChange:prior?.changePct,oldBars:prior?.closes?.length}));
   }
  }else{
   assert.ok(Object.values(native.data.rates).every(x=>Number.isFinite(x)&&x>0));assert.ok(Object.keys(native.data.rates).length>=7);
   console.log('FX',JSON.stringify({nativeDate:native.data.date,oldDate:old.data.date,nativeCurrencies:Object.keys(native.data.rates)}));
  }
 }catch(e){failed=true;console.log('FAIL',e.message,JSON.stringify(native.data).slice(0,400));}
}
assert.equal(failed,false,'Native gateway not ready for cutover');
console.log('PASS: native Cloudflare FX, market indices, futures, sectors and FX quote schema.');
