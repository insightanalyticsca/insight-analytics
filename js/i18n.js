/**
 * Insight Analytics — runtime i18n, full-page background translation.
 *
 * No stored language versions exist anywhere: the English DOM is the single
 * source of truth. Tagged elements ([data-i18n] for innerHTML,
 * [data-i18n-ph] for placeholders) are collected into a STRICT TOP-DOWN
 * reading queue. Locale resolution order:
 *
 *   1. ia_locale cookie (365 days) — set ONLY on an explicit user choice,
 *      so automatic geo-detection stays fresh on every visit
 *   2. Translation Worker geo lookup (/geo → Cloudflare request.cf.country,
 *      cached 1 hour in sessionStorage as ia_geo)
 *   3. navigator.languages
 *
 * English renders first — the page is never blank or blocked. After a
 * language is selected, translation is viewport-driven and strictly
 * ordered:
 *
 *   PASS 1 — every tagged element intersecting the viewport is queued in
 *   strict top-to-bottom order (viewport zone first, then the 20% buffer
 *   above, then the 20% buffer below; visual top inside each zone; DOM
 *   order as the tiebreak). Consecutive elements are batched without ever
 *   reordering them; a few batches may be FETCHED in parallel, but each
 *   carries a reading-order sequence number and its results are revealed
 *   line by line only after every earlier batch has revealed — the visible
 *   order is identical to a fully serial pipeline, just faster.
 *
 *   PASS 2 — once every in-flight viewport request has settled, the
 *   viewport is re-scanned after a short quiet period. Any element still
 *   showing English (a model skipped it, a partial response dropped it, a
 *   batch was discarded by a scroll, or validation rejected it) is sent
 *   again, still in strict top-down order. Up to five productive provider
 *   responses per element per language are allowed — failed quota/network
 *   attempts do not consume the budget, so one outage can never freeze the
 *   rescan. Protected product terms ("Power BI" etc.) are guarded verbatim
 *   by the translation worker, and degenerate model output (repeated-phrase
 *   loops) is rejected before it can touch the DOM or any cache.
 *
 * Scrolling reprioritizes queued requests so the current viewport stays
 * top-first. Results are cached for later visits — page-scoped for static
 * keys, and globally for content-addressed auto keys whose hash already
 * encodes the exact English source (same key = same text = same
 * translation) so shared nav/footer/CTA strings are instant on every page —
 * and re-applying a language later is instant for already-translated
 * sections. Every failure path falls back silently to English.
 *
 * Values are sanitized client-side: script blocks / on* handlers /
 * javascript: URLs are stripped, and literal "\n" (backslash-n) sequences —
 * an LLM artifact that renders as visible "\n" text — are folded to spaces.
 *
 * Reveal effects (v34): translated lines no longer swap abruptly. Short
 * plain-text lines SCRAMBLE into place — random characters drawn from the
 * target translation resolve left-to-right — while longer paragraphs and
 * marked-up lines CROSS-FADE (old text fades out, translation fades in).
 * Effects run only for viewport-visible paints; offscreen paints stay
 * instant. prefers-reduced-motion and hidden tabs disable all effects.
 * Runtime switch (persisted in localStorage): window.iaI18nSetEffect();
 * per-element override via data-i18n-effect="scramble|fade|none".
 *
 * Exposed API: window.iaI18nSelect(lang), window.iaI18nSetEffect(effect),
 * window.iaI18nGetEffect().
 */
