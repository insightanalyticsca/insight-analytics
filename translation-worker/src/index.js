const AI_MODEL = '@cf/zai-org/glm-4.7-flash';
const MAX_BODY_BYTES = 48 * 1024;
const MAX_KEYS = 16;
const MAX_VALUE_CHARS = 10000;
const MAX_TOTAL_CHARS = 30000;
const TRANSLATION_CACHE_TTL = 60 * 60 * 24 * 30;
const inFlightTranslations = new Map();

// Short-tagless UI strings are translated several at a time in ONE model
// call. Each segment keeps its own validation and its own individual-call
// fallback, so a weak or skipped segment is retried exactly like before —
// batching only removes the per-call prompt overhead (8 calls → 1) and the
// concurrency queue waves (8 ÷ AI_CONCURRENCY round trips → 1).
const BATCH_SEGMENTS = 8;
// Same size class the per-element retry logic already treats as "short".
const SHORT_ELEMENT_MAX_CHARS = 180;

// Designated definitions that must survive translation verbatim — product
// names, formats, and standard acronyms the site treats as protected terms
// ("Power BI" etc.). Matching is case-sensitive so only the canonical brand
// spelling is masked; extend this list as new terms appear on the site.
const PROTECTED_TERMS = Object.freeze([
  // The site brand must never be localized (a model rendered it as the
  // nonsensical "Görünüm Analitik" in Turkish). Keep it first so every
  // occurrence of the exact brand spelling is masked before inference.
  'Insight Analytics',
  'Power BI', 'Power Query', 'Power Automate', 'Microsoft Fabric',
  'Excel', 'Azure', 'Tableau', 'Looker', 'Snowflake', 'Databricks',
  'DAX', 'SQL', 'ETL', 'API', 'KPI', 'JSON', 'CSV', 'PDF',
  'Groq', 'Cloudflare', 'GitHub'
]);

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
  'https://insight-analytics.insight-analytics.workers.dev',
  'https://insightanalyticsca.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000'
]);

function isAllowedOrigin(origin) {
  if (origin && ALLOWED_ORIGINS.has(origin)) return true;

  // Permit only this site's HTTPS Cloudflare Workers Builds preview hosts:
  // stable branch URLs and immutable deployment URLs share this exact suffix.
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'https:' &&
      /^[a-z0-9]+(?:-[a-z0-9]+)*-insight-analytics\.insight-analytics\.workers\.dev$/i.test(parsed.hostname);
  } catch (_) {
    return false;
  }
}

function cors(origin) {
  const headers = {
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers': 'X-IA-Translation-Cache, Retry-After'
  };
  if (isAllowedOrigin(origin)) headers['Access-Control-Allow-Origin'] = origin;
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

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(String(value))
  );
  return Array.from(new Uint8Array(digest)).map(function (b) {
    return b.toString(16).padStart(2, '0');
  }).join('');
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

const AI_MAX_BYTES = 1800;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countOccurrences(haystack, needle) {
  return String(haystack || '').split(needle).length - 1;
}

// Replace every protected term with a numbered marker the model is told to
// copy verbatim. Non-breaking spaces are folded to regular spaces first so
// "Power&nbsp;BI" is still recognized as the term. Brand names are often
// split by inline markup ("Insight <b>Analytics</b>") — the term's words may
// be separated by whitespace and/or protected tag markers, in which case the
// whole span (tags included) is guarded as ONE unit and restored verbatim.
function maskProtectedTerms(text) {
  let masked = String(text || '').replace(/\u00a0/g, ' ');
  const terms = [];
  // Keep literal URLs, email addresses and relative paths byte-for-byte.
  // Split on tag markers so a closing link marker cannot become part of a URL.
  masked = masked.split(/(ZXQIA_TAG_\d{4}_QXZ)/g).map(function(part) {
    if (/^ZXQIA_TAG_\d{4}_QXZ$/.test(part)) return part;
    return part.replace(/(?:https?:\/\/|www\.|mailto:|tel:)[^\s<>"'()[\]{}]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?:\/[^\s<>"'()[\]{}]*)?|(?:\.\.?\/|\/)[A-Za-z][A-Za-z0-9._~!$&*+,;=:@%/?#-]*/gi, function(match) {
      const marker = 'ZXQIA_TERM_' + String(terms.length).padStart(4, '0') + '_QXZ';
      terms.push({marker:marker,term:match});
      return marker;
    });
  }).join('');
  for (const term of PROTECTED_TERMS) {
    const words = term.split(' ').map(escapeRegExp);
    const pattern = new RegExp(words.join('(?:\\s|ZXQIA_TAG_\\d{4}_QXZ)+'), 'g');
    masked = masked.replace(pattern, function (match) {
      const marker = 'ZXQIA_TERM_' + String(terms.length).padStart(4, '0') + '_QXZ';
      terms.push({ marker: marker, term: match });
      return marker;
    });
  }
  return { masked: masked, terms: terms };
}

// Restore the original wording after validation. Every marker must appear
// exactly once — a dropped, duplicated, or altered marker means the model
// mangled a protected term, so the element fails and the browser retries it.
function restoreProtectedTerms(text, terms) {
  let restored = String(text || '');
  for (const item of terms) {
    const hits = countOccurrences(restored, item.marker);
    if (hits !== 1) {
      throw new Error('Translation validation failed: protected term marker ' +
        item.marker + ' appeared ' + hits + ' times; expected exactly once.');
    }
    restored = restored.split(item.marker).join(item.term);
  }
  if (/ZXQIA_TERM_\d{4}_QXZ/.test(restored)) {
    throw new Error('Translation validation failed: an unknown protected term marker remains in the output.');
  }
  return restored;
}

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

