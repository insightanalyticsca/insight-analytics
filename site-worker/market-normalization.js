// Normalize provider quotes to one auditable basis: consecutive reported daily
// bars of the returned series. Never trust the provider's unrelated reference
// price or interpret continuous futures as a verified individual contract.
export function normalizeDailyQuote(q) {
  if (!q || typeof q !== 'object') return q;
  const latestTradePrice = Number.isFinite(q.lastPrice) ? q.lastPrice : q.price;
  const byDay = new Map();
  if (Array.isArray(q.closes) && Array.isArray(q.timestamps) && q.closes.length === q.timestamps.length) {
    q.timestamps.forEach((t,i) => {
      const c=q.closes[i];
      if (!Number.isFinite(t) || t<=0 || t>4102444800 || !Number.isFinite(c)) return;
      const date=new Date(t*1000).toISOString().slice(0,10);
      const old=byDay.get(date);
      if (!old || t>old.t) byDay.set(date,{t,c,date});
    });
  }
  const bars=[...byDay.values()].sort((a,b)=>a.t-b.t);
  const last=bars.at(-1), prev=bars.at(-2);
  const valid=Boolean(last && prev && prev.c>0 && last.t>prev.t && last.t-prev.t<=7*86400);
  const change=valid ? last.c-prev.c : null;
  const pct=valid ? change/prev.c*100 : null;
  return {...q, lastPrice: Number.isFinite(latestTradePrice)?latestTradePrice:null,
    price:last?.c ?? (Number.isFinite(latestTradePrice)?latestTradePrice:null),
    change:Number.isFinite(change)?change:null,changePct:Number.isFinite(pct)?pct:null,
    previousClose:valid?prev.c:null, dailyDate:last?.date??null, previousDailyDate:valid?prev.date:null,
    changeBasis:valid?'reported-daily-bars':null,
    seriesType:typeof q.symbol==='string' && q.symbol.endsWith('=F')?'continuous-futures':'market-series'};
}
export function normalizeMarketPayload(data) {
  return Array.isArray(data?.quotes)?{...data,quotes:data.quotes.map(normalizeDailyQuote)}:data;
}
