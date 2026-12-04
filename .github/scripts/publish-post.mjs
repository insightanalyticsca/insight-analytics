#!/usr/bin/env node
/**
 * publish-post.mjs — Deterministic single-article publisher
 *
 * Used by the Reddit-explosion watch (sandbox cron agent turns) to publish a
 * fully-written article into the site without hand-editing big files.
 *
 * Usage:
 *   node .github/scripts/publish-post.mjs <payload.json> [--out DIR]
 *
 * payload.json fields:
 *   title      (required) article headline
 *   bodyHtml   (required) article body as HTML (<p> paragraphs, <strong> etc.)
 *   category   (required) executive category for the eyebrow + card
 *   sourceUrl  (required) canonical source URL (the Reddit thread)
 *   sourceName (required) display name, e.g. "Reddit — r/supplychain"
 *   keywords   (optional) comma string for meta keywords
 *   dateStr    (optional) ISO date, defaults to today
 *
 * --out DIR: write into a scratch copy (testing) instead of the repo root.
 *
 * Mechanically mirrors auto-blog.mjs: same template (incl. the
 * "Analyst-grade executive briefings" subheader), card inserted at the TOP
 * of <div class="insights-grid" id="insights-list">, sitemap entry appended.
 *
 * This script only writes files — it does NOT git commit/push; the caller
 * handles git. It never prints the git remote (a token is embedded in it).
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import { argv } from 'process';

const SITE_URL = 'https://insight-analytics.ca';
const NOW = new Date();
const ISO_NOW = NOW.toISOString();

// ── CLI ─────────────────────────────────────────────────────────────────
const args = argv.slice(2);
let outDir = null;
const outFlag = args.indexOf('--out');
if (outFlag >= 0) {
  outDir = resolve(args[outFlag + 1]);
  args.splice(outFlag, 2);
}
const payloadPath = args[0];
if (!payloadPath) {
  console.error('usage: node publish-post.mjs <payload.json> [--out DIR]');
  process.exit(2);
}
const REPO_ROOT = outDir || process.cwd();

// ── Helpers (identical to auto-blog.mjs) ──────────────────────────────────
function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}
function slugify(text) {
  return decodeEntities(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 120);
}
function escHtml(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escAttr(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }

// ── Load payload ────────────────────────────────────────────────────────
let p;
try {
  p = JSON.parse(readFileSync(payloadPath, 'utf-8'));
} catch (e) {
  console.error('FATAL: cannot read payload ' + payloadPath + ': ' + e.message);
  process.exit(2);
}

for (const field of ['title', 'bodyHtml', 'category', 'sourceUrl', 'sourceName']) {
  if (!p[field] || !String(p[field]).trim()) {
    console.error('FATAL: payload missing required field "' + field + '"');
    process.exit(2);
  }
}

const cleanTitle = decodeEntities(String(p.title).trim());
const slug = slugify(cleanTitle);
if (slug.length < 5) {
  console.error('FATAL: slug too short ("' + slug + '") — title not usable');
  process.exit(2);
}

const articlePath = join(REPO_ROOT, 'insights', slug + '.html');
if (existsSync(articlePath)) {
  console.error('FATAL: insights/' + slug + '.html already exists — refusing to overwrite (duplicate story?)');
  process.exit(3);
}

const dateStr = p.dateStr || ISO_NOW.split('T')[0];
const bodyHtml = String(p.bodyHtml).trim();
const words = bodyHtml.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
const readTime = Math.max(3, Math.ceil(words / 200));
const keywords = p.keywords || 'CEO insights, executive analysis, reddit trends, profitability, ROI, markets, supply chain, ' + cleanTitle.split(/\s+/).slice(0, 5).join(', ').toLowerCase();

// ── Article HTML (same template as auto-blog.mjs) ────────────────────────
const sourceAttribution = `
    <div class="article-source">
      <div class="article-source-label"><i class="fas fa-link"></i> Source Thread</div>
      <a href="${escAttr(String(p.sourceUrl))}" target="_blank" rel="noopener">${escHtml(String(p.sourceName))} <i class="fas fa-external-link-alt" style="font-size:0.8em"></i></a>
    </div>`;

const postHTML = `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<meta name="theme-color" content="#1E3A8A" media="(prefers-color-scheme: light)" />
<meta name="theme-color" content="#0F172A" media="(prefers-color-scheme: dark)" />
<title>${escHtml(cleanTitle)} | Insight Analytics</title>
<meta name="description" content="${escAttr(bodyHtml.replace(/<[^>]+>/g, "").slice(0, 155))}" />
<meta name="keywords" content="${escAttr(keywords)}" />
<meta name="author" content="Insight Analytics" />
<meta name="robots" content="index, follow, max-image-preview:large" />
<link rel="canonical" href="${SITE_URL}/insights/${slug}" />
<link rel="icon" type="image/png" sizes="32x32" href="../icons/favicon-32.png" />
<link rel="apple-touch-icon" sizes="180x180" href="../icons/apple-touch-icon.png" />
<meta property="og:type" content="article" />
<meta property="og:title" content="${escAttr(cleanTitle)}" />
<meta property="og:description" content="${escAttr(bodyHtml.replace(/<[^>]+>/g, "").slice(0, 155))}" />
<meta property="og:url" content="${SITE_URL}/insights/${slug}" />
<meta property="og:site_name" content="Insight Analytics" />
<meta property="article:published_time" content="${ISO_NOW}" />
<meta property="article:author" content="Insight Analytics" />
<meta property="article:section" content="${escAttr(String(p.category))}" />
<meta name="twitter:card" content="summary" />
<meta name="twitter:title" content="${escAttr(cleanTitle)}" />
<meta name="twitter:description" content="${escAttr(bodyHtml.replace(/<[^>]+>/g, "").slice(0, 155))}" />
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"Article","headline":${JSON.stringify(cleanTitle)},"description":${JSON.stringify(bodyHtml.slice(0,155))},"author":{"@type":"Organization","name":"Insight Analytics","url":"${SITE_URL}/"},"publisher":{"@type":"Organization","name":"Insight Analytics","logo":{"@type":"ImageObject","url":"${SITE_URL}/icons/icon-512.png"}},"datePublished":"${dateStr}","dateModified":"${dateStr}","mainEntityOfPage":{"@type":"WebPage","@id":"${SITE_URL}/insights/${slug}"},"articleSection":${JSON.stringify(String(p.category))},"keywords":${JSON.stringify(keywords.split(',').map(k=>k.trim()))}}
</script>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet" />
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css" crossorigin="anonymous" referrerpolicy="no-referrer" />
<link rel="stylesheet" href="../css/styles.css" />
<style>html{scroll-snap-type:none!important}.article-hero{padding:calc(var(--nav-h) + 60px) 0 40px;text-align:center;background:linear-gradient(180deg,rgba(99,102,241,0.04) 0%,transparent 100%);border-bottom:1px solid var(--border)}.article-eyebrow{font-family:var(--font-head);font-size:.72rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--accent);margin-bottom:16px}.article-hero h1{font-size:clamp(1.8rem,5vw,2.6rem);font-weight:800;letter-spacing:-.02em;line-height:1.15;margin-bottom:20px}.article-meta{font-size:.85rem;color:var(--text-muted);display:flex;align-items:center;justify-content:center;gap:12px;flex-wrap:wrap}.article-meta .sep{opacity:.4}.article-body{max-width:720px;margin:0 auto;padding:48px 24px 64px}.article-body p{font-size:1.06rem;line-height:1.75;margin-bottom:24px;color:var(--text)}.article-body strong{font-weight:700}.article-back{display:inline-flex;align-items:center;gap:8px;font-family:var(--font-head);font-size:.88rem;font-weight:600;color:var(--text-muted);text-decoration:none;margin-bottom:32px}.article-back:hover{color:var(--accent)}.article-source{margin:32px 0;padding:20px;border-radius:12px;background:linear-gradient(135deg,rgba(99,102,241,0.06),rgba(6,182,212,0.04));border:1px solid var(--border)}.article-source-label{font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--accent);margin-bottom:8px}.article-source a{color:var(--accent);text-decoration:none;font-weight:600;word-break:break-all}</style>
</head>
<body>
<header class="navbar" id="navbar">
<div class="nav-inner">
<a href="${SITE_URL}/" class="brand"><span class="brand-mark"><svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="iaGrad" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#e0f7fa"/><stop offset="30%" stop-color="#80deea"/><stop offset="60%" stop-color="#00bcd4"/><stop offset="100%" stop-color="#0288d1"/></linearGradient></defs><rect x="2" y="8" width="16" height="84" fill="url(#iaGrad)"/><polygon points="21,92 34,92 60,8 47,8" fill="url(#iaGrad)"/><polygon points="85,92 98,92 73,8 60,8" fill="url(#iaGrad)"/></svg></span><span class="brand-name">Insight <b>Analytics</b></span></a>
<nav class="nav-links"><a href="${SITE_URL}/#services" class="nav-link">Services</a><a href="${SITE_URL}/#dashboard" class="nav-link">Dashboard</a><a href="${SITE_URL}/#cases" class="nav-link">Case Studies</a><a href="/demos/" class="nav-link">Live Demos</a><a href="/solutions-showcase/" class="nav-link">Solutions Showcase</a><a href="/insights/" class="nav-link">AI Insights</a><a href="/faq/" class="nav-link">FAQ</a><a href="${SITE_URL}/#contact" class="nav-link">Contact</a></nav>
<div class="nav-actions"><button class="theme-toggle" id="theme-toggle" type="button" aria-label="Toggle theme" title="Toggle theme">
          <i class="fas fa-sun" id="theme-icon" aria-hidden="true"></i><span class="theme-label" id="theme-label">Light</span>
        </button><a href="${SITE_URL}/#contact" class="btn btn-primary nav-cta"><i class="fas fa-calendar-check"></i> Book a Demo</a><button class="menu-toggle" id="menu-toggle" type="button" aria-label="Open menu" aria-expanded="false" aria-controls="mobile-menu"><span class="menu-toggle-bars" aria-hidden="true"><span></span></span></button></div>
</div>
</header>
<div class="mobile-menu" id="mobile-menu" role="menu" aria-label="Mobile navigation">
    <a href="${SITE_URL}/#services" class="nav-link" role="menuitem">Services</a>
    <a href="${SITE_URL}/#dashboard" class="nav-link" role="menuitem">Dashboard</a>
    <a href="${SITE_URL}/#cases" class="nav-link" role="menuitem">Case Studies</a>
    <a href="/demos/" class="nav-link" role="menuitem">Live Demos</a>
    <a href="/solutions-showcase/" class="nav-link" role="menuitem">Solutions Showcase</a>
    <a href="/insights/" class="nav-link" role="menuitem">AI Insights</a>
    <a href="/faq/" class="nav-link" role="menuitem">FAQ</a>
    <a href="${SITE_URL}/#contact" class="nav-link" role="menuitem">Contact</a>
    <a href="${SITE_URL}/#contact" class="btn btn-primary"><i class="fas fa-calendar-check"></i> Book a Demo</a>
  </div>
<main>
<section class="article-hero">
<div class="container">
<div class="article-eyebrow">${escHtml(String(p.category))}</div>
<h1>${escHtml(cleanTitle)}</h1>
<div class="article-meta"><span>Insight Analytics</span><span class="sep">·</span><span>${new Date(dateStr).toLocaleDateString("en-US", {month:"short",day:"numeric",year:"numeric"})}</span><span class="sep">·</span><span>${readTime} min read</span></div>
<div style="margin-top:14px;font-size:.8rem;color:var(--text-muted);line-height:1.5"><div style="margin-bottom:6px"><a href="/insights/" style="color:var(--accent);text-decoration:none;font-weight:600">Part of the AI Insights series</a> — analyst-grade executive briefings on AI implementation, governance, markets & supply chain, sourced from Gartner, McKinsey, BCG, HBR and NSA advisories.</div><div>Brought to you by <a href="https://insight-analytics.ca/" style="color:var(--accent);text-decoration:none;font-weight:600">Insight Analytics</a> — executive advisory in data, AI dashboards & supply-chain automation.</div></div>
</div>
</section>
<section class="article-body" style="max-width:720px;margin:0 auto;padding:48px 24px 64px;">
<a href="/insights/" class="article-back"><i class="fas fa-arrow-left"></i> All Insights</a>
${bodyHtml}
${sourceAttribution}
</section>
</main>
<footer style="padding:32px 24px;text-align:center;border-top:1px solid var(--border);">
<a href="/insights/" style="font-size:0.88rem;color:var(--text-muted);text-decoration:none;">← Back to all insights</a>
</footer>


<script src="../js/app.js?v=5.62.0-beacon" defer></script>
<script>document.write('<script defer src="/js/ai-search.js?v='+Date.now()+'"><\/script>');</script>
<script src="/js/sw-register.js?v=4.98.0" defer></script>
</body>
</html>`;

writeFileSync(articlePath, postHTML);
console.log('✅ wrote insights/' + slug + '.html (' + words + ' words, ' + readTime + ' min read)');

// ── Insert card at TOP of the insights grid ────────────────────────────
const indexPath = join(REPO_ROOT, 'insights', 'index.html');
let indexHTML = readFileSync(indexPath, 'utf-8');
const gridMarker = '<div class="insights-grid" id="insights-list">';
const gridIdx = indexHTML.indexOf(gridMarker);
if (gridIdx < 0) {
  console.error('FATAL: insights-grid marker not found in insights/index.html — card NOT inserted (article file was written; investigate before committing)');
  process.exit(4);
}
if (indexHTML.indexOf('"/insights/' + slug + '"') >= 0) {
  console.error('FATAL: card for /insights/' + slug + ' already present in index — duplicate');
  process.exit(3);
}
const dateFormatted = new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const sourceLine = `
    <div class="card-source" style="margin-top:8px;font-size:0.78rem;color:var(--muted,#94a3b8);font-weight:500;">${escHtml(String(p.sourceName))}</div>`;
const card = `    <a href="/insights/${slug}" class="insight-card">
      <div class="card-eyebrow">${escHtml(String(p.category))}</div>
      <h2>${escHtml(cleanTitle.replace(/&#8217;/g, "'").replace(/&#8216;/g, "'").replace(/&amp;/g, '&').replace(/&#8211;/g, '-'))}</h2>
      <p>AI-generated executive analysis. ${readTime} min read.</p>
      <div class="card-meta">
        <span>Insight Analytics</span>
        <span class="sep">·</span>
        <span>${dateFormatted}</span>
        <span class="sep">·</span>
        <span>${readTime} min read</span>
      </div>${sourceLine}
    </a>
`;
const insertPos = gridIdx + gridMarker.length;
indexHTML = indexHTML.slice(0, insertPos) + card + indexHTML.slice(insertPos);
writeFileSync(indexPath, indexHTML);
console.log('✅ card inserted at top of insights-grid in insights/index.html');

// ── Append sitemap entry ────────────────────────────────────────────────
const sitemapPath = join(REPO_ROOT, 'sitemap.xml');
let sitemap = readFileSync(sitemapPath, 'utf-8');
if (sitemap.indexOf('/insights/' + slug + '<') >= 0) {
  console.error('FATAL: sitemap already contains /insights/' + slug + ' — duplicate');
  process.exit(3);
}
const newUrl = `  <url>
    <loc>${SITE_URL}/insights/${slug}</loc>
    <lastmod>${dateStr}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.8</priority>
  </url>
`;
sitemap = sitemap.replace('</urlset>', newUrl + '</urlset>');
writeFileSync(sitemapPath, sitemap);
console.log('✅ sitemap.xml updated');

// ── Insert entry at TOP of homepage "AI Insights" segment ───────────────
// The homepage has a collapsible, crawlable #seo-insights <ul> listing the
// latest articles (capped at 12). Insert the new one first; trim overflow.
const homepagePath = join(REPO_ROOT, 'index.html');
let homeHTML = readFileSync(homepagePath, 'utf-8');
const seoDiv = '<div id="seo-insights"';
const seoIdx = homeHTML.indexOf(seoDiv);
const ulMarker = '<ul style="margin:8px 0 0;padding-left:20px;line-height:1.6">';
const ulIdx = homeHTML.indexOf(ulMarker, seoIdx >= 0 ? seoIdx : 0);
if (seoIdx < 0 || ulIdx < 0) {
  console.error('FATAL: homepage seo-insights list not found in index.html — homepage NOT updated (article + card were written; investigate before committing)');
  process.exit(4);
}
if (homeHTML.indexOf('href="/insights/' + slug + '"', seoIdx) >= 0) {
  console.error('FATAL: homepage seo-insights already links /insights/' + slug + ' — duplicate');
  process.exit(3);
}
// Excerpt: plain text of the body, word-boundary truncated ~140 chars.
const plainExcerpt = decodeEntities(bodyHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
let excerpt = plainExcerpt.slice(0, 140);
const cut = excerpt.lastIndexOf(' ');
if (cut > 60) excerpt = excerpt.slice(0, cut);
const homeLi = `<li><a href="/insights/${slug}">${escHtml(cleanTitle)}</a> — ${escHtml(String(p.category))}. ${escHtml(excerpt)}</li>\n`;
homeHTML = homeHTML.slice(0, ulIdx + ulMarker.length) + '\n' + homeLi + homeHTML.slice(ulIdx + ulMarker.length);
// Cap the list at 12 entries: drop oldest overflow from the end of the ul.
const ulStart = homeHTML.indexOf(ulMarker, seoIdx) + ulMarker.length;
const ulEnd = homeHTML.indexOf('</ul>', ulStart);
let listSeg = homeHTML.slice(ulStart, ulEnd);
const liCount = (listSeg.match(/<li>/g) || []).length;
if (liCount > 12) {
  const lis = listSeg.split(/(?=<li>)/).filter(s => s.includes('<li>'));
  listSeg = lis.slice(0, 12).join('');
}
homeHTML = homeHTML.slice(0, ulStart) + listSeg + homeHTML.slice(ulEnd);
writeFileSync(homepagePath, homeHTML);
console.log('✅ homepage index.html seo-insights: entry inserted at top (' + liCount + ' entries after trim)');

console.log('\nDONE ' + JSON.stringify({ slug, title: cleanTitle, category: p.category, source: p.sourceName, words, readTime }));
