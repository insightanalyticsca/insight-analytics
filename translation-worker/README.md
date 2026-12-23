# MyMemory translation Worker

A dedicated translation-only backend for Insight Analytics. It is separate from the existing Groq-powered AI chat/search.

- Base URL: `https://ia-google-translation.insight-analytics.workers.dev`
- Translation: `POST /translate`
- Locale detection: `GET /geo`
- Health check: `GET /health`
- Provider: MyMemory Translation Memory + machine translation
- Contact email sent to MyMemory in the documented `de` parameter: `register@insight-analytics.ca`

## One-time deployment

The GitHub Actions workflow requires only these two repository secrets:

1. `CLOUDFLARE_API_TOKEN` — Cloudflare API token with permission to edit Workers.
2. `CLOUDFLARE_ACCOUNT_ID` — account ID that owns the existing `insight-analytics.workers.dev` namespace.

No Gemini or other translation API key is required. Open **Actions → Deploy MyMemory Translation Worker → Run workflow** to deploy manually. The workflow also runs when `translation-worker/` changes.

## Free usage allowance

MyMemory documents 5,000 characters/day for anonymous use and 50,000 characters/day when a valid contact email is supplied through `de`. The Worker sends the email above on each translation request. This is a shared provider allowance, not a per-visitor allowance. MyMemory may refuse further translations after the daily allowance is exhausted; the site then falls back to English.

Official limits: https://mymemory.translated.net/doc/usagelimits.php  
API specification: https://mymemory.translated.net/doc/spec.php

## API contract

Request:

```json
{
  "lang": "fr",
  "strings": {
    "nav.services": "Services",
    "hero.title": "AI Dashboards &amp; Data Pipelines"
  }
}
```

Response:

```json
{
  "translations": {
    "nav.services": "Services",
    "hero.title": "Tableaux de bord IA et pipelines de données"
  },
  "provider": "MyMemory",
  "model": "MyMemory Translation Memory + MT"
}
```

The Worker validates language, keys, count, and request size. It preserves supplied HTML tags and attributes, translates text nodes only, and splits text into UTF-8-safe chunks below MyMemory's 500-byte per-query limit. The browser retains its per-page/per-language cache.

## Local test

Run from the repository root:

```sh
npx wrangler dev --config translation-worker/wrangler.toml
```

The Worker uses built-in Cloudflare Worker APIs and MyMemory's HTTPS REST API. It has no runtime package dependencies.
