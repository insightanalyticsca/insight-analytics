const DEFAULT_MODEL = 'MyMemory Translation Memory + MT';
const MAX_BODY_BYTES = 48 * 1024;
const MAX_KEYS = 16;
const MAX_VALUE_CHARS = 10000;
const MAX_TOTAL_CHARS = 30000;
const TRANSLATION_CACHE_TTL = 60 * 60 * 24 * 30;
const inFlightTranslations = new Map();

const LANGUAGES = Object.freeze({
  es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', ru: 'Russian',
  zh: 'Simplified Chinese', vi: 'Vietnamese', ja: 'Japanese', ko: 'Korean',
  it: 'Italian', nl: 'Dutch', pl: 'Polish', tr: 'Turkish', ar: 'Arabic',
  hi: 'Hindi', id: 'Indonesian', th: 'Thai', sv: 'Swedish', da: 'Danish',
  no: 'Norwegian', fi: 'Finnish', el: 'Greek', cs: 'Czech', ro: 'Romanian',
  uk: 'Ukrainian', he: 'Hebrew', fa: 'Persian', bn: 'Bengali',
  tl: 'Filipino', ms: 'Malay'
});

const ALLOWED_ORIGINS = new Set([
  'https://insight-analytics.ca',
  'https://www.insight-analytics.ca',
  'https://insightanalyticsca.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000'
]);

function cors(origin) {
  const headers = {
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers': 'X-IA-Translation-Cache, Retry-After'
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(data, status, headers, extra) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }, headers || {}, extra || {})
  });
}

function countryLanguage(country) {
  // Automatic defaults for countries where one supported language is a
  // practical first choice. Multilingual countries and unmapped territories
  // fall back to the visitor's browser language, then English.
  const map = {
    // Spanish
    AR:'es', BO:'es', CL:'es', CO:'es', CR:'es', CU:'es', DO:'es',
    EC:'es', ES:'es', GT:'es', HN:'es', MX:'es', NI:'es', PA:'es',
    PE:'es', PR:'es', PY:'es', SV:'es', UY:'es', VE:'es',
    // French
    FR:'fr', SN:'fr', CI:'fr', CM:'fr', CD:'fr', CG:'fr', GA:'fr',
    GN:'fr', ML:'fr', NE:'fr', BF:'fr', TG:'fr', BJ:'fr', MG:'fr',
    // German
    DE:'de', AT:'de', LI:'de',
    // Portuguese
    PT:'pt', BR:'pt', AO:'pt', MZ:'pt',
    // Russian
    RU:'ru', BY:'ru', KZ:'ru',
    // East and Southeast Asia
    CN:'zh', VN:'vi', JP:'ja', KR:'ko', ID:'id', TH:'th',
    MY:'ms', PH:'tl',
    // Europe
    IT:'it', NL:'nl', PL:'pl', TR:'tr', SE:'sv', DK:'da',
    NO:'no', FI:'fi', GR:'el', CZ:'cs', RO:'ro', UA:'uk',
    // Middle East and South Asia
    SA:'ar', AE:'ar', QA:'ar', KW:'ar', BH:'ar', OM:'ar',
    EG:'ar', MA:'ar', DZ:'ar', TN:'ar', JO:'ar', LB:'ar',
    IQ:'ar', YE:'ar', IL:'he', IR:'fa', IN:'hi', BD:'bn'
  };
  return map[String(country || '').toUpperCase()] || 'en';
}

function modelText(data) {
  const parts = data && data.candidates && data.candidates[0] &&
    data.candidates[0].content && data.candidates[0].content.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map(function (p) { return p && typeof p.text === 'string' ? p.text : ''; }).join('').trim();
}

function parseModelJson(text) {
  if (!text) throw new Error('Translation provider returned an empty response.');
  let source = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(source);
  } catch (e) {
    const first = source.indexOf('{');
    const last = source.lastIndexOf('}');
    if (first >= 0 && last > first) return JSON.parse(source.slice(first, last + 1));
    throw new Error('Translation provider response was not valid JSON.');
  }
}

const MYMEMORY_EMAIL = 'register@insight-analytics.ca';
const MYMEMORY_ENDPOINT = 'https://api.mymemory.translated.net/get';
const MYMEMORY_MAX_BYTES = 450;

