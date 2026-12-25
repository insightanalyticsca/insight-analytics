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
 * English renders first — the page is never blank or blocked. After a
 * language is selected, translation is viewport-driven: tagged text elements
 * intersecting the viewport are prioritized. PageDown/PageUp and scrolling
 * reprioritize queued requests; off-screen text is not sent for translation
 * until it becomes visible. Results are cached for later visits.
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
  var TRANSLATION_CACHE_PREFIX = 'ia_translations_v30_';
  // Translation keys are reused across different pages. Scope persistent cache
  // to the current pathname so a translation from another page can never be
  // injected into an unrelated section with the same key.
  var PAGE_CACHE_SCOPE = location.pathname || '/';
  while (PAGE_CACHE_SCOPE.length > 1 && PAGE_CACHE_SCOPE.charAt(PAGE_CACHE_SCOPE.length - 1) === '/') {
    PAGE_CACHE_SCOPE = PAGE_CACHE_SCOPE.slice(0, -1);
  }
  var BATCH_RETRIES = 4;            // retries per batch on 429/5xx/network
  // Serialize translation calls so visible text arrives in a steady reading order.
  var MAX_CONCURRENT_API_REQUESTS = 1;
  var requestQueue = [];
  var activeApiRequests = 0;
  var activeRequestControllers = [];
  var viewportSchedulePending = false;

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
  var pendingGroupReschedule = {}; // visible content changed while a group request was running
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

  /* ── automatic tagging for visible page content ─────────────────────── */

  var elementVisibilityObserver = null;
  var dynamicContentObserver = null;
  var dynamicTagTimer = null;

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
    });
  }

  /* ── section grouping (built once at boot) ────────────────────────── */

  var CONTAINER_SEL = 'section, footer, header.navbar, nav, #seo-insights, #mobile-menu, .insight-card, .featured-article, .insights-head';

  function buildGroups() {
    var els = document.querySelectorAll('[data-i18n],[data-i18n-ph]');
    Array.prototype.forEach.call(els, function (el) {
      var key = el.getAttribute('data-i18n') || el.getAttribute('data-i18n-ph');
      if (!key) return;
      if (el.hasAttribute('data-i18n') && !el.hasAttribute('data-i18n-original')) {
        el.setAttribute('data-i18n-original', el.innerHTML);
      }
      if (el.hasAttribute('data-i18n-ph') && !el.hasAttribute('data-i18n-ph-original')) {
        el.setAttribute('data-i18n-ph-original', el.getAttribute('placeholder') || '');
      }

      var container = null;
      try {
        if (key === 'ia.translation.notice') {
          container = document.querySelector('header.navbar nav.nav-links') ||
            document.querySelector('header.navbar');
        } else {
          container = el.closest ? el.closest(CONTAINER_SEL) : null;
        }
      } catch (e) { container = null; }

      // Reuse an existing group when dynamic content is added later.
      var idx = -1;
      for (var gi = 0; gi < groups.length; gi++) {
        if (groups[gi].container === container) { idx = gi; break; }
      }
      if (idx === -1) {
        idx = groups.length;
        groups.push({
          id: (container && (container.id || container.tagName.toLowerCase())) || 'root' + idx,
          container: container,
          keys: []
        });
      }
      if (!(key in keyGroup)) keyGroup[key] = idx;
      if (groups[idx].keys.indexOf(key) === -1) groups[idx].keys.push(key);
      if (elementVisibilityObserver) {
        try { elementVisibilityObserver.observe(el); } catch (e) {}
      }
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

  var cloudflareQuotaLimited = false;
  var cloudflareStatusTimer = null;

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
        if (!cloudflareQuotaLimited) setCloudflareStatus('live');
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

  function setAiNoteUnavailable(error) {
    var note = document.getElementById('ia-ai-note');
    if (!note || currentLang === 'en') return;
    var status = error && (error.upstreamStatus || error.status);
    if (status === 429) {
      cloudflareQuotaLimited = true;
      setCloudflareStatus('limited', 'HTTP 429');
    } else if (!status || status >= 500) {
      setCloudflareStatus('down', status ? 'HTTP ' + status : 'Network or provider error');
    }
    var reason = error && error.detail ? String(error.detail) : '';
    var noticeText = note.querySelector('[data-i18n="ia.translation.notice"]');
    if (status === 429) {
      if (noticeText) noticeText.textContent = 'Automatic translation is temporarily unavailable because the translation service quota has been reached. English is available.';
    } else {
      if (noticeText) noticeText.textContent = 'Automatic translation is unavailable' +
        (status ? ' (translation provider HTTP ' + status + ')' : '') +
        '. English remains available; please try again later.';
    }
    var details = error && error.upstreamDetails ? JSON.stringify(error.upstreamDetails) : '';
    if (reason || details) note.title = (reason + (details ? ' | ' + details : '')).slice(0, 1200);
    setAiNote(true);
  }

  function applyKeys(lang, keys) {
    var t = translationsByLang[lang];
    if (!t) return;
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      var key = el.getAttribute('data-i18n');
      if (keys && keys.indexOf(key) === -1) return;
      var val = t[key];
      if (typeof val === 'string' && val.length) {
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
            saveTranslationCache(lang);
            if (el.hasAttribute('data-i18n-original')) {
              el.innerHTML = el.getAttribute('data-i18n-original');
            }
            return;
          }
        }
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
    if (keys && keys.indexOf('ia.translation.notice') !== -1 &&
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
    // Returning to English allows the same target language to animate again.
    lastAnimatedNoticeText = null;
  }

  /* ── section translation batches (retried) ─────────────────────────── */

  // Translate the visible viewport plus a modest look-ahead buffer. Keep
  // this percentage shared by the geometry check and IntersectionObserver.
  var VIEWPORT_BUFFER_RATIO = 0.20;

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

  function groupPayload(gi, lang) {
    var payload = {};
    var cached = loadTranslationCache(lang);
    groups[gi].keys.forEach(function (key) {
      if (typeof cached[key] === 'string' && cached[key].length) return;
      // A section can be much taller than the screen. Send only its individual
      // headings, paragraphs, labels and other tagged elements now on screen.
      if (!keyIntersectsViewport(key)) return;

      var el = document.querySelector('[data-i18n="' + key + '"]');
      if (el && el.hasAttribute('data-i18n-original')) { payload[key] = el.getAttribute('data-i18n-original'); return; }
      var ph = document.querySelector('[data-i18n-ph="' + key + '"]');
      if (ph && ph.hasAttribute('data-i18n-ph-original')) payload[key] = ph.getAttribute('data-i18n-ph-original');
    });
    return payload;
  }

  function groupViewportPriority(gi) {
    var group = groups[gi];
    if (!group) return null;

    var bounds = getViewportBounds();
    var height = bounds.bottom - bounds.bufferY * 2;
    var upperLimit = -bounds.bufferY;
    var lowerLimit = height + bounds.bufferY;
    var bestPriority = Infinity;

    // Strict zone order: actual viewport first, upper 20% buffer second,
    // lower 20% buffer third. Position within each zone preserves top-to-bottom
    // reading order. The queue recalculates this value before every request.
    group.keys.forEach(function (key) {
      var selector = '[data-i18n="' + key + '"], [data-i18n-ph="' + key + '"]';
      var elements;
      try { elements = document.querySelectorAll(selector); }
      catch (e) { return; }
      Array.prototype.forEach.call(elements, function (el) {
        if (!getVisibleRect(el)) return;
        var rect = el.getBoundingClientRect();
        if (!rect || rect.bottom <= rect.top) return;

        var zone;
        var position;
        if (rect.bottom > 0 && rect.top < height) {
          zone = 0; // main viewport
          position = Math.max(0, rect.top);
        } else if (rect.bottom > upperLimit && rect.top < 0) {
          zone = 1; // 20% above viewport
          position = Math.max(0, rect.top - upperLimit);
        } else if (rect.top < lowerLimit && rect.bottom > height) {
          zone = 2; // 20% below viewport
          position = Math.max(0, rect.top - height);
        } else {
          return;
        }

        var priority = zone * (height + bounds.bufferY * 2 + 1) + position;
        if (priority < bestPriority) bestPriority = priority;
      });
    });
    return isFinite(bestPriority) ? bestPriority : null;
  }

  function isGroupVisible(gi) {
    return groupViewportPriority(gi) !== null;
  }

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

    // Run the nearest visible text groups concurrently. Each request is
    // rechecked against the viewport before it is sent.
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

  function fetchSection(lang, gi, payload, shouldRun) {
    // English is the canonical source language; never send it to the AI.
    if (lang === 'en') return Promise.resolve(null);

    var lastError = null;
    function tryOnce() {
      return enqueueApiRequest(function () {
        var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        if (controller && activeRequestControllers.indexOf(controller) === -1) {
          activeRequestControllers.push(controller);
        }
        return fetch(TRANSLATION_API + '/translate', {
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
          return d;
        }).catch(function (e) {
          lastError = e;
          return null;
        }).then(function (value) {
          if (controller) {
            var controllerIndex = activeRequestControllers.indexOf(controller);
            if (controllerIndex >= 0) activeRequestControllers.splice(controllerIndex, 1);
          }
          return value;
        });
      }, shouldRun, function () {
        var priority = groupViewportPriority(gi);
        return priority === null ? Infinity : priority;
      });
    }

    function run(attempt) {
      if (shouldRun && !shouldRun()) return Promise.resolve({ __iaSkipped: true });
      return tryOnce().then(function (d) {
        if (d && d.__iaSkipped) return d;
        if (d) return d;
        if (shouldRun && !shouldRun()) return { __iaSkipped: true };

        var status = lastError && lastError.status;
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
          group: gi,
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


  function ensureGroup(gi) {
    var lang = currentLang;
    if (lang === 'en') return Promise.resolve();
    loadTranslationCache(lang);

    var groupKeys = groups[gi].keys;
    // Apply any previously cached strings as soon as this section becomes
    // visible, without waiting for fresh requests.
    applyKeys(lang, groupKeys);

    if (doneGroups[lang] && doneGroups[lang][gi]) return Promise.resolve();

    var groupKey = lang + ':' + gi;
    if (pendingGroups[groupKey]) {
      // A scroll or visibility callback may reveal new text while this group's
      // current request is in flight. Do not lose that scheduling event.
      pendingGroupReschedule[groupKey] = true;
      return pendingGroups[groupKey];
    }

    var payload = groupPayload(gi, lang);
    var payloadKeys = Object.keys(payload);
    if (!payloadKeys.length) {
      var existingCache = loadTranslationCache(lang);
      var alreadyComplete = groupKeys.every(function (key) {
        return typeof existingCache[key] === 'string' && existingCache[key].length > 0;
      });
      if (alreadyComplete) {
        doneGroups[lang] = doneGroups[lang] || {};
        doneGroups[lang][gi] = true;
      }
      applyKeys(lang, groupKeys);
      return Promise.resolve();
    }

    // Keep each section's requests small enough for reliable JSON responses.
    // Smaller batches make each visible run feel like a steady line-by-line
    // progression without turning every text element into its own API call.
    var BATCH_SIZE = 8;
    var MAX_BATCH_CHARS = 16000;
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

    var merged = {};
    var stoppedBecauseOffscreen = false;
    var failed = false;
    var failedWithHttpStatus = false;

    function processBatch(batchIndex) {
      if (batchIndex >= batches.length) return Promise.resolve();

      var currentBatch = batches[batchIndex];
      var currentBatchKeys = Object.keys(currentBatch);
      var batchIsVisible = function () {
        return currentLang === lang && currentBatchKeys.some(keyIntersectsViewport);
      };
      if (!batchIsVisible()) {
        stoppedBecauseOffscreen = true;
        return Promise.resolve();
      }

      return fetchSection(lang, gi, currentBatch, batchIsVisible).then(function (d) {
        if (d && d.__iaSkipped) {
          stoppedBecauseOffscreen = true;
          return;
        }
        if (d && d.__iaError) {
          failed = true;
          if (d.__iaError.status) failedWithHttpStatus = true;
          setAiNoteUnavailable(d.__iaError);
          return;
        }
        if (!d || !d.translations || typeof d.translations !== 'object') {
          failed = true;
          return;
        }

        var newlyTranslatedKeys = [];
        Object.keys(d.translations).forEach(function (key) {
          if (Object.prototype.hasOwnProperty.call(currentBatch, key) &&
              typeof d.translations[key] === 'string' &&
              d.translations[key].trim()) {
            merged[key] = d.translations[key];
            newlyTranslatedKeys.push(key);
          }
        });

        // Persist the whole successful batch immediately, then reveal each
        // translated line in a short sequence for a smoother reading flow.
        translationsByLang[lang] = translationsByLang[lang] || {};
        newlyTranslatedKeys.forEach(function (key) {
          translationsByLang[lang][key] = merged[key];
        });
        if (newlyTranslatedKeys.length) {
          saveTranslationCache(lang);
          return applyKeysProgressively(lang, newlyTranslatedKeys).then(function () {
            return processBatch(batchIndex + 1);
          });
        }

        return processBatch(batchIndex + 1);
      });
    }

    pendingGroups[groupKey] = processBatch(0).then(function () {
      delete pendingGroups[groupKey];
      var rescheduleAfterPending = !!pendingGroupReschedule[groupKey];
      delete pendingGroupReschedule[groupKey];

      var cache = loadTranslationCache(lang);
      var complete = groupKeys.every(function (key) {
        return typeof cache[key] === 'string' && cache[key].length > 0;
      });
      var visibleUntranslated = groupKeys.some(function (key) {
        return !(typeof cache[key] === 'string' && cache[key].length > 0) &&
          keyIntersectsViewport(key);
      });
      var newlyVisibleUnrequested = groupKeys.some(function (key) {
        return payloadKeys.indexOf(key) === -1 &&
          !(typeof cache[key] === 'string' && cache[key].length > 0) &&
          keyIntersectsViewport(key);
      });

      if (complete) {
        doneGroups[lang] = doneGroups[lang] || {};
        doneGroups[lang][gi] = true;
        groupRetryCounts[groupKey] = 0;
      } else if (visibleUntranslated && !newlyVisibleUnrequested &&
                 !stoppedBecauseOffscreen && !failed) {
        // A partial model response must not strand a visible text element.
        groupRetryCounts[groupKey] = (groupRetryCounts[groupKey] || 0) + 1;
        if (groupRetryCounts[groupKey] <= 3) {
          setTimeout(function () {
            if (currentLang === lang && isGroupVisible(gi)) ensureGroup(gi);
          }, 2500 * groupRetryCounts[groupKey]);
        }
      } else if (failed && !failedWithHttpStatus && visibleUntranslated &&
                 !newlyVisibleUnrequested) {
        // fetchSection already handles transient HTTP errors and Retry-After.
        // Do not restart a failed HTTP request on a tight section-level loop.
        groupRetryCounts[groupKey] = (groupRetryCounts[groupKey] || 0) + 1;
        if (groupRetryCounts[groupKey] <= 2) {
          setTimeout(function () {
            if (currentLang === lang && isGroupVisible(gi)) ensureGroup(gi);
          }, 5000 * groupRetryCounts[groupKey]);
        }
      }

      if (currentLang === lang) {
        applyKeys(lang, groupKeys);
        // If scrolling exposed new text while a request was in flight, make
        // another pass now; it will request only the newly visible elements.
        if ((stoppedBecauseOffscreen || newlyVisibleUnrequested ||
             rescheduleAfterPending) && isGroupVisible(gi)) {
          requestVisibleTranslationSchedule();
        }
      }
    }).catch(function () {
      delete pendingGroups[groupKey];
      var rescheduleAfterFailure = !!pendingGroupReschedule[groupKey];
      delete pendingGroupReschedule[groupKey];
      if (currentLang === lang) {
        applyKeys(lang, groupKeys);
        if (rescheduleAfterFailure && isGroupVisible(gi)) {
          requestVisibleTranslationSchedule();
        }
      }
    });
    return pendingGroups[groupKey];
  }

  /* ── viewport-prioritized translation ────────────────────────────── */

  function scheduleVisibleTranslations() {
    if (currentLang === 'en' || document.visibilityState === 'hidden') return;

    var visible = [];
    groups.forEach(function (group, gi) {
      var priority = groupViewportPriority(gi);
      if (priority === null) return;
      if (doneGroups[currentLang] && doneGroups[currentLang][gi]) {
        applyKeys(currentLang, group.keys);
        return;
      }
      visible.push({ gi: gi, priority: priority });
    });

    // Submit groups from the top of the expanded viewport to the bottom.
    // The API queue recalculates this top-position priority before each
    // request, so scrolling still reprioritizes work that has not started.
    visible.sort(function (a, b) { return a.priority - b.priority; });
    visible.forEach(function (item) { ensureGroup(item.gi); });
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

  function bindDynamicContentObserver() {
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    try {
      dynamicContentObserver = new MutationObserver(function (records) {
        var hasNewPageContent = records.some(function (record) {
          if (!record.addedNodes || !record.addedNodes.length) return false;
          // Translation itself replaces children inside a tagged unit. Ignore
          // those mutations to avoid observing our own DOM updates.
          if (record.target && record.target.closest &&
              record.target.closest('[data-i18n],[data-i18n-ph]')) return false;
          for (var i = 0; i < record.addedNodes.length; i++) {
            if (record.addedNodes[i].nodeType === 1) return true;
          }
          return false;
        });
        if (!hasNewPageContent || dynamicTagTimer) return;
        dynamicTagTimer = setTimeout(function () {
          dynamicTagTimer = null;
          autoTagPageContent();
          buildGroups();
          requestVisibleTranslationSchedule();
        }, 120);
      });
      dynamicContentObserver.observe(document.body, { childList: true, subtree: true });
    } catch (e) {
      dynamicContentObserver = null;
    }
  }

  function bindViewportTranslationEvents() {
    window.addEventListener('scroll', requestVisibleTranslationSchedule, { passive: true });
    // Scroll events from nested overflow containers do not bubble to window.
    // Capture them at document level so independently scrolling panels also
    // trigger a fresh visible-text pass.
    document.addEventListener('scroll', requestVisibleTranslationSchedule, { passive: true, capture: true });
    window.addEventListener('resize', requestVisibleTranslationSchedule);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'hidden') requestVisibleTranslationSchedule();
    });
  }

  function selectLang(lang, viaUser) {
    var target = normalize(lang) || 'en';
    if (viaUser) setCookie(LOCALE_COOKIE, target, LOCALE_COOKIE_DAYS);

    // A slow request for the previously selected language must not block the
    // newly selected language. Abort the browser-side fetch immediately.
    if (target !== currentLang && activeRequestControllers.length) {
      activeRequestControllers.slice().forEach(function (controller) {
        try { controller.abort(); } catch (e) {}
      });
      activeRequestControllers = [];
    }

    restoreEnglish();
    currentLang = target;
    try { document.documentElement.setAttribute('lang', target); } catch (e) {}
    updateToggle(target);
    if (target !== 'en') setAiNote(true);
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
    autoTagPageContent();
    buildToggle();
    buildGroups();
    bindElementVisibilityObserver();
    bindDynamicContentObserver();
    bindViewportTranslationEvents();
    startCloudflareStatusMonitor();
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
