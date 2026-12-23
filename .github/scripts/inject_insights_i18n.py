#!/usr/bin/env python3
"""Inject the shared runtime AI translator into every published Insights page.

This runs during the GitHub Pages deployment, so it covers the existing article
corpus and every article generated in later auto-blog runs without maintaining
hundreds of hand-edited script tags.
"""
from pathlib import Path
import re
import os

SITE_ROOT = Path(os.environ.get("SITE_ROOT", Path(__file__).resolve().parents[2])).resolve()
INSIGHTS_DIR = SITE_ROOT / "insights"
NOTE = """  <div id="ia-ai-note" class="top-ai-translation-note" role="note" aria-live="polite" hidden><span id="ia-cf-status" class="ia-cf-status ia-cf-checking" role="img" aria-label="Checking Cloudflare AI status" title="Checking Cloudflare AI status"></span><span data-i18n="ia.translation.notice">AI translation is available by region or from the language menu. Wording may differ slightly from the English original.</span></div>
"""
TRANSLATOR = '  <script src="/js/i18n.js?v=2.8.4-insights" defer></script>\n'


def inject(path: Path) -> bool:
    html = path.read_text(encoding="utf-8")
    original = html

    if 'id="ia-ai-note"' not in html:
        body = re.search(r"<body\b[^>]*>", html, flags=re.IGNORECASE)
        if body:
            html = html[:body.end()] + "\n\n" + NOTE + html[body.end():]

    script_pattern = re.compile(
        r'<script\\b[^>]*src=["\\'][^"\\']*/js/i18n\\.js(?:\\?[^"\\']*)?["\\'][^>]*>\\s*</script\\s*>',
        flags=re.IGNORECASE,
    )
    if script_pattern.search(html):
        # Replace stale script URLs in existing articles, not just inject into
        # new ones, so browsers fetch the latest runtime after each fix.
        html = script_pattern.sub(TRANSLATOR.strip(), html)
    else:
        close = re.search(r"</body\\s*>", html, flags=re.IGNORECASE)
        if close:
            html = html[:close.start()] + TRANSLATOR + html[close.start():]
        else:
            html = html.rstrip() + "\\n" + TRANSLATOR

    if html != original:
        path.write_text(html, encoding="utf-8", newline="")
        return True
    return False


def main() -> None:
    if not INSIGHTS_DIR.is_dir():
        raise SystemExit(f"Insights directory not found: {INSIGHTS_DIR}")
    files = sorted(INSIGHTS_DIR.rglob("*.html"))
    changed = sum(1 for path in files if inject(path))
    print(f"Insights translation injection: {changed} updated / {len(files)} HTML pages checked")


if __name__ == "__main__":
    main()