// v39: split a markerized element (ZXQIA_TAG_/ZXQIA_TERM_ placeholders still
// inline) into sentence chunks small enough that the model reliably preserves
// the one or two markers each chunk carries. Markers are atomic: a chunk
// boundary never falls inside a placeholder. Used only as the last-resort
// fallback after whole-element translation attempts fail validation.
function splitProtectedChunks(text, maxChunk) {
  const MAX_CHUNK = maxChunk || 340;
  const MIN_CHUNK = Math.min(140, Math.floor(MAX_CHUNK / 2.4));
  const MARKER_RE = /^ZXQIA_(?:TAG|TERM)_\d{4}_QXZ/;
  const chunks = [];
  let current = '';
  let i = 0;
  while (i < text.length) {
    if (MARKER_RE.test(text.slice(i))) {
      current += text.slice(i, i + 18); // 'ZXQIA_TAG_0000_QXZ'.length
      i += 18;
      continue;
    }
    const ch = text[i];
    current += ch;
    i++;
    if (current.length >= MAX_CHUNK) {
      chunks.push(current.trim());
      current = '';
      continue;
    }
    if (current.length >= MIN_CHUNK && /[.!?。！？；;]/.test(ch)) {
      while (i < text.length && /\s/.test(text[i])) { current += text[i]; i++; }
      chunks.push(current.trim());
      current = '';
    }
  }
  const tail = current.trim();
  if (tail) {
    if (chunks.length && tail.length < MIN_CHUNK / 2) {
      chunks[chunks.length - 1] += ' ' + tail;
    } else {
      chunks.push(tail);
    }
  }
  return chunks.filter(Boolean);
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

function validateTranslation(source, translated) {
  const original = String(source || '').trim();
  const output = String(translated || '').trim();
  if (!output) throw new Error('Translation validation failed: empty output.');

  // A successful model response must actually translate the source. Returning
  // the original text unchanged is not a valid translation and must not be
  // cached or shown as a successful result for a non-English target locale.
  // Protected HTML and term markers are stripped first: a short heading that
  // is entirely a protected term (e.g. just "Power BI") normalizes to an empty
  // string on both sides and skips the unchanged check instead of failing.
  const normalizeForComparison = function (value) {
    return String(value || '')
      .replace(/ZXQIA_TAG_\d{4}_QXZ/g, '')
      .replace(/ZXQIA_TERM_\d{4}_QXZ/g, '')
      .normalize('NFKC')
      .toLocaleLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '');
  };
  if (normalizeForComparison(original) &&
      normalizeForComparison(original) === normalizeForComparison(output)) {
    throw new Error('Translation validation failed: model returned the source text unchanged.');
  }

  // Prompt-echo signature: a response that embeds the complete source text
  // while being far longer than it is a model echoing its own instructions,
  // not a translation. Short strings are the exposed case — their few words
  // cannot trip the phrase-level residual-English checks, and the unchanged
  // gate above only fires when the output EQUALS the source. A legitimate
  // translation never contains the full normalized source text.
  const sourceNorm = normalizeForComparison(original);
  const outputNorm = normalizeForComparison(output);
  if (sourceNorm && outputNorm.indexOf(sourceNorm) !== -1 &&
      outputNorm.length > Math.max(sourceNorm.length * 2, sourceNorm.length + 40)) {
    throw new Error('Translation validation failed: output embeds the full source text (prompt echo).');
  }

  // Long source strings need a proportionate completion budget. Reject outputs
  // that are implausibly short or excessively expanded rather than caching them.
  if (original.length >= 240 && output.length < Math.max(100, original.length * 0.35)) {
    throw new Error('Translation validation failed: output appears truncated.');
  }
  if (original.length >= 180 && output.length > Math.max(700, original.length * 2.8)) {
    throw new Error('Translation validation failed: output is implausibly long.');
  }

  // Detect model loops such as repeating "Azure Test Plans" many times, or
  // short-phrase loops like "Mga Konektado" x50 from a derailed batch call.
  // Only flag repeated phrases when the repetition is absent from the
  // source, so legitimate repeated wording in the original is preserved.
  // NOTE: the word regex previously read [\\p{L}\\p{N}] — inside a regex
  // literal that matches a literal backslash, not a Unicode letter, so
  // words() returned [] for every text and this detector never fired.
  const words = function (value) {
    return value.toLocaleLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || [];
  };
  const sourceWords = words(original);
  const outputWords = words(output);
  const sourceCounts = new Map();
  for (let size = 2; size <= 7; size++) {
    for (let i = 0; i <= sourceWords.length - size; i++) {
      const phrase = sourceWords.slice(i, i + size).join(' ');
      if (size === 2 && phrase.length < 8) continue;
      if (size >= 3 && phrase.length < 12) continue;
      sourceCounts.set(phrase, (sourceCounts.get(phrase) || 0) + 1);
    }
  }
  for (let size = 2; size <= 7; size++) {
    const counts = new Map();
    for (let i = 0; i <= outputWords.length - size; i++) {
      const phrase = outputWords.slice(i, i + size).join(' ');
      if (size === 2 && phrase.length < 8) continue;
      if (size >= 3 && phrase.length < 12) continue;
      const count = (counts.get(phrase) || 0) + 1;
      counts.set(phrase, count);
      const sourceCount = sourceCounts.get(phrase) || 0;
      const minCount = size === 2 ? 8 : 6;
      const extra = size === 2 ? 6 : 5;
      if (count >= minCount && count - sourceCount >= extra &&
          count >= Math.max(minCount, sourceCount * 3)) {
        throw new Error('Translation validation failed: repeated phrase loop detected ("' +
          phrase + '" x' + count + ').');
      }
    }
  }

  return output;
}

function validateNoResidualEnglish(source, translated) {
  const clean = function (value) {
    return String(value || '').replace(/ZXQIA_TAG_\d{4}_QXZ/g, ' ')
      .replace(/ZXQIA_TERM_\d{4}_QXZ/g, ' ')
      .normalize('NFKC').toLocaleLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
  };
  const sourceText = clean(source);
  const outputText = clean(translated);
  if (!sourceText || !outputText) return translated;

  // Catch short interface labels often left in English inside translated HTML.
  const residualLabels = [
    /\btoday\s*:/i, /\btarget\s*:/i, /\bwhat\s+ia\s+does\s*:/i,
    /\bthe\s+pain\s*:/i, /\bthe\s+outcome\s*:/i, /\bconcept\b/i
  ];
  residualLabels.forEach(function (pattern) {
    const match = String(source || '').match(pattern);
    if (match && pattern.test(String(translated || ''))) {
      throw new Error('Translation validation failed: untranslated English label "' + match[0] + '".');
    }
  });

  // Catch copied English phrases while allowing isolated technical terms,
  // acronyms, and product names such as Power BI and Excel.
  const functionWords = new Set([
    'a','an','and','are','as','at','before','by','can','does','for','from',
    'how','in','into','is','it','its','more','not','of','on','or','our',
    'over','that','the','their','them','then','there','these','this','those',
    'to','under','was','were','what','when','where','which','who','with',
    'without','you','your'
  ]);
  const sourceWords = sourceText.split(' ');
  const outputWords = outputText.split(' ');
  for (let size = 4; size <= Math.min(10, sourceWords.length); size++) {
    for (let i = 0; i <= sourceWords.length - size; i++) {
      const phrase = sourceWords.slice(i, i + size);
      let functionCount = 0;
      phrase.forEach(function (word) { if (functionWords.has(word)) functionCount++; });
      if (functionCount < 2) continue;
      const phraseText = phrase.join(' ');
      for (let j = 0; j <= outputWords.length - size; j++) {
        if (outputWords.slice(j, j + size).join(' ') === phraseText) {
          throw new Error('Translation validation failed: English phrase remains untranslated ("' + phraseText + '").');
        }
      }
    }
  }
  return translated;
}

