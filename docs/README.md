# CAIPE (Community AI Platform Engineering) Documentation Website

This website is built using [Docusaurus](https://docusaurus.io/), a modern static website generator.

## Installation

```bash
npm install
```

## Local Development with auto-reload

> **Note:** This site will auto-reload on new changes

```bash
npm run start
```

This command starts a local development server and opens up a browser window. Most changes are reflected live without having to restart the server.

## Build Static Site

```bash
npm run build
```

This command generates static content into the `build` directory and can be served using any static contents hosting service.

## Serve Static Site

```bash
npm run serve
```

## Deployment with Github Actions

[![Publish Docs](https://github.com/caipe-io/ai-platform-engineering/actions/workflows/publish-gh-pages.yml/badge.svg)](https://github.com/caipe-io/ai-platform-engineering/actions/workflows/publish-gh-pages.yml)

## Website analytics

- Use the GA4 web stream provisioned by CNCF for the public site. See the [CNCF analytics guidance](https://contribute.cncf.io/techdocs/analytics/).
- Before enabling collection, turn off Enhanced Measurement for the stream. The site sends page views itself with query strings and fragments removed, including on client-side navigation. Keep advertising integrations disabled, email redaction enabled, and retention at the minimum approved by CNCF for this property.
- Set the GitHub Actions repository variable `CAIPE_DOCS_GA_MEASUREMENT_ID` to the stream's public measurement ID and run the Pages publication workflow from `main`. An unset variable disables analytics on the next deployment. The tag loads only on the canonical site after the visitor allows analytics.
- After deployment, use a fresh browser profile to verify that Google receives zero requests before consent and after decline or withdrawal. After allowing analytics, confirm one `page_view` per page in GA4 DebugView or Realtime.

## Foundation branding

- The homepage uses the Sandbox statement from the [CNCF website guidelines](https://github.com/cncf/foundation/blob/main/policies-guidance/website-guidelines.md).
- An “A CNCF Sandbox Project” badge with the official CNCF icon appears directly below the homepage headline and opens CAIPE's landscape entry.
- The shared footer carries the LF Projects copyright and policy link.
- Official, unmodified logos are served locally from `static/img/foundation/`:
  - CNCF [color](https://github.com/cncf/artwork/blob/main/other/cncf/horizontal/color/cncf-color.svg) and [white](https://github.com/cncf/artwork/blob/main/other/cncf/horizontal/white/cncf-white.svg) variants for light and dark themes.
  - CNCF [white icon](https://github.com/cncf/artwork/blob/main/other/cncf/icon/white/cncf-icon-white.svg) for the hero badge.
  - Linux Foundation [stacked white logo](https://www.linuxfoundation.org/hubfs/lf-stacked-white.svg) for the dark footer.
- Preserve logo proportions, colors, and clear space when updating the layout. See the [CNCF](https://www.cncf.io/brand-guidelines/) and [Linux Foundation](https://www.linuxfoundation.org/brand-guidelines) brand guidelines.
