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
TRANSLATOR_FALLBACK = '  <script src="/js/i18n.js?v=3.8.0-scroll-leftovers" defer></script>\n'

# Make the script URL site-absolute. The same tag is injected into nested
# pages (insights/, faq/, demos/, solutions-showcase/, …) where a relative
# "./js/i18n.js" resolves to "/<dir>/js/i18n.js" — a 404 that silently
# disabled translation on every page except the homepage.
def absolutize_script_src(tag: str) -> str:
    return re.sub(
        r'(src=["\'])[^"\']*/js/i18n\.js',
        r'\1/js/i18n.js',
        tag,
        flags=re.IGNORECASE,
    )


def translator_tag() -> str:
    """Runtime script tag for this deployment.

    The version string must come from the repository's own index.html — the
    single source of truth that also matches the service-worker precache
    entry. Hard-coding it here previously kept injecting an older runtime URL
    at deploy time, so returning visitors were served the stale cached
    injector even after a version bump in index.html.
    """
    index_path = SITE_ROOT / "index.html"
    try:
        match = re.search(
            r'<script\b[^>]*src=["\'][^"\']*/js/i18n\.js(?:\?[^"\']*)?["\'][^>]*>\s*</script\s*>',
            index_path.read_text(encoding="utf-8"),
            flags=re.IGNORECASE,
        )
        if match:
            return '  ' + absolutize_script_src(match.group(0).strip()) + '\n'
    except OSError:
        pass
    return TRANSLATOR_FALLBACK



ASSISTANT_BUTTON = """<button class="assistant-btn" id="assistant-btn" type="button" aria-label="Ask Insight Analytics AI" aria-expanded="false" title="Ask Insight Analytics AI"><i class="fas fa-sparkles" aria-hidden="true"></i><span class="assistant-btn-label">Ask AI</span></button>"""
ASSISTANT_SCRIPT = '  <script src="/js/assistant.js?v=1.0.0-groq-worker" defer></script>\\n'

def inject_assistant(html: str) -> str:
    """Restore the shared AI assistant button/runtime on pages with the site nav."""
    if 'id="assistant-btn"' not in html and "id='assistant-btn'" not in html:
        theme_button = re.compile(
            r'(<button\\b(?=[^>]*\\bid=[\"\\\']theme-toggle[\"\\\'])[^>]*>.*?</button\\s*>)',
            flags=re.IGNORECASE | re.DOTALL,
        )
        match = theme_button.search(html)
        if match:
            html = html[:match.end()] + "\\n        " + ASSISTANT_BUTTON + html[match.end():]

    if 'id="assistant-btn"' in html or "id='assistant-btn'" in html:
        script_pattern = re.compile(
            r'<script\\b[^>]*src=[\"\\\'][^\"\\\']*/js/assistant\\.js(?:\\?[^\"\\\']*)?[\"\\\'][^>]*>\\s*</script\\s*>',
            flags=re.IGNORECASE,
        )
        if script_pattern.search(html):
            html = script_pattern.sub(ASSISTANT_SCRIPT.strip(), html)
        else:
            close = re.search(r"</body\\s*>", html, flags=re.IGNORECASE)
            if close:
                html = html[:close.start()] + ASSISTANT_SCRIPT + html[close.start():]
    return html


def inject(path: Path, translator: str) -> bool:
    html = path.read_text(encoding="utf-8")
    original = html

    # Solutions Showcase keeps its original layout: inject the shared
    # translator only, with no status/notice element added to the page.
    is_solutions_showcase = "solutions-showcase" in path.relative_to(SITE_ROOT).parts

    script_pattern = re.compile(
        r'<script\b[^>]*src=["\'][^"\']*/js/i18n\.js(?:\?[^"\']*)?["\'][^>]*>\s*</script\s*>',
        flags=re.IGNORECASE,
    )

    if not is_solutions_showcase:
        html = inject_assistant(html)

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
        html = script_pattern.sub(absolutize_script_src(translator.strip()), html)
    else:
        close = re.search(r"</body\s*>", html, flags=re.IGNORECASE)
        if close:
            html = html[:close.start()] + translator + html[close.start():]
        else:
            html = html.rstrip() + "\n" + translator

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
    translator = translator_tag()
    changed = sum(1 for path in files if inject(path, translator))
    print(f"Site translation injection: {changed} updated / {len(files)} HTML pages checked")


if __name__ == "__main__":
    main()