function extractTranslatedText(result) {
  if (typeof result === 'string') return result.trim();
  if (!result || typeof result !== 'object') return '';
  if (typeof result.response === 'string' && result.response.trim()) return result.response.trim();
  if (result.choices && result.choices[0]) {
    const choice = result.choices[0];
    if (choice.message && typeof choice.message.content === 'string' && choice.message.content.trim()) return choice.message.content.trim();
    if (typeof choice.text === 'string' && choice.text.trim()) return choice.text.trim();
  }
  const candidates = [
    result.translated_text,
    result.translation,
    result.translatedText,
    result.result && result.result.translated_text,
    result.result && result.result.translation
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

// Keep provider pressure moderate. Large page translations can contain many
// independent text nodes; too much parallelism can trigger transient AI gateway
// failures even when the account has remaining daily allowance.
const AI_CONCURRENCY = 3;

function wait(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function isTransientAiError(error) {
  const status = Number(error && (error.status || error.upstreamStatus)) || 0;
  // Do not retry 4xx responses such as quota/rate-limit errors: repeating those
  // calls cannot restore allowance and would make the queue slower.
  if (status >= 400 && status < 500) return false;
  if (status >= 500) return true;
  // Workers AI can also surface transient network/gateway failures without a
  // numeric status. Retry those, but not ordinary application/validation errors.
  const message = String(error && error.message || error || '').toLowerCase();
  return !status && /timeout|timed out|network|fetch failed|temporar|overloaded|unavailable|gateway|connection reset/i.test(message);
}

async function runAiWithRetry(env, payload) {
  const maxAttempts = 3;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await env.AI.run(AI_MODEL, {
        ...payload,
        // GLM-4.7-Flash defaults to chain-of-thought reasoning. Translation
        // does not need it; disabling thinking prevents reasoning tokens from
        // consuming the completion budget without producing visible text.
        chat_template_kwargs: {
          ...(payload.chat_template_kwargs || {}),
          enable_thinking: false
        }
      });
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isTransientAiError(error)) throw error;

      // Short bounded backoff: 300 ms, then 900 ms, with small jitter to avoid
      // synchronized retries when several translation requests fail together.
      const baseDelay = attempt === 1 ? 300 : 900;
      const jitter = Math.floor(Math.random() * 150);
      console.warn('[IA Translation] Transient AI error; retrying attempt ' + (attempt + 1) + '/' + maxAttempts + ':', error && error.message ? error.message : error);
      await wait(baseDelay + jitter);
    }
  }

  throw lastError;
}

async function runWithConcurrency(items, concurrency, mapper) {
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  if (!workerCount) return;

  async function runOne() {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      await mapper(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, runOne));
}

