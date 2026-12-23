# Understub with Failstage

Understub answers every request from a spec, and [Failstage](https://failstage.com) then breaks one service at a time. A real staging outage can't change the result.

1. In Failstage, create a project with `http://localhost:4020` as an allowed origin, and an access token on its **Setup** page.
2. Set `FAILSTAGE_URL`, `FAILSTAGE_KEY` (the project's `pk_…` key) and `FAILSTAGE_TOKEN`.
3. Run `npm install`, `npx playwright install chromium` and `npm run outages`.

`site.js` stands in for your own app. To use real responses instead of a spec, set a `target`, record or import some traffic, and commit the `.understub` folder after checking it for private data. Leave `mode: mock` on in CI.

## GitHub Actions

```yaml
steps:
  - uses: actions/checkout@v6
  - uses: actions/setup-node@v6
    with: { node-version: 24 }
  - run: npm ci
  - run: npx playwright install --with-deps chromium
  - run: npx failstage run
    env:
      FAILSTAGE_URL: ${{ vars.FAILSTAGE_URL }}
      FAILSTAGE_KEY: ${{ vars.FAILSTAGE_KEY }}
      FAILSTAGE_TOKEN: ${{ secrets.FAILSTAGE_TOKEN }}
```
