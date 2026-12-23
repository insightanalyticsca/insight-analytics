/**
 * Insight Analytics — runtime i18n (on-the-fly translation).
 *
 * No stored language versions exist anywhere: the English DOM is the single
 * source of truth. When a non-English visitor arrives, the strings are
 * collected from the live DOM, sent to the groq-proxy Worker (op=translate,
 * Groq, KV-cached), and swapped back into the page. Locale resolution order:
 *
 *   1. ia_locale cookie (365 days) — set ONLY on an explicit user choice,
 *      so automatic geo-detection stays fresh on every visit
 *   2. Worker geo lookup (?op=geo → Cloudflare request.cf.country,
 *      cached 1 hour in sessionStorage as ia_geo)
 *   3. navigator.languages
 *
 * English renders first — the page is never blank or blocked — and the
 * translation swaps in when it arrives. The full page (~350 strings) is
 * sent in small batches (~40 keys each); each batch is applied to the DOM
 * as soon as it returns, so the page translates progressively top-to-bottom.
 * Every failure path falls back silently to English.
 *
 * Values are sanitized client-side: script blocks / on* handlers /
 * javascript: URLs are stripped, and literal "\n" (backslash-n) sequences —
 * an LLM artifact that renders as visible "\n" text — are folded to spaces.
 *
 * Exposed API: window.iaI18nSelect('es'|'fr'|'de'|'pt'|'ru'|'en').
 */