(function () {
  'use strict';

  // Guard against double execution: app.js injects this script site-wide,
  // while some pages also hard-code a <script> tag for it.
  if (window.__iaI18nLoaded || window.iaI18nSelect) return;
  window.__iaI18nLoaded = true;

  var TRANSLATION_API = 'https://ia-google-translation.insight-analytics.workers.dev';
  var LOCALE_COOKIE = 'ia_locale';
  var LOCALE_COOKIE_DAYS = 365;
  var GEO_KEY = 'ia_geo';
  var GEO_TTL_MS = 60 * 60 * 1000; // 1 hour
  // v34: the worker's repeated-phrase loop detector was fixed (its word
  // regex never matched, so degenerate output like "Mga Konektado" repeated
  // fifty times passed validation and was cached). Re-fetch stored
  // translations so previously cached garbage expires at once.
  var TRANSLATION_CACHE_PREFIX = 'ia_translations_v35_';
  // Translation keys are reused across different pages. Scope persistent cache
  // to the current pathname so a translation from another page can never be
  // injected into an unrelated section with the same key.
  var PAGE_CACHE_SCOPE = location.pathname || '/';
  while (PAGE_CACHE_SCOPE.length > 1 && PAGE_CACHE_SCOPE.charAt(PAGE_CACHE_SCOPE.length - 1) === '/') {
    PAGE_CACHE_SCOPE = PAGE_CACHE_SCOPE.slice(0, -1);
  }
  var BATCH_RETRIES = 4;            // retries per batch on 429/5xx/network
  // v35: dynamically rewritten content (streamed AI briefs, refreshed source
  // labels, retry fallbacks) is re-tagged and re-translated once its text
  // settles — see retagExternalChange() and the freshness gate in applyKeys().
  // Several batches may be IN FLIGHT at once, but reveals stay strictly
  // ordered: viewport first (top to bottom, line by line), then the 20%
  // buffer above, then the 20% buffer below. Batch sequence numbers gate
  // the reveal chain, so a faster later batch never paints before an
  // earlier one — parallel fetching changes speed, never reading order.
  var MAX_CONCURRENT_API_REQUESTS = 2;
  var requestQueue = [];
  var activeApiRequests = 0;
  var activeRequestControllers = [];
  // v39: in-flight batches paired with their keys, so a viewport move can
  // abort requests whose text the visitor has already scrolled past (they
  // hold one of only MAX_CONCURRENT_API_REQUESTS pipeline slots through
  // up to ~40s of retry backoff — freshly settled viewports queued behind
  // them and their leftovers sat untranslated).
  var activeViewportRequests = [];
  var abortedStaleBatches = 0;
  var lastScrollRescanAt = 0;
  var viewportSchedulePending = false;
  // v40: scroll-position-change leftover rescans. Two consecutive batch
  // failures arm a CAP_RETRY_MS (12s) window per key, and the collector
  // skips windowed keys on EVERY scan — scroll included. A visitor who
  // scrolls back to a section that failed once therefore watched its text
  // sit English for the rest of the window even though rescans ran on
  // every scroll event and every watchdog tick. When the scroll position
  // has moved meaningfully, release the retry windows of the keys that
  // are NOW visible and rescan: the visitor scrolled to it again, so it
  // must translate now, not when the window expires. Provider cooldowns
  // still pace the actual requests (quota/5xx storms never get hammered);
  // releasing early means the keys retry the moment the cooldown ends
  // instead of waiting cooldown + 12s stacked.
  var SCROLL_LEFTOVER_DELTA = 64;
  var SCROLL_LEFTOVER_RELEASE_MIN_MS = 1500;
  var lastLeftoverReleaseY = -1;
  var lastLeftoverReleaseAt = 0;
  var scrollLeftoverReleases = 0;

  // Strict top-down pipeline bookkeeping (per language, in memory only).
  var inflightKeys = {};    // lang -> { key: true }  queued or fetching
  // lang -> { key: consecutive failures }. A FAILURE is a productive
  // response that silently omitted the key (the worker drops elements it
  // could not translate — output truncation, residual-English validation)
  // or a client-side rejection (tag integrity, degenerate repetition,
  // nav-label shape). The streak resets only when a translation is
  // actually PAINTED. v38: the old semantics counted every key of a 200
  // response as a "send", so long article paragraphs the worker kept
  // omitting burned the five-send budget during buffer prefetch and were
  // then excluded from every scan forever — the permanent untranslated
  // centre chunks in blog articles.
  var keySendCounts = {};
  var MAX_SENDS_PER_KEY = 8;
  // A capped key is never invisible forever: it becomes retry-eligible
  // again after this window (one attempt per window, so a truly hopeless
  // element cannot hammer the provider every watchdog tick). v39: the
  // window was 30s — with the v38 worker fix the dominant cause of
  // stubborn omissions (output truncation) is gone, so leftovers retry
  // twice as fast now.
  var CAP_RETRY_MS = 12000;
  var capRetryAt = {};      // lang -> { key: epochMs when retry allowed }
  // v39: consecutive BATCH-level failures (5xx after all in-batch retries).
  // A batch whose element the provider cannot handle re-enqueued itself on
  // every verify pass (~700ms) and hot-looped all three pipeline slots;
  // after two failed batch cycles its keys wait one CAP_RETRY_MS window
  // per attempt (the watchdog still retries them, just not hot).
  var batchErrorStreaks = {};   // lang -> { key: consecutive batch failures }
  var batchErrorRetryAt = {};   // lang -> { key: epochMs when retry allowed }
  var appliedElements = new WeakMap(); // element -> html currently painted (no churn)
  // Elements whose CURRENT display content we wrote ourselves (read back
  // through the browser so entity/whitespace normalization matches what a
  // later comparison sees). The dynamic observer uses this to tell our own
  // paints apart from external rewrites, which must be re-tagged.
  var lastPaintedByUs = new WeakMap();
  // Reveal ordering across parallel batches (per language session).
  var revealSeqCounter = 0;   // last assigned batch sequence number
  var revealNextToApply = 0;  // next sequence allowed to paint
  var pendingReveals = {};    // seq -> ordered keys (null = nothing to paint)
  var verifyTimer = null;
  var VERIFY_QUIET_MS = 700; // settle time before the second viewport scan
  // v36: scroll-stop and menu-open rescans. Overlays closed with
  // visibility:hidden (the mobile hamburger menu) KEEP their layout boxes,
  // so opening them fires no scroll, resize or IntersectionObserver event —
  // the pipeline must catch the open gesture itself. Scrolling also needs a
  // settle rescan: the last mid-scroll collection can miss content that
  // only comes to rest after momentum scrolling ends, and a provider
  // cooldown previously swallowed the rescan with no retry.
  var scrollStopTimer = null;
  var SCROLL_STOP_SETTLE_MS = 150;
  var rescanBurstTimers = [];
  var RESCAN_BURST_DELAYS = [300, 800, 1500]; // extra passes after the settle scan
  var menuObserver = null;
  var menuObserverDebounce = null;
  // v37: the rescan pipeline must never depend on user activity. Scroll,
  // menu and DOM triggers only fire when something happens; text revealed
  // by a class/style toggle (entrance animations, collapsible panels, tab
  // panes) fires none of them, so without an independent timer such chunks
  // stayed English until the visitor scrolled. An always-on watchdog keeps
  // scanning the current viewport on a fixed cadence instead.
  var rescanWatchdogTimer = null;
  var RESCAN_WATCHDOG_MS = 1100;
  var rescanWatchdogTicks = 0;
  var attrRevealTimer = null;

  var SUPPORTED = [
    'en', 'es', 'fr', 'de', 'pt', 'ru', 'zh', 'vi', 'ja', 'ko',
    'it', 'nl', 'pl', 'tr', 'ar', 'hi', 'id', 'th', 'sv', 'da',
    'no', 'fi', 'el', 'cs', 'ro', 'uk', 'he', 'fa', 'bn', 'tl', 'ms'
  ];
  var LANG_LABELS = {
    en: 'EN', es: 'ES', fr: 'FR', de: 'DE', pt: 'PT', ru: 'RU',
    zh: '中文', vi: 'VI', ja: 'JA', ko: 'KO', it: 'IT', nl: 'NL',
    pl: 'PL', tr: 'TR', ar: 'AR', hi: 'HI', id: 'ID', th: 'TH',
    sv: 'SV', da: 'DA', no: 'NO', fi: 'FI', el: 'EL', cs: 'CS',
    ro: 'RO', uk: 'UK', he: 'HE', fa: 'FA', bn: 'BN', tl: 'TL', ms: 'MS'
  };
  var LANG_NAMES = {
    en: 'English', es: 'Español', fr: 'Français', de: 'Deutsch',
    pt: 'Português', ru: 'Русский', zh: '简体中文', vi: 'Tiếng Việt',
    ja: '日本語', ko: '한국어', it: 'Italiano', nl: 'Nederlands',
    pl: 'Polski', tr: 'Türkçe', ar: 'العربية', hi: 'हिन्दी',
    id: 'Bahasa Indonesia', th: 'ไทย', sv: 'Svenska', da: 'Dansk',
    no: 'Norsk', fi: 'Suomi', el: 'Ελληνικά', cs: 'Čeština',
    ro: 'Română', uk: 'Українська', he: 'עברית', fa: 'فارسی',
    bn: 'বাংলা', tl: 'Filipino', ms: 'Bahasa Melayu'
  };

  var GLOBE_SVG = '<svg class="ia-lang-globe" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 4 5.7 4 9s-1.5 6.4-4 9c-2.5-2.6-4-5.7-4-9s1.5-6.4 4-9z"/></svg>';
  var CARET_SVG = '<svg class="ia-lang-caret" viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

  var currentLang = 'en';
  var userSelectedLanguage = false;
  var languageGeneration = 0;
  var translationsByLang = {}; // lang -> { key: html } (memory, per page view)

  /* ── storage helpers ────────────────────────────────────────────── */

  function getCookie(name) {
    try {
      var m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
      return m ? decodeURIComponent(m[1]) : null;
    } catch (e) { return null; }
  }

  function setCookie(name, val, days) {
    try {
      var d = new Date();
      d.setTime(d.getTime() + days * 864e5);
      document.cookie = name + '=' + encodeURIComponent(val) +
        '; expires=' + d.toUTCString() + '; path=/; SameSite=Lax';
    } catch (e) { /* private mode etc. — ignore */ }
  }


  function ssGet(key) { try { return sessionStorage.getItem(key); } catch (e) { return null; } }
  function ssSet(key, val) { try { sessionStorage.setItem(key, val); } catch (e) {} }

  function loadTranslationCache(lang) {
    if (translationsByLang[lang]) return translationsByLang[lang];
    try {
      var raw = localStorage.getItem(TRANSLATION_CACHE_PREFIX + encodeURIComponent(PAGE_CACHE_SCOPE) + '_' + lang);
      var cached = raw ? JSON.parse(raw) : null;
      translationsByLang[lang] = cached && typeof cached === 'object' && !Array.isArray(cached) ? cached : {};
    } catch (e) { translationsByLang[lang] = {}; }
    return translationsByLang[lang];
  }

  function saveTranslationCache(lang) {
    try { localStorage.setItem(TRANSLATION_CACHE_PREFIX + encodeURIComponent(PAGE_CACHE_SCOPE) + '_' + lang, JSON.stringify(translationsByLang[lang] || {})); } catch (e) {}
  }

  // Content-addressed keys ("auto.page.<tag>.<hash>", "nav.page.<tag>.<hash>",
  // "auto.page.ph.<hash>") hash the element's tag name, full text and tag
  // structure — the same key always means the same English source, so their
  // translations are safely reusable across pages. Static keys (nav.cta,
  // ia.translation.notice, ...) stay page-scoped.
  var GLOBAL_CACHE_PREFIX = 'ia_translations_global_v4_';
  var GLOBAL_CACHE_MAX_KEYS = 600;
  var translationsGlobalByLang = {};

  function isGlobalCacheKey(key) {
    return key.indexOf('auto.') === 0 || key.indexOf('nav.page.') === 0;
  }

  function loadGlobalTranslationCache(lang) {
    if (translationsGlobalByLang[lang]) return translationsGlobalByLang[lang];
    try {
      var raw = localStorage.getItem(GLOBAL_CACHE_PREFIX + lang);
      var cached = raw ? JSON.parse(raw) : null;
      translationsGlobalByLang[lang] = cached && typeof cached === 'object' && !Array.isArray(cached) ? cached : {};
    } catch (e) { translationsGlobalByLang[lang] = {}; }
    return translationsGlobalByLang[lang];
  }

  function saveGlobalTranslationCache(lang) {
    try {
      var store = translationsGlobalByLang[lang];
      if (!store) return;
      var storedKeys = Object.keys(store);
      if (storedKeys.length > GLOBAL_CACHE_MAX_KEYS) {
        // FIFO eviction: drop the oldest stored entries (insertion order).
        var excess = storedKeys.length - GLOBAL_CACHE_MAX_KEYS;
        for (var i = 0; i < excess; i++) delete store[storedKeys[i]];
      }
      localStorage.setItem(GLOBAL_CACHE_PREFIX + lang, JSON.stringify(store));
    } catch (e) { /* private mode / quota — the page cache still works */ }
  }

  function putGlobalTranslation(lang, key, val) {
    if (!isGlobalCacheKey(key)) return;
    loadGlobalTranslationCache(lang)[key] = val;
    saveGlobalTranslationCache(lang);
  }

  function deleteGlobalTranslation(lang, key) {
    var store = translationsGlobalByLang[lang];
    if (store && (key in store)) {
      delete store[key];
      saveGlobalTranslationCache(lang);
    }
  }

  function hasTranslation(lang, key) {
    var t = loadTranslationCache(lang);
    if (typeof t[key] === 'string' && t[key].length > 0) return true;
    if (isGlobalCacheKey(key)) {
      var g = loadGlobalTranslationCache(lang);
      if (typeof g[key] === 'string' && g[key].length > 0) return true;
    }
    return false;
  }

  function lookupTranslation(lang, key) {
    var t = loadTranslationCache(lang);
    if (typeof t[key] === 'string' && t[key].length) return t[key];
    if (isGlobalCacheKey(key)) {
      var g = loadGlobalTranslationCache(lang);
      if (typeof g[key] === 'string' && g[key].length) return g[key];
    }
    return null;
  }

  // Tag-structure fingerprint: lowercase tag names in document order.
  function tagSequence(html) {
    var tags = String(html || '').match(/<\/?[a-zA-Z][^>]*>/g) || [];
    var names = [];
    for (var i = 0; i < tags.length; i++) {
      var name = tags[i].match(/^<\/?\s*([a-zA-Z0-9]+)/);
      names.push(name ? name[1].toLowerCase() : '?');
    }
    return names.join(',');
  }

  // Layout integrity gate at the DOM boundary: a translation whose tag
  // sequence differs from the English source (dropped, duplicated, injected
  // or reordered markup) must never touch the page. The element keeps its
  // English copy and the verify pass re-tries the key.
  function ensureTagIntegrity(lang, key, el, val, t) {
    var originalHtml = el.getAttribute('data-i18n-original') || '';
    if (val === originalHtml) return true;               // literal passthrough
    if (tagSequence(originalHtml) === tagSequence(val)) return true;
    delete t[key];
    deleteGlobalTranslation(lang, key);
    saveTranslationCache(lang);
    console.warn('[IA i18n] Rejected translation for ' + key + ': tag structure differs from the English source.');
    return false;
  }

  function normalize(lang) {
    if (!lang) return null;
    var base = String(lang).toLowerCase().split('-')[0];
    return SUPPORTED.indexOf(base) !== -1 ? base : null;
  }

  /* ── locale detection (saved choice > IP country > browser fallback) ── */

  function cachedGeo() {
    var raw = ssGet(GEO_KEY);
    if (!raw) return null;
    try {
      var g = JSON.parse(raw);
      if (g && g.ts && (Date.now() - g.ts) < GEO_TTL_MS) return g;
    } catch (e) {}
    return null;
  }

  function fetchGeo() {
    var c = cachedGeo();
    if (c) return Promise.resolve(c);
    return fetch(TRANSLATION_API + '/geo', { method: 'GET' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (g) {
        if (g && g.lang) {
          ssSet(GEO_KEY, JSON.stringify({ lang: g.lang, country: g.country, ts: Date.now() }));
          return g;
        }
        return null;
      })
      .catch(function () { return null; });
  }

  function detectLocale() {
    var fromCookie = normalize(getCookie(LOCALE_COOKIE));
    if (fromCookie) return Promise.resolve(fromCookie);

    // Country is the automatic default. If the country has no specific
    // mapping, respect the browser's preferred language before English.
    return fetchGeo().then(function (g) {
      var fromGeo = g ? normalize(g.lang) : null;
      if (fromGeo && fromGeo !== 'en') return fromGeo;

      var nav = (navigator && navigator.languages) || [(navigator && navigator.language) || 'en'];
      for (var i = 0; i < nav.length; i++) {
        var n = normalize(nav[i]);
        if (n) return n;
      }
      return fromGeo || 'en';
    });
  }

  /* ── automatic tagging for visible page content ─────────────────────── */

  var elementVisibilityObserver = null;
  var dynamicContentObserver = null;
  var dynamicTagTimer = null;
  // Tagged roots whose content was rewritten by the page (streamed AI brief
  // cells, refreshed source labels, retry fallbacks). Collected by the
  // mutation observer, drained on the debounce tick below.
  var pendingRetagRoots = [];

  // Bare hostnames, URLs or host/path strings must never be sent to the
  // model: it translated visible link text into French slugs
  // ("insight-analytics.ca/dashboards/..." -> ".../tableaux-de-bord/...").
  function urlLiterals(text) {
    return String(text || '').match(/(?:https?:\/\/|www\.|mailto:|tel:)[^\s<>"'()[\]{}]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?:\/[^\s<>"'()[\]{}]*)?|(?:\.\.?\/|\/)[A-Za-z][A-Za-z0-9._~!$&*+,;=:@%/?#-]*/gi) || [];
  }

  function isUrlLikeText(text) {
    var t = String(text || '').trim();
    var matches = urlLiterals(t);
    return matches.length === 1 && matches[0] === t;
  }

  // Translation may change human-visible text only. Reconstruct every
  // descendant element attribute from the English source, never from a
  // provider response or shared translation cache. This includes href, src,
  // action, target, id, data attributes and query/fragment strings.
  function preserveOriginalMarkup(originalHtml, translatedHtml) {
    var original = document.createElement('template');
    var translated = document.createElement('template');
    original.innerHTML = originalHtml;
    translated.innerHTML = translatedHtml;
    var roots = Array.prototype.slice.call(original.content.querySelectorAll('*'));
    var painted = Array.prototype.slice.call(translated.content.querySelectorAll('*'));
    if (roots.length !== painted.length) return null;
    for (var i = 0; i < roots.length; i++) {
      var source = roots[i], result = painted[i];
      if (source.localName !== result.localName || source.namespaceURI !== result.namespaceURI) return null;
      Array.prototype.slice.call(result.attributes).forEach(function(attr) {
        if (!source.hasAttribute(attr.name)) result.removeAttribute(attr.name);
      });
      Array.prototype.slice.call(source.attributes).forEach(function(attr) {
        // Existing sanitization still excludes executable event handlers.
        if (/^on/i.test(attr.name)) { result.removeAttribute(attr.name); return; }
        if (/^(href|src|action|formaction|xlink:href)$/i.test(attr.name) &&
            /^\s*javascript\s*:/i.test(attr.value)) { result.removeAttribute(attr.name); return; }
        if (result.getAttribute(attr.name) !== attr.value) {
          if (attr.namespaceURI) result.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
          else result.setAttribute(attr.name, attr.value);
        }
      });
      if (source.localName === 'a' && isUrlLikeText(source.textContent)) {
        result.innerHTML = source.innerHTML;
      }
    }
    if (isUrlLikeText(original.content.textContent)) return originalHtml;
    // Visible literal URLs, addresses and paths in sentences must survive
    // exactly as authored; reject any old cached value that rewrote one.
    var originalText = original.content.textContent || '';
    var translatedText = translated.content.textContent || '';
    var literals = urlLiterals(originalText);
    for (var j = 0; j < literals.length; j++) {
      if (translatedText.indexOf(literals[j]) === -1) return null;
    }
    return translated.innerHTML;
  }

  function autoTagPageContent() {
    // Classify readable text across the entire document, not only inside
    // main/section/article. This covers standalone grids, cards, demo shells,
    // PWA views and other page-specific layouts.
    var semanticSelectors = [
      'body h1, body h2, body h3, body h4, body h5, body h6',
      'body p, body li, body blockquote, body figcaption, body table caption, body table th, body table td, body dt, body dd',
      'body summary, body legend, body label, body button, body small, body time',
      'body input[placeholder], body textarea[placeholder]',
      '.nav-links .nav-link, .mobile-menu .nav-link, .nav-actions .nav-cta'
    ];

    // Catch labels and captions authored as plain div/span/a text anywhere
    // on the page. Only direct text nodes qualify, never layout wrappers.
    var leafSelectors = [
      'body div, body span, body strong, body b, body a, body button, body label, body summary, body small, body time'
    ];

    var elements = [];
    function addMatches(selector, directTextOnly) {
      try {
        Array.prototype.forEach.call(document.querySelectorAll(selector), function (el) {
          if (!el || elements.indexOf(el) !== -1) return;
          if (directTextOnly) {
            var hasDirectWords = false;
            Array.prototype.forEach.call(el.childNodes || [], function (node) {
              if (node.nodeType === 3 && /[\p{L}\p{N}]/u.test(node.nodeValue || '')) {
                hasDirectWords = true;
              }
            });
            if (!hasDirectWords) return;
          }
          elements.push(el);
        });
      } catch (e) {}
    }

    semanticSelectors.forEach(function (selector) { addMatches(selector, false); });
    leafSelectors.forEach(function (selector) { addMatches(selector, true); });

    elements.forEach(function (el) {
      if (!el || el.hasAttribute('data-i18n') || el.hasAttribute('data-i18n-ph')) return;
      if (el.matches && el.matches('input[placeholder], textarea[placeholder]')) {
        if (el.type === 'password' || el.type === 'hidden' || el.hasAttribute('data-no-translate')) return;
        var placeholder = String(el.getAttribute('placeholder') || '').trim();
        if (!placeholder || !/[\p{L}\p{N}]/u.test(placeholder)) return;
        if (el.closest && el.closest('svg, script, style, template, noscript, pre, code, [aria-hidden="true"], [hidden], [role="img"], [data-no-translate], .no-translate, .ia-lang-toggle')) return;
        var phSource = 'placeholder|' + el.tagName.toLowerCase() + '|' + placeholder.toLowerCase();
        var phHash = 2166136261;
        for (var pi = 0; pi < phSource.length; pi++) {
          phHash ^= phSource.charCodeAt(pi);
          phHash = Math.imul(phHash, 16777619);
        }
        el.setAttribute('data-i18n-ph', 'auto.page.ph.' + (phHash >>> 0).toString(36));
        el.setAttribute('data-i18n-ph-original', el.getAttribute('placeholder') || '');
        return;
      }

      // Never translate a wrapper that contains protected code or an
      // explicitly tagged child: its textContent would include that content.
      if (el.querySelector && el.querySelector(
        '[data-i18n], [data-i18n-ph], pre, code, script, style, template, noscript, [data-no-translate], .no-translate'
      )) return;

      var ancestor = el.parentElement;
      while (ancestor) {
        if (ancestor.hasAttribute('data-i18n') || ancestor.hasAttribute('data-i18n-ph')) return;
        ancestor = ancestor.parentElement;
      }
      if (el.closest && el.closest(
        'svg, script, style, template, noscript, pre, code, canvas, iframe, video, audio, ' +
        '[aria-hidden="true"], [hidden], [role="img"], [contenteditable="true"], ' +
        '[data-no-translate], .no-translate, .ia-lang-toggle'
      )) return;

      var text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || !/[\p{L}\p{N}]/u.test(text) || /^[\d\s.,:/%+$€£¥-]+$/.test(text)) return;
      if (isUrlLikeText(text)) return; // bare URLs/paths must not become link-text translations
      if (el.tagName === 'SPAN' && /^[A-Z0-9]{1,3}$/.test(text)) return;

      var structure = (String(el.innerHTML || '').match(/<\/?[a-z][^>]*>/gi) || [])
        .map(function (tag) { return tag.match(/^<\/?([a-z]+)/i)[1].toLowerCase(); })
        .join(',');
      var source = el.tagName.toLowerCase() + '|' + text.toLowerCase() + '|' + structure;
      var hash = 2166136261;
      for (var i = 0; i < source.length; i++) {
        hash ^= source.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }

      var isNavLabel = !!(el.matches && el.matches(
        '.nav-links .nav-link, .mobile-menu .nav-link, .nav-actions .nav-cta'
      ));
      var keyPrefix = isNavLabel ? 'nav.page.' : 'auto.page.';
      el.setAttribute('data-i18n', keyPrefix + el.tagName.toLowerCase() + '.' + (hash >>> 0).toString(36));
      el.setAttribute('data-i18n-original', el.innerHTML);
    });
  }

  // Static markup already carries data-i18n attributes in the HTML (nav
  // labels, the translation notice). Stamp their English source once so the
  // strict queue and the English restore path always have an original.
  function stampOriginals() {
    Array.prototype.forEach.call(
      document.querySelectorAll('[data-i18n],[data-i18n-ph]'),
      function (el) {
        if (el.hasAttribute('data-i18n') && !el.hasAttribute('data-i18n-original')) {
          el.setAttribute('data-i18n-original', el.innerHTML);
        }
        if (el.hasAttribute('data-i18n-ph') && !el.hasAttribute('data-i18n-ph-original')) {
          el.setAttribute('data-i18n-ph-original', el.getAttribute('placeholder') || '');
        }
      }
    );
  }

  /* ── sanitization / application ──────────────────────────────────── */

  function sanitize(html) {
    // Defense layer against a hallucinating LLM: strip script blocks,
    // inline event handlers and javascript: URLs. Structure tags
    // (<span>, <strong>, <em>, <i class="...">) are preserved.
    return String(html)
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/<script\b[^>]*>/gi, '')
      .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
      .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '')
      .replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '')
      .replace(/javascript\s*:/gi, '');
  }

  function cleanValue(v) {
    // Fold literal "\n" (backslash-n) LLM artifacts and stray real newlines
    // into single spaces — they render as visible "\n" text otherwise.
    return String(v)
      .replace(/\\[nrt]/g, ' ')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function stripEmptyPairInjections(html, originalHtml) {
    // Model safety net: a translation must never place words INSIDE an
    // element pair that is empty in the English source (<i class="fas …"></i>,
    // <span class="dot"></span>). Text injected there rendered as a second
    // label inside buttons and pills ("Demo Talep Et Demo Al"). The worker
    // now collapses such pairs into one protected marker, so this only ever
    // fires for values cached before that fix or a genuinely novel artifact.
    if (!html || !originalHtml || String(originalHtml).indexOf('></') === -1) return html;
    var result = String(html);
    var seen = {};
    var pairRe = /<([a-zA-Z][a-zA-Z0-9]*)(?:\s[^<>]*)?><\/\1>/g;
    var m;
    while ((m = pairRe.exec(String(originalHtml))) !== null) {
      var full = m[0];
      var name = m[1];
      if (seen[full]) continue;
      seen[full] = true;
      var openTag = full.slice(0, full.indexOf('</' + name));
      if (!openTag || openTag.charAt(openTag.length - 1) !== '>') continue;
      var escaped = openTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      var re = new RegExp(escaped + '([^<]*)</' + name + '\\s*>', 'g');
      result = result.replace(re, function (whole, inner) {
        return inner && inner.trim() ? openTag + '</' + name + '>' : whole;
      });
    }
    return result;
  }

  function writeOwnHtml(el, html) {
    el.innerHTML = html;
    try { lastPaintedByUs.set(el, el.innerHTML); } catch (e) {}
  }

  function writeOwnText(el, text) {
    el.textContent = text;
    try { lastPaintedByUs.set(el, el.innerHTML); } catch (e) {}
  }

  /* ── reveal transition effects (scramble / fade) ─────────────────── */

  // v34: how a translated line appears in place of its English source.
  // 'scramble' decodes left-to-right (characters are drawn from the target
  // translation itself, so the effect adapts to any script — Latin, Cyrillic,
  // CJK, Arabic). 'fade' cross-fades old text out, translation in. Lines
  // longer than scrambleMaxChars and lines containing markup always fade.
  var TRANSITION = {
    effect: 'scramble',        // 'scramble' | 'fade' | 'none'
    fadeOutMs: 130,            // old text fades out before the swap
    fadeInMs: 220,             // translation fades in after the swap
    scrambleBaseMs: 420,       // decode duration floor
    scramblePerCharMs: 16,     // decode duration grows with line length
    scrambleMaxMs: 1050,       // decode duration ceiling
    scrambleMaxChars: 90,      // longer lines fade instead of scrambling
    maxActiveScrambles: 18     // overflow degrades to fade (CPU guard)
  };
  var EFFECT_STORAGE_KEY = 'ia_i18n_effect';
  var activeTransitions = new Map(); // element -> live animation state

  function prefersReducedMotion() {
    return !!(window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function transitionsEnabled() {
    return TRANSITION.effect !== 'none' &&
      !prefersReducedMotion() &&
      !(document && document.hidden);
  }

  function effectForElement(el) {
    var attr = el.getAttribute && el.getAttribute('data-i18n-effect');
    if (attr === 'scramble' || attr === 'fade' || attr === 'none') return attr;
    return TRANSITION.effect;
  }

  function setTransitionEffect(effect) {
    if (effect !== 'scramble' && effect !== 'fade' && effect !== 'none') {
      return TRANSITION.effect;
    }
    TRANSITION.effect = effect;
    try { localStorage.setItem(EFFECT_STORAGE_KEY, effect); } catch (e) {}
    return effect;
  }

  function nowMs() {
    return window.performance && window.performance.now
      ? window.performance.now() : Date.now();
  }

  function countActiveScrambles() {
    var n = 0;
    activeTransitions.forEach(function (state) {
      if (state.type === 'scramble') n++;
    });
    return n;
  }

  // The scramble pool is built from the translation's own letters/digits —
  // no hardcoded per-language alphabets needed.
  function buildScrambleCharset(text) {
    var seen = {};
    var pool = [];
    for (var i = 0; i < text.length && pool.length < 48; i++) {
      var ch = text.charAt(i);
      if (!seen[ch] && /[\p{L}\p{N}]/u.test(ch)) { seen[ch] = true; pool.push(ch); }
    }
    if (pool.length < 6) pool.push('a', 'e', 'n', 'o', 'r', 's', 't');
    return pool.join('');
  }

  // Frames preserve spaces and punctuation and resolve left-to-right, so
  // the line keeps its final geometry while the tail churns.
  function buildScrambleFrame(finalText, reveal, charset) {
    var out = finalText.slice(0, reveal);
    for (var i = reveal; i < finalText.length; i++) {
      var ch = finalText.charAt(i);
      if (ch !== ' ' && /[\p{L}\p{N}]/u.test(ch)) {
        ch = charset.charAt(Math.floor(Math.random() * charset.length)) || ch;
      }
      out += ch;
    }
    return out;
  }

  var scrambleFrameQueued = false;

  function scheduleScrambleFrame() {
    if (scrambleFrameQueued || !window.requestAnimationFrame) return;
    scrambleFrameQueued = true;
    window.requestAnimationFrame(function () {
      scrambleFrameQueued = false;
      runScrambleFrame();
    });
  }

  function runScrambleFrame() {
    if (!activeTransitions.size) return;
    var now = nowMs();
    var hasLive = false;
    activeTransitions.forEach(function (state, el) {
      if (state.type !== 'scramble') return;
      // Language changed or the element left the DOM: leave the content
      // exactly as it is (restoreEnglish owns it now) and stop animating.
      // A detached element's painted marker is dropped so a later re-attach
      // re-translates it instead of keeping a half-scrambled line forever.
      if (currentLang !== state.lang || !el.isConnected) {
        activeTransitions.delete(el);
        appliedElements.delete(el);
        return;
      }
      var progress = (now - state.start) / state.duration;
      if (progress >= 1 || document.hidden) {
        writeOwnText(el, state.final); // resolve (instantly if tab hidden)
        activeTransitions.delete(el);
        return;
      }
      writeOwnText(el, buildScrambleFrame(
        state.final, Math.floor(progress * state.final.length), state.charset));
      hasLive = true;
    });
    if (hasLive) scheduleScrambleFrame();
  }

  function paintScrambleReveal(el, finalText, lang) {
    var charset = buildScrambleCharset(finalText);
    activeTransitions.set(el, {
      type: 'scramble',
      lang: lang,
      final: finalText,
      charset: charset,
      start: nowMs(),
      duration: Math.min(TRANSITION.scrambleMaxMs,
        TRANSITION.scrambleBaseMs + finalText.length * TRANSITION.scramblePerCharMs)
    });
    writeOwnText(el, buildScrambleFrame(finalText, 0, charset));
    scheduleScrambleFrame();
  }

  function paintFadeReveal(el, finalHtml, lang) {
    var hadVisibleText = String(el.textContent || '').trim().length > 0;
    var timers = [];
    var done = function () {
      timers.forEach(function (t) { clearTimeout(t); });
      el.style.transition = '';
      el.style.opacity = '';
      activeTransitions.delete(el);
    };
    activeTransitions.set(el, { type: 'fade', lang: lang, cancel: done });

    if (hadVisibleText) {
      el.style.transition = 'opacity ' + TRANSITION.fadeOutMs + 'ms ease';
      el.style.opacity = '0';
      timers.push(setTimeout(function () {
        if (currentLang !== lang || !el.isConnected) {
          done();
          appliedElements.delete(el);
          return;
        }
        writeOwnHtml(el, finalHtml);
        el.style.transition = 'opacity ' + TRANSITION.fadeInMs + 'ms ease';
        void el.offsetWidth;
        el.style.opacity = '1';
        timers.push(setTimeout(done, TRANSITION.fadeInMs + 80));
      }, TRANSITION.fadeOutMs + 20));
    } else {
      // Nothing to fade out: let the translation emerge from transparent.
      el.style.transition = 'none';
      el.style.opacity = '0';
      writeOwnHtml(el, finalHtml);
      void el.offsetWidth;
      el.style.transition = 'opacity ' + TRANSITION.fadeInMs + 'ms ease';
      el.style.opacity = '1';
      timers.push(setTimeout(done, TRANSITION.fadeInMs + 80));
    }
  }

  // Single paint entry for translated innerHTML. Chooses between an
  // animated reveal (scramble / fade, viewport-visible only) and an instant
  // swap (offscreen, reduced motion, hidden tab, effect 'none').
  function paintTranslatedHtml(el, finalHtml, lang) {
    var prior = activeTransitions.get(el);
    if (prior && prior.cancel) prior.cancel();
    else if (prior) activeTransitions.delete(el);

    if (!transitionsEnabled() || !elementIntersectsViewport(el)) {
      writeOwnHtml(el, finalHtml);
      return;
    }
    var effect = effectForElement(el);
    if (effect === 'none') { writeOwnHtml(el, finalHtml); return; }

    // Text-only, entity-free values can scramble safely; anything with
    // markup or entities must go through the innerHTML fade path.
    var isPlainText = finalHtml.indexOf('<') === -1 && finalHtml.indexOf('&') === -1;
    if (effect === 'scramble' && isPlainText &&
        finalHtml.length <= TRANSITION.scrambleMaxChars &&
        countActiveScrambles() < TRANSITION.maxActiveScrambles) {
      paintScrambleReveal(el, finalHtml, lang);
    } else {
      paintFadeReveal(el, finalHtml, lang);
    }
  }

  function cancelAllTransitions() {
    activeTransitions.forEach(function (state) {
      if (state.cancel) state.cancel();
    });
    activeTransitions.clear();
  }

  var cloudflareQuotaLimited = false;
  var cloudflareStatusTimer = null;
  var noticeOverridden = false;  // error path overwrote the notice line in place
  var lastQuotaLimitAt = 0;      // last confirmed provider quota rejection
  var QUOTA_COOLDOWN_MS = 45000; // rescan pause while the quota cools down
  var lastServerErrorAt = 0;     // last 5xx / network failure
  var SERVER_ERROR_COOLDOWN_MS = 8000; // short pause after a 5xx episode

  // Remaining milliseconds the provider should be left alone before the
  // next viewport scan fires. A quota-limited provider needs the full
  // Retry-After window; a 5xx-ing provider gets a short pause so a failing
  // upstream is not hammered on the sub-second verify cadence, which
  // previously kept it failing longer than the outage itself.
  function providerCooldownRemaining() {
    var now = Date.now();
    if (cloudflareQuotaLimited) {
      var sinceQuota = now - lastQuotaLimitAt;
      if (sinceQuota >= 0 && sinceQuota < QUOTA_COOLDOWN_MS) {
        return QUOTA_COOLDOWN_MS - sinceQuota;
      }
    }
    var sinceServerErr = now - lastServerErrorAt;
    if (sinceServerErr >= 0 && sinceServerErr < SERVER_ERROR_COOLDOWN_MS) {
      return SERVER_ERROR_COOLDOWN_MS - sinceServerErr;
    }
    return 0;
  }

  function setCloudflareStatus(state, detail) {
    var dot = document.getElementById('ia-cf-status');
    if (!dot) return;
    dot.classList.remove('ia-cf-checking', 'ia-cf-live', 'ia-cf-limited', 'ia-cf-down');
    dot.classList.add(state === 'live' ? 'ia-cf-live' :
      state === 'limited' ? 'ia-cf-limited' :
      state === 'down' ? 'ia-cf-down' : 'ia-cf-checking');
    var label = state === 'live'
      ? 'Cloudflare AI Worker is responding; no quota-limit response has been detected.'
      : state === 'limited'
        ? 'Cloudflare AI has returned a quota or rate-limit response.'
        : state === 'down'
          ? 'Cloudflare AI status check failed; the service may be unavailable.'
          : 'Checking Cloudflare AI service status.';
    dot.setAttribute('aria-label', label);
    dot.title = detail ? label + ' ' + detail : label;
  }

  function checkCloudflareStatus() {
    return fetch(TRANSLATION_API + '/health', { method: 'GET', cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) throw new Error('Health check HTTP ' + response.status);
        return response.json();
      })
      .then(function (health) {
        if (!health || !health.ok || !health.aiBindingConfigured) {
          throw new Error('Worker or AI binding is not configured.');
        }
        if (!cloudflareQuotaLimited) {
          setCloudflareStatus('live');
          restoreTranslationNotice();
        }
      })
      .catch(function (error) {
        setCloudflareStatus('down', error && error.message ? error.message : '');
      });
  }

  function startCloudflareStatusMonitor() {
    checkCloudflareStatus();
    cloudflareStatusTimer = setInterval(checkCloudflareStatus, 60000);
  }

  function setAiNote(show) {
    var note = document.getElementById('ia-ai-note');
    if (!note) return;
    if (show) {
      note.removeAttribute('hidden');
      document.documentElement.classList.add('ia-translated');
    } else {
      note.setAttribute('hidden', '');
      document.documentElement.classList.remove('ia-translated');
    }
  }

  var lastAnimatedNoticeText = null;

  function replayTranslationNotice() {
    var note = document.getElementById('ia-ai-note');
    var noticeText = note && note.querySelector('[data-i18n="ia.translation.notice"]');
    if (!noticeText) return;

    // A section can be applied more than once as batches complete or retry.
    // Animate only when the notice's actual displayed wording has changed.
    var currentText = noticeText.textContent || '';
    if (!currentText || currentText === lastAnimatedNoticeText) return;
    lastAnimatedNoticeText = currentText;

    if (window.matchMedia &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    noticeText.classList.remove('ia-translation-note-animate');
    void noticeText.offsetWidth;
    noticeText.classList.add('ia-translation-note-animate');
  }

  // Quota state is tracked even on pages without the disclosure UI (demos,
  // articles, dashboards): the cooldown that paces retries must work
  // site-wide, not only where the status dot is visible.
  function markProviderQuotaLimited() {
    cloudflareQuotaLimited = true;
    lastQuotaLimitAt = Date.now();
  }

  function setAiNoteUnavailable(error) {
    var status = error && (error.upstreamStatus || error.status);
    if (status === 429) {
      markProviderQuotaLimited();
      setCloudflareStatus('limited', 'HTTP 429');
    } else if (!status || status >= 500) {
      setCloudflareStatus('down', status ? 'HTTP ' + status : 'Network or provider error');
    }
    var note = document.getElementById('ia-ai-note');
    if (!note || currentLang === 'en') return;
    noticeOverridden = true;
    var reason = error && error.detail ? String(error.detail) : '';
    var noticeText = note.querySelector('[data-i18n="ia.translation.notice"]');
    if (status === 429) {
      if (noticeText) writeOwnText(noticeText, 'Automatic translation is temporarily unavailable because the translation service quota has been reached. English is available.');
    } else {
      if (noticeText) writeOwnText(noticeText, 'Automatic translation is unavailable' +
        (status ? ' (translation provider HTTP ' + status + ')' : '') +
        '. English remains available; please try again later.');
    }
    var details = error && error.upstreamDetails ? JSON.stringify(error.upstreamDetails) : '';
    if (reason || details) note.title = (reason + (details ? ' | ' + details : '')).slice(0, 1200);
    setAiNote(true);
  }

  // Put the normal disclosure wording back after an error episode. The
  // error path overwrites the notice line in place (plain textContent), so
  // without this restore the page kept showing "temporarily unavailable"
  // wording even after the status dot had returned to green.
  function restoreTranslationNotice() {
    if (!noticeOverridden) return;
    noticeOverridden = false;
    var note = document.getElementById('ia-ai-note');
    if (!note) return;
    note.removeAttribute('title');
    var noticeText = note.querySelector('[data-i18n="ia.translation.notice"]');
    if (!noticeText) return;
    lastAnimatedNoticeText = null;
    if (currentLang !== 'en' && hasTranslation(currentLang, 'ia.translation.notice')) {
      applyKeys(currentLang, ['ia.translation.notice']);
      return;
    }
    if (noticeText.hasAttribute('data-i18n-original')) {
      writeOwnHtml(noticeText, noticeText.getAttribute('data-i18n-original'));
    }
  }

  // A successful translation is direct proof the provider is serving again:
  // clear the sticky quota flag, flip the dot back to green and restore the
  // notice line.
  function notifyTranslationRecovery() {
    if (cloudflareQuotaLimited) {
      cloudflareQuotaLimited = false;
      lastQuotaLimitAt = 0;
      setCloudflareStatus('live');
    }
    restoreTranslationNotice();
  }

  // Degenerate-output gate: a model that derails sometimes emits one short
  // phrase over and over ("Mga Konektado Mga Konektado …" x50). Such a value
  // must never reach the DOM or any cache. Only repetitions that are NOT
  // present in the English source count, so legitimate repeated wording in
  // the original is preserved. Returns the offending phrase sample or null.
  function degenerateRepetitionReason(sourceHtml, value) {
    var stripTags = function (s) { return String(s || '').replace(/<[^>]*>/g, ' '); };
    var wordsOf = function (s) {
      return stripTags(s).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || [];
    };
    var src = wordsOf(sourceHtml);
    var out = wordsOf(value);
    if (out.length < 10) return null;
    var srcCounts = {};
    var sizes = [2, 3, 4, 5, 6, 7];
    sizes.forEach(function (size) {
      for (var i = 0; i + size <= src.length; i++) {
        var phrase = src.slice(i, i + size).join(' ');
        if (size === 2 && phrase.length < 8) continue;
        if (size >= 3 && phrase.length < 12) continue;
        srcCounts[phrase] = (srcCounts[phrase] || 0) + 1;
      }
    });
    for (var s = 0; s < sizes.length; s++) {
      var size = sizes[s];
      var counts = {};
      for (var i = 0; i + size <= out.length; i++) {
        var phrase = out.slice(i, i + size).join(' ');
        if (size === 2 && phrase.length < 8) continue;
        if (size >= 3 && phrase.length < 12) continue;
        counts[phrase] = (counts[phrase] || 0) + 1;
      }
      for (var phrase in counts) {
        var count = counts[phrase];
        var sourceCount = srcCounts[phrase] || 0;
        var minCount = size === 2 ? 8 : 6;
        var extra = size === 2 ? 6 : 5;
        if (count >= minCount && count - sourceCount >= extra &&
            count >= Math.max(minCount, sourceCount * 3)) {
          return phrase + ' x' + count;
        }
      }
    }
    return null;
  }

  function noteKeyFailure(lang, key) {
    // The provider returned a value for this key but a client gate rejected
    // it, or a productive response omitted it. Advances the failure streak;
    // the streak only clears when a translation is actually painted.
    var counts = keySendCounts[lang] = keySendCounts[lang] || {};
    counts[key] = (counts[key] || 0) + 1;
  }

  function resetKeyStreak(lang, key) {
    var counts = keySendCounts[lang];
    if (counts && counts[key]) delete counts[key];
    var next = capRetryAt[lang];
    if (next && next[key]) delete next[key];
  }

  function applyKeys(lang, keys) {
    var t = loadTranslationCache(lang);
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      var key = el.getAttribute('data-i18n');
      if (keys && keys.indexOf(key) === -1) return;
      var val = lookupTranslation(lang, key);
      if (typeof val !== 'string' || !val.length) return;
      // Churn guard is per ELEMENT, never per key: desktop nav and the
      // mobile menu share one key ("nav.cta"), and the former per-key guard
      // painted only the first element in DOM order and left the twin in
      // English.
      if (appliedElements.get(el) === val) return;
      // Layout integrity gate: reject any translation whose tag structure
      // differs from the English source before it can touch the DOM.
      if (!ensureTagIntegrity(lang, key, el, val, t)) {
        noteKeyFailure(lang, key);
        return;
      }
      // Degenerate-repetition gate (paint + cache hygiene): cached values
      // from before the worker fix are deleted here so the verify pass
      // re-requests them from the repaired pipeline.
      var degenerate = degenerateRepetitionReason(
        el.getAttribute('data-i18n-original') || '', val);
      if (degenerate) {
        delete t[key];
        deleteGlobalTranslation(lang, key);
        saveTranslationCache(lang);
        noteKeyFailure(lang, key);
        console.warn('[IA i18n] Rejected degenerate translation for ' + key +
          ' (repeated phrase: ' + degenerate + ').');
        return;
      }
      // Navigation labels must remain labels. A malformed or hallucinated
      // model response for a short nav key (notably nav.faq) must never turn
      // the link into a page-sized block of FAQ copy.
      if (key.indexOf('nav.') === 0) {
        var originalLabel = el.getAttribute('data-i18n-original') || '';
        var plainLabel = String(val).replace(/<[^>]*>/g, '').trim();
        if (!plainLabel || plainLabel.length > 64 ||
            (originalLabel.trim().length <= 24 &&
             plainLabel.length > Math.max(40, originalLabel.trim().length * 8))) {
          delete t[key];
          deleteGlobalTranslation(lang, key);
          saveTranslationCache(lang);
          noteKeyFailure(lang, key);
          if (el.hasAttribute('data-i18n-original')) {
            writeOwnHtml(el, el.getAttribute('data-i18n-original'));
            appliedElements.set(el, el.getAttribute('data-i18n-original'));
          }
          return;
        }
      }
      var originalMarkup = el.getAttribute('data-i18n-original') || '';
      var finalHtml = preserveOriginalMarkup(originalMarkup,
        sanitize(cleanValue(stripEmptyPairInjections(val, originalMarkup))));
      if (finalHtml === null) {
        delete t[key];
        deleteGlobalTranslation(lang, key);
        saveTranslationCache(lang);
        noteKeyFailure(lang, key);
        return;
      }
      // Freshness gate: the page may have rewritten this element while a
      // request was in flight (streamed AI brief, refreshed source label).
      // Painting a stale value would clobber the new content — the exact
      // bug that left AI summaries stuck on their "loading" wording. Skip
      // and let the dynamic re-tag path translate the new content instead.
      // Fresh means the element currently shows EITHER our own latest paint
      // OR its current English source. A stale paint marker (an earlier
      // reveal that was since overwritten by the page) must NOT block a
      // paint when the element has settled back on its English source —
      // otherwise a once-clobbered line could never be painted again.
      var currentHtml = el.innerHTML;
      var paintedByUs = lastPaintedByUs.get(el);
      var isFresh = (paintedByUs !== undefined && paintedByUs === currentHtml) ||
        currentHtml === (el.getAttribute('data-i18n-original') || '');
      if (!isFresh) {
        scheduleExternalRetag(el);
        return;
      }
      // Painted marker goes on BEFORE the reveal starts: a re-entrant
      // schedule (scroll, verify pass) must never restart the animation.
      appliedElements.set(el, val);
      paintTranslatedHtml(el, finalHtml, lang);
      // True success: only a painted translation clears the failure streak,
      // so a key that keeps coming back but keeps failing a client gate
      // stays bounded by the cap instead of retrying every watchdog tick.
      resetKeyStreak(lang, key);
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-ph]'), function (el) {
      var key = el.getAttribute('data-i18n-ph');
      if (keys && keys.indexOf(key) === -1) return;
      var val = lookupTranslation(lang, key);
      if (typeof val !== 'string' || !val.length) return;
      if (appliedElements.get(el) === val) return;
      var originalPlaceholder = el.getAttribute('data-i18n-ph-original') || '';
      var placeholderLiterals = urlLiterals(originalPlaceholder);
      if (isUrlLikeText(originalPlaceholder)) val = originalPlaceholder;
      else if (placeholderLiterals.some(function(url) { return val.indexOf(url) < 0; })) return;
      el.setAttribute('placeholder', cleanValue(val));
      appliedElements.set(el, val);
      resetKeyStreak(lang, key);
    });
    // Reveal the disclosure only after its own translation has been applied.
    // A faster unrelated section must not expose an English disclosure line.
    if ((!keys || keys.indexOf('ia.translation.notice') !== -1) &&
        typeof t['ia.translation.notice'] === 'string' && t['ia.translation.notice'].length) {
      setAiNote(true);
      replayTranslationNotice();
    }
  }

  // Apply fresh results in a short, steady sequence instead of replacing
  // several unrelated lines in one visual burst. Cached text remains instant.
  var LINE_APPLY_INTERVAL_MS = 55;

  function applyKeysProgressively(lang, keys) {
    var sequence = Promise.resolve();
    keys.forEach(function (key, index) {
      sequence = sequence.then(function () {
        if (currentLang !== lang) return;
        applyKeys(lang, [key]);
        if (index < keys.length - 1) {
          return new Promise(function (resolve) {
            setTimeout(resolve, LINE_APPLY_INTERVAL_MS);
          });
        }
      });
    });
    return sequence;
  }

  // `animateReveal` is true only for an explicit switch back to English:
  // visible sections then get the same scramble/fade reveal as translations.
  // When a switch lands on another language the restore is instant — the
  // new language's own reveal follows a frame later.
  function restoreEnglish(animateReveal) {
    cancelAllTransitions();
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      if (el.hasAttribute('data-i18n-original')) {
        var original = el.getAttribute('data-i18n-original');
        if (animateReveal && appliedElements.get(el)) {
          paintTranslatedHtml(el, original, 'en');
        } else {
          writeOwnHtml(el, original);
        }
      }
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-ph]'), function (el) {
      if (el.hasAttribute('data-i18n-ph-original')) {
        el.setAttribute('placeholder', el.getAttribute('data-i18n-ph-original'));
      }
    });
    setAiNote(false);
    inflightKeys = {};
    keySendCounts = {};
    capRetryAt = {};
    appliedElements = new WeakMap();
    // Returning to English allows the same target language to animate again.
    lastAnimatedNoticeText = null;
  }

  /* ── viewport geometry ───────────────────────────────────────────── */

  // Translate the visible viewport plus a modest look-ahead buffer. Keep
  // this percentage shared by the geometry check and IntersectionObserver.
  var VIEWPORT_BUFFER_RATIO = 0.50;

  function getViewportBounds() {
    var height = window.innerHeight || document.documentElement.clientHeight || 0;
    var width = window.innerWidth || document.documentElement.clientWidth || 0;
    var bufferY = height * VIEWPORT_BUFFER_RATIO;
    return {
      top: -bufferY, right: width,
      bottom: height + bufferY, left: 0,
      bufferX: 0, bufferY: bufferY
    };
  }

  function getVisibleRect(el) {
    if (!el || !el.getBoundingClientRect) return null;
    var ownStyle = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (ownStyle && (ownStyle.display === 'none' || ownStyle.visibility === 'hidden')) return null;
    var bounds = getViewportBounds();
    var rect = el.getBoundingClientRect();
    var top = Math.max(bounds.top, rect.top);
    var right = Math.min(bounds.right, rect.right);
    var bottom = Math.min(bounds.bottom, rect.bottom);
    var left = Math.max(bounds.left, rect.left);
    if (right <= left || bottom <= top) return null;

    // Respect nested scrollports, but give each the same 20% look-ahead
    // allowance so content approaching an inner panel's edge is prefetched.
    var ancestor = el.parentElement;
    while (ancestor) {
      var style = window.getComputedStyle ? window.getComputedStyle(ancestor) : null;
      if (style) {
        if (style.display === 'none' || style.visibility === 'hidden') return null;
        var overflowX = style.overflowX || style.overflow;
        var overflowY = style.overflowY || style.overflow;
        var clipsX = /^(auto|scroll|hidden|clip|overlay)$/.test(overflowX);
        var clipsY = /^(auto|scroll|hidden|clip|overlay)$/.test(overflowY);
        if (clipsX || clipsY) {
          var clip = ancestor.getBoundingClientRect();
          if (clipsX) {
            left = Math.max(left, clip.left - bounds.bufferX);
            right = Math.min(right, clip.right + bounds.bufferX);
          }
          if (clipsY) {
            top = Math.max(top, clip.top - bounds.bufferY);
            bottom = Math.min(bottom, clip.bottom + bounds.bufferY);
          }
          if (right <= left || bottom <= top) return null;
        }
      }
      ancestor = ancestor.parentElement;
    }
    return { top: top, right: right, bottom: bottom, left: left,
      width: right - left, height: bottom - top };
  }

  function elementIntersectsViewport(el) {
    var rect = getVisibleRect(el);
    return !!(rect && rect.width > 0 && rect.height > 0);
  }

  function keyIntersectsViewport(key) {
    var selector = '[data-i18n="' + key + '"], [data-i18n-ph="' + key + '"]';
    var elements;
    try { elements = document.querySelectorAll(selector); }
    catch (e) { return false; }

    for (var i = 0; i < elements.length; i++) {
      if (elementIntersectsViewport(elements[i])) return true;
    }
    return false;
  }

  // Reading-order position of one element: the strict viewport zone it sits
  // in (actual viewport first, upper 20% buffer second, lower 20% buffer
  // third) plus its visual top inside that zone. The queue recalculates this
  // value before every request so scrolling keeps the order top-first.
  function elementZonePosition(el) {
    if (!getVisibleRect(el)) return null;
    var rect = el.getBoundingClientRect();
    if (!rect || rect.bottom <= rect.top) return null;
    var bounds = getViewportBounds();
    var height = bounds.bottom - bounds.bufferY; // actual viewport height
    var zone;
    var position;
    if (rect.bottom > 0 && rect.top < height) {
      zone = 0; // main viewport
      position = Math.max(0, rect.top);
    } else if (rect.bottom > bounds.top && rect.top < 0) {
      zone = 1; // 20% above viewport
      position = Math.max(0, rect.top - bounds.top);
    } else if (rect.top < bounds.bottom && rect.bottom > height) {
      zone = 2; // 20% below viewport
      position = Math.max(0, rect.top - height);
    } else {
      return null;
    }
    return { zone: zone, position: position };
  }

  function elementPriority(el) {
    var pos = el && el.isConnected ? elementZonePosition(el) : null;
    if (!pos) return Infinity;
    var bounds = getViewportBounds();
    return pos.zone * (bounds.bottom + bounds.bufferY + 1) + pos.position;
  }

  /* ── strict top-down work collection ─────────────────────────────── */

  function elementSource(el) {
    if (el.hasAttribute('data-i18n-original')) return el.getAttribute('data-i18n-original');
    if (el.hasAttribute('data-i18n-ph-original')) return el.getAttribute('data-i18n-ph-original');
    return null;
  }

  function collectViewportWork(lang, background) {
    var items = [];
    var seen = {};
    var counts = keySendCounts[lang] || {};
    var inflight = inflightKeys[lang] || {};

    Array.prototype.forEach.call(
      document.querySelectorAll('[data-i18n],[data-i18n-ph]'),
      function (el) {
        var key = el.getAttribute('data-i18n') || el.getAttribute('data-i18n-ph');
        if (!key || seen[key]) return;
        if (hasTranslation(lang, key)) return;   // done — cache applies instantly
        if (inflight[key]) return;               // already queued or fetching
        if ((counts[key] || 0) >= MAX_SENDS_PER_KEY) {
          // Stubborn element (repeated omissions/rejections). v38: never
          // invisible forever — allow one attempt per CAP_RETRY_MS window
          // so rescans eventually cover every element in the viewport.
          var capNow = Date.now();
          var capNext = capRetryAt[lang] = capRetryAt[lang] || {};
          if (capNow < (capNext[key] || 0)) return;
          // Arm the cap only when this key is actually collected below.
        }
        var batchErrNext = batchErrorRetryAt[lang] = batchErrorRetryAt[lang] || {};
        if (Date.now() < (batchErrNext[key] || 0)) return;
        var pos = elementZonePosition(el);
        if (!pos && background) {
          // Only laid-out page content, not closed menus, dialogs or
          // hidden tab panels. Prefer the next unread text below the viewport.
          var rect = el.getBoundingClientRect();
          if (!rect.width || !rect.height || !el.getClientRects().length ||
              el.closest('[hidden], [aria-hidden="true"], .assistant-panel, .mobile-menu')) return;
          var parent = el;
          while (parent) {
            var st = getComputedStyle(parent);
            if (st.display === 'none' || st.visibility === 'hidden' || st.position === 'fixed') return;
            parent = parent.parentElement;
          }
          pos = {zone:3,position:rect.top >= 0 ? rect.top : 1000000 + Math.abs(rect.top)};
        }
        if (!pos) return;
        // Invisible capped keys must not have their retry windows renewed
        // by every viewport scan before they ever become visible.
        if ((counts[key] || 0) >= MAX_SENDS_PER_KEY && !background) {
          capRetryAt[lang][key] = Date.now() + CAP_RETRY_MS;
        }
        seen[key] = true;
        items.push({ key: key, el: el, zone: pos.zone, top: pos.position });
      }
    );

    // Strict top-to-bottom reading order: viewport zone first, then visual
    // top inside the zone, then DOM order for elements sharing a line.
    items.sort(function (a, b) {
      if (a.zone !== b.zone) return a.zone - b.zone;
      if (a.top !== b.top) return a.top - b.top;
      try {
        return a.el.compareDocumentPosition(b.el) & 2 ? -1 : 1;
      } catch (e) { return 0; }
    });
    return items;
  }

  /* ── batch construction (strict order preserved) ─────────────────── */

  var BATCH_SIZE = 6;
  var MAX_BATCH_CHARS = 4000;
  // An element longer than this gets its own batch: one huge paragraph
  // must not drag the other segments of its group into the worker's
  // per-element fallback (a failed batch re-runs every tail segment
  // individually, where long text previously hit the output-token cap
  // and came back omitted — the stuck centre chunks in articles).
  var SINGLETON_ELEMENT_CHARS = 1500;

  function buildStrictBatches(items) {
    var batches = [];
    var current = null;
    var chars = 0;
    var flush = function () {
      if (current) { batches.push(current); current = null; chars = 0; }
    };
    items.forEach(function (item) {
      var source = elementSource(item.el);
      if (!source) return;
      var len = String(source).length;
      if (len > SINGLETON_ELEMENT_CHARS) {
        flush();
        var solo = { keys: [], sources: {}, anchor: item.el };
        solo.keys.push(item.key);
        solo.sources[item.key] = source;
        batches.push(solo);
        return;
      }
      if (current &&
          (current.keys.length >= BATCH_SIZE || chars + len > MAX_BATCH_CHARS)) {
        flush();
      }
      if (!current) {
        current = { keys: [], sources: {}, anchor: item.el };
      }
      current.keys.push(item.key);
      current.sources[item.key] = source;
      chars += len;
    });
    flush();
    return batches;
  }

  /* ── serialized API queue (strict reading order) ─────────────────── */

  function runQueuedApiRequest(next) {
    activeApiRequests++;
    Promise.resolve().then(next.work).then(function (value) {
      next.resolve(value);
    }, function () {
      next.resolve(null);
    }).then(function () {
      activeApiRequests = Math.max(0, activeApiRequests - 1);
      processApiQueue();
    });
  }

  function processApiQueue() {
    // Discard obsolete work after a language change or a viewport jump.
    for (var i = requestQueue.length - 1; i >= 0; i--) {
      var item = requestQueue[i];
      var allowed = true;
      try { allowed = !item.shouldRun || item.shouldRun(); }
      catch (e) { allowed = false; }
      if (!allowed) {
        requestQueue.splice(i, 1);
        item.resolve({ __iaSkipped: true });
      }
    }

    // Run the nearest visible text batches in strict order. Each request's
    // priority is rechecked against the current viewport before it is sent,
    // and ties keep queue insertion order so batches stay consecutive.
    while (activeApiRequests < MAX_CONCURRENT_API_REQUESTS && requestQueue.length) {
      var bestIndex = 0;
      var bestPriority = Infinity;
      requestQueue.forEach(function (queuedItem, index) {
        var priority = Infinity;
        try { priority = queuedItem.priority ? queuedItem.priority() : 0; }
        catch (e) { priority = Infinity; }
        if (!isFinite(priority)) priority = Infinity;
        if (priority < bestPriority) {
          bestPriority = priority;
          bestIndex = index;
        }
      });

      var next = requestQueue.splice(bestIndex, 1)[0];
      var stillAllowed = true;
      try { stillAllowed = !next.shouldRun || next.shouldRun(); }
      catch (e) { stillAllowed = false; }

      if (!stillAllowed) {
        next.resolve({ __iaSkipped: true });
        continue;
      }

      runQueuedApiRequest(next);
    }
  }

  function enqueueApiRequest(work, shouldRun, priority) {
    return new Promise(function (resolve) {
      requestQueue.push({
        work: work,
        shouldRun: shouldRun,
        priority: priority,
        resolve: resolve
      });
      processApiQueue();
    });
  }

  /* ── translation batches (retried) ───────────────────────────────── */

  function hasInflight(lang) {
    var inflight = inflightKeys[lang];
    if (!inflight) return false;
    for (var key in inflight) {
      if (Object.prototype.hasOwnProperty.call(inflight, key)) return true;
    }
    return false;
  }

  /* ── request stall guard ─────────────────────────────────────────── */

  // A request that never settles (hung connection, stalled worker) would
  // keep its keys marked in-flight forever — every viewport scan skips
  // in-flight keys, so the affected text would stay English until a
  // language switch. Race each attempt against a stall timer that aborts
  // the request; the abort surfaces as a network failure and the existing
  // retry/backoff path takes over.
  // v39: 20s aborted legitimate slow translations. The worker's recovery
  // ladder for hard long elements (chunked re-translation) can take 25-40s;
  // the stall guard killed those requests just before their result arrived,
  // so the batch retried forever and the element never painted. Hung
  // requests are still caught — at a longer leash.
  var REQUEST_STALL_TIMEOUT_MS = 40000;

  function raceRequestStall(promise, controller) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var stallTimer = setTimeout(function () {
        if (settled) return;
        settled = true;
        if (controller) { try { controller.abort(); } catch (e) {} }
        reject(new Error('Translation request stalled'));
      }, REQUEST_STALL_TIMEOUT_MS);
      promise.then(function (value) {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        resolve(value);
      }, function (error) {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        reject(error);
      });
    });
  }

  function fetchSection(lang, payload, shouldRun, priorityFn) {
    // English is the canonical source language; never send it to the AI.
    if (lang === 'en') return Promise.resolve(null);

    var lastError = null;
    // v39: set when the viewport moved on and this batch was aborted on
    // purpose (abortStaleViewportRequests) — the skip is not an error, so
    // no retry, no server-error cooldown.
    var abortIntent = false;
    function tryOnce() {
      return enqueueApiRequest(function () {
        // The per-key stubborn cap counts PRODUCTIVE provider responses
        // only (counted after a valid response below). 429/5xx/network
        // failures must not burn the budget — one quota storm previously
        // consumed all five sends within a single batch lifecycle and the
        // pass-2 viewport rescan never ran again.
        var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        if (controller) {
          if (activeRequestControllers.indexOf(controller) === -1) {
            activeRequestControllers.push(controller);
          }
          activeViewportRequests.push({ controller: controller, keys: Object.keys(payload) });
        }
        var chain = fetch(TRANSLATION_API + '/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lang: lang, strings: payload }),
          signal: controller ? controller.signal : undefined
        }).then(function (r) {
          if (!r.ok) {
            var httpError = new Error('HTTP ' + r.status);
            httpError.status = r.status;
            var retryAfter = r.headers && r.headers.get ? r.headers.get('Retry-After') : null;
            httpError.retryAfter = retryAfter;
            return r.json().catch(function () { return {}; }).then(function (body) {
              httpError.detail = body && body.error && body.error.message
                ? body.error.message : null;
              httpError.upstreamStatus = body && body.error
                ? body.error.upstreamStatus : null;
              httpError.upstreamStatusText = body && body.error
                ? body.error.upstreamStatusText : null;
              httpError.upstreamDetails = body && body.error
                ? body.error.upstreamDetails : null;
              throw httpError;
            });
          }
          return r.json();
        }).then(function (d) {
          if (!d || !d.translations || typeof d.translations !== 'object') {
            throw new Error('Worker response did not contain a translations object');
          }
          // Productive response. v38: only keys the provider FAILED to
          // return advance the failure streak — the worker silently omits
          // elements it could not translate (previously every payload key
          // was counted as a productive send, so long paragraphs omitted
          // on every attempt burned the cap and vanished from all scans).
          // Returned keys are credited here; a client-side rejection re-marks
          // the failure, and only a painted translation clears it.
          var counts = keySendCounts[lang] = keySendCounts[lang] || {};
          Object.keys(payload).forEach(function (payloadKey) {
            if (typeof d.translations[payloadKey] !== 'string' || !d.translations[payloadKey].trim()) {
              counts[payloadKey] = (counts[payloadKey] || 0) + 1;
            }
          });
          if (Object.keys(d.translations).length) notifyTranslationRecovery();
          return d;
        }).catch(function (e) {
          // v39: an intentional viewport-move abort is not an error — it
          // frees the pipeline slot for the viewport the visitor is
          // actually looking at. No retry, no cooldown arming.
          if (controller && controller.__iaViewportAbort) abortIntent = true;
          lastError = e;
          return null;
        }).then(function (value) {
          if (controller) {
            var controllerIndex = activeRequestControllers.indexOf(controller);
            if (controllerIndex >= 0) activeRequestControllers.splice(controllerIndex, 1);
            activeViewportRequests = activeViewportRequests.filter(function (entry) {
              return entry.controller !== controller;
            });
          }
          return value;
        });
        // v37 stall guard: a hung request must not pin its keys as
        // in-flight forever (scans skip in-flight keys, so the text would
        // otherwise stay English until the next language switch).
        return controller ? raceRequestStall(chain, controller) : chain;
      }, shouldRun, priorityFn);
    }

    function run(attempt) {
      if (shouldRun && !shouldRun()) return Promise.resolve({ __iaSkipped: true });
      return tryOnce().then(function (d) {
        if (d && d.__iaSkipped) return d;
        if (d) return d;
        if (abortIntent) return { __iaSkipped: true };
        if (shouldRun && !shouldRun()) return { __iaSkipped: true };

        var status = lastError && lastError.status;
        if (!abortIntent && (!status || status >= 500)) {
          // 5xx / network failure: arm the short server-error cooldown so
          // scan and verify loops pause instead of retrying immediately.
          lastServerErrorAt = Date.now();
        }
        var retryable = !status || (status !== 429 && status >= 500);
        if (retryable && attempt < BATCH_RETRIES) {
          var retryMs = 2500 * Math.pow(2, attempt);
          if (status === 429) {
            var retryHeader = lastError && lastError.retryAfter;
            var retrySeconds = retryHeader ? Number(retryHeader) : NaN;
            // A provider may omit Retry-After. Use
            // truncated exponential backoff with jitter rather than identical retries.
            retryMs = isFinite(retrySeconds) && retrySeconds > 0
              ? retrySeconds * 1000
              : Math.min(60000, 10000 * Math.pow(2, attempt));
            retryMs = Math.min(120000, retryMs + Math.floor(Math.random() * Math.min(5000, retryMs * 0.2)));
          }
          return new Promise(function (res) { setTimeout(res, Math.min(retryMs, 120000)); })
            .then(function () { return run(attempt + 1); });
        }
        console.warn('[IA i18n] Translation provider request failed.', {
          language: lang,
          keys: Object.keys(payload).length,
          status: status || null,
          upstreamStatus: lastError ? lastError.upstreamStatus || null : null,
          upstreamStatusText: lastError ? lastError.upstreamStatusText || null : null,
          upstreamDetails: lastError ? lastError.upstreamDetails || null : null,
          detail: lastError ? lastError.detail || lastError.message : 'Unknown response error'
        });
        return {
          __iaError: {
            status: status || null,
            upstreamStatus: lastError ? lastError.upstreamStatus || null : null,
            upstreamStatusText: lastError ? lastError.upstreamStatusText || null : null,
            upstreamDetails: lastError ? lastError.upstreamDetails || null : null,
            detail: lastError ? lastError.detail || lastError.message : 'Unknown response error'
          }
        };
      });
    }
    return run(0);
  }

  function releaseBatchKeys(lang, keys) {
    var inflight = inflightKeys[lang];
    if (!inflight) return;
    keys.forEach(function (key) { delete inflight[key]; });
  }

  // All translated lines are revealed through ONE serialized chain. Batches
  // may be fetched in parallel, but each batch carries a sequence number
  // assigned in strict reading order (viewport top-to-bottom, then the 20%
  // buffer above, then the 20% buffer below). A batch's keys are revealed
  // line by line only when every earlier batch has finished revealing —
  // so parallel fetching never changes the visible reading order.
  var applyChain = Promise.resolve();
  // Reveal-chain watchdog: batches may sit unfinished for a long time while
  // the provider works through 5xx retry backoff (up to ~40s per batch).
  // Strict reading order must never let ONE stuck sequence number freeze
  // every later line — after the watchdog delay, completed later batches
  // are allowed to paint; the stuck batch paints late via the next scan.
  var REVEAL_WATCHDOG_MS = 15000;
  var revealWatchdogTimer = null;

  function scheduleRevealWatchdog(lang) {
    if (revealWatchdogTimer) return;
    revealWatchdogTimer = setTimeout(function () {
      revealWatchdogTimer = null;
      if (lang !== currentLang) return;
      if (pendingReveals[revealNextToApply] !== undefined) return; // normal flow
      var next = null;
      for (var seq in pendingReveals) {
        var n = Number(seq);
        if (pendingReveals[n] !== undefined && n > revealNextToApply &&
            (next === null || n < next)) next = n;
      }
      if (next === null) return;
      revealNextToApply = next; // skip the stuck sequence
      drainReveals(lang);
    }, REVEAL_WATCHDOG_MS);
  }

  function completeBatchReveal(seq, lang, orderedKeys) {
    if (lang !== currentLang) return; // stale language — nothing to reveal
    if (seq < revealNextToApply) { if (orderedKeys && orderedKeys.length) applyKeys(lang, orderedKeys); return; }
    pendingReveals[seq] = orderedKeys;
    if (seq > revealNextToApply) scheduleRevealWatchdog(lang);
    drainReveals(lang);
  }

  function drainReveals(lang) {
    if (lang !== currentLang) return;
    while (pendingReveals[revealNextToApply] !== undefined) {
      var nextKeys = pendingReveals[revealNextToApply];
      delete pendingReveals[revealNextToApply];
      revealNextToApply++;
      if (nextKeys && nextKeys.length) {
        (function (keysToReveal, revealLang) {
          applyChain = applyChain.then(function () {
            return applyKeysProgressively(revealLang, keysToReveal);
          }).catch(function () {});
        })(nextKeys, lang);
      }
    }
  }

  function enqueueViewportBatch(batch, lang) {
    var generation = languageGeneration;
    var counts = keySendCounts[lang] = keySendCounts[lang] || {};
    batch.keys.forEach(function (key) {
      inflightKeys[lang] = inflightKeys[lang] || {};
      inflightKeys[lang][key] = true;
    });
    // Sequence number for the order-gated reveal (viewport batches are
    // enqueued top-to-bottom first, then the 20% buffers). 0-based so the
    // drain gate can start waiting at 0 immediately.
    batch.seq = revealSeqCounter++;

    var batchIsVisible = function () {
      return currentLang === lang && generation === languageGeneration && (batch.background || batch.keys.some(keyIntersectsViewport));
    };

    fetchSection(lang, batch.sources, batchIsVisible, function () {
      return elementPriority(batch.anchor);
    }).then(function (d) {
      if (currentLang !== lang || generation !== languageGeneration) return;
      releaseBatchKeys(lang, batch.keys);
      if (d && d.__iaSkipped) {
        // Discarded because the viewport moved on; the next scan re-collects.
        completeBatchReveal(batch.seq, lang, null);
        scheduleViewportVerify(lang);
        return;
      }
      if (d && d.__iaError) {
        setAiNoteUnavailable(d.__iaError);
        // v39: a batch the provider keeps failing must not re-enqueue
        // itself on every verify pass (~700ms) — that hot-looped the
        // pipeline slots and starved every other viewport batch. Two
        // consecutive batch failures arm a CAP_RETRY_MS window per key.
        var streaks = batchErrorStreaks[lang] = batchErrorStreaks[lang] || {};
        var errAt = batchErrorRetryAt[lang] = batchErrorRetryAt[lang] || {};
        batch.keys.forEach(function (key) {
          streaks[key] = (streaks[key] || 0) + 1;
          if (streaks[key] >= 2) errAt[key] = Date.now() + CAP_RETRY_MS;
        });
        completeBatchReveal(batch.seq, lang, null);
        scheduleViewportVerify(lang);
        return;
      }

      if (d && d.translations) {
        // Reveal strictly in the batch's top-down key order, line by line.
        // Degenerate values are discarded BEFORE the cache write so a
        // derailed model response can never poison page or global caches.
        var orderedKeys = batch.keys.filter(function (key) {
          var val = d.translations[key];
          if (typeof val !== 'string' || !val.trim()) return false;
          var degenerate = degenerateRepetitionReason(batch.sources[key] || '', val);
          if (degenerate) {
            noteKeyFailure(lang, key);
            console.warn('[IA i18n] Discarded degenerate translation for ' + key +
              ' before caching (repeated phrase: ' + degenerate + ').');
            return false;
          }
          return true;
        });
        if (orderedKeys.length) {
          translationsByLang[lang] = translationsByLang[lang] || {};
          orderedKeys.forEach(function (key) {
            translationsByLang[lang][key] = d.translations[key];
            putGlobalTranslation(lang, key, d.translations[key]);
          });
          saveTranslationCache(lang);
          // v39: a productive response ends the batch-failure streak for
          // the keys it returned.
          var streakMap = batchErrorStreaks[lang];
          if (streakMap) {
            orderedKeys.forEach(function (key) { delete streakMap[key]; });
          }
        }
        completeBatchReveal(batch.seq, lang, orderedKeys.length ? orderedKeys : null);
      } else {
        completeBatchReveal(batch.seq, lang, null);
      }
      scheduleViewportVerify(lang);
    }).catch(function () {
      if (currentLang !== lang || generation !== languageGeneration) return;
      releaseBatchKeys(lang, batch.keys);
      completeBatchReveal(batch.seq, lang, null);
      scheduleViewportVerify(lang);
    });
  }

  function enqueueViewportBatches(items, lang) {
    var batches = buildStrictBatches(items);
    batches.forEach(function (batch) {
      enqueueViewportBatch(batch, lang);
    });
    processApiQueue();
  }

  /* ── pass 2: verify the viewport after pass 1 settles ────────────── */

  function scheduleViewportVerify(lang) {
    if (currentLang !== lang) return;
    if (hasInflight(lang)) return; // the last settle re-schedules this check
    if (verifyTimer) clearTimeout(verifyTimer);
    verifyTimer = setTimeout(function () {
      verifyTimer = null;
      if (currentLang !== lang || document.visibilityState === 'hidden') return;
      if (hasInflight(lang)) return;
      // Second pass: re-scan the viewport for any sentence still showing
      // English (model skip, partial response, discarded batch, validation
      // rejection) and translate everything that remains, in strict
      // top-down order. Protected product terms are guarded worker-side.
      var items = collectViewportWork(lang);
      if (!items.length) return; // viewport fully translated — pass complete
      enqueueViewportBatches(items, lang);
    }, (function () {
      // While the provider is quota-cooling down or returning 5xx errors,
      // delay the rescan instead of firing straight into another failure
      // cycle.
      return Math.max(VERIFY_QUIET_MS, providerCooldownRemaining());
    })());
  }

  /* ── viewport-prioritized translation ────────────────────────────── */

  // A few fast follow-up scans of the CURRENT viewport. Each pass is cheap:
  // collectViewportWork returns nothing once every visible element has been
  // translated, so over-scanning never produces provider traffic.
  function runRescanBurst(lang, delays) {
    (delays || RESCAN_BURST_DELAYS).forEach(function (delay) {
      var t = setTimeout(function () {
        rescanBurstTimers = rescanBurstTimers.filter(function (x) { return x !== t; });
        if (currentLang !== lang || document.visibilityState === 'hidden') return;
        scheduleVisibleTranslations();
      }, delay);
      rescanBurstTimers.push(t);
      if (rescanBurstTimers.length > 24) clearTimeout(rescanBurstTimers.shift());
    });
  }

  function clearRescanBurst() {
    rescanBurstTimers.forEach(function (t) { clearTimeout(t); });
    rescanBurstTimers.length = 0;
  }

  /* ── v39: viewport-moved abort ───────────────────────────────────── */

  // The pipeline runs at most MAX_CONCURRENT_API_REQUESTS batches at once,
  // and each slot is held through BATCH_RETRIES exponential-backoff
  // attempts (~40s worst case). When the visitor scrolls to a new section,
  // batches for the section they LEFT keep retrying and the freshly
  // settled viewport's batches queue behind them — its leftovers sat
  // untranslated for the whole backoff window. When the viewport settles
  // (or on a watchdog tick), abort every in-flight batch whose keys ALL
  // sit outside the current viewport. The abort is a controlled skip:
  // keys are released immediately and the next scan re-collects the text
  // if it ever becomes visible again.
  function abortStaleViewportRequests() {
    // Already sent model work should finish and be cached. Only queued
    // obsolete viewport work is discarded; switching languages still aborts.
    processApiQueue();
  }

  // v40: release the retry windows (batch-error streaks, per-key cap
  // pacing) of every key that intersects the CURRENT viewport, when the
  // scroll position has moved at least SCROLL_LEFTOVER_DELTA since the
  // last release. Rate-limited to one release per
  // SCROLL_LEFTOVER_RELEASE_MIN_MS so a fast scroll session cannot
  // hot-loop stubborn keys against a healthy provider — the windows keep
  // doing their job while the visitor sits still.
  function maybeReleaseVisibleRetryWindows(lang) {
    if (lang === 'en') return;
    var y = window.pageYOffset || document.documentElement.scrollTop || 0;
    if (lastLeftoverReleaseY >= 0 &&
        Math.abs(y - lastLeftoverReleaseY) < SCROLL_LEFTOVER_DELTA) return;
    var now = Date.now();
    if (now - lastLeftoverReleaseAt < SCROLL_LEFTOVER_RELEASE_MIN_MS) return;
    lastLeftoverReleaseY = y;
    lastLeftoverReleaseAt = now;
    var released = 0;
    function sweep(map) {
      if (!map) return;
      Object.keys(map).forEach(function (key) {
        if (keyIntersectsViewport(key)) { delete map[key]; released++; }
      });
    }
    sweep(capRetryAt[lang]);
    sweep(batchErrorRetryAt[lang]);
    if (released) {
      scrollLeftoverReleases++;
      // Free pipeline slots still holding batches for the section the
      // visitor scrolled away from, then rescan — the released keys are
      // collected by the very next schedule pass.
      abortStaleViewportRequests();
      requestVisibleTranslationSchedule();
    }
  }

  function scheduleVisibleTranslations() {
    if (currentLang === 'en' || document.visibilityState === 'hidden') return;
    var lang = currentLang;

    // Cached translations apply instantly (guarded so already-painted text
    // never churns) — this happens even while the provider is quota-cooling
    // down, so cached sections never wait.
    applyKeys(lang, null);
    // While the provider is rejecting requests (quota cooldown or a 5xx
    // episode), scroll and visibility churn must not fire a tight retry
    // loop — a sub-second-cadence loop of rejected requests keeps the
    // provider pinned at zero and the page would never recover. But do not
    // drop the rescan silently: schedule the paced verify pass, which owns
    // retries and guarantees a resend (and therefore a full translated
    // viewport) once the cooldown passes — previously a scroll stop or a
    // menu open during an outage left content in English until the next
    // user gesture.
    if (providerCooldownRemaining() > 0) {
      scheduleViewportVerify(lang);
      return;
    }
    var items = collectViewportWork(lang);
    if (items.length) enqueueViewportBatches(items, lang);
    else if (!hasInflight(lang) && !requestQueue.length && activeApiRequests === 0) {
      // While idle, translate one background batch at a time. This ensures
      // the remainder of the document is prepared rather than starting
      // from zero on every scroll; foreground work always gets priority.
      var backgroundItems = collectViewportWork(lang, true);
      var nextBatch = buildStrictBatches(backgroundItems)[0];
      if (nextBatch) {
        nextBatch.background = true;
        nextBatch.keys.forEach(function(key) {
          if ((keySendCounts[lang] && keySendCounts[lang][key] || 0) >= MAX_SENDS_PER_KEY) {
            (capRetryAt[lang] = capRetryAt[lang] || {})[key] = Date.now() + CAP_RETRY_MS;
          }
        });
        enqueueViewportBatch(nextBatch, lang);
      }
    }
    processApiQueue();
  }

  function requestVisibleTranslationSchedule() {
    if (viewportSchedulePending) return;
    viewportSchedulePending = true;
    var callback = function () {
      viewportSchedulePending = false;
      scheduleVisibleTranslations();
    };
    if (window.requestAnimationFrame) window.requestAnimationFrame(callback);
    else setTimeout(callback, 50);
  }

  function bindElementVisibilityObserver() {
    if (typeof IntersectionObserver === 'undefined') return;
    try {
      elementVisibilityObserver = new IntersectionObserver(function (entries) {
        var hasVisibleText = entries.some(function (entry) { return !!entry.isIntersecting; });
        if (hasVisibleText) requestVisibleTranslationSchedule();
      }, (function () {
        var bounds = getViewportBounds();
        return {
          root: null,
          rootMargin: Math.round(bounds.bufferY) + 'px 0px ' +
            Math.round(bounds.bufferY) + 'px 0px',
          threshold: 0
        };
      })());

      Array.prototype.forEach.call(
        document.querySelectorAll('[data-i18n],[data-i18n-ph]'),
        function (el) { elementVisibilityObserver.observe(el); }
      );
    } catch (e) {
      elementVisibilityObserver = null;
    }
  }

  function observeTaggedElements() {
    if (!elementVisibilityObserver) return;
    Array.prototype.forEach.call(
      document.querySelectorAll('[data-i18n],[data-i18n-ph]'),
      function (el) {
        try { elementVisibilityObserver.observe(el); } catch (e) {}
      }
    );
  }

  function bindDynamicContentObserver() {
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    try {
      dynamicContentObserver = new MutationObserver(function (records) {
        var hasNewPageContent = false;
        var hasAttrReveal = false;
        for (var i = 0; i < records.length; i++) {
          var record = records[i];
          if (record.type === 'attributes') {
            // A class/style/hidden toggle (collapsible panel, entrance
            // animation, tab pane) changes what is VISIBLE without adding
            // or rewriting text: the tagged units already exist, so no
            // re-tag is needed — only a fresh viewport scan. This path is
            // deliberately weightless (no autoTag, no stamping), and our
            // own attribute writes (data-i18n*) sit outside the filter,
            // which keeps it loop-free.
            hasAttrReveal = true;
            continue;
          }
          var host = record.target;
          if (host && host.nodeType === 3) host = host.parentElement;
          if (!host || !host.closest) continue;
          if (record.type === 'characterData') {
            hasNewPageContent = true;
          } else if (record.addedNodes && record.addedNodes.length) {
            for (var j = 0; j < record.addedNodes.length; j++) {
              var node = record.addedNodes[j];
              if (node.nodeType === 1 ||
                  (node.nodeType === 3 && /[\p{L}\p{N}]/u.test(node.nodeValue || ''))) {
                hasNewPageContent = true;
                break;
              }
            }
          }
          if (!hasNewPageContent) continue;
          // Text that lives inside an already-tagged unit is owned by that
          // root: a rewrite (a streamed brief cell, a source label) is
          // repaired by re-tagging the ROOT, never the child, so keys keep
          // matching what translation applies to.
          var root = host.closest('[data-i18n]');
          if (root && pendingRetagRoots.indexOf(root) === -1) {
            pendingRetagRoots.push(root);
          }
        }
        if (!hasNewPageContent) {
          if (hasAttrReveal && !attrRevealTimer && currentLang !== 'en') {
            attrRevealTimer = setTimeout(function () {
              attrRevealTimer = null;
              if (currentLang === 'en' || document.visibilityState === 'hidden') return;
              requestVisibleTranslationSchedule();
            }, 160);
          }
          return;
        }
        if (dynamicTagTimer) return;
        dynamicTagTimer = setTimeout(function () {
          dynamicTagTimer = null;
          autoTagPageContent();
          stampOriginals();
          observeTaggedElements();
          if (pendingRetagRoots.length) {
            var roots = pendingRetagRoots.slice();
            pendingRetagRoots.length = 0;
            roots.forEach(function (root) { scheduleExternalRetag(root); });
          }
          requestVisibleTranslationSchedule();
        }, 120);
      });
      dynamicContentObserver.observe(document.body, {
        childList: true, subtree: true, characterData: true,
        // Visibility-state attributes only — never our own data-i18n*
        // writes, so tagging cannot re-trigger this observer.
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'open', 'aria-hidden', 'aria-expanded']
      });
    } catch (e) {
      dynamicContentObserver = null;
    }
  }

  /* ── re-tagging externally rewritten content (v35) ───────────────── */

  // Per-element settle timers: rapid writers (a streaming AI brief updates
  // its cells many times per second) keep resetting the timer, so the
  // re-tag runs once against the FINAL text instead of every chunk.
  var externalRetagTimers = new WeakMap();
  var EXTERNAL_RETAG_SETTLE_MS = 700;

  function scheduleExternalRetag(el) {
    if (!el || el.nodeType !== 1) return;
    try { clearTimeout(externalRetagTimers.get(el)); } catch (e) {}
    externalRetagTimers.set(el, setTimeout(function () {
      externalRetagTimers.delete(el);
      retagExternalChange(el);
    }, EXTERNAL_RETAG_SETTLE_MS));
  }

  function retagExternalChange(el) {
    if (!el || !el.isConnected) return;
    // The nearest tagged ancestor owns the text (a bmd-src span inside a
    // tagged chart title, or the tagged cell itself).
    var root = el.closest ? el.closest('[data-i18n]') : null;
    if (!root || !root.isConnected) return;
    if (activeTransitions.has(root)) return;        // our own reveal is mid-flight
    var currentHtml = root.innerHTML;
    var paintedByUs = lastPaintedByUs.get(root);
    if (paintedByUs !== undefined && paintedByUs === currentHtml) return; // our own write
    var originalHtml = root.getAttribute('data-i18n-original') || '';
    if (currentHtml === originalHtml) return;       // unchanged English — nothing to do

    // Recompute the auto-tag identity exactly like autoTagPageContent does.
    var text = String(root.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text || !/[\p{L}\p{N}]/u.test(text) || /^[\d\s.,:/%+$€£¥-]+$/.test(text)) return;
    if (isUrlLikeText(text)) return;
    if (root.querySelector && root.querySelector(
      'pre, code, script, style, template, noscript, [data-no-translate], .no-translate'
    )) return;
    if (root.closest && root.closest('[data-no-translate], .no-translate, .ia-lang-toggle')) return;

    var structure = (String(currentHtml).match(/<\/?[a-z][^>]*>/gi) || [])
      .map(function (tag) { return tag.match(/^<\/?([a-z]+)/i)[1].toLowerCase(); })
      .join(',');
    var source = root.tagName.toLowerCase() + '|' + text.toLowerCase() + '|' + structure;
    var hash = 2166136261;
    for (var i = 0; i < source.length; i++) {
      hash ^= source.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    var newKey = 'auto.page.' + root.tagName.toLowerCase() + '.' + (hash >>> 0).toString(36);

    if (root.getAttribute('data-i18n') === newKey) {
      // Same identity, different markup bytes: refresh the English baseline
      // so restore-English and the freshness gate stay correct.
      root.setAttribute('data-i18n-original', currentHtml);
      appliedElements.delete(root);
      return;
    }
    root.setAttribute('data-i18n', newKey);
    root.setAttribute('data-i18n-original', currentHtml);
    appliedElements.delete(root);
    if (elementVisibilityObserver) {
      try { elementVisibilityObserver.observe(root); } catch (e) {}
    }
    requestVisibleTranslationSchedule();
  }

  function bindMenuOpenHooks() {
    // Menus closed with visibility:hidden keep their layout boxes, so
    // opening them fires no scroll, resize or IntersectionObserver event —
    // nothing in the default pipeline rescans, and the freshly revealed
    // links stay English. Listen for the open gesture and the state change
    // directly (v36 fix for the mobile hamburger menu).
    try {
      document.addEventListener('click', function (e) {
        var t = e.target;
        if (!t || !t.closest) return;
        if (!t.closest('.menu-toggle, [aria-controls]')) return;
        var lang = currentLang;
        if (lang === 'en') return;
        // One scan now (the menu may already be visible on click) plus a
        // short burst that covers the 0.3s CSS open transition.
        requestVisibleTranslationSchedule();
        runRescanBurst(lang, [120, 400, 900, 1600]);
      }, true);
    } catch (e) {}

    try {
      if (typeof MutationObserver !== 'undefined' && !menuObserver) {
        var targets = [];
        Array.prototype.forEach.call(
          document.querySelectorAll('.mobile-menu, [role="menu"], [aria-controls], .menu-toggle'),
          function (el) { if (el && targets.indexOf(el) === -1) targets.push(el); }
        );
        if (targets.length) {
          menuObserver = new MutationObserver(function () {
            if (currentLang === 'en') return;
            if (menuObserverDebounce) return;
            menuObserverDebounce = setTimeout(function () {
              menuObserverDebounce = null;
              requestVisibleTranslationSchedule();
              runRescanBurst(currentLang, [350, 1000]);
            }, 80);
          });
          targets.forEach(function (el) {
            try {
              menuObserver.observe(el, {
                attributes: true,
                attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'aria-expanded']
              });
            } catch (e2) {}
          });
        }
      }
    } catch (e) {}
  }

  function bindViewportTranslationEvents() {
    var onScrollActivity = function () {
      requestVisibleTranslationSchedule();
      if (currentLang === 'en') return;
      // v40: the viewport position changed by scroll — release the retry
      // windows of leftovers now visible so the next schedule pass retries
      // them immediately (rate-limited, cooldown pacing unaffected).
      maybeReleaseVisibleRetryWindows(currentLang);
      // Scroll settled (200ms without another scroll event): rescan the
      // resting viewport immediately, then a short burst so momentum
      // shifts and late settles are all captured.
      clearRescanBurst();
      if (scrollStopTimer) clearTimeout(scrollStopTimer);
      scrollStopTimer = setTimeout(function () {
        scrollStopTimer = null;
        if (currentLang === 'en' || document.visibilityState === 'hidden') return;
        // v39: the viewport came to rest in a NEW position — free the
        // pipeline of batches for the position it left, then rescan so the
        // resting viewport's leftovers translate immediately.
        abortStaleViewportRequests();
        lastScrollRescanAt = Date.now();
        scheduleVisibleTranslations();
        runRescanBurst(currentLang, RESCAN_BURST_DELAYS);
      }, SCROLL_STOP_SETTLE_MS);
    };
    window.addEventListener('scroll', onScrollActivity, { passive: true });
    // Scroll events from nested overflow containers do not bubble to window.
    // Capture them at document level so independently scrolling panels also
    // trigger a fresh visible-text pass.
    document.addEventListener('scroll', onScrollActivity, { passive: true, capture: true });
    window.addEventListener('resize', onScrollActivity);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'hidden') {
        abortStaleViewportRequests();
        requestVisibleTranslationSchedule();
        runRescanBurst(currentLang, [400, 1200]);
      } else {
        clearRescanBurst();
      }
    });
    bindMenuOpenHooks();
  }

  /* ── always-on viewport watchdog (v37) ───────────────────────────── */

  // Scans must never depend on user activity. Every event trigger above
  // (scroll settle, resize, menu open, DOM mutation, visibility change)
  // only fires when something happens. Text revealed without any of them
  // — an entrance animation finishing, a collapsible panel expanding, a
  // script toggling a class a second after load — previously stayed
  // English until the visitor scrolled. This watchdog re-scans the
  // CURRENT viewport on a fixed cadence, scroll or no scroll. Steady
  // state is nearly free: with the viewport fully translated,
  // collectViewportWork returns nothing and no provider traffic is
  // generated, and while the provider is cooling down the tick defers to
  // the paced verify pass instead of hammering it.
  function startRescanWatchdog() {
    if (rescanWatchdogTimer) return;
    rescanWatchdogTimer = setInterval(function () {
      if (document.visibilityState === 'hidden') return;
      rescanWatchdogTicks++;
      if (currentLang === 'en') return;
      // v39: every watchdog tick is also a chance to drop batches for a
      // viewport the visitor has already left (covers rapid scroll chains
      // where the settle timer keeps resetting).
      abortStaleViewportRequests();
      requestVisibleTranslationSchedule();
    }, RESCAN_WATCHDOG_MS);
  }

  function selectLang(lang, viaUser) {
    var target = normalize(lang) || 'en';
    if (viaUser) { userSelectedLanguage = true; setCookie(LOCALE_COOKIE, target, LOCALE_COOKIE_DAYS); }
    languageGeneration++;

    // A slow request for the previously selected language must not block the
    // newly selected language. Abort the browser-side fetch immediately.
    if (target !== currentLang && activeRequestControllers.length) {
      activeRequestControllers.slice().forEach(function (controller) {
        try { controller.abort(); } catch (e) {}
      });
      activeRequestControllers = [];
      activeViewportRequests = [];
    }
    if (verifyTimer) {
      clearTimeout(verifyTimer);
      verifyTimer = null;
    }

    // currentLang is updated before the restore so the English reveal (when
    // switching back to English) passes its own language guard.
    currentLang = target;
    restoreEnglish(target === 'en');
    inflightKeys = {};
    keySendCounts = {};
    capRetryAt = {};
    batchErrorStreaks = {};
    batchErrorRetryAt = {};
    appliedElements = new WeakMap();
    revealSeqCounter = 0;
    revealNextToApply = 0;
    pendingReveals = {};
    try { document.documentElement.setAttribute('lang', target); } catch (e) {}
    updateToggle(target);
    if (target !== 'en') setAiNote(true);
    if (revealWatchdogTimer) {
      clearTimeout(revealWatchdogTimer);
      revealWatchdogTimer = null;
    }
    if (target === 'en') {
      // Keep the disclosure visible in English too, so visitors know that
      // automatic IP-region detection and AI translation are available.
      setAiNote(true);
      // Remove queued work for the previous language. Any request already in
      // flight may finish, but its result will not be applied to English.
      processApiQueue();
      return Promise.resolve('en');
    }
    requestVisibleTranslationSchedule();
    return Promise.resolve(target);
  }


  /* ── language toggle UI ──────────────────────────────────────────── */

  function buildToggle() {
    var host = document.querySelector('.nav-actions');
    if (!host) {
      var navbar = document.querySelector('header.navbar');
      if (navbar) host = navbar;
    }
    if (!host) return;
    if (document.querySelector('.ia-lang-toggle')) return;

    var wrap = document.createElement('div');
    wrap.className = 'ia-lang-toggle';
    wrap.setAttribute('dir', 'ltr');

    var btn = document.createElement('button');
    btn.className = 'ia-lang-btn';
    btn.type = 'button';
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-label', 'Select language');
    btn.title = 'Language';
    btn.innerHTML = GLOBE_SVG + '<span class="ia-lang-code">EN</span>' + CARET_SVG;

    var menu = document.createElement('div');
    menu.className = 'ia-lang-menu';
    menu.setAttribute('role', 'menu');
    var items = '';
    SUPPORTED.forEach(function (code) {
      items += '<button class="ia-lang-item" role="menuitem" data-lang="' + code + '">' +
        '<span class="ia-lang-item-code">' + LANG_LABELS[code] + '</span>' +
        '<span class="ia-lang-item-name">' + LANG_NAMES[code] + '</span>' +
        '</button>';
    });
    menu.innerHTML = items;

    wrap.appendChild(btn);
    wrap.appendChild(menu);
    host.insertBefore(wrap, host.firstChild);

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      wrap.classList.toggle('ia-open');
    });
    Array.prototype.forEach.call(menu.querySelectorAll('.ia-lang-item'), function (item) {
      item.addEventListener('click', function (e) {
        e.stopPropagation();
        wrap.classList.remove('ia-open');
        selectLang(item.getAttribute('data-lang'), true);
      });
    });
    document.addEventListener('click', function () {
      wrap.classList.remove('ia-open');
    });
  }

  function updateToggle(lang) {
    var code = document.querySelector('.ia-lang-code');
    if (code) code.textContent = LANG_LABELS[lang] || 'EN';
    var items = document.querySelectorAll('.ia-lang-item');
    Array.prototype.forEach.call(items, function (it) {
      var active = it.getAttribute('data-lang') === lang;
      if (active) it.classList.add('ia-active');
      else it.classList.remove('ia-active');
    });
  }

  /* ── boot ────────────────────────────────────────────────────────── */

  function init() {
    try {
      var storedEffect = localStorage.getItem(EFFECT_STORAGE_KEY);
      if (storedEffect === 'scramble' || storedEffect === 'fade' || storedEffect === 'none') {
        TRANSITION.effect = storedEffect;
      }
    } catch (e) {}
    autoTagPageContent();
    stampOriginals();
    buildToggle();
    bindElementVisibilityObserver();
    bindDynamicContentObserver();
    bindViewportTranslationEvents();
    startRescanWatchdog();
    startCloudflareStatusMonitor();
    detectLocale().then(function (lang) {
      if (!userSelectedLanguage && lang && lang !== 'en') selectLang(lang, false);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Public hooks (console / traffic page / tests).
  window.iaI18nSelect = function (lang) { selectLang(lang, true); };
  // Immediate viewport rescan + burst — for scripts that inject visible
  // content outside a MutationObserver-visible subtree (embedded panels).
  window.iaI18nRescanViewport = function () {
    requestVisibleTranslationSchedule();
    if (currentLang !== 'en') runRescanBurst(currentLang, RESCAN_BURST_DELAYS);
  };
  // Switch the reveal effect at runtime: 'scramble' | 'fade' | 'none'.
  // The choice is persisted in localStorage and survives reloads.
  window.iaI18nSetEffect = setTransitionEffect;
  window.iaI18nGetEffect = function () { return TRANSITION.effect; };
  // Diagnostics for scan health (tests / console): watchdog ticks advancing
  // with zero user activity prove the always-on rescan is running.
  window.iaI18nGetRescanStats = function () {
    return {
      watchdogTicks: rescanWatchdogTicks,
      watchdogActive: !!rescanWatchdogTimer,
      lang: currentLang,
      abortedStaleBatches: abortedStaleBatches,
      inflightBatches: activeViewportRequests.length,
      lastScrollRescanAt: lastScrollRescanAt,
      scrollLeftoverReleases: scrollLeftoverReleases,
      lastLeftoverReleaseAt: lastLeftoverReleaseAt
    };
  };
  // Diagnostics (tests / console): pipeline state for one key — failure
  // streak, cap status and retry window, cached-ness.
  window.iaI18nDebugKeyInfo = function (key) {
    var lang = currentLang;
    var counts = keySendCounts[lang] || {};
    var next = capRetryAt[lang] || {};
    var errNext = batchErrorRetryAt[lang] || {};
    return {
      lang: lang,
      streak: counts[key] || 0,
      capped: (counts[key] || 0) >= MAX_SENDS_PER_KEY,
      retryInMs: Math.max(0, (next[key] || 0) - Date.now()),
      batchErrorRetryInMs: Math.max(0, (errNext[key] || 0) - Date.now()),
      cached: !!(translationsByLang[lang] &&
        typeof translationsByLang[lang][key] === 'string')
    };
  };
  // Diagnostics (tests / console): keys currently holding a retry window
  // (batch-error streaks / per-key cap pacing) for the active language.
  window.iaI18nDebugWindowedKeys = function () {
    var lang = currentLang;
    function keys(map) { return map ? Object.keys(map) : []; }
    return { lang: lang, cap: keys(capRetryAt[lang]), err: keys(batchErrorRetryAt[lang]) };
  };
})();
