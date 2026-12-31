/* Legacy compatibility: all AI and search features now live in the single
 * bottom-right Insight Assistant. Cached pages that still request this script
 * load the same assistant, not a second widget. */
(function(){
  'use strict';
  if (window.__iaUnifiedAssistant || document.querySelector('script[src*="/js/assistant.js"]')) return;
  var script=document.createElement('script');
  script.src='/js/assistant.js?v=2.0.0-unified';
  script.defer=true;
  document.head.appendChild(script);
})();
