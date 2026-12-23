/**
 * Insight Analytics — runtime i18n, full-page background translation.
 *
 * No stored language versions exist anywhere: the English DOM is the single
 * source of truth. Tagged elements ([data-i18n] for innerHTML,
 * [data-i18n-ph] for placeholders) are grouped by their nearest section
 * container. Locale resolution order:
 *
 *   1. ia_locale cookie (365 days) — set ONLY on an explicit user choice,
 *      so automatic geo-detection stays fresh on every visit
 *   2. Translation Worker geo lookup (/geo → Cloudflare request.cf.country,
 *      cached 1 hour in sessionStorage as ia_geo)
 *   3. navigator.languages
 *
 * English renders first — the page is never blank or blocked. Translation
 * translates the ENTIRE PAGE after language selection. English renders first;
 * every section is then translated in the background through a quota-aware queue.
 * Scrolling never triggers translation requests or leaves newly reached
 * sections waiting for the user. Each section is split into small requests.
 * Results are applied to every element sharing the key (desktop nav and
 * mobile menu update together), merged into a per-language memory map, and
 * re-applying a language later is instant for already-translated sections.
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

  var TRANSLATION_API = 'https://ia-google-translation.insight-analytics.workers.dev';
  var LOCALE_COOKIE = 'ia_locale';
  var LOCALE_COOKIE_DAYS = 365;
  var GEO_KEY = 'ia_geo';
  var GEO_TTL_MS = 60 * 60 * 1000; // 1 hour
  var TRANSLATION_CACHE_PREFIX = 'ia_translations_v7_';
  // Translation keys are reused across different pages. Scope persistent cache
  // to the current pathname so a translation from another page can never be
  // injected into an unrelated section with the same key.
  var PAGE_CACHE_SCOPE = location.pathname || '/';
  while (PAGE_CACHE_SCOPE.length > 1 && PAGE_CACHE_SCOPE.charAt(PAGE_CACHE_SCOPE.length - 1) === '/') {
    PAGE_CACHE_SCOPE = PAGE_CACHE_SCOPE.slice(0, -1);
  }
  var BATCH_RETRIES = 3;            // retries per batch on 429/5xx/network
  var REQUEST_GAP_MS = 4000;        // conservative per-project Gemini RPM pacing
  var requestQueue = Promise.resolve();
  var lastRequestStarted = 0;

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
  var translationsByLang = {}; // lang -> { key: html } (memory, per page view)
  var doneGroups = {};         // lang -> { groupId: true }
  var pendingGroups = {};      // groupId -> Promise (dedupe concurrent calls)
  var groupRetryCounts = {};   // bounded retries for incomplete section responses

  // Section groups: every tagged element → nearest section-ish container.
  // A key belongs to the FIRST group it appears in (DOM order); the payload
  // for that group is requested once, and the result is applied to ALL
  // elements carrying the key (e.g. desktop nav + mobile menu together).
  var groups = [];             // { id, container, keys: [key…] }
  var keyGroup = {};           // key -> group index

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

  /* ── section grouping (built once at boot) ────────────────────────── */

  var CONTAINER_SEL = 'section, footer, header.navbar, nav, #seo-insights, #mobile-menu';

  function buildGroups() {
    var els = document.querySelectorAll('[data-i18n],[data-i18n-ph]');
    var containers = [];
    Array.prototype.forEach.call(els, function (el) {
      var key = el.getAttribute('data-i18n') || el.getAttribute('data-i18n-ph');
      if (!key) return;
      // Snapshot the English original on first touch — restore/retranslate
      // read back from this, and it also freezes today's markup as canonical.
      if (el.hasAttribute('data-i18n') && !el.hasAttribute('data-i18n-original')) {
        el.setAttribute('data-i18n-original', el.innerHTML);
      }
      if (el.hasAttribute('data-i18n-ph') && !el.hasAttribute('data-i18n-ph-original')) {
        el.setAttribute('data-i18n-ph-original', el.getAttribute('placeholder') || '');
      }
      if (key in keyGroup) return; // already owned by an earlier group

      var container = null;
      try { container = el.closest ? el.closest(CONTAINER_SEL) : null; } catch (e) { container = null; }
      var idx = containers.indexOf(container);
      if (idx === -1) {
        containers.push(container);
        idx = containers.length - 1;
        groups.push({ id: (container && (container.id || container.tagName.toLowerCase())) || 'root' + idx, container: container, keys: [] });
      }
      keyGroup[key] = idx;
      groups[idx].keys.push(key);
    });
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

  function applyKeys(lang, keys) {
    var t = translationsByLang[lang];
    if (!t) return;
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      var key = el.getAttribute('data-i18n');
      if (keys && keys.indexOf(key) === -1) return;
      var val = t[key];
      if (typeof val === 'string' && val.length) {
        el.innerHTML = sanitize(cleanValue(val));
      }
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-ph]'), function (el) {
      var key = el.getAttribute('data-i18n-ph');
      if (keys && keys.indexOf(key) === -1) return;
      var val = t[key];
      if (typeof val === 'string' && val.length) {
        el.setAttribute('placeholder', cleanValue(val));
      }
    });
    // Reveal the disclosure only after its own translation has been applied.
    // A faster unrelated section must not expose an English disclosure line.
    if (keys && keys.indexOf('ia.translation.note') !== -1 &&
        typeof t['ia.translation.note'] === 'string' && t['ia.translation.note'].length) {
      setAiNote(true);
    }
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
  }

  /* ── section translation batches (retried) ─────────────────────────── */

  function groupPayload(gi, lang) {
    var payload = {};
    var cached = loadTranslationCache(lang);
    groups[gi].keys.forEach(function (key) {
      if (typeof cached[key] === 'string' && cached[key].length) return;
      var el = document.querySelector('[data-i18n="' + key + '"]');
      if (el && el.hasAttribute('data-i18n-original')) { payload[key] = el.getAttribute('data-i18n-original'); return; }
      var ph = document.querySelector('[data-i18n-ph="' + key + '"]');
      if (ph && ph.hasAttribute('data-i18n-ph-original')) payload[key] = ph.getAttribute('data-i18n-ph-original');
    });
    return payload;
  }

  function enqueueApiRequest(work) {
    var scheduled = requestQueue.then(function () {
      var wait = Math.max(0, REQUEST_GAP_MS - (Date.now() - lastRequestStarted));
      return new Promise(function (resolve) { setTimeout(resolve, wait); }).then(function () {
        lastRequestStarted = Date.now();
        return work();
      });
    });
    // Keep the queue alive even if one request rejects.
    requestQueue = scheduled.then(function () {}, function () {});
    return scheduled;
  }

  function fetchSection(lang, gi, payload) {
    // English is the canonical source language; never send it to the AI.
    if (lang === 'en') return Promise.resolve(null);

    var lastError = null;
    function tryOnce() {
      return enqueueApiRequest(function () {
        return fetch(TRANSLATION_API + '/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lang: lang, strings: payload })
        }).then(function (r) {
          if (!r.ok) {
            var httpError = new Error('HTTP ' + r.status);
            httpError.status = r.status;
            var retryAfter = r.headers && r.headers.get ? r.headers.get('Retry-After') : null;
            httpError.retryAfter = retryAfter;
            throw httpError;
          }
        return r.json();
      }).then(function (d) {
        if (!d || !d.translations || typeof d.translations !== 'object') {
          throw new Error('Worker response did not contain a translations object');
        }
          return d;
        }).catch(function (e) {
          lastError = e;
          return null;
        });
      });
    }
    function run(attempt) {
      return tryOnce().then(function (d) {
        if (d) return d;
        var status = lastError && lastError.status;
        var retryable = !status || status === 429 || status >= 500;
        if (retryable && attempt < BATCH_RETRIES) {
          var retryMs = 2500 * Math.pow(2, attempt);
          if (status === 429) {
            var retryHeader = lastError && lastError.retryAfter;
            var retrySeconds = retryHeader ? Number(retryHeader) : NaN;
            retryMs = isFinite(retrySeconds) && retrySeconds > 0
              ? retrySeconds * 1000
              : Math.max(10000, retryMs);
          }
          return new Promise(function (res) { setTimeout(res, Math.min(retryMs, 60000)); })
            .then(function () { return run(attempt + 1); });
        }
        console.warn('[IA i18n] Google translation request failed.', {
          language: lang,
          group: gi,
          status: status || null,
          reason: lastError ? lastError.message : 'Unknown response error'
        });
        return null;
      });
    }
    return run(0);
  }


  function ensureGroup(gi) {
    var lang = currentLang;
    if (lang === 'en') return Promise.resolve();
    loadTranslationCache(lang);
    if (doneGroups[lang] && doneGroups[lang][gi]) {
      applyKeys(lang, groups[gi].keys);
      return Promise.resolve();
    }
    var groupKey = lang + ':' + gi;
    if (pendingGroups[groupKey]) return pendingGroups[groupKey];

    var payload = groupPayload(gi, lang);
    var payloadKeys = Object.keys(payload);
    if (!payloadKeys.length) {
      doneGroups[lang] = doneGroups[lang] || {};
      doneGroups[lang][gi] = true;
      applyKeys(lang, groups[gi].keys);
      return Promise.resolve();
    }

    // A whole page section can contain dozens of strings. Sending it as one
    // LLM request risks truncation or an invalid JSON response, leaving the
    // entire section in English. Keep requests deliberately small and merge
    // each valid response before applying the section as a whole.
    // Bound both key count and source characters. A fixed eight-key batch
    // could still exceed Gemini's output budget when several keys contain
    // long paragraphs, causing truncated JSON and entire sections to stall.
    var BATCH_SIZE = 8;
    var MAX_BATCH_CHARS = 7000;
    var merged = {};
    var batches = [];
    var batch = {};
    var batchChars = 0;
    payloadKeys.forEach(function (key) {
      var value = payload[key];
      var chars = String(value).length;
      if (Object.keys(batch).length &&
          (Object.keys(batch).length >= BATCH_SIZE || batchChars + chars > MAX_BATCH_CHARS)) {
        batches.push(batch);
        batch = {};
        batchChars = 0;
      }
      batch[key] = value;
      batchChars += chars;
    });
    if (Object.keys(batch).length) batches.push(batch);

    var chain = Promise.resolve();
    batches.forEach(function (batch, batchIndex) {
      chain = chain.then(function () {
        return fetchSection(lang, gi, batch).then(function (d) {
          if (d && d.translations && typeof d.translations === 'object') {
            Object.keys(d.translations).forEach(function (key) {
              if (Object.prototype.hasOwnProperty.call(batch, key) &&
                  typeof d.translations[key] === 'string' &&
                  d.translations[key].trim()) {
                merged[key] = d.translations[key];
              }
            });
          }
          // Global request pacing is handled by enqueueApiRequest so section
          // boundaries and retries obey the same Gemini project quota.
        });
      });
    });

    pendingGroups[groupKey] = chain.then(function () {
      delete pendingGroups[groupKey];
      translationsByLang[lang] = translationsByLang[lang] || {};
      Object.keys(merged).forEach(function (key) {
        translationsByLang[lang][key] = merged[key];
      });
      if (Object.keys(merged).length) saveTranslationCache(lang);

      // Mark complete only when every requested key came back. Missing keys
      // remain eligible for a later retry rather than being silently skipped.
      var complete = payloadKeys.every(function (key) {
        return typeof merged[key] === 'string' && merged[key].length > 0;
      });
      if (complete) {
        doneGroups[lang] = doneGroups[lang] || {};
        doneGroups[lang][gi] = true;
        groupRetryCounts[groupKey] = 0;
      } else {
        // A partial or malformed model response must not permanently strand
        // this section in English. Retry the missing keys a few times; after
        // that, a later language selection or page revisit can try again.
        // Do not launch a delayed retry in the background: that could let
        // a lower section finish before an earlier section. The page-wide
        // pipeline retries this group inline before it advances.
        groupRetryCounts[groupKey] = (groupRetryCounts[groupKey] || 0) + 1;
      }
      if (currentLang === lang) applyKeys(lang, groups[gi].keys);
    }).catch(function () {
      delete pendingGroups[groupKey];
      if (currentLang === lang) applyKeys(lang, groups[gi].keys);
    });
    return pendingGroups[groupKey];
  }

  /* ── language selection: translate the full page in the background ── */

  function ensureAllGroups() {
    var lang = currentLang;
    if (lang === 'en') return Promise.resolve();

    // Strict document order: finish (or exhaust retries for) each group
    // before starting the next. This prevents a fast lower-page section or
    // a delayed retry from appearing ahead of content nearer the top.
    var chain = Promise.resolve();
    groups.forEach(function (group, gi) {
      chain = chain.then(function () {
        if (currentLang !== lang) return;
        var attempts = 0;
        function finishGroupInOrder() {
          if (currentLang !== lang ||
              (doneGroups[lang] && doneGroups[lang][gi]) ||
              attempts >= 4) return Promise.resolve();
          attempts += 1;
          return ensureGroup(gi).then(function () {
            if (currentLang !== lang ||
                (doneGroups[lang] && doneGroups[lang][gi]) ||
                attempts >= 4) return;
            // Retry only this group's missing keys before advancing.
            return new Promise(function (resolve) {
              setTimeout(resolve, 2500 * attempts);
            }).then(finishGroupInOrder);
          });
        }
        return finishGroupInOrder();
      });
    });
    return chain;
  }

  function selectLang(lang, viaUser) {
    var target = normalize(lang) || 'en';
    if (viaUser) setCookie(LOCALE_COOKIE, target, LOCALE_COOKIE_DAYS);
    restoreEnglish();
    currentLang = target;
    try { document.documentElement.setAttribute('lang', target); } catch (e) {}
    updateToggle(target);
    if (target === 'en') return Promise.resolve('en');
    return ensureAllGroups().then(function () { return target; });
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
    buildGroups();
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
