/*
 * sw-register.js — shared service worker registration + update flow.
 *
 * Included on ALL pages so that:
 *   1. reg.update() is called on every page load → browser checks for new
 *      SW immediately (bypasses the 24h throttle)
 *   2. controller changes never navigate or reload the page automatically
 *   3. A verified new release prompts once; routine refresh is silent
 *
 * Uses ABSOLUTE paths (/service-worker.js, scope: /) so it works from
 * any page on the site regardless of URL depth.
 */
(function () {
  'use strict';
  if (!('serviceWorker' in navigator) || window.top !== window.self) return;

  if (window.__iaServiceWorkerRegistration) return;
  window.__iaServiceWorkerRegistration = true;

  // Compare the release that rendered this document to the release that
  // actually controls it. A controllerchange alone is not evidence of an
  // update: first activation, reinstall and PWA refresh can all change it.
  var releaseMeta = document.querySelector('meta[name="ia-site-version"]');
  var pageVersion = releaseMeta && releaseMeta.content;
  var lastController = navigator.serviceWorker.controller;
  var notifiedVersion = null;
  var checkSequence = 0;

  function getWorkerVersion(worker) {
    if (!worker || typeof MessageChannel === 'undefined') return Promise.resolve(null);
    return new Promise(function(resolve) {
      var channel = new MessageChannel();
      var settled = false;
      var timer = setTimeout(function() { finish(null); }, 2500);
      function finish(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        channel.port1.close();
        resolve(value);
      }
      channel.port1.onmessage = function(event) {
        var data = event.data;
        finish(data && data.type === 'IA_SW_VERSION' && typeof data.version === 'string' ? data.version : null);
      };
      try { worker.postMessage({type:'IA_GET_SW_VERSION'}, [channel.port2]); }
      catch (_) { finish(null); }
    });
  }

  function onControllerChange() {
    var controller = navigator.serviceWorker.controller;
    // Repeated events for the same active controller must be silent.
    if (controller === lastController) return;
    var previouslyControlled = !!lastController;
    lastController = controller;
    var sequence = ++checkSequence;
    if (!controller || !previouslyControlled || !pageVersion) return;
    getWorkerVersion(controller).then(function(version) {
      if (sequence !== checkSequence || controller !== navigator.serviceWorker.controller) return;
      if (!version || version === pageVersion || version === notifiedVersion) return;
      var key = 'ia-sw-notified:' + pageVersion + ':' + version;
      try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, '1'); } catch (_) {}
      notifiedVersion = version;
      showForceRefresh();
    });
  }

  navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);

  function register() {
    navigator.serviceWorker.register('/service-worker.js', {scope:'/', updateViaCache:'none'})
      .then(function(reg) {
        console.log('[SW] registered, scope:', reg.scope);
        // No notification on updatefound/installed: activation and the
        // version handshake above are the single authoritative signal.
        return reg.update();
      }).catch(function(err) {console.warn('[SW] registration or update check failed:',err);});
  }
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, {once:true});

    function showForceRefresh() {
      addForceRefreshButton();
      // Also show a transient toast for 15s
      if (document.getElementById('sw-update-toast')) return;
      var toast = document.createElement('div');
      toast.id = 'sw-update-toast';
      toast.setAttribute('data-no-translate','');
      toast.style.cssText = [
        'position:fixed', 'bottom:24px', 'left:50%', 'transform:translateX(-50%)',
        'background:linear-gradient(135deg,#4338ca,#0e7490)', 'color:#fff',
        'padding:12px 20px', 'border-radius:12px',
        'box-shadow:0 12px 32px -8px rgba(67,56,202,0.55)',
        'font-family:Inter,system-ui,sans-serif', 'font-size:14px', 'font-weight:600',
        'z-index:99999', 'cursor:pointer', 'display:flex', 'align-items:center', 'gap:10px',
        'max-width:calc(100vw - 32px)'
      ].join(';');
      toast.innerHTML = '<span>\u2728 Site updated \u2014 tap to reload</span>';
      toast.onclick = forceRefresh;
      document.body.appendChild(toast);
      setTimeout(function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 15000);
    }

    function addForceRefreshButton() {
      if (document.getElementById('pb-force-refresh')) return;
      var btn = document.createElement('button');
      btn.id = 'pb-force-refresh';
      btn.setAttribute('data-no-translate','');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Reload the updated site');
      btn.title = 'A new site release is available. Click to reload.';
      btn.style.cssText = [
        'position:fixed', 'bottom:20px', 'right:20px', 'z-index:99998',
        'display:inline-flex', 'align-items:center', 'gap:6px',
        'padding:8px 14px', 'border-radius:999px', 'cursor:pointer',
        'font-family:Inter,system-ui,sans-serif', 'font-size:12px', 'font-weight:600',
        'color:#fff', 'border:1px solid rgba(255,255,255,0.18)',
        'background:linear-gradient(135deg,#4338ca,#0e7490)',
        'box-shadow:0 8px 24px -8px rgba(67,56,202,0.55)',
        'transition:transform 180ms ease, box-shadow 180ms ease'
      ].join(';');
      btn.innerHTML = '<i class="fas fa-rotate" aria-hidden="true" style="font-size:11px"></i><span>Reload update</span>';
      btn.addEventListener('mouseenter', function () {
        btn.style.transform = 'translateY(-2px)';
        btn.style.boxShadow = '0 12px 28px -10px rgba(67,56,202,0.65)';
      });
      btn.addEventListener('mouseleave', function () {
        btn.style.transform = '';
        btn.style.boxShadow = '0 8px 24px -8px rgba(67,56,202,0.55)';
      });
      btn.addEventListener('click', forceRefresh);
      document.body.appendChild(btn);
    }

    function forceRefresh() {
      var btn = document.getElementById('pb-force-refresh');
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fas fa-spinner fa-spin" aria-hidden="true" style="font-size:11px"></i><span>Reloading\u2026</span>';
      }
      // Navigation is network-first. Unregistering the worker here would
      // create another installation/controllerchange cycle unnecessarily.
      window.location.reload();
    }
})();
