/**
 * Insight Analytics — app.js
 * Theme toggle, scroll-reveal animations, smooth nav, form handler,
 * mobile dashboard placeholder toggle, sticky nav state.
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------------
   * Translation chain — every page gets the runtime translator.
   * Only a few pages hard-code the i18n.js script tag (homepage, faq,
   * insights articles); inject it everywhere else so a language chosen on
   * one page carries across the whole site. The i18n script itself is
   * double-execution guarded and no-ops for English visitors.
   * ------------------------------------------------------------------ */
  try {
    if (!window.iaI18nSelect && !window.__iaI18nLoading &&
        !document.querySelector('script[src*="i18n.js"]')) {
      window.__iaI18nLoading = true;
      var i18nScript = document.createElement("script");
      i18nScript.src = "/js/i18n.js?v=3.8.0-scroll-leftovers";
      i18nScript.defer = true;
      (document.head || document.documentElement).appendChild(i18nScript);
    }
  } catch (chainError) { /* injection is best-effort */ }

  /* ------------------------------------------------------------------
   * Theme toggle (light/dark) — persists to localStorage
   * ------------------------------------------------------------------ */
  const THEME_KEY = "ia-theme";
  const root = document.documentElement;
  const themeToggle = document.getElementById("theme-toggle");
  const themeIcon = document.getElementById("theme-icon");
  const themeLabel = document.getElementById("theme-label");

  function getPreferredTheme() {
    // Storage can be unavailable in private browsing, embedded previews, or
    // restricted PWA contexts. Theme selection must still work without it.
    try {
      const stored = window.localStorage.getItem(THEME_KEY);
      if (stored === "light" || stored === "dark") return stored;
    } catch (storageError) { /* fall through to the system preference */ }
    try {
      return window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
    } catch (mediaError) {
      return "light";
    }
  }

  function applyTheme(theme) {
    root.setAttribute("data-theme", theme);
    root.style.colorScheme = theme;
    if (themeIcon) {
      themeIcon.className = theme === "dark" ? "fas fa-moon" : "fas fa-sun";
    }
    if (themeLabel) {
      themeLabel.textContent = theme === "dark" ? "Dark" : "Light";
    }
  }

  function toggleTheme() {
    const current = root.getAttribute("data-theme") || getPreferredTheme();
    const next = current === "dark" ? "light" : "dark";
    try { window.localStorage.setItem(THEME_KEY, next); }
    catch (storageError) { /* apply for this page even when persistence is blocked */ }
    applyTheme(next);
  }

  // Apply theme as early as possible to avoid flash
  applyTheme(getPreferredTheme());

  if (themeToggle) {
    themeToggle.addEventListener("click", toggleTheme);
    themeToggle.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleTheme();
      }
    });
  }

  /* ------------------------------------------------------------------
   * Sticky nav — add shadow / condense on scroll
   * ------------------------------------------------------------------ */
  const nav = document.querySelector(".navbar");
  let lastScrollY = 0;
  function onNavScroll() {
    const y = window.scrollY || window.pageYOffset;
    if (nav) {
      if (y > 8) nav.classList.add("is-scrolled");
      else nav.classList.remove("is-scrolled");
    }
    lastScrollY = y;
  }
  window.addEventListener("scroll", onNavScroll, { passive: true });
  onNavScroll();

  /* ------------------------------------------------------------------
   * Mobile nav menu
   * ------------------------------------------------------------------ */
  const menuToggle = document.getElementById("menu-toggle");
  const mobileMenu = document.getElementById("mobile-menu");

  function openMobileMenu() {
    if (!mobileMenu) return;
    mobileMenu.classList.add("is-open");
    if (menuToggle) menuToggle.classList.add("is-open");
    document.body.style.overflow = "hidden";
  }
  function closeMobileMenu() {
    if (!mobileMenu) return;
    mobileMenu.classList.remove("is-open");
    if (menuToggle) menuToggle.classList.remove("is-open");
    document.body.style.overflow = "";
  }
  function toggleMobileMenu() {
    if (!mobileMenu) return;
    if (mobileMenu.classList.contains("is-open")) closeMobileMenu();
    else openMobileMenu();
  }
  if (menuToggle) menuToggle.addEventListener("click", toggleMobileMenu);
  // Close menu when clicking outside it
  document.addEventListener("click", function(e) {
    if (!mobileMenu || !mobileMenu.classList.contains("is-open")) return;
    if (mobileMenu.contains(e.target) || (menuToggle && menuToggle.contains(e.target))) return;
    closeMobileMenu();
  });
  // Close menu on Escape key
  document.addEventListener("keydown", function(e) {
    if (e.key === "Escape" && mobileMenu && mobileMenu.classList.contains("is-open")) closeMobileMenu();
  });
  // Close menu when a nav-link inside it is clicked
  if (mobileMenu) {
    mobileMenu.querySelectorAll("a").forEach(function(link) {
      link.addEventListener("click", closeMobileMenu);
    });
  }

  /* ------------------------------------------------------------------
   * Smooth scroll for in-page anchors — RESTORED from the original
   * implementation (commit 73dd1ea). Extended to also match "/#foo"
   * links when we're on the home page, since the site nav now uses
   * absolute paths ("/#services") instead of pure hashes ("#services").
   *
   * This is the handler that made hash links feel instant when the site
   * was first built: click → preventDefault → one smooth scroll. No
   * reveal forcing, no iframe eager-loading, no retry loops.
   * ------------------------------------------------------------------ */
  document.querySelectorAll('a[href^="#"], a[href^="/#"]').forEach(function (link) {
    link.addEventListener("click", function (e) {
      const href = link.getAttribute("href");
      if (!href || href === "#" || href.length < 2) return;
      const hashIndex = href.indexOf("#");
      if (hashIndex === -1) return;
      const hash = href.slice(hashIndex); // e.g. "#contact"
      const pathPart = href.slice(0, hashIndex); // e.g. "" or "/"
      // Only intercept same-page links:
      //   "#foo"      → pathPart "" → always same page
      //   "/#foo"     → pathPart "/" → same page only if we're on "/"
      //   "/faq/#foo" → pathPart "/faq/" → same page only if we're on "/faq/"
      if (pathPart && pathPart !== window.location.pathname) return;
      const target = document.querySelector(hash);
      if (!target) return;
      e.preventDefault();
      const navHeight = nav ? nav.offsetHeight : 0;
      const top =
        target.getBoundingClientRect().top + window.scrollY - navHeight - 12;
      window.scrollTo({ top: top, behavior: "smooth" });
      // Close mobile menu if open
      closeMobileMenu();
    });
  });

  /* ------------------------------------------------------------------
   * Scroll-reveal animations (IntersectionObserver)
   * ------------------------------------------------------------------ */
  const revealEls = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window && revealEls.length) {
    const io = new IntersectionObserver(
      function (entries, observer) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -8% 0px" }
    );
    revealEls.forEach(function (el) {
      io.observe(el);
    });
  } else {
    revealEls.forEach(function (el) {
      el.classList.add("is-visible");
    });
  }

  // Staggered children reveal — when a container enters, stagger its children
  const staggerContainers = document.querySelectorAll("[data-stagger]");
  if ("IntersectionObserver" in window && staggerContainers.length) {
    const sio = new IntersectionObserver(
      function (entries, observer) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          const items = entry.target.querySelectorAll("[data-stagger-item]");
          items.forEach(function (item, idx) {
            const delay = item.getAttribute("data-stagger-delay");
            const ms = delay ? parseInt(delay, 10) : idx * 80;
            item.style.transitionDelay = ms + "ms";
            item.classList.add("is-visible");
          });
          observer.unobserve(entry.target);
        });
      },
      { threshold: 0.15 }
    );
    staggerContainers.forEach(function (el) {
      sio.observe(el);
    });
  }

  /* ------------------------------------------------------------------
   * Active nav link highlighting via section observation
   * Covers .nav-link (primary nav) and .meta-link (hero meta pills)
   * ------------------------------------------------------------------ */
  const sections = document.querySelectorAll("section[id]");
  const navLinks = document.querySelectorAll('.nav-link[data-nav], .meta-link[data-nav]');
  if ("IntersectionObserver" in window && sections.length && navLinks.length) {
    const nio = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            const id = entry.target.getAttribute("id");
            navLinks.forEach(function (link) {
              link.classList.toggle(
                "is-active",
                link.getAttribute("data-nav") === id
              );
            });
          }
        });
      },
      { rootMargin: "-45% 0px -50% 0px" }
    );
    sections.forEach(function (s) {
      nio.observe(s);
    });
  }

  /* ------------------------------------------------------------------
   * Live dashboard showcase — switcher + iframe lazy-load
   * The mobile placeholder fallback has been removed; the iframe is now
   * visible on all breakpoints (just shorter on mobile).
   * ------------------------------------------------------------------ */

  // Lazy-load the iframe when the showcase section is near viewport.
  // Works on all breakpoints (was previously gated to >=768px, but the
  // mobile fallback has been removed so the iframe is now the only view).
  const showcaseFrame = document.getElementById("dashboard-iframe");
  const showcaseSection = document.getElementById("dashboard");
  if (
    showcaseFrame &&
    showcaseSection &&
    "IntersectionObserver" in window
  ) {
    const src = showcaseFrame.getAttribute("data-src");
    if (src) showcaseFrame.removeAttribute("src");
    const fio = new IntersectionObserver(
      function (entries, observer) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting && src) {
            // Append cache-bust so iframe loads LATEST dashboard version
            const cacheBust = "?v=universal31";
            const finalSrc = src + (src.includes("?") ? "&" : "") + cacheBust;
            showcaseFrame.setAttribute("src", finalSrc);
            observer.unobserve(showcaseSection);
          }
        });
      },
      { rootMargin: "200px 0px 200px 0px" }
    );
    fio.observe(showcaseSection);
  }

  // Hide the browser loading overlay once the iframe reports it is loaded.
  const loadingOverlay = document.getElementById("browser-loading");
  if (showcaseFrame && loadingOverlay) {
    function hideLoading() {
      loadingOverlay.style.opacity = "0";
      loadingOverlay.style.transition = "opacity 0.4s ease";
      setTimeout(function () {
        loadingOverlay.style.display = "none";
      }, 420);
    }
    function showLoading(label) {
      loadingOverlay.style.display = "";
      loadingOverlay.style.opacity = "1";
      loadingOverlay.style.transition = "opacity 0.2s ease";
      const lbl = document.getElementById("browser-loading-label");
      if (lbl && label) lbl.textContent = label;
    }
    showcaseFrame.addEventListener("load", hideLoading);
    showcaseFrame.addEventListener("error", hideLoading);
    // Safety net — never leave a stuck spinner
    setTimeout(hideLoading, 8000);

    /* ------------------------------------------------------------------
     * Dashboard switcher — click a tab to swap the iframe src + URL bar
     * ------------------------------------------------------------------ */
    const switcher = document.getElementById("dashboardSwitcher");
    const urlText = document.getElementById("browser-url-text");
    if (switcher) {
      switcher.addEventListener("click", function (e) {
        const tab = e.target.closest(".dash-tab");
        if (!tab) return;
        const newSrc = tab.getAttribute("data-src");
        const dashKey = tab.getAttribute("data-dash");
        if (!newSrc || !showcaseFrame) return;

        // Already active — no-op
        if (tab.classList.contains("is-active")) return;

        // Update active tab styling
        switcher.querySelectorAll(".dash-tab").forEach(function (t) {
          t.classList.remove("is-active");
          t.setAttribute("aria-selected", "false");
        });
        tab.classList.add("is-active");
        tab.setAttribute("aria-selected", "true");

        // Update URL bar text — masked to show insight-analytics.ca/dashboards/<tab>
        // instead of the actual GitHub Pages URL (which is in the data-src attribute
        // but shouldn't be visible to users)
        if (urlText) {
          const urlMap = {
            "executive": "insight-analytics.ca/dashboards/supply-chain",
            "retail": "insight-analytics.ca/dashboards/retail-operations",
            "it-ops": "insight-analytics.ca/dashboards/it-service-health",
            "payments": "insight-analytics.ca/dashboards/customer-payments",
            "ebill": "insight-analytics.ca/dashboards/ebill-performance"
          };
          urlText.textContent = urlMap[dashKey] || "insight-analytics.ca/dashboards/supply-chain";
        }

        // Show loading overlay with the new label
        const labelMap = {
          "executive": "Loading supply chain dashboard…",
          "retail": "Loading retail operations dashboard…",
          "it-ops": "Loading IT service health dashboard…",
          "payments": "Loading customer payments dashboard…",
          "ebill": "Loading eBill performance dashboard…"
        };
        showLoading(labelMap[dashKey] || "Loading dashboard…");

        // Swap iframe src — append cache-bust query param so the iframe
        // always loads the LATEST version of the dashboard (without this,
        // browsers serve a cached version that may be stale after deploys).
        const cacheBust = "?v=universal31";
        const finalSrc = newSrc + (newSrc.includes("?") ? "&" : "") + cacheBust;
        showcaseFrame.setAttribute("data-src", newSrc);
        showcaseFrame.setAttribute("src", finalSrc);
      });
    }
  }

  /* ------------------------------------------------------------------
   * Browser mock maximize / restore — expand iframe to full screen
   * ------------------------------------------------------------------ */
  const browserMock = document.getElementById("browserMock");
  const maximizeBtn = document.getElementById("browserMaximize");
  // Reuses showcaseFrame (the iframe element) declared above in this scope.

  // Create backdrop element
  const backdrop = document.createElement("div");
  backdrop.className = "browser-backdrop";
  document.body.appendChild(backdrop);

  if (browserMock && maximizeBtn) {
    const maximizeLabel = maximizeBtn.querySelector(".maximize-label");

    // ─── Mobile scale-to-fit ────────────────────────────────────────────
    // On mobile, the dashboard iframe content is designed for desktop
    // (1280px+ wide). When maximized on a 375px mobile viewport, the
    // dashboard overflows horizontally and the user has to pan around a
    // 1280×1080 iframe — awful UX. Instead, scale the iframe DOWN to fit
    // the viewport width. The dashboard's full desktop layout stays
    // visible at a smaller visual size. User can pinch-zoom for detail.
    //
    // Implementation: CSS uses `transform: scale(var(--iframe-scale))` on
    // the iframe when maximized on mobile. JS sets --iframe-scale based
    // on window.innerWidth / 1280. Recomputed on resize/orientationchange
    // so portrait ↔ landscape transitions update the scale live.
    function updateIframeMobileScale() {
      if (!browserMock) return;
      var isMax = browserMock.classList.contains("is-maximized");
      var isMobile = window.innerWidth <= 768;
      if (isMax && isMobile) {
        var isPortrait = window.innerHeight > window.innerWidth;
        if (isPortrait) {
          // Portrait: iframe fills the viewport directly (no scaling).
          // The dashboard content sees the portrait dimensions and either
          // reflows (if responsive) or scrolls horizontally inside the
          // iframe. No --iframe-scale needed.
          browserMock.style.removeProperty("--iframe-scale");
        } else {
          // Landscape: scale to fit WIDTH — the dashboard's landscape
          // aspect matches the viewport's landscape aspect, so it fills
          // naturally. Vertical scroll reveals the bottom if needed.
          var scaleW = window.innerWidth / 1280;
          browserMock.style.setProperty("--iframe-scale", Math.max(0.25, Math.min(1, scaleW)));
        }
      } else {
        browserMock.style.removeProperty("--iframe-scale");
      }
    }
    window.addEventListener("resize", updateIframeMobileScale);
    window.addEventListener("orientationchange", function () {
      // orientationchange fires before the new dimensions settle — wait
      // a tick so window.innerWidth reflects the post-rotation viewport.
      setTimeout(updateIframeMobileScale, 100);
    });

    maximizeBtn.addEventListener("click", function () {
      const isMax = browserMock.classList.toggle("is-maximized");
      backdrop.classList.toggle("is-visible", isMax);
      maximizeBtn.setAttribute("aria-label", isMax ? "Restore dashboard" : "Maximize to full screen");
      maximizeBtn.title = isMax ? "Restore" : "Maximize to full screen";
      if (maximizeLabel) maximizeLabel.textContent = isMax ? "Restore" : "Maximize";
      document.body.style.overflow = isMax ? "hidden" : "";
      // Apply / clear mobile scaling on toggle.
      updateIframeMobileScale();

      // Reset the pan-hint pill and edge-fade indicators each time we
      // toggle maximize. The scroll listener below will re-evaluate
      // edge fades on the next scroll event.
      const frame = browserMock.querySelector(".browser-frame");
      const hint  = document.getElementById("panHint");
      if (isMax) {
        if (frame) updateEdgeFades(frame);
        if (hint) hint.classList.remove("is-hidden");
      } else {
        if (frame) {
          frame.classList.remove("can-scroll-right", "can-scroll-down");
          frame.scrollTop = 0;
          frame.scrollLeft = 0;
        }
        if (hint) hint.classList.remove("is-hidden");
      }

      // Force charts to resize after the maximize/restore transition.
      // The ResizeObserver in blog-markets-dashboard.js watches the chart
      // containers, but when restoring from maximized the CSS transition
      // can take ~300ms and the observer fires DURING the transition
      // (when the container is at an intermediate size). Charts end up
      // sized to the wrong dimensions and stay "stretched" to the old
      // (maximized) width even after the restore completes.
      // Dispatching window 'resize' events at multiple intervals AFTER
      // the transition settles ensures charts re-render at the final
      // container dimensions. The blog dashboard's window resize listener
      // catches these and calls chart.resize() on every chart.
      [50, 200, 400, 700].forEach(function (delay) {
        setTimeout(function () {
          window.dispatchEvent(new Event('resize'));
        }, delay);
      });
    });
  }

  /* ------------------------------------------------------------------
   * Edge-fade indicators + pan-hint auto-hide
   *
   * On mobile (and desktop) we want users to see at a glance that
   * there's more dashboard content off-screen. We add `can-scroll-right`
   * and `can-scroll-down` classes to the browser-frame so the CSS can
   * show edge gradient fades. We also hide the floating "drag to pan"
   * pill after the first scroll gesture.
   * ------------------------------------------------------------------ */
  function updateEdgeFades(frame) {
    if (!frame) return;
    const canRight = frame.scrollLeft + frame.clientWidth  < frame.scrollWidth  - 2;
    const canDown  = frame.scrollTop  + frame.clientHeight < frame.scrollHeight - 2;
    frame.classList.toggle("can-scroll-right", canRight);
    frame.classList.toggle("can-scroll-down",  canDown);
  }

  if (browserMock) {
    const frame = browserMock.querySelector(".browser-frame");
    const hint  = document.getElementById("panHint");
    let hintHidden = false;
    if (frame) {
      // Re-evaluate edge fades whenever the user scrolls OR the iframe
      // finishes loading (the dashboard's content height changes once
      // charts render, so what was "no overflow" can become "overflow").
      const onScroll = function () {
        updateEdgeFades(frame);
        if (!hintHidden && hint) {
          hint.classList.add("is-hidden");
          hintHidden = true;
        }
      };
      frame.addEventListener("scroll", onScroll, { passive: true });
      // Also re-evaluate after the iframe loads + a delay for ECharts
      // to finish rendering charts (which changes the body height).
      if (showcaseFrame) {
        showcaseFrame.addEventListener("load", function () {
          setTimeout(function () { updateEdgeFades(frame); }, 800);
          setTimeout(function () { updateEdgeFades(frame); }, 2000);
        });
      }
      // Re-evaluate on viewport resize (orientation change, browser
      // chrome show/hide on mobile, etc.)
      window.addEventListener("resize", function () { updateEdgeFades(frame); });
      // Initial evaluation (in case the section starts maximized)
      updateEdgeFades(frame);
    }
  }

  // Click backdrop to restore
  backdrop.addEventListener("click", function () {
    if (browserMock) {
      browserMock.classList.remove("is-maximized");
      // Clear any mobile scale that was applied during maximize.
      browserMock.style.removeProperty("--iframe-scale");
      const f = browserMock.querySelector(".browser-frame");
      if (f) {
        f.classList.remove("can-scroll-right", "can-scroll-down");
        f.scrollTop = 0;
        f.scrollLeft = 0;
      }
    }
    backdrop.classList.remove("is-visible");
    if (maximizeBtn) {
      maximizeBtn.setAttribute("aria-label", "Maximize to full screen");
      maximizeBtn.title = "Maximize to full screen";
      const lbl = maximizeBtn.querySelector(".maximize-label");
      if (lbl) lbl.textContent = "Maximize";
    }
    document.body.style.overflow = "";
    // Force charts to resize after restore (see comment in maximize handler)
    [50, 200, 400, 700].forEach(function (delay) {
      setTimeout(function () { window.dispatchEvent(new Event('resize')); }, delay);
    });
  });

  // ESC to restore
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && browserMock && browserMock.classList.contains("is-maximized")) {
      browserMock.classList.remove("is-maximized");
      // Clear any mobile scale that was applied during maximize.
      browserMock.style.removeProperty("--iframe-scale");
      const f = browserMock.querySelector(".browser-frame");
      if (f) {
        f.classList.remove("can-scroll-right", "can-scroll-down");
        f.scrollTop = 0;
        f.scrollLeft = 0;
      }
      backdrop.classList.remove("is-visible");
      if (maximizeBtn) {
        maximizeBtn.setAttribute("aria-label", "Maximize to full screen");
        maximizeBtn.title = "Maximize to full screen";
        const lbl = maximizeBtn.querySelector(".maximize-label");
        if (lbl) lbl.textContent = "Maximize";
      }
      document.body.style.overflow = "";
      // Force charts to resize after restore (see comment in maximize handler)
      [50, 200, 400, 700].forEach(function (delay) {
        setTimeout(function () { window.dispatchEvent(new Event('resize')); }, delay);
      });
    }
  });

  /* ------------------------------------------------------------------
   * Contact form handler
   * Tries the Netlify Edge Function /send-email endpoint first (delivers a
   * polished HTML email via Resend). Falls back to a polished plain-text
   * mailto: if the endpoint returns 503 (service not configured) or any
   * network error. Either way, the lead reaches dev@insight-analytics.ca.
   * ------------------------------------------------------------------ */
  const form = document.getElementById("contact-form");
  const formStatus = document.getElementById("form-status");
  const submitBtn = document.getElementById("contact-submit");
  const contactEmail = "dev@insight-analytics.ca";
  const SEND_EMAIL_ENDPOINT = "https://startling-belekoy-b0ec70.netlify.app/send-email";

  function setStatus(msg, kind) {
    if (!formStatus) return;
    formStatus.textContent = msg;
    formStatus.className = "form-status " + (kind || "");
    formStatus.setAttribute("role", kind === "error" ? "alert" : "status");
  }

  if (form) {
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      const data = new FormData(form);
      const name = (data.get("name") || "").toString().trim();
      const email = (data.get("email") || "").toString().trim();
      const company = (data.get("company") || "").toString().trim();
      const message = (data.get("message") || "").toString().trim();

      const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!name || !email || !message) {
        setStatus("Please complete the required fields.", "error");
        return;
      }
      if (!emailRe.test(email)) {
        setStatus("Please enter a valid email address.", "error");
        return;
      }

      // Visually simulate processing
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.classList.add("is-loading");
        submitBtn.setAttribute("aria-busy", "true");
      }
      setStatus("Sending your request…", "");

      // Build a polished plain-text mailto: fallback (used if endpoint fails)
      const frame = "══════════════════════════════════════════════";
      const rule  = "─────────────────────────────────────────────";
      const indentedMessage = message.replace(/\n/g, "\n   ");
      const subjectFallback = "Demo Request  ·  " + name + (company ? "  —  " + company : "");
      const bodyFallback = encodeURIComponent(
        frame + "\n" +
        "  INSIGHT ANALYTICS   ·   DEMO REQUEST\n" +
        frame + "\n\n" +
        "Hello,\n\n" +
        "I'd like to schedule a working session with Insight Analytics to explore what unified reporting and AI-assisted insight could look like for our team.\n\n" +
        "— WHO " + rule.slice(0, rule.length - 6) + "\n" +
        "   Name      " + name + "\n" +
        "   Email     " + email + "\n" +
        "   Company   " + (company || "—") + "\n\n" +
        "— MESSAGE " + rule.slice(0, rule.length - 10) + "\n" +
        "   " + indentedMessage + "\n\n" +
        "Looking forward to your reply.\n\n" +
        "— " + name + "\n" +
        frame + "\n" +
        "  Sent via  insightanalyticsca.github.io/insight-analytics/\n" +
        frame
      );
      const mailtoFallback = "mailto:" + contactEmail + "?subject=" + encodeURIComponent(subjectFallback) + "&body=" + bodyFallback;

      // Try the HTML-email endpoint first
      (async function () {
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 12000); // 12s timeout
          const res = await fetch(SEND_EMAIL_ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, email, company, message }),
            signal: controller.signal
          });
          clearTimeout(timeout);

          if (res.ok) {
            // HTML email sent successfully — no email client opens
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.classList.remove("is-loading");
              submitBtn.removeAttribute("aria-busy");
            }
            form.reset();
            setStatus(
              "Thank you. Your request has been sent to dev@insight-analytics.ca as a branded HTML email. We'll reply within one business day — or call (289) 635-3051 or (289) 635-9915 directly.",
              "success"
            );
            return;
          }

          if (res.status === 429) {
            // Rate limited — don't fall back to mailto, just tell them
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.classList.remove("is-loading");
              submitBtn.removeAttribute("aria-busy");
            }
            setStatus("You've sent several requests recently. Please wait an hour and try again, or call (289) 635-3051 or (289) 635-9915.", "error");
            return;
          }

          // Endpoint returned non-OK (503 = not configured, 400 = validation,
          // 502 = email service error) — fall back to mailto:
          throw new Error("Endpoint returned " + res.status);
        } catch (err) {
          // Network / timeout / 503 / other — fall back to mailto: with the
          // polished plain-text version. Either way the lead gets through.
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.classList.remove("is-loading");
            submitBtn.removeAttribute("aria-busy");
          }
          form.reset();
          setStatus(
            "Your email client is opening with a pre-filled, branded request to dev@insight-analytics.ca — send it to deliver. Or call (289) 635-3051 or (289) 635-9915 directly.",
            "success"
          );
          window.location.href = mailtoFallback;
        }
      })();
    });
  }

  /* ------------------------------------------------------------------
   * Animated counter for stat numbers (when visible)
   * ------------------------------------------------------------------ */
  const counters = document.querySelectorAll("[data-count]");
  if ("IntersectionObserver" in window && counters.length) {
    const cio = new IntersectionObserver(
      function (entries, observer) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          const el = entry.target;
          const target = parseFloat(el.getAttribute("data-count"));
          const suffix = el.getAttribute("data-suffix") || "";
          const dur = 1400;
          const start = performance.now();
          function tick(now) {
            const p = Math.min((now - start) / dur, 1);
            const eased = 1 - Math.pow(1 - p, 3);
            const val = target * eased;
            el.textContent = (target % 1 === 0 ? Math.round(val) : val.toFixed(1)) + suffix;
            if (p < 1) requestAnimationFrame(tick);
            else el.textContent = target + suffix;
          }
          requestAnimationFrame(tick);
          observer.unobserve(el);
        });
      },
      { threshold: 0.5 }
    );
    counters.forEach(function (c) {
      cio.observe(c);
    });
  }

  /* ------------------------------------------------------------------
   * Section-by-section keyboard navigation
   * PageDown / Space / ArrowDown → jump to next section start
   * PageUp / Shift+Space / ArrowUp → jump to previous section start
   * Home → jump to top, End → jump to bottom
   *
   * This pairs with CSS scroll-snap-type: y mandatory — the snap handles
   * mouse wheel + touch + the residual snap after PageDown, while this
   * handler guarantees that PageDown ALWAYS advances exactly one section,
   * even when the current section is taller than the viewport.
   * ------------------------------------------------------------------ */
  const NAV_OFFSET = 80; // px — offset for the fixed navbar so titles aren't hidden
  const SNAP_TARGETS = function () {
    return Array.prototype.slice.call(
      document.querySelectorAll("section[id], main > section, footer")
    );
  };

  function currentSectionIndex() {
    const targets = SNAP_TARGETS();
    if (!targets.length) return -1;
    const viewTop = window.scrollY || document.documentElement.scrollTop;
    const viewMid = viewTop + window.innerHeight / 2;
    // Find the section whose vertical range contains the viewport midpoint.
    // If the midpoint is below the last section (e.g. footer), return last.
    let idx = 0;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const top = t.offsetTop;
      const bottom = top + t.offsetHeight;
      if (viewMid >= top && viewMid < bottom) {
        idx = i;
        break;
      }
      if (viewMid >= bottom) idx = i;
    }
    return idx;
  }

  function snapTo(target) {
    if (!target) return;
    const top = target.getBoundingClientRect().top + (window.scrollY || document.documentElement.scrollTop) - NAV_OFFSET;
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }

  function nextSection() {
    const targets = SNAP_TARGETS();
    const idx = currentSectionIndex();
    if (idx < 0) return;
    const next = targets[idx + 1];
    if (next) snapTo(next);
  }

  function prevSection() {
    const targets = SNAP_TARGETS();
    const idx = currentSectionIndex();
    if (idx <= 0) {
      // Already at top — snap to first section
      snapTo(targets[0]);
      return;
    }
    snapTo(targets[idx - 1]);
  }

  // Skip keyboard nav for reduced-motion users — they get default browser
  // behavior (Page Down scrolls one viewport, no snap, no JS interference).
  // The CSS prefers-reduced-motion block also disables scroll-snap entirely.
  const prefersReducedMotionKbd = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Also skip on pages that don't have a section-based layout (e.g. the
  // insights listing page with 100+ article cards). On those pages, the
  // section navigator finds only 2 targets (header + footer) and PageDown
  // jumps straight to the bottom instead of scrolling one viewport.
  // Require at least 3 snap targets for the keyboard handler to activate.
  const hasEnoughSections = SNAP_TARGETS().length >= 3;
  if (!prefersReducedMotionKbd && hasEnoughSections) {
    document.addEventListener("keydown", function (e) {
      // Don't hijack keyboard when the user is typing in a form field or
      // using a screen reader (let the AT handle the keys natively)
      const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : "";
      if (tag === "input" || tag === "textarea" || tag === "select" || e.target.isContentEditable) {
        return;
      }
      // Also skip when any modifier except Shift is held (Ctrl/Cmd/Alt — let browser handle)
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const key = e.key;
      if (key === "PageDown" || (key === " " && !e.shiftKey) || key === "ArrowDown") {
        e.preventDefault();
        nextSection();
      } else if (key === "PageUp" || (key === " " && e.shiftKey) || key === "ArrowUp") {
        e.preventDefault();
        prevSection();
      } else if (key === "Home") {
        e.preventDefault();
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else if (key === "End") {
        e.preventDefault();
        const targets = SNAP_TARGETS();
        const last = targets[targets.length - 1];
        if (last) snapTo(last);
      }
    });
  }

  /* ------------------------------------------------------------------
   * Footer year
   * ------------------------------------------------------------------ */
  const yearEl = document.getElementById("year");
  if (yearEl) yearEl.textContent = new Date().getFullYear();

  /* ------------------------------------------------------------------
   * Beacon — log page visit to the activity tracker
   *
   * Fires on EVERY page that loads app.js (homepage, all 100+ insight
   * articles, FAQ, demos, solutions showcase). Sends a 1x1 GIF ping
   * to the CF Worker which logs the visit with: page path, visitor UID
   * (persistent in localStorage), timestamp, geo, ASN, UA.
   *
   * Previously this code only existed inside the activity panel IIFE
   * in index.html — so only the homepage was tracked. Insight articles
   * getting organic Google clicks were invisible to the tracker.
   *
   * The activity panel IIFE in index.html has its own copy of this code
   * too (it needs the EP variable for the gear panel). The duplicate
   * beacon from the homepage is harmless — the worker deduplicates by
   * ts+ip.
   * ------------------------------------------------------------------ */
  (function() {
    var BEACON_EP = 'https://groq-proxy.insight-analytics.workers.dev/groq-proxy';
    function beaconIsAutomated() {
      var ua = (navigator.userAgent || '').toLowerCase();
      var patterns = ['bot', 'crawl', 'spider', 'scrape', 'curl', 'wget',
        'python', 'headless', 'phantom', 'selenium', 'puppeteer', 'playwright',
        'googlebot', 'bingbot', 'slurp', 'duckduckbot', 'baiduspider',
        'yandexbot', 'ahrefsbot', 'semrushbot', 'facebookexternalhit',
        'twitterbot', 'linkedinbot', 'scrapy', 'httpx', 'node-fetch', 'axios'];
      for (var i = 0; i < patterns.length; i++) {
        if (ua.indexOf(patterns[i]) >= 0) return true;
      }
      return false;
    }
    if (!beaconIsAutomated()) {
      var visitorUid = '';
      try {
        visitorUid = localStorage.getItem('ia-visitor-uid');
        if (!visitorUid) {
          visitorUid = 'v-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
          localStorage.setItem('ia-visitor-uid', visitorUid);
        }
      } catch(e) {}
      // ext_referrer (added 2026-12-25): pass the visitor's real referrer
      // (document.referrer) so the worker can capture WHERE they came from
      // (google.com, linkedin.com, a newsletter link, ...). The Referer
      // header on this image request is always the current site page, which
      // the worker discards as internal navigation — so without this param
      // the admin panel's Referrer column stays empty. Same-origin referrers
      // are dropped server-side; direct visits send nothing.
      var extRef = '';
      try { extRef = document.referrer || ''; } catch(e) {}
      new Image().src = BEACON_EP + '?op=beacon&page=' + encodeURIComponent(window.location.pathname) + '&site=main&uid=' + encodeURIComponent(visitorUid) + (extRef ? '&ext_referrer=' + encodeURIComponent(extRef) : '') + '&cb=' + Date.now();
    }

    // ─── Click tracking for internal product/demo links ───────────────
    // When a visitor clicks a link from an insight article to a demo,
    // dashboard, or other product page, fire a beacon with a special
    // page value: click:source-path→destination-path
    // This lets us see which articles drive the most demo click-throughs.
    (function() {
      function trackClick(e) {
        var link = e.target.closest('a');
        if (!link) return;
        var href = link.getAttribute('href') || '';
        if (!href) return;
        // Only track internal links to demos/dashboards/product pages
        var isProductLink = href.indexOf('/demos/') === 0 ||
                            href.indexOf('/dashboards-preview/') === 0 ||
                            href.indexOf('/solutions-showcase/') === 0 ||
                            (href.indexOf('insightanalyticsca.github.io/dashboards/') !== -1);
        // Also track contextual-link and internal-product-link class links
        if (!isProductLink && link.className &&
            (link.className.indexOf('internal-product-link') !== -1 ||
             link.className.indexOf('contextual-link') !== -1)) {
          isProductLink = true;
        }
        if (!isProductLink) return;

        // Build the click tracking page value
        var source = window.location.pathname;
        var dest = href;
        // Normalize: strip protocol+host for external links
        if (dest.indexOf('https://insightanalyticsca.github.io') === 0) {
          dest = dest.replace('https://insightanalyticsca.github.io', '');
        }
        // Strip query strings
        dest = dest.split('?')[0].split('#')[0];
        var clickPage = 'click:' + source + '→' + dest;

        // Fire beacon — use sendBeacon if available (survives page navigation)
        var uid = '';
        try { uid = localStorage.getItem('ia-visitor-uid') || ''; } catch(e) {}
        var beaconUrl = BEACON_EP + '?op=beacon&page=' + encodeURIComponent(clickPage) + '&site=main&uid=' + encodeURIComponent(uid) + '&cb=' + Date.now();
        try {
          if (navigator.sendBeacon) {
            navigator.sendBeacon(beaconUrl);
          } else {
            new Image().src = beaconUrl;
          }
        } catch(e) {}
      }
      document.addEventListener('click', trackClick, true);
    })();
  })();
})();
