# Colorado Conditions — colorado.jeffventures.org

A single-page dashboard showing, at a glance:

- **Roads to the resorts** — CDOT COtrip conditions, closures & chain /
  traction laws for I-70 (Eisenhower Tunnel, Vail Pass), US-40 (Berthoud
  Pass, Rabbit Ears Pass), CO-9 (Hoosier Pass), CO-82 (Glenwood Springs–
  Aspen; Independence Pass is noted separately — it closes for the winter
  while the Aspen approach stays open), US-285 (Kenosha, Poncha), US-50
  (Monarch Pass), US-160 (Wolf Creek Pass), US-550 (Molas, Red Mountain),
  CO-145 (Lizard Head, Telluride) and US-6 (Loveland Pass, the I-70
  alternate). Each road card also states the rule for passenger cars
  explicitly (chains required / Traction Law / road closed).
- **Resorts** — lift status (direct from the resort where available) +
  resort-reported snow (Alterra resorts) + 3-day snow forecast for 21
  resorts: the 6 Ikon resorts (Aspen Snowmass, Steamboat, Winter Park,
  Copper Mountain, Arapahoe Basin, Eldora), the 6 Epic resorts (Vail,
  Breckenridge, Keystone, Beaver Creek, Crested Butte, Telluride), the 5
  Indy resorts (Loveland, Powderhorn, Sunlight, Granby Ranch, Echo
  Mountain) and 4 independents (Monarch, Wolf Creek, Purgatory,
  Silverton Mountain). A pass filter (All / Ikon / Epic / Indy /
  Independent) with counts filters the resort grid; every card shows its
  pass badges, and every resort name links to its official site.
- **Weather** — today + next 6 days for Denver, Summit County, Aspen,
  Vail, Steamboat Springs, Telluride, Crested Butte, Winter Park, Eldora,
  Monarch, Wolf Creek, Purgatory, Sunlight, Powderhorn and Silverton.
  Headline snowfall from the National Weather Service; model range, snow
  level and day/night split from Open-Meteo. The same pass filter chips
  sit above the weather cards and share one selection with the resort
  grid: a place shows when any resort it serves is on the picked pass
  (Summit County serves five resorts; Winter Park serves Winter Park +
  Granby Ranch; Eldora serves Eldora + Echo Mountain; Denver is the
  gateway and shows under All only). Counts: All 15, Ikon 5, Epic 4,
  Indy 5, Independent 4. Pure client-side filtering — zero extra fetches.

Hosted entirely on the **Cloudflare Workers free tier** — no server, no keys,
no paid services. The Worker serves the page and fetches all the live data
server-side (which also avoids browser CORS problems).

## How it works

```
Browser ──► Worker (colorado.jeffventures.org)
              ├─ /api/conditions ──► CDOT COtrip events (1 statewide GeoJSON call)
              │                    ├─ Direct lift status: Alterra mtnpowder feed
              │                    │  (Steamboat, Winter Park, Arapahoe Basin —
              │                    │  also carries resort-reported snow),
              │                    │  POWDR JSON API (Copper Mountain, Eldora),
              │                    │  Vail status pages (Vail, Breckenridge,
              │                    │  Keystone, Beaver Creek, Crested Butte),
              │                    │  resort snow-report pages, parsed as HTML
              │                    │  (Monarch, Wolf Creek, Purgatory,
              │                    │  Granby Ranch, Telluride)
              │                    ├─ NWS grid forecast (15 places, headline snowfall)
              │                    └─ Open-Meteo multi-model forecast + hourly snow level
              └─ /* ──► static index.html from ./public
```

- `/api/conditions` is cached for **5 minutes** (Cache API + `Cache-Control`),
  so repeat visitors don't hammer the sources.
- One conditions call makes **~36 upstream fetches** (18 lift/status +
  1 CDOT + 15 NWS + 2 Open-Meteo), under the Workers free-tier limit of
  50 subrequests per request. Worst case with retries: 42 (one retry each
  for the Alterra and POWDR feeds, whose endpoints occasionally return an
  HTML error page or time out, plus one CDOT retry).
