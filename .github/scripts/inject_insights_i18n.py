#!/usr/bin/env python3
"""Inject the shared runtime AI translator into public site HTML pages.

This runs during the GitHub Pages deployment, so existing pages and newly
generated pages receive the same language notice and translation runtime
without maintaining hand-edited script tags.
"""
from pathlib import Path
import re
import os

SITE_ROOT = Path(os.environ.get("SITE_ROOT", Path(__file__).resolve().parents[2])).resolve()
EXCLUDED_DIRS = {".git", ".github", "node_modules", "dashboards-preview", "translation-worker"}
NOTE = """  <div id="ia-ai-note" class="top-ai-translation-note" role="note" aria-live="polite" hidden><span id="ia-cf-status" class="ia-cf-status ia-cf-checking" role="img" aria-label="Checking Cloudflare AI status" title="Checking Cloudflare AI status"></span><span data-i18n="ia.translation.notice">AI translation is available by region or from the language menu. Wording may differ slightly from the English original.</span></div>
"""
TRANSLATOR = '  <script src="/js/i18n.js?v=2.15.0-residual-language-check" defer></script>\n'


def inject(path: Path) -> bool:
    html = path.read_text(encoding="utf-8")
    original = html

    # Solutions Showcase keeps its original layout: inject the shared
    # translator only, with no status/notice element added to the page.
    is_solutions_showcase = "solutions-showcase" in path.relative_to(SITE_ROOT).parts

    script_pattern = re.compile(
        r'<script\b[^>]*src=["\'][^"\']*/js/i18n\.js(?:\?[^"\']*)?["\'][^>]*>\s*</script\s*>',
        flags=re.IGNORECASE,
    )

    if is_solutions_showcase:
        # Remove any notice left by an earlier deployment, but preserve every
        # page-owned script and markup node.
        html = re.sub(
            r'\s*<div\b[^>]*id=["\']ia-ai-note["\'][^>]*>.*?</div\s*>',
            "",
            html,
            count=1,
            flags=re.IGNORECASE | re.DOTALL,
        )
    elif 'id="ia-ai-note"' not in html:
        body = re.search(r"<body\b[^>]*>", html, flags=re.IGNORECASE)
        if body:
            html = html[:body.end()] + "\n\n" + NOTE + html[body.end():]

    # Put the runtime after page-owned scripts, immediately before </body>.
    # Replacing in place also refreshes an older runtime URL without duplicates.
    if script_pattern.search(html):
        html = script_pattern.sub(TRANSLATOR.strip(), html)
    else:
        close = re.search(r"</body\s*>", html, flags=re.IGNORECASE)
        if close:
            html = html[:close.start()] + TRANSLATOR + html[close.start():]
        else:
            html = html.rstrip() + "\n" + TRANSLATOR

    if html != original:
        path.write_text(html, encoding="utf-8", newline="")
        return True
    return False


def main() -> None:
    files = []
    for path in SITE_ROOT.rglob("*.html"):
        relative_parts = path.relative_to(SITE_ROOT).parts
        if any(part in EXCLUDED_DIRS for part in relative_parts):
            continue
        files.append(path)

    files.sort()
    changed = sum(1 for path in files if inject(path))
    print(f"Site translation injection: {changed} updated / {len(files)} HTML pages checked")


if __name__ == "__main__":
    main()
