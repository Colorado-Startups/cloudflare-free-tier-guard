# cloudflare-free-tier-guard

Instructions for every coding agent working in this repository. Claude Code reads this file through `CLAUDE.md`.

```mermaid
flowchart LR
  C["Board #57 Card / Issue"] --> B["Branch"] --> T["Checks + DCO -s"] --> P["Draft PR -> Ready"] --> CI["CI + workerd + secret-scan"] --> R["Fresh review at head SHA"] --> M["Squash merge at SHA"]
```

| Topic | Rule |
| --- | --- |
| What this repo is | Standalone Apache-2.0 library (`@colorado-startups/cloudflare-free-tier-guard`) for keeping startups strictly inside `$0` Cloudflare Free Tier and Resend free-tier limits |
| Scope boundary | Reusable `$0` guardrail plumbing only. Zero product branding, zero Hero Agent onboarding code, zero auth/Passkey/OAuth issuance (lives in `post-quantum-encrypted-logins`) |
| Runtime purity | Zero runtime dependencies, zero `node:*` imports, zero `process.` or `Buffer.` usage in `packages/**/*.ts` |
| Build and test | `npm run check:dashes`, `npm run typecheck`, `npm run build`, `npm run test:unit`, `npm run test:worker`, `npm run check:pack` |
| Shipping | Branch from `main`, commit with `-s` (DCO), push, open a draft PR, mark ready, pass CI and `secret-scan`, get one fresh independent exact-SHA review, and squash-merge with `--match-head-commit <sha>`. Never push to `main` or force-push |
| Tracking | Roadmap cards live on [Board #57](https://github.com/orgs/Colorado-Startups/projects/57) (`Card: PVTI_...`). Bugs and small fixes live in GitHub Issues (`Closes #N`) |
| Public repo | Zero private names, local paths, real Cloudflare account IDs, real D1 database IDs, or key names/values |
| Writing | Diagrams and tables first. Plain, direct sentences. No em dashes or spaced en dashes |