- Lift status comes direct from the resort where available (see table
  below). **Liftie is not used**: it is bot-blocked from the Worker
  (verified on the Tahoe site), so calling it would only burn subrequests.
  A resort no source can reach shows "Status unavailable" with a link to
  the resort site — the page never guesses open/closed.
- **Season passes:** each resort carries a `passes` array (`ikon` /
  `epic` / `indy`, or `[]` for no major pass), verified Dec 1, 2026
  against the official pass rosters (ikonpass.com, epicpass.com / Vail,
  indyskipass.com) and the resorts' own sites. Loveland is on the Indy
  Pass list; Telluride is an Epic partner (7 days on the full Epic Pass).
- **Resort-reported snow:** for the three Alterra resorts (Steamboat,
  Winter Park, Arapahoe Basin) the Worker parses the `SnowReport` from
  the mtnpowder feed it already fetches for lift status — base range, 24h
  new snow, storm total, season total and the resort's conditions text.
  Zero extra fetches. No verified snow source exists for the other
  resorts (POWDR has no snow endpoint; the Vail pages are Akamai-blocked;
  the HTML snow-report pages carry snow totals in prose but no stable
  fields to parse), so they show no snow line rather than a guess.
- The page auto-refreshes every 10 minutes. Without the Worker (e.g. the
  preview), it fetches the Open-Meteo forecast directly in the browser and
  shows labeled sample road data from Dec 1, 2026.

## Files

| File | What it is |
|---|---|
| `public/index.html` | The whole dashboard (HTML + CSS + JS, no framework) |
| `src/worker.js` | Worker: serves the page, aggregates `/api/conditions` |
| `wrangler.toml` | Worker name, entrypoint, static-assets config |
| `README.md` | This guide |
| `research/` | Live-verification harnesses + logs from the Dec 1, 2026 build |

## Deploy (Jeff — on your Cloudflare account)

### 1. Prerequisites

- A Cloudflare account with the **jeffventures.org** zone active on
  Cloudflare (DNS managed there).
