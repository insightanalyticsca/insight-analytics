import { nativeMarkets } from './markets.js';
import { normalizeMarketPayload } from './market-normalization.js';
// Cloudflare-only gateway for the public site. No arbitrary URLs are accepted.
const ROUTES = {
  '/api/groq-proxy': { upstream: 'https://groq-proxy.insight-analytics.workers.dev/groq-proxy', methods: ['GET','POST'], binding: 'GROQ_PROXY' },
  '/api/markets-native': { methods: ['GET'], native: 'markets' },
  '/api/markets-proxy': { upstream: 'https://startling-belekoy-b0ec70.netlify.app/markets-proxy', methods: ['GET'] },
  '/api/send-email': { upstream: 'https://startling-belekoy-b0ec70.netlify.app/send-email', methods: ['POST'] }
};
// Only the public marketing-site assistant opts in; traffic analytics and
// dashboards continue to use their original dedicated provider.
const FALLBACK_MODEL = '@cf/zai-org/glm-4.7-flash';
async function publicAssistantFallback(request, env) {
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > 48000) return null;
    const payload = JSON.parse(raw);
    if (!Array.isArray(payload.messages) || payload.messages.length > 10) return null;
    if (!payload.messages.every(m => ['system','user','assistant'].includes(m.role) && typeof m.content === 'string')) return null;
    const result = await env.AI.run(FALLBACK_MODEL, {
      messages: payload.messages,
      temperature: 0.3, max_completion_tokens: Math.min(600, Math.max(100, Number(payload.max_tokens) || 400)),
      chat_template_kwargs: { enable_thinking: false }
    });
    const reply = typeof result === 'string' ? result : (result?.choices?.[0]?.message?.content || result?.response || '');
    if (typeof reply !== 'string' || !reply.trim()) return null;
    const headers = { 'Cache-Control':'no-store', 'X-IA-AI-Provider':'cloudflare-workers-ai' };
    if (payload.stream === false) return Response.json({ choices:[{message:{role:'assistant',content:reply}}] }, {headers});
    // Preserve the assistant's OpenAI-compatible SSE reader. This is a real
    // generated answer returned as one completed SSE chunk, not fabricated tokens.
    const chunk = JSON.stringify({choices:[{delta:{content:reply}}]});
    return new Response('data: '+chunk+'\n\ndata: [DONE]\n\n', {headers:{...headers,'Content-Type':'text/event-stream; charset=utf-8'}});
  } catch(error) {
    console.warn('Public AI fallback unavailable:', error?.name || 'Error');
    return null;
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = ROUTES[url.pathname];
    if (!route) return env.ASSETS.fetch(request);
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return new Response('Origin not allowed', {status: 403});
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Allow': route.methods.join(', '), 'Cache-Control': 'no-store' } });
    if (!route.methods.includes(request.method)) return new Response('Method not allowed', {status: 405, headers: { 'Allow': route.methods.join(', ') }});
    if (route.native === 'markets') {
      const response=await nativeMarkets(request);
      if (!response.ok || !url.searchParams.has('symbols')) return response;
      const headers=new Headers(response.headers);
      headers.set('X-IA-Delta-Basis','reported-daily-bars');
      return Response.json(normalizeMarketPayload(await response.json()),{status:response.status,headers});
    }
    // FX has been verified against the existing gateway. Preserve the legacy
    // fallback on a provider failure; quote cutover requires more validation.
    if (url.pathname === '/api/markets-proxy' && url.searchParams.get('fx') === '1' && !url.searchParams.has('symbols')) {
      try {
        const native = await nativeMarkets(request);
        if (native.ok) return native;
      } catch (error) { console.warn('Native FX unavailable:', error?.name || 'Error'); }
    }
    const upstream = new URL(route.upstream);
    upstream.search = url.search;
    const headers = new Headers();
    for (const name of ['content-type','accept']) {
      const v = request.headers.get(name);
      if (v) headers.set(name, v);
    }
    // Existing backends have the canonical public site in their allowlist.
    // This gateway is the same site's trusted server-side caller.
    headers.set('Origin', 'https://insight-analytics.ca');
    const assistantRequest = url.pathname === '/api/groq-proxy' && request.method === 'POST' &&
      request.headers.get('X-IA-Public-Assistant') === '1' && !url.search ? request.clone() : null;
    try {
      const forwarded = new Request(upstream, {method: request.method, headers, body: request.method === 'POST' ? request.body : undefined, redirect: 'manual'});
      const response = route.binding ? await env[route.binding].fetch(forwarded) : await fetch(forwarded);
      if (assistantRequest && (response.status === 429 || response.status >= 500)) {
        const fallback = await publicAssistantFallback(assistantRequest, env);
        if (fallback) return fallback;
      }
      const out = new Headers(response.headers);
      if (assistantRequest && response.ok) out.set('X-IA-AI-Provider','groq');
      for (const name of ['access-control-allow-origin','access-control-allow-credentials','set-cookie']) out.delete(name);
      out.set('Cache-Control', 'no-store');
      if (url.pathname === '/api/markets-proxy' && url.searchParams.has('symbols') && response.ok) {
        const data=normalizeMarketPayload(await response.json());
        out.delete('content-length');out.delete('content-encoding');out.delete('etag');
        out.set('X-IA-Delta-Basis','reported-daily-bars');
        return Response.json(data,{status:response.status,headers:out});
      }
      return new Response(response.body, {status: response.status, statusText: response.statusText, headers: out});
    } catch (error) {
      if (assistantRequest && !assistantRequest.bodyUsed) {
        const fallback = await publicAssistantFallback(assistantRequest, env);
        if (fallback) return fallback;
      }
      console.error('Upstream unavailable:', url.pathname, error?.message || 'unknown');
      return Response.json({error:{message:'Upstream service unavailable'}}, {status:502,headers:{'Cache-Control':'no-store'}});
    }
  }
};
