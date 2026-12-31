"""Stage public website files only, with Cloudflare-local API URLs."""
from pathlib import Path
import hashlib
import os
import re
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "dist"
FOLDERS = ("css", "dashboard-builder", "dashboards", "dashboards-preview", "data", "demos", "faq",
           "fonts", "icons", "insights", "js", "solutions-showcase")
FILES = ("index.html", "404.html", "manifest.json", "robots.txt", "service-worker.js", "sitemap.xml")
PRIVATE = {"data/reddit-watch-state.json", "data/seo-tracking.json"}
REPLACE = {
    "https://startling-belekoy-b0ec70.netlify.app/groq-proxy": "/api/groq-proxy",
    "https://groq-proxy.insight-analytics.workers.dev/groq-proxy": "/api/groq-proxy",
    "https://startling-belekoy-b0ec70.netlify.app/markets-proxy": "/api/markets-proxy",
    "https://startling-belekoy-b0ec70.netlify.app/send-email": "/api/send-email",
}
if OUT.exists():
    shutil.rmtree(OUT)
OUT.mkdir()
for name in FILES:
    shutil.copy2(ROOT / name, OUT / name)
for folder in FOLDERS:
    for src in (ROOT / folder).rglob("*"):
        rel = src.relative_to(ROOT)
        if not src.is_file() or src.is_symlink() or rel.as_posix() in PRIVATE or any(p.startswith(".") for p in rel.parts):
            continue
        dst = OUT / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
subprocess.run([sys.executable, str(ROOT / ".github/scripts/inject_insights_i18n.py")],
               cwd=ROOT, env={**os.environ, "SITE_ROOT": str(OUT)}, check=True)
for file in OUT.rglob("*"):
    if not file.is_file() or file.suffix.lower() not in {".js", ".html", ".json"}:
        continue
    original = file.read_text(encoding="utf-8")
    text = original
    for old, new in REPLACE.items():
        text = text.replace(old, new)
    # Only rewrite dashboard links whose target is part of this audited public snapshot.
    def local_dashboard(match):
        path = match.group(1)
        target = OUT / "dashboards" / path
        return "/dashboards/" + path if target.is_file() or not path else match.group(0)
    text = re.sub(r"""https://insightanalyticsca\.github\.io/dashboards/([^"'<>\s?#]*)""", local_dashboard, text)
    text = text.replace("https://insightanalyticsca.github.io/css/", "/css/")
    # All dashboard iframes share their parent site's network path; they do not
    # independently register or update the site service worker.
    if file.suffix.lower() == ".html":
        text = re.sub(r"sw-register\.js\?v=[^\"\'&<>\s]+", "sw-register.js?v=5.2.0-version-notice", text)
        text = text.replace("js/pull-to-refresh.js?v=4.94.0", "js/pull-to-refresh.js?v=4.95.0-gesture-fix")
        text = re.sub(r"i18n\.js\?v=[^\"'&<>\s]+", "i18n.js?v=4.0.0-continuous-translation", text)
        text = re.sub(r"styles\.css\?v=[^\"'&<>\s]+", "styles.css?v=5.0.0-unified-assistant", text)
    if file.parent in (OUT / "dashboards/custom-html", OUT / "dashboards-preview/custom-html"):
        text = text.replace("navigator.serviceWorker.register('../service-worker.js').catch(function() {});", "/* dashboard uses parent site registration; no nested service worker */")
    if file.relative_to(OUT).as_posix() == "js/app.js":
        # The visit beacon must reach the analytics Worker from the visitor's
        # browser, not from a service binding that obscures IP/UA/geo metadata.
        text = text.replace("var BEACON_EP = '/api/groq-proxy';",
                            "var BEACON_EP = 'https://groq-proxy.insight-analytics.workers.dev/groq-proxy';")
        text = text.replace("href.indexOf('/dashboards-preview/') === 0 ||", "href.indexOf('/dashboards-preview/') === 0 || href.indexOf('/dashboards/') === 0 ||")
    # The assistant is present on nested pages as well as the homepage.
    if file.relative_to(OUT).as_posix() == "js/assistant.js":
        text = text.replace("fetch('./data/groq-config.json'", "fetch('/data/groq-config.json'")
    # Recover old cached default proxy URLs without overriding a user's custom endpoint.
    if file.parent in (OUT / "dashboards-preview/js", OUT / "dashboards/js"):
        text = text.replace("proxyUrl: localStorage.getItem('docchat.groq.proxyUrl') || '',",
            "proxyUrl: (function(){try{var v=localStorage.getItem('docchat.groq.proxyUrl');return v && !/^(https:\\/\\/(?:groq-proxy\\.insight-analytics\\.workers\\.dev|startling-belekoy-b0ec70\\.netlify\\.app)\\/groq-proxy)$/.test(v) ? v : '/api/groq-proxy';}catch(_){return '/api/groq-proxy';}})(),")
    if text != original:
        file.write_text(text, encoding="utf-8")
# Cache invalidation for changed runtime and styles, including already-installed PWAs.
digest = hashlib.sha256()
digest.update((ROOT / ".github/scripts/prepare_cloudflare_site.py").read_bytes())
digest.update((ROOT / "service-worker.js").read_bytes())
for file in sorted([*OUT.rglob("*.js"), *OUT.rglob("*.css"), *OUT.rglob("*.html")]):
    if file.name != "service-worker.js":
        digest.update(file.relative_to(OUT).as_posix().encode())
        digest.update(file.read_bytes())
version = digest.hexdigest()[:12]
# Stamp the identical deterministic release ID into the served HTML and SW.
# Repeated deployments of identical public content keep the same ID.
for file in OUT.rglob("*.html"):
    html = file.read_text(encoding="utf-8")
    if "sw-register.js" not in html:
        continue
    html = re.sub(r'<meta\s+name=["\']ia-site-version["\'][^>]*>\s*', "", html, flags=re.I)
    html = re.sub(r"(<head\b[^>]*>)", lambda m: m.group(0) + f'\n  <meta name="ia-site-version" content="cf-{version}">', html, count=1, flags=re.I)
    file.write_text(html, encoding="utf-8")
sw = OUT / "service-worker.js"
text = sw.read_text(encoding="utf-8")
text = re.sub(r"const VERSION = '[^']+';", f"const VERSION = 'cf-{version}';", text, count=1)
text = text.replace('if (url.origin !== self.location.origin) return;', 'if (url.origin !== self.location.origin) return;\n  if (url.pathname.startsWith("/api/")) return;')
sw.write_text(text, encoding="utf-8")
assert (OUT / "js/assistant.js").is_file()
assert "/api/groq-proxy" in (OUT / "js/assistant.js").read_text(encoding="utf-8")
assert "var BEACON_EP = 'https://groq-proxy.insight-analytics.workers.dev/groq-proxy';" in (OUT / "js/app.js").read_text(encoding="utf-8")
assert not (OUT / ".github").exists() and not (OUT / "translation-worker").exists()
assert "https://insightanalyticsca.github.io/dashboards/custom-html/" not in (OUT / "index.html").read_text(encoding="utf-8")
assert (OUT / "dashboards/custom-html/executive-meridian-universal.html").is_file()
print(f"Cloudflare public stage: {sum(p.is_file() for p in OUT.rglob('*'))} files, runtime {version}")