async function translate(env, lang, strings) {
  const prepared = {};
  const jobs = [];
  // Short, tag-free strings go through one multi-segment model call instead
  // of one call per string. Strings with any HTML placeholder stay on the
  // proven per-element path so tag markers are never split across segments.
  const batchCandidates = [];
  const failedKeys = new Set();
  // Last error observed on a per-element or batch attempt. Surfaced only
  // when the whole response would be empty, so the browser can distinguish
  // "provider down/quota exhausted" (HTTP 429/5xx, client shows a notice
  // and backs off) from a partial success (HTTP 200, browser applies what
  // succeeded and re-tries the rest).
  let lastJobError = null;

  // Translate a whole HTML text element in one model call whenever it fits
  // the safe input budget. The former implementation called the model once
  // for every text fragment between inline tags; heavily emphasized article
  // paragraphs could therefore create 10-30 calls each and fail as a batch.
  // Protected placeholders keep the original HTML (links, emphasis, etc.)
  // intact while the model translates the complete sentence flow.
  for (const key of Object.keys(strings)) {
    const sourceHtml = String(strings[key]);
    const tokens = sourceHtml.split(/(<[^>]*>)/g);
    const tagMap = [];
    // An opening tag immediately followed by its own closing tag with no text
    // between them (icons like <i class="fas …"></i>, CSS bullets like
    // <span class="dot"></span>, empty links) MUST become ONE marker. When
    // each tag was a separate marker, the model was free to write a
    // translation between them; the restored markup then rendered text
    // inside the icon PLUS a second translation after it — the "double
    // label" seen on buttons and pills (e.g. "Demo Talep Et Demo Al").
    let protectedSource = '';
    for (let ti = 0; ti < tokens.length; ti++) {
      const token = tokens[ti];
      if (!/^<[^>]*>$/.test(token)) {
        protectedSource += decodeHtmlEntities(token);
        continue;
      }
      const nameMatch = /^<([a-zA-Z][a-zA-Z0-9]*)/.exec(token);
      // String.split with a capturing regex yields an EMPTY STRING token
      // between two adjacent tags ("<i …></i>" → ['<i …>', '', '</i>']), so
      // the matching closing tag may sit past empty-string artifacts.
      let look = ti + 1;
      while (look < tokens.length && tokens[look] === '') look++;
      const nextToken = look < tokens.length ? tokens[look] : null;
      if (nameMatch && nextToken &&
          new RegExp('^</' + nameMatch[1] + '\\s*>$', 'i').test(nextToken)) {
        const pairMarker = 'ZXQIA_TAG_' + String(tagMap.length).padStart(4, '0') + '_QXZ';
        tagMap.push({ marker: pairMarker, html: token + nextToken });
        protectedSource += pairMarker;
        ti = look; // consume everything up to and including the closing tag
        continue;
      }
      const marker = 'ZXQIA_TAG_' + String(tagMap.length).padStart(4, '0') + '_QXZ';
      tagMap.push({ marker: marker, html: token });
      protectedSource += marker;
    }

    if (!protectedSource.trim()) {
      prepared[key] = { mode: 'literal', value: sourceHtml };
      continue;
    }

    // Mask protected terms before the size check so marker overhead is
    // accounted for and every fitting element goes through the protected path.
    const wholeMask = maskProtectedTerms(protectedSource);

    if (new TextEncoder().encode(wholeMask.masked).length <= AI_MAX_BYTES) {
      prepared[key] = {
        mode: 'protected',
        source: wholeMask.masked,
        tags: tagMap,
        translated: ''
      };
      const eligibleForBatch = tagMap.length === 0 &&
        wholeMask.masked.length <= SHORT_ELEMENT_MAX_CHARS;
      (eligibleForBatch ? batchCandidates : jobs).push({
        mode: 'protected',
        key: key,
        text: wholeMask.masked,
        tags: tagMap,
        terms: wholeMask.terms
      });
      continue;
    }

    // Very long individual elements retain the proven legacy chunking path.
    const parts = tokens.map(function (token) {
      if (!token || /^<[^>]*>$/.test(token)) {
        return { type: 'literal', value: token };
      }
      const decoded = decodeHtmlEntities(token);
      if (!decoded.trim()) return { type: 'literal', value: decoded };
      const chunks = splitUtf8Text(decoded, AI_MAX_BYTES);
      if (!chunks.length) return { type: 'literal', value: decoded };
      const part = { type: 'translated', chunks: new Array(chunks.length) };
      chunks.forEach(function (chunk, chunkIndex) {
        if (!chunk.trim()) {
          part.chunks[chunkIndex] = chunk;
        } else {
          const chunkMask = maskProtectedTerms(chunk);
          jobs.push({
            mode: 'fragment',
            key: key,
            text: chunkMask.masked,
            terms: chunkMask.terms,
            target: part.chunks,
            targetIndex: chunkIndex
          });
        }
      });
      return part;
    });
    prepared[key] = { mode: 'legacy', parts: parts };
  }

  const modelCallCount = batchCandidates.length + jobs.length;
  if (modelCallCount && (!env.AI || typeof env.AI.run !== 'function')) {
    throw new Error('Cloudflare Workers AI binding is not configured.');
  }

  // Short, tag-free strings are translated several at a time in ONE model
  // call; every other element keeps the proven per-element path. Segments
  // are numbered in the prompt, split back out of the response, and each is
  // validated with the exact same gates as an individual element. Any
  // segment the model skipped, merged, or failed validation for falls back
  // to the per-element path, so batching changes speed — never the gates.
  const individualJobs = jobs.slice();
  const batchGroups = [];
  for (let i = 0; i < batchCandidates.length; i += BATCH_SEGMENTS) {
    batchGroups.push({ mode: 'batch', segments: batchCandidates.slice(i, i + BATCH_SEGMENTS) });
  }

  const runIndividualJob = async function (job) {
    try {
      // Keep exact leading/trailing whitespace in the legacy fragment path.
    const leading = job.mode === 'fragment' ? (job.text.match(/^\s+/u) || [''])[0] : '';
    const trailing = job.mode === 'fragment' ? (job.text.match(/\s+$/u) || [''])[0] : '';
    const core = job.mode === 'fragment'
      ? job.text.slice(leading.length, job.text.length - trailing.length)
      : job.text;

    if (!core) {
      job.target[job.targetIndex] = job.text;
      return;
    }

    const markupInstruction = ((job.mode === 'protected' && job.tags.length) ||
        (job.terms && job.terms.length))
      ? ' The source contains protected markers such as ZXQIA_TAG_0000_QXZ or ZXQIA_TERM_0000_QXZ. Copy every marker exactly once and in the same order. They represent HTML tags, links, or protected product names; do not translate, edit, duplicate, remove, or move them.'
      : '';

    const baseSystemPrompt =
      'Translate into natural, idiomatic professional ' + LANGUAGES[lang] +
      ' for a business intelligence and data engineering consultancy. Translate EVERY human-readable phrase, including short labels, headings, button text, and text enclosed by HTML markers. Do not leave English interface labels or sentence fragments in the output. Preserve meaning and all details. Keep only proper names, product names such as Power BI and Excel, and standard acronyms unchanged. Do not summarize, add explanations, or omit content. Return only the translation.' +
      markupInstruction;

    // One model attempt over a given (markerized) core, with validation.
    // Shared by the whole-element loop below and the v39 chunked fallback.
    // Returns { raw, text } so the correction loop can feed the rejected
    // draft back to the model; throws an error carrying .rawDraft when
    // validation rejects the draft.
    const attemptCoreTranslation = async function (coreText, translationAttempt, previousDraft) {
      // Short headings and labels are disproportionately likely to be left
      // in English by the model; long texts get the correction-pass wording.
      const isShortElement = coreText.length <= 180;
      // v39: the model sometimes replaces placeholder tokens with REAL HTML
      // tags (<strong>…) in its draft, which trips the exact marker check.
      // Spell the rule out whenever the core carries markers.
      const markerEcho = /ZXQIA_(?:TAG|TERM)_\d{4}_QXZ/.test(coreText)
        ? ' The source contains placeholder tokens such as ZXQIA_TAG_0000_QXZ. Output each placeholder token exactly as it appears in the source — never replace a placeholder token with real HTML tags, and never invent, reorder, merge, or drop one.'
        : '';
      const correctionInstruction = isShortElement
        ? ' This is a short heading, title, or interface label. Translate the entire wording naturally into ' +
          LANGUAGES[lang] + '. Do not leave any English descriptive words or phrases in the result. Keep only genuine proper names, product names, and standard acronyms unchanged.'
        : ' This is a correction pass: the previous draft failed validation because it retained source-language wording. Translate the complete source into ' +
          LANGUAGES[lang] + ', including every clause and phrase. Do not copy any English sentence or phrase from the source unless it is a proper name, product name, or standard acronym.';
      const messages = [
        {
          role: 'system',
          content: (translationAttempt === 0
            ? baseSystemPrompt
            : baseSystemPrompt + correctionInstruction) + markerEcho
        },
        {
          role: 'user',
          content: translationAttempt === 0
            ? coreText
            : 'Translate this complete source text. The previous draft was rejected for leaving source-language wording untranslated. Return a complete, corrected translation only.\\n\\nSOURCE:\\n' +
              coreText + '\\n\\nREJECTED DRAFT:\\n' + (previousDraft || '')
        }
      ];

      // v38: the old 1800-token cap truncated long article paragraphs (a
      // 3000+ char element needs ~2000+ output tokens for CJK scripts), and
      // a truncated draft always fails residual-English validation — every
      // attempt failed, the key was silently omitted from the response, and
      // the client then capped it out of all future scans. v39: 2.2x — CJK
      // output runs ~1.0-1.3 tokens per source character, so 1.6x left
      // borderline paragraphs (470+ chars) with a budget the full Chinese
      // translation could exceed, and the draft came back truncated.
      const response = await runAiWithRetry(env, {
        messages: messages,
        temperature: translationAttempt === 0 ? 0.2 : 0.1,
        max_completion_tokens: Math.max(400, Math.min(8000, Math.ceil(coreText.length * 2.2)))
      });

      const rawDraft = extractTranslatedText(response);
      if (!rawDraft) {
        throw new Error('Cloudflare Workers AI returned an empty or unrecognized translation response.');
      }
      try {
        return {
          raw: rawDraft,
          text: validateNoResidualEnglish(coreText, validateTranslation(coreText, rawDraft))
        };
      } catch (validationFailure) {
        validationFailure.rawDraft = rawDraft;
        throw validationFailure;
      }
    };


    const translateProtectedByChunks = async function () {
      if (job.mode !== 'protected' || !job.tags || !job.tags.length) return null;
      // Two passes: normal sentence chunks first; if any chunk still fails,
      // one more pass with smaller chunks (more attempts per chunk too).
      // Pieces within a pass run with small internal concurrency (2) so a
      // five-chunk paragraph finishes in roughly two chunk latencies, not
      // five — the client's request stall guard aborts at 40s, and the
      // strict-order queue holds a pipeline slot meanwhile.
      for (const chunkTarget of [340, 220]) {
        const pieces = core.length <= chunkTarget ? [core] : splitProtectedChunks(core, chunkTarget);
        if (!pieces.length || pieces.length > 16) continue;
        const results = new Array(pieces.length).fill(null);
        let nextIndex = 0;
        let poisoned = false;
        const translatePiece = async function (piece, maxPieceAttempts) {
          const wantMarkers = piece.match(/ZXQIA_(?:TAG|TERM)_\d{4}_QXZ/g) || [];
          for (let attempt = 0; attempt < maxPieceAttempts; attempt++) {
            try {
              const candidate = await attemptCoreTranslation(piece, attempt, '');
              const gotMarkers = candidate.text.match(/ZXQIA_(?:TAG|TERM)_\d{4}_QXZ/g) || [];
              if (JSON.stringify(gotMarkers) !== JSON.stringify(wantMarkers)) {
                throw new Error('Chunked fallback: HTML placeholders changed or reordered.');
              }
              return candidate.text;
            } catch (chunkError) { /* retry, then fall down the ladder */ }
          }
          // Bulletproof rung: peel the markers off, translate the plain text
          // between them, stitch markers back at source-relative positions.
          // Markers never reach the model, so the order check cannot fail.
          const seq = [];
          const re = /ZXQIA_(?:TAG|TERM)_\d{4}_QXZ/g;
          let m, cursor = 0;
          while ((m = re.exec(piece)) !== null) {
            if (m.index > cursor) seq.push({ type: 'text', value: piece.slice(cursor, m.index) });
            seq.push({ type: 'marker', value: m[0] });
            cursor = m.index + m[0].length;
          }
          if (cursor < piece.length) seq.push({ type: 'text', value: piece.slice(cursor) });
          const out = [];
          for (const item of seq) {
            if (item.type === 'marker') { out.push(item.value); continue; }
            const plain = String(item.value || '').trim();
            if (!plain) continue;
            let done = null;
            for (let attempt = 0; attempt < 2 && !done; attempt++) {
              try {
                done = (await attemptCoreTranslation(plain, attempt, '')).text;
              } catch (plainError) { /* retry once, then abort the ladder */ }
            }
            if (!done) return null;
            out.push(done);
          }
          return out.join(' ');
        };
        const pieceWorker = async function () {
          while (!poisoned) {
            const idx = nextIndex++;
            if (idx >= pieces.length) return;
            const maxPieceAttempts = chunkTarget === 340 ? 2 : 3;
            const pieceText = await translatePiece(pieces[idx], maxPieceAttempts);
            if (!pieceText) { poisoned = true; return; }
            results[idx] = pieceText;
          }
        };
        await Promise.all([
          pieceWorker(),
          pieces.length > 1 ? pieceWorker() : Promise.resolve()
        ]);
        if (!poisoned && results.every(Boolean)) return results.join(' ');
      }
      return null;
    };

    let rawTranslatedText = '';
    let translatedText = '';
    let validationError = null;
    const maxTranslationAttempts = job.tags && job.tags.length ? 2 : 3;
    for (let translationAttempt = 0; translationAttempt < maxTranslationAttempts; translationAttempt++) {
      try {
        const result = await attemptCoreTranslation(core, translationAttempt, rawTranslatedText);
        rawTranslatedText = result.raw;
        // v39: the HTML placeholder order check MUST run inside the retry
        // loop. It previously ran only after the loop, so a draft that
        // passed residual-English validation with wrong markers "succeeded"
        // and then blew the post-loop check — the chunked fallback never
        // ran and tag-heavy paragraphs failed deterministically.
        let candidate = result.text;
        if (job.mode === 'protected' && job.tags && job.tags.length) {
          const wantMarkers = job.tags.map(function (tag) { return tag.marker; });
          const gotMarkers = candidate.match(/ZXQIA_TAG_\d{4}_QXZ/g) || [];
          if (JSON.stringify(gotMarkers) !== JSON.stringify(wantMarkers)) {
            throw new Error('Translation validation failed: HTML placeholders were changed, omitted, duplicated, or reordered.');
          }
        }
        translatedText = candidate;
        validationError = null;
        break;
      } catch (error) {
        rawTranslatedText = error.rawDraft || rawTranslatedText;
        validationError = error;
        // Never spend more inference calls repeating a provider rejection.
        const providerStatus = Number(error && (error.status || error.upstreamStatus)) || 0;
        if (providerStatus >= 400 && providerStatus < 500 ||
            /\b(?:3036|3040|5035)\b|quota|rate.limit/i.test(String(error && error.message || ''))) throw error;
        if (translationAttempt === maxTranslationAttempts - 1) {
          const chunkedFallback = await translateProtectedByChunks();
          if (chunkedFallback) {
            translatedText = chunkedFallback;
            validationError = null;
            console.warn('[IA Translation] Chunked fallback rescued a long element:', {
              language: lang,
              key: job.key || null,
              coreLength: core.length
            });
            break;
          }
          throw error;
        }
      }
    }

    if (validationError || !translatedText) {
      throw validationError || new Error('Translation validation failed: no complete translation was produced.');
    }

    if (job.terms && job.terms.length) {
      translatedText = restoreProtectedTerms(translatedText, job.terms);
    }

    if (job.mode === 'protected') {
      const markers = job.tags.map(function (tag) { return tag.marker; });
      const returnedMarkers = translatedText.match(/ZXQIA_TAG_\d{4}_QXZ/g) || [];
      if (JSON.stringify(returnedMarkers) !== JSON.stringify(markers)) {
        throw new Error('Translation validation failed: HTML placeholders were changed, omitted, duplicated, or reordered.');
      }

      let restored = '';
      let cursor = 0;
      job.tags.forEach(function (tag) {
        const markerIndex = translatedText.indexOf(tag.marker, cursor);
        if (markerIndex < 0) throw new Error('Translation validation failed: an HTML placeholder is missing.');
        restored += escapeHtmlText(translatedText.slice(cursor, markerIndex));
        restored += tag.html;
        cursor = markerIndex + tag.marker.length;
      });
      restored += escapeHtmlText(translatedText.slice(cursor));
      prepared[job.key].translated = restored;
    } else {
      job.target[job.targetIndex] = leading + translatedText + trailing;
    }
    } catch (error) {
      // One troublesome paragraph must not discard every other successful
      // string in the same visible-section request. Return successful keys;
      // the browser will retry only the missing visible keys on its next pass.
      lastJobError = lastJobError || error;
      if (job.key) failedKeys.add(job.key);
      console.warn('[IA Translation] Individual text element failed:', {
        language: lang,
        key: job.key || null,
        message: String(error && error.message ? error.message : error)
      });
    }
  };

  const runBatchCall = async function (group) {
    const segments = group.segments.map(function (job) {
      return { job: job, core: String(job.text).trim() };
    });
    let failedSegmentIndex = -1;
    let wholeCallFailed = false;
    try {
      const numberedSource = segments.map(function (segment, index) {
        return '@@IA' + (index + 1) + '@@\n' + segment.core;
      }).join('\n');

      const hasTermMarkers = segments.some(function (segment) {
        return segment.job.terms && segment.job.terms.length;
      });
      const batchMarkupInstruction = hasTermMarkers
        ? ' The source contains protected term markers such as ZXQIA_TERM_0000_QXZ. Copy every marker exactly once and in the same position within its segment. They represent protected product names; do not translate, edit, duplicate, remove, or move them.'
        : '';

      const batchSystemPrompt =
        'Translate into natural, idiomatic professional ' + LANGUAGES[lang] +
        ' for a business intelligence and data engineering consultancy. Translate EVERY human-readable phrase, including short labels, headings, and button text. Do not leave English interface labels or sentence fragments in the output. Preserve meaning and all details. Keep only proper names, product names such as Power BI and Excel, and standard acronyms unchanged. Do not summarize, add explanations, or omit content.' +
        ' The source contains several numbered segments. Each segment begins with a marker like @@IA1@@. Translate each segment independently and output every translated segment prefixed with the SAME marker, in the SAME order, one segment per block. Never merge, split, reorder, add, or drop segments. Output nothing except the marked segments.' +
        batchMarkupInstruction;

      const segmentBudget = segments.reduce(function (sum, segment) {
        return sum + Math.ceil(segment.core.length * 1.2);
      }, 0);
      const completionBudget = Math.max(800, Math.min(8000, segmentBudget + 120 * segments.length));

      const response = await runAiWithRetry(env, {
        messages: [
          { role: 'system', content: batchSystemPrompt },
          { role: 'user', content: numberedSource }
        ],
        temperature: 0.2,
        max_completion_tokens: completionBudget
      });

      const rawOutput = extractTranslatedText(response);
      if (!rawOutput) {
        throw new Error('Cloudflare Workers AI returned an empty batch response.');
      }

      const segmentOutputs = {};
      const segmentPattern = /@@IA(\d+)@@\s*([\s\S]*?)(?=@@IA\d+@@|$)/g;
      let segmentMatch;
      while ((segmentMatch = segmentPattern.exec(rawOutput)) !== null) {
        const segmentNumber = Number(segmentMatch[1]);
        if (segmentNumber >= 1 && segmentNumber <= segments.length &&
            !segmentOutputs[segmentNumber]) {
          segmentOutputs[segmentNumber] = segmentMatch[2].trim();
        }
      }

      segments.forEach(function (segment, index) {
        const raw = segmentOutputs[index + 1];
        if (!raw) {
          throw Object.assign(
            new Error('Translation validation failed: segment ' + (index + 1) + ' missing from batch response.'),
            { segmentIndex: index });
        }
        let translatedSegment;
        try {
          translatedSegment = validateNoResidualEnglish(
            segment.core, validateTranslation(segment.core, raw));
        } catch (validationFailure) {
          throw Object.assign(validationFailure, { segmentIndex: index });
        }
        if (segment.job.terms && segment.job.terms.length) {
          translatedSegment = restoreProtectedTerms(translatedSegment, segment.job.terms);
        }
        prepared[segment.job.key].translated = escapeHtmlText(translatedSegment);
      });
    } catch (error) {
      // The whole call failed, or at least one segment was unacceptable.
      // Segments already validated keep their result; every other segment
      // re-runs through the per-element path below.
      wholeCallFailed = true;
      failedSegmentIndex = typeof error.segmentIndex === 'number' ? error.segmentIndex : -1;
      lastJobError = lastJobError || error;
      console.warn('[IA Translation] Batch call fell back to the per-element path:', {
        language: lang,
        segments: group.segments.length,
        keys: group.segments.map(function (job) { return job.key; }),
        message: String(error && error.message ? error.message : error)
      });
    }
    if (wholeCallFailed) {
      group.segments.forEach(function (job, index) {
        if (failedSegmentIndex < 0 || index >= failedSegmentIndex) individualJobs.push(job);
      });
    }
  };

  await runWithConcurrency(batchGroups, AI_CONCURRENCY, runBatchCall);
  await runWithConcurrency(individualJobs, AI_CONCURRENCY, runIndividualJob);

  const result = {};
  for (const key of Object.keys(prepared)) {
    if (failedKeys.has(key)) continue;
    const item = prepared[key];
    if (item.mode === 'literal') {
      result[key] = item.value;
    } else if (item.mode === 'protected') {
      result[key] = item.translated;
    } else {
      result[key] = item.parts.map(function (part) {
        if (part.type === 'literal') return part.value;
        return escapeHtmlText(part.chunks.join(''));
      }).join('');
    }
  }

  // Nothing succeeded at all — surface the provider failure instead of an
  // empty 200 response. A genuinely empty request cannot reach this point
  // (the handler rejects empty string objects earlier).
  if (!Object.keys(result).length && modelCallCount > 0) {
    throw lastJobError || new Error('Translation provider failed.');
  }

  return {
    translations: result,
    provider: 'Cloudflare Workers AI',
    model: AI_MODEL
  };
}