function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, '\u00a0')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCodePoint(Number(n)); })
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCodePoint(parseInt(n, 16)); });
}

function escapeHtmlText(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function splitUtf8Text(value, maxBytes) {
  const chunks = [];
  let remaining = value;
  while (remaining) {
    if (new TextEncoder().encode(remaining).length <= maxBytes) {
      chunks.push(remaining);
      break;
    }
    let cut = Math.min(remaining.length, maxBytes);
    while (cut > 0 && new TextEncoder().encode(remaining.slice(0, cut)).length > maxBytes) cut--;
    if (cut < remaining.length) {
      const boundary = remaining.lastIndexOf(' ', cut);
      if (boundary > Math.floor(cut * 0.55)) cut = boundary + 1;
    }
    if (cut <= 0) cut = 1;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  return chunks;
}

async function translateText(lang, text) {
  const decoded = decodeHtmlEntities(text);
  const pieces = splitUtf8Text(decoded, MYMEMORY_MAX_BYTES);
  const translated = [];
  for (const piece of pieces) {
    if (!piece.trim()) {
      translated.push(piece);
      continue;
    }
    const params = new URLSearchParams({
      q: piece,
      langpair: 'en|' + lang,
      de: MYMEMORY_EMAIL
    });
    const response = await fetch(MYMEMORY_ENDPOINT + '?' + params.toString(), {
      method: 'GET',
      headers: { 'Accept': 'application/json' }
    });
    if (!response.ok) {
      const upstreamBody = await response.text().catch(function () { return ''; });
      const error = new Error('MyMemory API HTTP ' + response.status);
      error.status = response.status;
      error.retryAfter = response.headers.get('Retry-After') || null;
      error.upstreamStatusText = response.statusText || null;
      error.upstreamDetails = upstreamBody.slice(0, 1200) || null;
      throw error;
    }
    const data = await response.json();
    if (!data || Number(data.responseStatus) !== 200 ||
        !data.responseData || typeof data.responseData.translatedText !== 'string') {
      const error = new Error(data && data.responseDetails
        ? String(data.responseDetails)
        : 'MyMemory returned an invalid translation response.');
      error.status = Number(data && data.responseStatus) === 429 ? 429 : 502;
      throw error;
    }
    translated.push(data.responseData.translatedText);
  }
  return escapeHtmlText(translated.join(''));
}

async function translate(lang, strings) {
  const result = {};
  for (const key of Object.keys(strings)) {
    // Keep every original HTML tag and attribute exactly as supplied. Only
    // text nodes are sent to MyMemory, in UTF-8-safe chunks below its 500-byte
    // request limit.
    const tokens = String(strings[key]).split(/(<[^>]*>)/g);
    const output = [];
    for (const token of tokens) {
      if (!token || /^<[^>]*>$/.test(token)) {
        output.push(token);
      } else {
        output.push(await translateText(lang, token));
      }
    }
    result[key] = output.join('');
  }
  return { translations: result, provider: 'MyMemory', model: 'MyMemory Translation Memory + MT' };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const headers = cors(origin);

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return json({ error: { message: 'Origin not allowed.' } }, 403);
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: headers });

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({
        ok: true,
        service: 'insight-analytics-translation',
        provider: 'MyMemory',
        model: 'MyMemory Translation Memory + MT',
        configured: true,
        contactEmailConfigured: true,
        dailyAllowance: '50000 characters (email-identified free tier)'
      }, 200, headers);
    }

    if (request.method === 'GET' && url.pathname === '/geo') {
      const country = request.cf && request.cf.country ? request.cf.country : '';
      return json({ country: country || null, lang: countryLanguage(country) }, 200, headers);
    }

    if (request.method !== 'POST' || url.pathname !== '/translate') {
      return json({ error: { message: 'Not found.' } }, 404, headers);
    }

        const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return json({ error: { message: 'Translation request is too large.' } }, 413, headers);
    }

    let raw;
    try { raw = await request.text(); }
    catch (e) { return json({ error: { message: 'Could not read request body.' } }, 400, headers); }
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
      return json({ error: { message: 'Translation request is too large.' } }, 413, headers);
    }

    let body;
    try { body = JSON.parse(raw); }
    catch (e) { return json({ error: { message: 'Request body must be valid JSON.' } }, 400, headers); }

    const lang = String(body.lang || '').toLowerCase().split('-')[0];
    if (!Object.prototype.hasOwnProperty.call(LANGUAGES, lang)) {
      return json({ error: { message: 'Unsupported target language.' } }, 400, headers);
    }

    const strings = body.strings;
    if (!strings || typeof strings !== 'object' || Array.isArray(strings)) {
      return json({ error: { message: 'The strings field must be an object.' } }, 400, headers);
    }
    const keys = Object.keys(strings);
    if (!keys.length || keys.length > MAX_KEYS) {
      return json({ error: { message: 'A request must contain between 1 and ' + MAX_KEYS + ' strings.' } }, 400, headers);
    }

    let totalChars = 0;
    for (const key of keys) {
      if (!/^[a-zA-Z0-9._:-]{1,120}$/.test(key)) {
        return json({ error: { message: 'Invalid translation key.' } }, 400, headers);
      }
      if (typeof strings[key] !== 'string' || strings[key].length > MAX_VALUE_CHARS) {
        return json({ error: { message: 'Each source string must be text and at most ' + MAX_VALUE_CHARS + ' characters.' } }, 400, headers);
      }
      totalChars += strings[key].length;
    }
    if (totalChars > MAX_TOTAL_CHARS) {
      return json({ error: { message: 'Combined source text exceeds the request limit.' } }, 413, headers);
    }

    // Translation output is deterministic for a language + exact source
    // payload. Cache by a stable SHA-256 key at the Cloudflare edge so
    // repeat visitors in the same data centre avoid another translation-provider call.
    const stableStrings = {};
    Object.keys(strings).sort().forEach(function (key) {
      stableStrings[key] = strings[key];
    });
    const cacheMaterial = lang + '\\n' + JSON.stringify(stableStrings);
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(cacheMaterial)
    );
    const cacheHash = Array.from(new Uint8Array(digest)).map(function (b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
    const cacheKey = new Request(
      new URL('/__ia_translation_cache/v3/' + cacheHash, url.origin).toString(),
      { method: 'GET' }
    );

    let edgeCache = null;
    try {
      if (typeof caches !== 'undefined' && caches.default) edgeCache = caches.default;
      if (edgeCache) {
        const cached = await edgeCache.match(cacheKey);
        if (cached) {
          return json(await cached.json(), 200, headers, {
            'X-IA-Translation-Cache': 'HIT'
          });
        }
      }
    } catch (cacheError) {
      console.warn('[IA Translation] Edge cache lookup failed:', cacheError && cacheError.message);
    }

    try {
      let result;
      if (inFlightTranslations.has(cacheHash)) {
        result = await inFlightTranslations.get(cacheHash);
      } else {
        const translationPromise = translate(lang, stableStrings);
        inFlightTranslations.set(cacheHash, translationPromise);
        try {
          result = await translationPromise;
        } finally {
          inFlightTranslations.delete(cacheHash);
        }
      }

      if (edgeCache) {
        try {
          await edgeCache.put(cacheKey, new Response(JSON.stringify(result), {
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'public, max-age=' + TRANSLATION_CACHE_TTL
            }
          }));
        } catch (cacheError) {
          console.warn('[IA Translation] Edge cache write failed:', cacheError && cacheError.message);
        }
      }

      return json(result, 200, headers, { 'X-IA-Translation-Cache': 'MISS' });
    } catch (error) {
      const upstreamStatus = error && Number(error.status) ? Number(error.status) : null;
      const status = upstreamStatus && upstreamStatus >= 400 && upstreamStatus < 500
        ? upstreamStatus
        : 502;
      console.error('[IA Translation] MyMemory request failed:', error && error.message ? error.message : error);
      return json({
        error: {
          message: error && error.message ? error.message : 'Translation provider failed.',
          upstreamStatus: upstreamStatus,
          upstreamStatusText: error && error.upstreamStatusText ? error.upstreamStatusText : null,
          upstreamDetails: error && error.upstreamDetails ? error.upstreamDetails : null
        }
      }, status, headers, status === 429 ? { 'Retry-After': error.retryAfter || '10' } : {});
    }
  }
};
