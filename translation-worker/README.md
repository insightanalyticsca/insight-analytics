# Google Gemini translation Worker

A dedicated translation-only backend for Insight Analytics. It is separate from the existing Groq-powered AI chat/search.

- Base URL: `https://ia-google-translation.insight-analytics.workers.dev`
- Translation: `POST /translate`
- Locale detection: `GET /geo`
- Health check: `GET /health`
- Model: `gemini-3.5-flash-lite`

## One-time deployment

Add these three repository Actions secrets in GitHub:

1. `GEMINI_API_KEY` — create a key in Google AI Studio: https://aistudio.google.com/apikey
2. `CLOUDFLARE_API_TOKEN` — Cloudflare API token with permission to edit Workers.
3. `CLOUDFLARE_ACCOUNT_ID` — account ID that owns the existing `insight-analytics.workers.dev` namespace.

Then open **Actions → Deploy Google Translation Worker → Run workflow**. The workflow deploys this Worker and uploads the Gemini key as an encrypted Worker secret. The key is never stored in source code or browser JavaScript.

The workflow also runs when `translation-worker/` changes. Without all three secrets, it safely skips deployment.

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
  "provider": "google",
  "model": "gemini-3.5-flash-lite"
}
```

The Worker validates language, keys, count, and request size. It returns only translations for supplied keys. The browser retains its per-page/per-language cache.

## Local test

Create an untracked `.dev.vars` file in this directory:

```text
GEMINI_API_KEY="your-key"
```

Run from the repository root:

```sh
npx wrangler dev --config translation-worker/wrangler.toml
```

The Worker uses built-in Cloudflare Worker APIs and Google's HTTPS REST API. It has no runtime package dependencies.
