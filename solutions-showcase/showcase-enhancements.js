
(function() {
  'use strict';

  // ─── Mobile nav menu (hamburger) ────────────────────────────────────
  // The site's app.js (which normally wires this up) is intentionally not
  // loaded on the showcase page — see bottom comment. Without this, tapping
  // the hamburger on mobile does nothing. Wire it up here.
  var menuToggle = document.getElementById('menu-toggle');
  var mobileMenu = document.getElementById('mobile-menu');
  function openMobileMenu() {
    if (!mobileMenu) return;
    mobileMenu.classList.add('is-open');
    if (menuToggle) { menuToggle.classList.add('is-open'); menuToggle.setAttribute('aria-expanded', 'true'); }
    document.body.style.overflow = 'hidden';
  }
  function closeMobileMenu() {
    if (!mobileMenu) return;
    mobileMenu.classList.remove('is-open');
    if (menuToggle) { menuToggle.classList.remove('is-open'); menuToggle.setAttribute('aria-expanded', 'false'); }
    document.body.style.overflow = '';
  }
  function toggleMobileMenu() {
    if (!mobileMenu) return;
    if (mobileMenu.classList.contains('is-open')) closeMobileMenu();
    else openMobileMenu();
  }
  if (menuToggle) menuToggle.addEventListener('click', function(e){ e.stopPropagation(); toggleMobileMenu(); });
  document.addEventListener('click', function(e) {
    if (!mobileMenu || !mobileMenu.classList.contains('is-open')) return;
    if (mobileMenu.contains(e.target) || (menuToggle && menuToggle.contains(e.target))) return;
    closeMobileMenu();
  });
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && mobileMenu && mobileMenu.classList.contains('is-open')) closeMobileMenu();
  });
  if (mobileMenu) {
    mobileMenu.querySelectorAll('a').forEach(function(link) {
      link.addEventListener('click', closeMobileMenu);
    });
  }

  // ─── Console banner ────────────────────────────────────────────────
  console.log(
    '%c Solutions Showcase %c insight-analytics.ca ',
    'background:linear-gradient(110deg,#82ffe2,#3093ff);color:#060a10;padding:4px 10px;border-radius:4px 0 0 4px;font-weight:bold',
    'background:#0b121c;color:#82ffe2;padding:4px 10px;border-radius:0 4px 4px 0;border:1px solid rgba(130,255,226,.3)'
  );
  console.log('%cProject Atlas — interactive solutions catalog. All portfolio values are fictional.',
              'color:#82ffe2;font-style:italic');

  // ─── Reveal floating UI after first scroll ────────────────────────
  var scrollTopFab = document.getElementById('scroll-top-fab');
  var kbdHint = document.getElementById('kbd-hint');
  var showcaseBadge = document.getElementById('showcase-badge');

  function onScroll() {
    var scrolled = window.scrollY > 400;
    if (scrollTopFab) scrollTopFab.classList.toggle('visible', scrolled);
    if (kbdHint) kbdHint.classList.toggle('visible', scrolled);
    if (showcaseBadge) showcaseBadge.classList.add('visible');
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  setTimeout(function() { if (showcaseBadge) showcaseBadge.classList.add('visible'); }, 800);

  // ─── Scroll-to-top button ─────────────────────────────────────────
  if (scrollTopFab) {
    scrollTopFab.addEventListener('click', function() {
      var prefersReduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.scrollTo({ top: 0, behavior: prefersReduced ? 'auto' : 'smooth' });
    });
  }

  // ─── Keyboard navigation ─────────────────────────────────────────
  //   /      → focus the project search input
  //   Escape → close dialog (existing behavior) OR scroll to top
  //   g h    → go to top (#top)
  //   g p    → go to projects (#projects)
  //   g a    → go to automation (#automation)
  var lastKey = null;
  var lastKeyTime = 0;
  var G_PREFIX_WINDOW = 600;  // ms — must press g then h/a/p within this window

  document.addEventListener('keydown', function(e) {
    // Skip if user is typing in a form field
    var tag = (e.target.tagName || '').toLowerCase();
    var isFormField = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;

    if (e.key === '/' && !isFormField) {
      e.preventDefault();
      var search = document.getElementById('project-search');
      if (search) {
        search.focus();
        search.select();
      }
      return;
    }

    if (e.key === 'Escape') {
      // If modal is open, let the dialog's own Escape handler take it
      var dialog = document.getElementById('project-dialog');
      if (dialog && dialog.open) return;
      // If mobile drawer is open, close it
      var drawer = document.getElementById('mobile-drawer');
      if (drawer && drawer.classList.contains('open')) {
        drawer.classList.remove('open');
        drawer.setAttribute('aria-hidden', 'true');
        return;
      }
      // Otherwise scroll to top
      if (window.scrollY > 200) {
        var prefersReduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 0, behavior: prefersReduced ? 'auto' : 'smooth' });
      }
      return;
    }

    // g + h/a/p sequence (like GitHub)
    if (!isFormField) {
      var now = Date.now();
      if (e.key === 'g' && !lastKey) {
        lastKey = 'g';
        lastKeyTime = now;
        return;
      }
      if (lastKey === 'g' && (now - lastKeyTime) < G_PREFIX_WINDOW) {
        if (e.key === 'h') { window.location.hash = '#top'; lastKey = null; return; }
        if (e.key === 'p') { window.location.hash = '#projects'; lastKey = null; return; }
        if (e.key === 'a') { window.location.hash = '#automation'; lastKey = null; return; }
      }
      lastKey = null;
    }
  });

  // ─── Mobile drawer nav ───────────────────────────────────────────
  var mobileToggle = document.getElementById('mobile-nav-toggle');
  var mobileDrawer = document.getElementById('mobile-drawer');
  var mobileClose = document.getElementById('mobile-drawer-close');

  function openMobileDrawer() {
    if (!mobileDrawer) return;
    mobileDrawer.classList.add('open');
    mobileDrawer.setAttribute('aria-hidden', 'false');
    if (mobileToggle) mobileToggle.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
  }
  function closeMobileDrawer() {
    if (!mobileDrawer) return;
    mobileDrawer.classList.remove('open');
    mobileDrawer.setAttribute('aria-hidden', 'true');
    if (mobileToggle) mobileToggle.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
  }
  if (mobileToggle) mobileToggle.addEventListener('click', openMobileDrawer);
  if (mobileClose) mobileClose.addEventListener('click', closeMobileDrawer);
  if (mobileDrawer) {
    mobileDrawer.addEventListener('click', function(e) {
      if (e.target === mobileDrawer) closeMobileDrawer();
    });
    // Wire up the nav links to close the drawer after click
    mobileDrawer.querySelectorAll('nav a').forEach(function(link) {
      link.addEventListener('click', closeMobileDrawer);
    });
  }

  // ─── Focus trap for the project dialog ──────────────────────────
  // Keep Tab from escaping the modal — better keyboard UX
  var dialog = document.getElementById('project-dialog');
  if (dialog) {
    dialog.addEventListener('keydown', function(e) {
      if (e.key !== 'Tab') return;
      var focusable = dialog.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length === 0) return;
      var first = focusable[0];
      var last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
  }

  // ─── Project count badge (announces filter result count) ─────────
  // Looks for the existing result-status element and announces count
  // changes to screen readers via aria-live (already set in markup).
  var resultStatus = document.getElementById('result-status');
  if (resultStatus && 'MutationObserver' in window) {
    var observer = new MutationObserver(function(mutations) {
      mutations.forEach(function(m) {
        if (m.type === 'childList') {
          // Pulse the badge briefly to draw attention
          resultStatus.style.transition = 'color .2s ease';
          resultStatus.style.color = 'var(--accent)';
          setTimeout(function() {
            resultStatus.style.color = '';
          }, 600);
        }
      });
    });
    observer.observe(resultStatus, { childList: true, characterData: true, subtree: true });
  }

  // ─── Smooth-scroll for in-page anchors (when not reduced-motion) ─
  var prefersReduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!prefersReduced) {
    document.querySelectorAll('a[href^="#"]').forEach(function(link) {
      link.addEventListener('click', function(e) {
        var href = link.getAttribute('href');
        if (href === '#' || href.length < 2) return;
        var target = document.querySelector(href);
        if (!target) return;
        e.preventDefault();
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        history.pushState(null, '', href);
      });
    });
  }

  // ─── Lazy-load charts when they scroll into view ─────────────────
  // (perf enhancement — defer chart rendering until visible)
  if ('IntersectionObserver' in window) {
    var chartObserver = new IntersectionObserver(function(entries) {
      entries.forEach(function(entry) {
        if (entry.isIntersecting) {
          var chart = entry.target;
          // Trigger existing visual renderer if it hasn't run yet
          if (!chart.dataset.lazyLoaded) {
            chart.dataset.lazyLoaded = 'true';
            // The existing scheduleVisuals() picks up charts that are visible
            // — we just mark them and let the existing code do the work.
          }
          chartObserver.unobserve(chart);
        }
      });
    }, { rootMargin: '100px' });

    document.querySelectorAll('.visual-chart').forEach(function(chart) {
      chartObserver.observe(chart);
    });
  }

  // ─── Performance: pause animations when tab is hidden ────────────
  document.addEventListener('visibilitychange', function() {
    if (document.hidden) {
      document.body.classList.add('tab-hidden');
    } else {
      document.body.classList.remove('tab-hidden');
    }
  });
})();