- Node.js 18+ and npm on your Mac (`node -v` to check; install from
  https://nodejs.org if needed).

### 2. Deploy the Worker

```bash
cd ~/colorado-site          # wherever you put these files
npx wrangler login         # opens Cloudflare in your browser — approve it
npx wrangler deploy        # uploads the Worker + the page
```

First deploy gives you a `*.workers.dev` URL, e.g.
`https://colorado-conditions.<your-subdomain>.workers.dev`. Open it and
check that the page loads and `/api/conditions` returns JSON
(`https://<that-url>/api/conditions`).

### 3. Attach colorado.jeffventures.org

In the Cloudflare dashboard:

1. **Workers & Pages** → click **colorado-conditions** → **Settings** →
   **Domains** → **Add custom domain** → enter `colorado.jeffventures.org` →
   **Add domain**. Cloudflare creates the DNS record for you.
2. (Alternative: add a `CNAME` in **DNS → Records**: name `colorado`,
   target `colorado-conditions.<your-subdomain>.workers.dev`, proxied/on.)

Wait a minute for DNS, then open https://colorado.jeffventures.org. The lock
icon should show a valid certificate — Cloudflare issues it automatically.

### 4. Verify

- Page loads, "Live · via Cloudflare Worker" pill is green.
- Roads show CDOT badges (Open / Winter driving conditions / Chain law /
  Closed). I-70, US-40, CO-9, CO-82, US-285, US-50, US-160, US-550, CO-145,
  US-6.
- Resorts show lift counts for the 10 direct resorts (Steamboat, Winter
  Park, Arapahoe Basin, Copper, Eldora, Monarch, Wolf Creek, Purgatory,
  Granby Ranch, Telluride); the other 11 say "Status unavailable" instead
  of guessing.
- `/api/health` returns `{"ok": true, ...}`.

### 5. Updating later

Edit `public/index.html` or `src/worker.js`, then run
`npx wrangler deploy` again. That's it — no server to restart.

## Free-tier limits to know about

- **100,000 requests/day** on the Workers free tier. Each page load is
  ~2 requests (page + API call), and the API response is cached 5 minutes,
  so this site would need ~50k visitors/day to come close. No risk of a bill
  — Cloudflare doesn't charge overages on the free tier; requests past the
  limit just get an error page until the next day.
- **CPU time**: 10 ms per request on free tier (the aggregation is mostly
  waiting on upstream fetches, which don't count against CPU).
- **No Cron Triggers on free tier** — not needed; data is fetched on demand
  and cached.
- **No secrets/keys** — every source here is a free public feed.

## Data sources (all verified live Dec 1, 2026)

| Source | URL | What it gives | Notes |
|---|---|---|---|
| CDOT COtrip events | `https://api-511x-co.carsprogram.org/events/map-features?eventClassifications=roadClosures,roadReports,winterDriving,chainLaws` | Statewide GeoJSON of road closures, winter driving conditions, chain/traction laws and traffic incidents, with per-route tags | Free public feed, no key — the same feed the COtrip web app reads (layer config at `511.cotrip.org/configs/main.json`; endpoint shape `{layerApi}/map-features` confirmed in the app's JS bundle). One call covers all 10 roads. Only currently-effective events count (future/planned closures are ignored). CO-82: closures entirely east of lon −106.78 are the Independence Pass seasonal closure, shown as a note — the Glenwood Springs → Aspen stretch stays open |
| Alterra mtnpowder feed | `https://v4.mtnfeed.com/resorts/steamboat.json` (also `winter-park.json`, `arapahoe-basin.json`) → `https://mtnpowder.com/feed/v3.json` | Live lift status + resort-reported snow (base range, 24h, storm, season, conditions) for Steamboat, Winter Park, Arapahoe Basin | Two-step: the resort JSON hands out a bearer token + resort IDs (Steamboat [6], Winter Park [5], A-Basin [93]); the feed returns lifts with `StatusEnglish` and a `SnowReport`. No key. Verified live Dec 1: Steamboat 7/24, Winter Park 6/26, A-Basin 4/9 |
| POWDR JSON API | `https://api.coppercolorado.com/api/v1/dor/drupal/lifts` (same path on `api.eldora.com`) | Live lift status for Copper Mountain, Eldora | Plain JSON array of lifts with `status` (`open`/`closed`/…). No key. Verified live Dec 1: Copper 5/23, Eldora 2/10. POWDR has **no snow endpoint**, so no resort-reported snow for these two |
| Vail status pages | `https://www.vail.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx` (same path for Breckenridge, Keystone, Beaver Creek, Crested Butte) | Live lift status for the 5 Vail-owned resorts | The lift board is embedded JSON (`FR.TerrainStatusFeed`) in the page HTML; parsed server-side with string matching (no DOM in Workers). **Currently Akamai-blocked from datacenter fetches** (vail.com 403; the others return the 1,868-byte Akamai error page; keystone.com's .aspx path 404s on its new site), so the Vail 5 show "unavailable" — the fetcher stays in the code in case the Worker's egress works |
| Resort snow-report pages (HTML) | Monarch `skimonnarch.com/conditions/`, Wolf Creek `wolfcreekski.com/snow-report/`, Purgatory `purgatoryresort.com/snow-report/`, Granby Ranch `granbyranch.com/mountain-report/`, Telluride `tellurideskiresort.com/snow-report/` | Live lift status for those 5 resorts | Server-rendered pages, parsed with per-resort regexes in `src/worker.js` (`parseMonarch`, `parseWolfCreek`, `parsePurgatory`, `parseGranbyRanch`, `parseTelluride`). Verified live Dec 1, 2026 (Monarch 2/9, Wolf Creek 10 lifts open, Purgatory 3/12, Granby Ranch 3/6, Telluride 1/17). If a page's markup changes, its parser throws and the resort degrades to "unavailable" |
| Season-pass rosters | ikonpass.com, epicpass.com / Vail Resorts, indyskipass.com | Which of Ikon / Epic / Indy each resort is on, 2026-27 | Verified Dec 1, 2026. Ikon: Aspen Snowmass (7 days), Steamboat, Winter Park, Copper, Arapahoe Basin, Eldora. Epic: Vail, Breckenridge, Keystone, Beaver Creek, Crested Butte (Vail-owned) + Telluride (7-day partner). Indy: Loveland, Powderhorn, Sunlight, Granby Ranch, Echo Mountain (2 days each; sold out for 2026-27). Monarch, Wolf Creek, Purgatory, Silverton are independent. Static data in `src/worker.js` (`RESORTS[].passes`) |
| National Weather Service | `https://api.weather.gov/gridpoints/<office>/<x>,<y>` | Headline snowfall, temps, wind for the 15 places — human-adjusted forecasts on a 2.5 km grid | Free, no key; requires a `User-Agent` header. Grid points were resolved once via `/points/{lat},{lon}` and hardcoded in `src/worker.js` (`PLACES[].nws`); offices: BOU (Denver/Boulder), GJT (Grand Junction), PUB (Pueblo) |
| Open-Meteo | `https://api.open-meteo.com/v1/forecast` | 7-day multi-model forecast (best_match, GFS, ECMWF IFS, ICON) for all 36 locations + hourly snowfall/freezing level for the 15 places | Free, no key, CORS-enabled. The model spread gives the snowfall range; hourly data gives the snow level and day/night splits |
| Resort lift/run totals | Each resort's own published figures (see `src/worker.js` header) | Lift and trail counts shown on each card | Winter Park 23, Copper 24, A-Basin 9, Eldora 10, Vail 32, Breckenridge 35, Keystone 21, Beaver Creek 24, Crested Butte 15, Loveland 12, Wolf Creek 10 (colorado-guide.com table, Dec 1, 2026); Steamboat 24 / A-Basin 9 confirmed by the mtnpowder feed; Copper 23 / Eldora 10 confirmed by the POWDR API; Monarch 9/80, Purgatory 12/115, Telluride 17/149 from the resorts' own snow-report pages; Granby Ranch 6 from its mountain-report page; Aspen Snowmass 41/366 per OnTheSnow + Weather Company |

## Known gaps (Dec 1, 2026)

- **No direct lift source for 11 of 21 resorts.** Aspen Snowmass, Loveland,
  Powderhorn, Sunlight, Echo Mountain and Silverton have no fetchable lift
  feed: Aspen's and Loveland's snow-report pages are JS-rendered (no lift
  numbers in the HTML), Powderhorn's conditions page lists runs but no
  lifts, Sunlight's site returns a 403 bot-check page, Echo Mountain's
  site redirects to a placeholder, and Silverton's snow-report page has
  snowfall numbers but no lift data. The 5 Vail resorts are Akamai-blocked
  from datacenter fetches. All 11 show "Status unavailable" with a link to
  the resort site — never a guess. If any of these publish a JSON feed or
  server-rendered status page later, add a parser in `src/worker.js`.
- **No live chain-law observation yet.** No chain/traction law was active
  anywhere in Colorado when the feed was verified Dec 1, so the chain-law
  badge path is code-reviewed but not live-tested. It keys off the feed's
  `chainLaws` classification and "chain law"/"traction law" tooltip text;
  check it during the next storm.
- **No parking info.** Unlike the Tahoe site, this build does not track
  parking reservations. Several Colorado resorts have paid/reserved
  parking on peak days — a possible follow-up if Jeff wants it.
- **CDOT feed is one 1.3 MB GeoJSON call.** Fine on the free tier (cached
  5 min), but if CDOT ever rate-limits the Worker, the roads section
  degrades to "Status unavailable" with COtrip links.

## Troubleshooting

- **Page loads but roads say "Status unavailable"**: check
  `/api/conditions` in your browser. If it 502s, an upstream source is down
  (usually CDOT or NWS). The page keeps working off the other sources.
- **Resort lift status always unavailable**: the direct source (if the
  resort has one) is likely failing, or a resort page's markup changed.
  Open the resort's snow-report URL from the table above in your browser —
  if the numbers are there but the Worker can't see them, the parser needs
  updating in `src/worker.js`.
- **Custom domain shows a Cloudflare error**: DNS can take a few minutes.
  Check **DNS → Records** for the `colorado` record and that the Worker has
  the custom domain attached under **Settings → Domains**.
- **`wrangler deploy` fails on the assets binding**: make sure your wrangler
  is recent (`npx wrangler --version`, want 3.x+). `npm i -g wrangler` to
  upgrade.

## Support

[🦋 Follow on Bluesky](https://bsky.app/profile/jeffventures.bsky.social) · [☕ Buy me a coffee](https://buymeacoffee.com/jeffventures)