(function () {
  'use strict';

  var PROXY = 'https://groq-proxy.insight-analytics.workers.dev/groq-proxy';
  var LOCALE_COOKIE = 'ia_locale';
  var LOCALE_COOKIE_DAYS = 365;
  var GEO_KEY = 'ia_geo';
  var GEO_TTL_MS = 60 * 60 * 1000; // 1 hour
  var BATCH_SIZE = 40;              // keys per op=translate request
  var BATCH_DELAY_MS = 600;         // pause between batches (Groq TPM smoothing)
  var BATCH_RETRIES = 2;            // retries per batch on 429/5xx/network

  var SUPPORTED = ['en', 'es', 'fr', 'de', 'pt', 'ru'];
  var LANG_LABELS = { en: 'EN', es: 'ES', fr: 'FR', de: 'DE', pt: 'PT', ru: 'RU' };
  var LANG_NAMES = {
    en: 'English',
    es: 'Espa\u00f1ol',
    fr: 'Fran\u00e7ais',
    de: 'Deutsch',
    pt: 'Portugu\u00eas',
    ru: '\u0420\u0443\u0441\u0441\u043a\u0438\u0439'
  };

  var GLOBE_SVG = '<svg class="ia-lang-globe" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 4 5.7 4 9s-1.5 6.4-4 9c-2.5-2.6-4-5.7-4-9s1.5-6.4 4-9z"/></svg>';
  var CARET_SVG = '<svg class="ia-lang-caret" viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

  var currentLang = 'en';
  var translationsByLang = {}; // lang -> { key: html }  (memory only, per page view)
  var inflight = {};          // lang -> Promise (dedupe concurrent calls)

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

  function normalize(lang) {
    if (!lang) return null;
    var base = String(lang).toLowerCase().split('-')[0];
    return SUPPORTED.indexOf(base) !== -1 ? base : null;
  }

  /* ── locale detection (cookie > geo > navigator) ─────────────────── */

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
    return fetch(PROXY + '?op=geo', { method: 'GET' })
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
    return fetchGeo().then(function (g) {
      var fromGeo = g ? normalize(g.lang) : null;
      if (fromGeo) return fromGeo;
      var nav = (navigator && navigator.languages) || [(navigator && navigator.language) || 'en'];
      for (var i = 0; i < nav.length; i++) {
        var n = normalize(nav[i]);
        if (n) return n;
      }
      return 'en';
    });
  }

  /* ── string collection / sanitization / application ─────────────── */

  function collectStrings() {
    var out = {};

    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      var key = el.getAttribute('data-i18n');
      if (!key) return;
      var html = el.innerHTML;
      // Snapshot the English original on first touch — this is what the
      // "EN" restore path and every re-translation reads back from.
      if (!el.hasAttribute('data-i18n-original')) {
        el.setAttribute('data-i18n-original', html);
      }
      // Duplicate keys (desktop nav + mobile menu share keys) — first
      // occurrence wins; all elements with the key get the same string.
      if (!(key in out)) out[key] = html;
    });

    // Form placeholders carry translatable text in an attribute instead of
    // innerHTML: tagged with data-i18n-ph by the tagging script.
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-ph]'), function (el) {
      var key = el.getAttribute('data-i18n-ph');
      var ph = el.getAttribute('placeholder') || '';
      if (!key || !ph) return;
      if (!el.hasAttribute('data-i18n-ph-original')) {
        el.setAttribute('data-i18n-ph-original', ph);
      }
      if (!(key in out)) out[key] = ph;
    });

    return out;
  }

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

  function setAiNote(show) {
    var note = document.getElementById('ia-ai-note');
    if (!note) return;
    if (show) note.removeAttribute('hidden');
    else note.setAttribute('hidden', '');
  }

  function applyTranslations(translations) {
    if (!translations) return;
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      var key = el.getAttribute('data-i18n');
      var t = translations[key];
      if (typeof t === 'string' && t.length) {
        el.innerHTML = sanitize(cleanValue(t));
      }
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-ph]'), function (el) {
      var key = el.getAttribute('data-i18n-ph');
      var t = translations[key];
      if (typeof t === 'string' && t.length) {
        el.setAttribute('placeholder', cleanValue(t));
      }
    });
    setAiNote(true);
  }

  function restoreEnglish() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      if (el.hasAttribute('data-i18n-original')) {
        el.innerHTML = el.getAttribute('data-i18n-original');
      }
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-ph]'), function (el) {
      if (el.hasAttribute('data-i18n-ph-original')) {
        el.setAttribute('placeholder', el.getAttribute('data-i18n-ph-original'));
      }
    });
    setAiNote(false);
    currentLang = 'en';
    try { document.documentElement.setAttribute('lang', 'en'); } catch (e) {}
    updateToggle('en');
  }

  /* ── translation fetching (batched, progressive) ──────────────────── */

  function chunkKeys(keys, size) {
    var batches = [];
    for (var i = 0; i < keys.length; i += size) {
      batches.push(keys.slice(i, i + size));
    }
    return batches;
  }

  function fetchBatch(lang, batch) {
    // Retry with backoff: Groq rate-limits (429) when several batches land in
    // the same minute; one transient failure shouldn't leave a whole section
    // in English for the rest of the page view.
    function tryOnce() {
      return fetch(PROXY + '?op=translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lang: lang, strings: batch })
      }).then(function (r) { return r.ok ? r.json() : null; })
        .catch(function () { return null; });
    }
    function run(attempt) {
      return tryOnce().then(function (d) {
        if (d && d.translations) return d;
        if (attempt < BATCH_RETRIES) {
          return new Promise(function (res) { setTimeout(res, 3000 * (attempt + 1)); })
            .then(function () { return run(attempt + 1); });
        }
        return null;
      });
    }
    return run(0);
  }

  function getTranslations(lang, strings, onBatch) {
    // Memory-cache hit: apply everything at once.
    if (translationsByLang[lang]) {
      return Promise.resolve(translationsByLang[lang]).then(function (t) {
        onBatch(t);
        return t;
      });
    }
    if (inflight[lang]) return inflight[lang];

    var keys = Object.keys(strings);
    var merged = {};
    var anyFailed = false;
    var p = Promise.resolve();
    // Sequential batches: each result is applied to the DOM as it arrives
    // (progressive full-page translation), and merged for the memory cache.
    chunkKeys(keys, BATCH_SIZE).forEach(function (batchKeys) {
      var batch = {};
      batchKeys.forEach(function (k) { batch[k] = strings[k]; });
      p = p.then(function () {
        return fetchBatch(lang, batch).then(function (d) {
          var t = (d && d.translations) || null;
          if (t) {
            Object.keys(t).forEach(function (k) { merged[k] = t[k]; });
            onBatch(t);
          } else {
            anyFailed = true;
          }
          return t;
        }).then(function () {
          // Pace the next batch: spreads the token load across the minute so
          // the last sections don't trip Groq's rate limit after a burst.
          if (BATCH_DELAY_MS > 0) {
            return new Promise(function (res) { setTimeout(res, BATCH_DELAY_MS); });
          }
        });
      });
    });
    inflight[lang] = p.then(function () {
      delete inflight[lang];
      // Only cache a COMPLETE set: a partial merge would make re-selecting
      // the language skip the failed batches forever.
      if (!anyFailed && Object.keys(merged).length) {
        translationsByLang[lang] = merged;
        return merged;
      }
      if (Object.keys(merged).length) {
        return merged; // usable partial result for THIS call, but not cached
      }
      return null; // every batch failed — caller stays in English
    });
    return inflight[lang];
  }

  function selectLang(lang, viaUser) {
    var target = normalize(lang) || 'en';
    if (viaUser) setCookie(LOCALE_COOKIE, target, LOCALE_COOKIE_DAYS);
    if (target === 'en') {
      restoreEnglish();
      return Promise.resolve('en');
    }
    var strings = collectStrings(); // also snapshots originals (idempotent)
    return getTranslations(target, strings, applyTranslations).then(function (t) {
      if (t) {
        currentLang = target;
        try { document.documentElement.setAttribute('lang', target); } catch (e) {}
        updateToggle(target);
      } else {
        // Translation failed (network / key / API) — stay in English.
        updateToggle('en');
      }
    }).catch(function () {});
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
    buildToggle();
    detectLocale().then(function (lang) {
      if (lang && lang !== 'en') selectLang(lang, false);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Public hook (console / traffic page / tests).
  window.iaI18nSelect = function (lang) { selectLang(lang, true); };
})();
