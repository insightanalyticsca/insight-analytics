/**
 * Insight Analytics — runtime i18n (on-the-fly translation).
 *
 * No stored language versions exist anywhere: the English DOM is the single
 * source of truth. When a non-English visitor arrives, the strings are
 * collected from the live DOM, sent to the groq-proxy Worker (op=translate,
 * Groq Llama 3.3 70B, KV-cached), and swapped back into the page. Locale
 * resolution order:
 *
 *   1. ia_locale cookie (365 days) — set ONLY on an explicit user choice,
 *      so automatic geo-detection stays fresh on every visit
 *   2. Worker geo lookup (?op=geo → Cloudflare request.cf.country,
 *      cached 1 hour in sessionStorage as ia_geo)
 *   3. navigator.languages
 *
 * English renders first — the page is never blank or blocked — and the
 * translation swaps in when it arrives (~50-100ms cache hit, 2-4s cold).
 * Every failure path falls back silently to English.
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
  var CARET_SVG = '<svg class="ia-lang-caret" viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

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
    var els = document.querySelectorAll('[data-i18n]');
    Array.prototype.forEach.call(els, function (el) {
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

  function applyTranslations(translations) {
    var els = document.querySelectorAll('[data-i18n]');
    Array.prototype.forEach.call(els, function (el) {
      var key = el.getAttribute('data-i18n');
      var t = translations ? translations[key] : null;
      if (typeof t === 'string' && t.length) {
        el.innerHTML = sanitize(t);
      }
    });
  }

  function restoreEnglish() {
    var els = document.querySelectorAll('[data-i18n]');
    Array.prototype.forEach.call(els, function (el) {
      if (el.hasAttribute('data-i18n-original')) {
        el.innerHTML = el.getAttribute('data-i18n-original');
      }
    });
    currentLang = 'en';
    try { document.documentElement.setAttribute('lang', 'en'); } catch (e) {}
    updateToggle('en');
  }

  /* ── translation fetching ───────────────────────────────────────── */

  function getTranslations(lang, strings) {
    if (translationsByLang[lang]) return Promise.resolve(translationsByLang[lang]);
    if (inflight[lang]) return inflight[lang];
    inflight[lang] = fetch(PROXY + '?op=translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: lang, strings: strings })
    }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        delete inflight[lang];
        if (d && d.translations) {
          translationsByLang[lang] = d.translations;
          return d.translations;
        }
        return null; // caller stays in English
      })
      .catch(function () { delete inflight[lang]; return null; });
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
    return getTranslations(target, strings).then(function (t) {
      if (t) {
        applyTranslations(t);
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
