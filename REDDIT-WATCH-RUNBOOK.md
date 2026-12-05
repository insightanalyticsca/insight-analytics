# Reddit Explosion Watch — Runbook (SOP)

Cron agent run. Execute this file top to bottom, exactly. Default outcome is
**no-action**: the strict gates below exist so that only a genuinely exploding,
business-relevant, fully verified story gets published. When in doubt, do not
publish — log and stop.

## 0. Environment facts (read first, every run)

- **Reddit blocks datacenter IPs** (403/429 on direct fetch). NEVER `curl`
  reddit.com / reddit APIs. Detect stories via **web search** and read coverage
  via WebFetch on non-Reddit pages.
- The git remote URL has an **embedded token**. NEVER print, echo, or log any
  remote URL. Always refer to the remote as `origin`.
- **NEVER force push.** If `git push` is rejected, run
  `git pull --rebase origin main`, resolve if needed, then push again.
- **`git add` explicit paths only** — never `git add .`, never `git add -A`.
  The allowed paths are listed in §5.
- Publish limits: **max 1 article per run, max 6 per day** (count today's
  publishes in the state file log before starting).
- **No invented facts.** Every number, quote, name and date in the article must
  come from a source you actually opened. If a figure cannot be verified, leave
  it out.

## 1. Load state

- Read `data/reddit-watch-state.json`.
  - `published[]` = permanent dedupe memory of slugs this watch has published.
  - `log[]` = run history, capped at 200 entries; count today's `decision:"published"`
    entries to enforce the daily cap.
- If the file is missing or corrupt, rebuild it: `published[]` from this
  watch's articles only (they carry the template's "Source Thread" block),
  otherwise start empty.

## 2. Detect candidate stories (web search)

Run 3–5 web searches with 24h recency, angles such as:

- `Reddit front page top post today <tech|finance|business keyword>`
- `site:reddit.com <topic> viral today`
- `reddit thread sparked <company|market|industry> news`
- Coverage queries once a candidate is found (the story must have leaked into
  mainstream coverage to pass verification anyway).

Source-adjacent subreddits that fit the site's beat: r/technology, r/Futurology,
r/wallstreetbets, r/stocks, r/investing, r/economics, r/supplychain,
r/manufacturing, r/dataengineering, r/MachineLearning, r/singularity,
r/business, r/LocalLLaMA.

## 3. Gates — ALL must pass

| Gate | Rule |
| --- | --- |
| G1 Recency | Story broke or is still exploding within the last 24 hours. |
| G2 Scale | ≥ 30,000 upvotes, OR equivalent cross-platform confirmation of Reddit-scale virality (multiple outlets reporting "a viral Reddit thread…"). |
| G3 Topic | **Tech / finance / business only** (AI, software, chips, markets, macro, supply chain, enterprise IT, labor economics of a specific industry). Reject: consumer products, celebrities, sports, politics-as-drama, gaming, memes, pure entertainment. |
| G4 Verification | The underlying facts are confirmed by **≥ 2 independent authoritative sources** you actually opened (Reuters, Bloomberg, FT, WSJ, CNBC, The Verge, TechCrunch, Ars Technica, official filings/announcements). Reddit screenshots and aggregator blogs do not count. |
| G5 Dedupe | The slug (and the story itself) must not already be covered: check `published[]`, `ls insights/` for a matching slug prefix, the homepage AI Insights list, and today's auto-blog output. |
| G6 Business angle | A genuine executive-grade analysis exists: P&L impact, strategy, market structure, valuation, supply chain, operations, governance. "Interesting internet drama" is not an angle — reject. |

Any gate fails → no-action (§7).

## 4. Write the article (only if all gates pass)

- ~600–900 words, analyst-grade executive briefing. Use the site's tone
  (crisp, direct, decision-oriented; no hype, no "🚀", no listicle filler).
- Structure: lead with what happened and why it matters to operators/investors;
  develop the mechanism (why it is happening); end with what to watch next and
  a clear takeaway. No "Conclusion" restatement paragraphs.
- Cite the verified sources inline with real links (`<a href="…" target="_blank" rel="noopener">`).
- No unverified numbers. Attribute every specific claim.
- Pick one category for the eyebrow/card, e.g. `Markets`, `AI Strategy`,
  `Supply Chain`, `Enterprise IT`, `Macro`.

## 5. Publish (deterministic path)

1. Build a payload JSON (title, bodyHtml, category, sourceUrl = the Reddit
   thread URL, sourceName = "Reddit — r/<sub>", keywords, dateStr) in
   `/tmp/reddit-watch-payload.json`. `bodyHtml` is `<p>`-wrapped HTML.
2. Run: `node .github/scripts/publish-post.mjs /tmp/reddit-watch-payload.json`
   - Expect four `✅` lines (article, card, sitemap, homepage). Any `FATAL`
     exit → stop, do not commit, investigate.
3. Update `data/reddit-watch-state.json`: add slug to `published[]`, append a
   log entry `{"at":"<ISO>","decision":"published","slug":"…","story":"…"}`,
   cap `log[]` at 200.
4. Commit ONLY these paths:
   - `insights/<slug>.html`
   - `insights/index.html`
   - `sitemap.xml`
   - `index.html`
   - `data/reddit-watch-state.json`
   - `REDDIT-WATCH-RUNBOOK.md` and `.github/scripts/publish-post.mjs` (only if changed)
   - Commit message: `reddit-watch: publish <slug>`
5. `git pull --rebase origin main` then `git push origin main` (re-try the
   pair once if the push is rejected by concurrent Actions commits).
6. Sanity check after push: `git rev-list --left-right --count HEAD...origin/main`
   must be `0 0`.

## 6. Homepage drift repair (if homepage list ever diverges)

`python3 scripts/sync-homepage-insights.py` rebuilds the homepage AI Insights
list from the real recency order of the insights grid (top 12). Verify
afterwards: homepage `<li>` slugs == insights-grid card slugs (first 12).
Include `index.html` in the commit if it changed.

## 7. No-action path (the normal outcome)

1. Update `data/reddit-watch-state.json`: set `lastRunAt`, append a log entry
   `{"at":"<ISO>","decision":"no-action","reason":"<one line: why>"}` (cap 200).
2. `git add data/reddit-watch-state.json` (+ `REDDIT-WATCH-RUNBOOK.md` /
   `.github/scripts/publish-post.mjs` if they changed), commit
   `reddit-watch(state): no-action <YYYY-MM-DD HH:MM>`, push (with the §5
   rebase-then-retry rule).
3. Stop. Report the decision and the reason in one line.

## 8. Recovery notes

- If `git pull --rebase` reports conflicts on generated files
  (insights/index.html, index.html, sitemap.xml): re-run
  `scripts/sync-homepage-insights.py` for the homepage, then
  `git add` the conflicted file(s) explicitly and continue the rebase.
- Never amend or rewrite published history; never rebase a pushed commit range
  other than pulling origin/main into local.