async function runTranslationBenchmark(env) {
  const candidateModel = '@cf/zai-org/glm-4.7-flash';
  const samples = [
    ["hero.title", "AI Dashboards & Data Pipelines, built where Power BI stops"],
    ["hero.sub", "Build AI-powered executive dashboards, automate data pipelines, and replace Excel reporting."],
    ["problem", "The data exists. The executive can't see it. Most organizations don't have a strategy problem — they have a data-plumbing problem dressed up as one."],
    ["solution", "A shared reporting layer with common definitions, calculations, mappings, and quality checks. One number, one truth."],
    ["pipeline", "Scheduled data pipelines pull, validate, standardize, and combine data. Repeatable business rules, not manual labor."]
  ];
  const languages = {
    ru: { name: "Russian", terms: "executive dashboard: аналитическая панель для руководства; data pipeline: конвейер данных; reporting layer: уровень отчетности; business intelligence: бизнес-аналитика; metadata: метаданные." },
    de: { name: "German", terms: "executive dashboard: Management-Dashboard; data pipeline: Datenpipeline; reporting layer: Berichtsschicht; business intelligence: Business Intelligence; metadata: Metadaten." },
    fr: { name: "French", terms: "executive dashboard: tableau de bord de direction; data pipeline: pipeline de données; reporting layer: couche de reporting; business intelligence: informatique décisionnelle; metadata: métadonnées." },
    es: { name: "Spanish", terms: "executive dashboard: panel de control ejecutivo; data pipeline: pipeline de datos; reporting layer: capa de reporting; business intelligence: inteligencia empresarial; metadata: metadatos." }
  };
  function readChatText(result) {
    if (result && typeof result.response === "string") return result.response.trim();
    const choice = result && result.choices && result.choices[0];
    if (choice && choice.message && typeof choice.message.content === "string") return choice.message.content.trim();
    if (choice && typeof choice.text === "string") return choice.text.trim();
    return "";
  }
  const results = {};
  for (const lang of Object.keys(languages)) {
    results[lang] = {};
    for (const [key, source] of samples) {
      const prompt = [
        "Translate the English source into " + languages[lang].name + ".",
        "You are a professional native-language editor specializing in business intelligence, enterprise analytics, data engineering, and executive reporting.",
        "Write natural, idiomatic, grammatically correct professional " + languages[lang].name + ". Translate meaning, not word-for-word phrasing. Preserve every fact, nuance, claim, and sentence. Do not summarize, explain, embellish, or omit. Keep product names such as Power BI and Excel unchanged.",
        "Preferred terminology where contextually appropriate (do not force a term where it sounds unnatural): " + languages[lang].terms,
        "Return only the translation, with no quotation marks or commentary.",
        "",
        "English source:",
        source
      ].join("\n");
      const tests = await Promise.allSettled([
        env.AI.run(AI_MODEL, { messages: [{ role: "system", content: "Translate the English text into natural, professional " + languages[lang].name + ". Preserve meaning and all details. Return only the translation." }, { role: "user", content: source }], temperature: 0.2, max_completion_tokens: 500 }),
        env.AI.run('@cf/meta/m2m100-1.2b', {
          messages: [
            { role: "system", content: "You are an expert professional translator and native-language editor. Follow the user's translation requirements exactly. Output only the translated text." },
            { role: "user", content: prompt }
          ],
          temperature: 0.2,
          max_completion_tokens: 500
        })
      ]);
      results[lang][key] = {
        source,
        current_glm_4_7_flash: tests[0].status === "fulfilled"
          ? extractTranslatedText(tests[0].value)
          : { error: String(tests[0].reason && tests[0].reason.message || tests[0].reason) },
        previous_m2m100: tests[1].status === "fulfilled"
          ? readChatText(tests[1].value)
          : { error: String(tests[1].reason && tests[1].reason.message || tests[1].reason) }
      };
    }
  }
  return {
    benchmark: "fixed Insight Analytics website copy; production now uses GLM-4.7-Flash",
    current_provider: "Cloudflare Workers AI",
    current_model: AI_MODEL,
    comparison_model: '@cf/meta/m2m100-1.2b',
    comparison_method: "previous M2M100 translation model",
    languages: Object.keys(languages),
    sample_count: samples.length,
    results
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const headers = cors(origin);

    if (origin && !isAllowedOrigin(origin)) {
      return json({ error: { message: 'Origin not allowed.' } }, 403);
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: headers });

    if (request.method === 'GET' && url.pathname === '/benchmark') {
      try { return json(await runTranslationBenchmark(env), 200, headers); }
      catch (error) { return json({ error: error && error.message ? error.message : String(error) }, 502, headers); }
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({
        ok: true,
        service: 'insight-analytics-translation',
        provider: 'Cloudflare Workers AI',
        model: AI_MODEL,
        configured: true,
        aiBindingConfigured: Boolean(env.AI && typeof env.AI.run === 'function'),
        dailyAllowance: '10000 neurons/day on the Cloudflare Workers Free plan'
      }, 200, headers);
    }

    // One-call live inference probe. This deliberately bypasses translation
    // caching and returns the raw provider failure classification for diagnosis.
    if (request.method === 'GET' && url.pathname === '/probe') {
      if (!env.AI || typeof env.AI.run !== 'function') {
        return json({ok:false,stage:'binding',message:'Workers AI binding is not configured.'},503,headers);
      }
      try {
        const result = await runAiWithRetry(env, {
          messages: [
            {role:'system',content:'Translate the following English word into Russian. Return only the translation.'},
            {role:'user',content:'Welcome'}
          ],
          temperature:0,
          max_completion_tokens:40
        });
        const output = extractTranslatedText(result);
        // Diagnostic response is deliberately limited to this fixed harmless
        // test prompt. Include the provider's actual response shape so an
        // extractor mismatch can be distinguished from an inference failure.
        let rawPreview = null;
        try {
          rawPreview = JSON.stringify(result);
          if (rawPreview && rawPreview.length > 1800) rawPreview = rawPreview.slice(0, 1800);
        } catch (_) {}
        return json({
          ok:Boolean(output),stage:'inference',provider:'Cloudflare Workers AI',model:AI_MODEL,
          result:output || null,
          responseType:typeof result,
          responseKeys:result && typeof result === 'object' ? Object.keys(result) : [],
          rawPreview
        },200,headers);
      } catch (error) {
        const message = String(error && error.message ? error.message : error);
        return json({
          ok:false,stage:'inference',provider:'Cloudflare Workers AI',model:AI_MODEL,
          name:error && error.name || null,status:error && error.status || null,
          code:error && (error.code || error.errorCode) || null,
          message:message,
          upstreamStatusText:error && error.upstreamStatusText || null,
          upstreamDetails:error && error.upstreamDetails || null
        },502,headers);
      }
    }

    if (request.method === 'POST' && url.pathname === '/language-zones') {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: { message: 'Invalid JSON body.' } }, 400, headers); }
      const countries = Array.isArray(body && body.countries) ? body.countries : [];
      if (countries.length > 500) return json({ error: { message: 'A maximum of 500 country codes is allowed.' } }, 413, headers);
      const zones = {};
      countries.forEach(function(country) { const code = String(country || '').trim().toUpperCase(); if (/^[A-Z]{2}$/.test(code)) zones[code] = countryLanguage(code); });
      return json({ zones: zones }, 200, headers);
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
    // v14: short strings now translate through one multi-segment model call
    // with per-string validation, and per-string cache entries were added.
    // Bump the set-cache namespace so responses produced by the older
    // per-element pipeline expire at once and every stored value comes from
    // the current prompt and validation stack.
    // v15: protected terms now match across inline markup ("Insight
    // <b>Analytics</b>"), so previously cached translations that localized a
    // markup-split brand must expire at once.
    // v16: the repeated-phrase loop detector was fixed (its word regex never
    // matched, so degenerate model output was validated as clean and cached
    // here). Bump the namespace so every poisoned response-cache entry
    // expires at once.
    const cacheKey = new Request(
      new URL('/__ia_translation_cache/v17/' + cacheHash, url.origin).toString(),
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

    // Per-string cache: nav labels, footer copy, CTAs and other shared
    // strings repeat across pages, visitors and batch compositions. A
    // validated translation of an identical source string is reusable, so
    // only strings that have never been translated reach the model. The
    // cache key is language + exact source text.
    const stringCacheHits = {};
    const missingStrings = {};
    if (edgeCache) {
      const lookups = await Promise.all(keys.map(async function (key) {
        const stringHash = await sha256Hex(lang + '\u0000' + stableStrings[key]);
        const stringCacheKey = new Request(
          new URL('/__ia_translation_string/v4/' + stringHash, url.origin).toString(),
          { method: 'GET' }
        );
        try {
          const cachedString = await edgeCache.match(stringCacheKey);
          if (!cachedString) return null;
          const entry = await cachedString.json();
          if (entry && typeof entry.t === 'string' && entry.t.length) {
            return [key, entry.t];
          }
        } catch (stringCacheError) { /* treat as a miss */ }
        return null;
      }));
      lookups.forEach(function (entry) {
        if (entry) stringCacheHits[entry[0]] = entry[1];
      });
    }
    keys.forEach(function (key) {
      if (!(key in stringCacheHits)) missingStrings[key] = stableStrings[key];
    });

    if (!Object.keys(missingStrings).length) {
      // Every requested string already has a validated translation at this
      // edge — served without a single inference call.
      return json({
        translations: stringCacheHits,
        provider: 'Cloudflare Workers AI',
        model: AI_MODEL
      }, 200, headers, { 'X-IA-Translation-Cache': 'STRING-HIT' });
    }

    try {
      // In-flight dedupe is keyed by the subset actually sent to the model,
      // so concurrent requests sharing cached strings still coalesce.
      const sortedMissing = {};
      Object.keys(missingStrings).sort().forEach(function (key) {
        sortedMissing[key] = missingStrings[key];
      });
      const subsetHash = await sha256Hex(lang + '\\n' + JSON.stringify(sortedMissing));

      let translated;
      if (inFlightTranslations.has(subsetHash)) {
        translated = await inFlightTranslations.get(subsetHash);
      } else {
        const translationPromise = translate(env, lang, sortedMissing);
        inFlightTranslations.set(subsetHash, translationPromise);
        try {
          translated = await translationPromise;
        } finally {
          inFlightTranslations.delete(subsetHash);
        }
      }

      const resultTranslations = Object.assign({}, stringCacheHits,
        (translated && translated.translations) || {});

      // A translation response may contain successful keys while one or
      // more individual elements failed validation. The SET response is only
      // persisted when complete — a partial cache HIT would otherwise make
      // missing elements fail forever without another inference attempt.
      // Successfully translated individual strings are safe to persist
      // regardless: each passed every validation gate on its own.
      const completeTranslation = keys.every(function (key) {
        return typeof resultTranslations[key] === 'string' &&
          resultTranslations[key].trim().length > 0;
      });

      if (edgeCache) {
        const freshTranslations = {};
        keys.forEach(function (key) {
          if (!(key in stringCacheHits) &&
              typeof resultTranslations[key] === 'string' &&
              resultTranslations[key].trim().length > 0) {
            freshTranslations[key] = resultTranslations[key];
          }
        });
        const cacheWrites = Object.keys(freshTranslations).map(function (key) {
          return sha256Hex(lang + '\u0000' + stableStrings[key]).then(function (hash) {
            return edgeCache.put(
              new Request(
                new URL('/__ia_translation_string/v4/' + hash, url.origin).toString(),
                { method: 'GET' }
              ),
              new Response(JSON.stringify({ t: freshTranslations[key] }), {
                headers: {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Cache-Control': 'public, max-age=' + TRANSLATION_CACHE_TTL
                }
              })
            );
          });
        });
        if (completeTranslation) {
          cacheWrites.push(edgeCache.put(cacheKey, new Response(JSON.stringify({
            translations: resultTranslations,
            provider: 'Cloudflare Workers AI',
            model: AI_MODEL
          }), {
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'public, max-age=' + TRANSLATION_CACHE_TTL
            }
          })));
        }
        try { await Promise.all(cacheWrites); }
        catch (cacheError) {
          console.warn('[IA Translation] Edge cache write failed:', cacheError && cacheError.message);
        }
      }

      return json({
        translations: resultTranslations,
        provider: 'Cloudflare Workers AI',
        model: AI_MODEL
      }, 200, headers, { 'X-IA-Translation-Cache': 'MISS' });
    } catch (error) {
      const message = String(error && error.message ? error.message : error || 'Translation provider failed.');
      const rawStatus = Number(error && (error.status || error.upstreamStatus)) || null;
      const rawCode = String(error && (error.code || error.errorCode) || '');
      const match = message.match(/(?:code|error)\s*[:=]?\s*(3006|3007|3008|3036|3040|3042|5028|5035)/i);
      const code = Number(rawCode.match(/\d{4}/)?.[0] || (match && match[1])) || null;
      const mapped = {3006:413,3007:408,3008:408,3036:429,3040:429,3042:404,5028:410,5035:403};
      const upstreamStatus = rawStatus || mapped[code] || null;
      const status = upstreamStatus && upstreamStatus >= 400 && upstreamStatus < 500 ? upstreamStatus : 502;
      console.error('[IA Translation] Workers AI failure:', {name:error && error.name, message, status:rawStatus, code, upstreamDetails:error && error.upstreamDetails});
      return json({error:{message,name:error && error.name || null,code,upstreamStatus,upstreamStatusText:error && error.upstreamStatusText || null,upstreamDetails:error && error.upstreamDetails || null}}, status, headers, status === 429 ? {'Retry-After':error && error.retryAfter || '30'} : {});
    }
  }
};

// retrigger: previous deploy run hit a transient failure
