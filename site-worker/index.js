// Cloudflare-only gateway for the public site. No arbitrary URLs are accepted.
const ROUTES = {
  '/api/groq-proxy': { upstream: 'https://groq-proxy.insight-analytics.workers.dev/groq-proxy', methods: ['GET','POST'], binding: 'GROQ_PROXY' },
  '/api/markets-proxy': { upstream: 'https://startling-belekoy-b0ec70.netlify.app/markets-proxy', methods: ['GET'] },
  '/api/send-email': { upstream: 'https://startling-belekoy-b0ec70.netlify.app/send-email', methods: ['POST'] }
};
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = ROUTES[url.pathname];
    if (!route) return env.ASSETS.fetch(request);
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return new Response('Origin not allowed', {status: 403});
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Allow': route.methods.join(', '), 'Cache-Control': 'no-store' } });
    if (!route.methods.includes(request.method)) return new Response('Method not allowed', {status: 405, headers: { 'Allow': route.methods.join(', ') }});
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
    try {
      const forwarded = new Request(upstream, {method: request.method, headers, body: request.method === 'POST' ? request.body : undefined, redirect: 'manual'});
      const response = route.binding ? await env[route.binding].fetch(forwarded) : await fetch(forwarded);
      const out = new Headers(response.headers);
      for (const name of ['access-control-allow-origin','access-control-allow-credentials','set-cookie']) out.delete(name);
      out.set('Cache-Control', 'no-store');
      return new Response(response.body, {status: response.status, statusText: response.statusText, headers: out});
    } catch (error) {
      console.error('Upstream unavailable:', url.pathname, error?.message || 'unknown');
      return Response.json({error:{message:'Upstream service unavailable'}}, {status:502,headers:{'Cache-Control':'no-store'}});
    }
  }
};
