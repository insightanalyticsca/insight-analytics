# Cloudflare Workers AI translation Worker

A dedicated translation-only backend for Insight Analytics. It is separate from the existing Groq-powered AI chat/search.

- Base URL: `https://ia-google-translation.insight-analytics.workers.dev`
- Translation: `POST /translate`
- Locale detection: `GET /geo`
- Health check: `GET /health`
- Provider: Cloudflare Workers AI
- Model: `@cf/meta/m2m100-1.2b` (Meta multilingual many-to-many translation)

## Free usage

Cloudflare Workers AI includes a free allocation of 10,000 neurons per day on the Workers Free plan. The daily allocation resets at 00:00 UTC. On the Free plan, reaching the allocation stops further inference until the reset; it does not automatically bill overage. A paid Workers plan is required to use more than the daily free allocation.

The model is priced at 31,050 neurons per million input tokens and the same rate per million output tokens. Actual daily volume depends on the text being translated. Monitor usage in the Cloudflare Workers AI dashboard.

Official pricing: https://developers.cloudflare.com/workers-ai/platform/pricing/  
Model documentation: https://developers.cloudflare.com/workers-ai/models/m2m100-1.2b/

## One-time deployment

The GitHub Actions workflow requires only these two repository secrets:

1. `CLOUDFLARE_API_TOKEN` — Cloudflare API token with permission to edit Workers.
2. `CLOUDFLARE_ACCOUNT_ID` — account ID that owns the existing `insight-analytics.workers.dev` namespace.

The Worker AI binding is declared in `wrangler.toml`:

```toml
[ai]
binding = "AI"
```

No Gemini, MyMemory, or other external translation API key is required. The workflow deploys automatically when `translation-worker/` changes.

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
  "provider": "Cloudflare Workers AI",
  "model": "@cf/meta/m2m100-1.2b"
}
```

The Worker validates language, keys, count, and request size. It preserves supplied HTML tags and attributes, translates text nodes only, splits long text into UTF-8-safe chunks, and caches successful results at the Cloudflare edge. The model accepts ISO language codes; English is the source language and the requested locale is the target language.

The model supports the website's current target-language set, including Spanish, French, German, Portuguese, Russian, Chinese, Vietnamese, Japanese, Korean, Italian, Dutch, Polish, Turkish, Arabic, Hindi, Indonesian, Thai, Swedish, Danish, Norwegian, Finnish, Greek, Czech, Romanian, Ukrainian, Hebrew, Persian, Bengali, Filipino, and Malay.

## Local test

Run from the repository root:

```sh
npx wrangler dev --config translation-worker/wrangler.toml
```

Workers AI inference runs on Cloudflare's network, including when using Wrangler's remote binding during local development.
