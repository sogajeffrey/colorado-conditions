/**
 * colorado.jeffventures.org — Cloudflare Worker
 *
 * Serves the Colorado conditions dashboard (static files from ./public via the
 * ASSETS binding) and provides /api/conditions, which aggregates live data:
 *   - CDOT COtrip events feed (api-511x-co.carsprogram.org/events/map-features)
 *     — one statewide GeoJSON call covering road closures, winter driving
 *     conditions, chain/traction laws and traffic incidents for I-70, US-40,
 *     CO-9, CO-82, US-285, US-50, US-160, US-550, CO-145 and US-6. The feed
 *     is the same public feed the COtrip web app itself reads (layer config
 *     at 511.cotrip.org/configs/main.json; endpoint shape confirmed in the
 *     app's JS bundle: {layerApi}/map-features?eventClassifications=...).
 *     No key. Future/planned events (startTime in the future) are ignored;
 *     only currently-effective events drive a road's badge.
 *   - Lift status: direct from the resort where available — Steamboat,
 *     Winter Park and Arapahoe Basin via Alterra's mtnpowder feed, Copper
 *     Mountain and Eldora via POWDR's JSON API, and Monarch, Wolf Creek,
 *     Purgatory, Granby Ranch and Telluride via each resort's own
 *     server-rendered snow-report page. Vail, Breckenridge, Keystone,
 *     Beaver Creek and Crested Butte use Vail's own status pages
 *     (FR.TerrainStatusFeed JSON) — Akamai-blocked from datacenter fetches
 *     (403 / 1,868-byte error page), so they show "unavailable" until the
 *     Worker's egress works; the fetcher stays in the code. Aspen Snowmass,
 *     Loveland, Powderhorn, Sunlight, Echo Mountain and Silverton have no
 *     fetchable direct source (JS-rendered pages, bot checks, or no lift
 *     data on the page) and show "Status unavailable" with a link to the
 *     resort site. Liftie is NOT used: it is bot-blocked from the Worker
 *     (verified on the Tahoe site), so calling it would only burn
 *     subrequests. Failures degrade to "status unavailable", never a guess.
 *   - Forecast: NWS (api.weather.gov) snowfall/temps/wind for the 15 places
 *     (human-adjusted, 2.5 km grid) as the headline, plus Open-Meteo
 *     multi-model (best_match, GFS, ECMWF IFS, ICON) for the snowfall range,
 *     snow level and day/night splits, 7 days, for all 36 locations.
 *   - Season passes per resort (ikon/epic/indy), verified Dec 1, 2026
 *     against the official pass rosters (ikonpass.com, epicpass.com /
 *     Vail, indyskipass.com) and the resorts' own sites. Loveland is on
 *     the Indy Pass list (2 days; sold out for 2026-27). Telluride is an
 *     Epic partner (7 days on the full Epic Pass). Monarch, Wolf Creek,
 *     Purgatory and Silverton are independent (no Ikon/Epic/Indy).
 *   - Resort-reported snow (base range, 24h, storm, season, conditions)
 *     parsed from the Alterra mtnpowder SnowReport for Steamboat, Winter
 *     Park and Arapahoe Basin — zero extra fetches, it rides on the
 *     lift-status call. No verified snow source exists for the other
 *     resorts (POWDR has no snow endpoint; the Vail pages are
 *     Akamai-blocked; the HTML snow-report pages carry snow totals in
 *     prose but no stable fields to parse), so they get no snow line
 *     rather than a guess.
 *
 * No API keys. Response is cached 5 minutes (Cache API + Cache-Control).
 * Free-tier budget: one /api/conditions call makes ~36 upstream fetches
 * (18 lift/status + 1 CDOT + 15 NWS + 2 Open-Meteo), under the 50
 * subrequest/request limit. Worst case with retries: 36 + 5 (Alterra/POWDR
 * retry once each) + 1 (CDOT retry) = 42, still under 50.
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CACHE_TTL_SECONDS = 300;

/* Resort metadata. Lifts totals: Winter Park 23, Copper 24, A-Basin 9,
   Eldora 10, Vail 32, Breckenridge 35, Keystone 21, Beaver Creek 24,
   Crested Butte 15, Loveland 12, Wolf Creek 10 (colorado-guide.com table,
   Dec 1, 2026, sourced from each resort's own site); Steamboat 24 and
   A-Basin 9 confirmed by the mtnpowder feed itself; Copper 23 and Eldora
   10 confirmed by the POWDR API; Monarch 9 / 80 trails, Purgatory 12 /
   115 trails and Telluride 17 lifts / 149 trails from each resort's own
   snow-report page (live Dec 1, 2026); Granby Ranch 6 lifts from its
   mountain-report page; Aspen Snowmass 41 lifts / 366 trails per
   OnTheSnow + Weather Company (resort's own pages are JS-rendered).
   Runs totals are the resorts' published trail counts. `direct` marks the
   10 resorts with a direct lift source; the other 11 have none and show
   "Status unavailable". `passes` is the resort's 2026-27 multi-resort pass
   affiliation, verified Dec 1, 2026 against the official pass rosters
   (see header comment). All 21 site URLs were fetched live Dec 1, 2026
   and return 200 (Keystone's terrain-status path 404s on its new site —
   the Epic fetcher degrades gracefully). */
const RESORTS = [
  { name: 'Aspen Snowmass',   slug: 'aspen',       lat: 39.19, lon: -106.82, site: 'https://www.aspensnowmass.com/',        lifts: 41, runs: 366, passes: ['ikon'] },
  { name: 'Steamboat',        slug: 'steamboat',   lat: 40.46, lon: -107.01, site: 'https://www.steamboat.com/',             lifts: 24, runs: 169, passes: ['ikon'], direct: { kind: 'alterra', feedUrl: 'https://v4.mtnfeed.com/resorts/steamboat.json' } },
  { name: 'Winter Park',      slug: 'winterpark',  lat: 39.89, lon: -105.76, site: 'https://www.winterparkresort.com/',      lifts: 23, runs: 166, passes: ['ikon'], direct: { kind: 'alterra', feedUrl: 'https://v4.mtnfeed.com/resorts/winter-park.json' } },
  { name: 'Copper Mountain',  slug: 'copper',      lat: 39.50, lon: -106.15, site: 'https://www.coppercolorado.com/',        lifts: 24, runs: 155, passes: ['ikon'], direct: { kind: 'powdr', apiUrl: 'https://api.coppercolorado.com/api/v1/dor/drupal/lifts' } },
  { name: 'Arapahoe Basin',   slug: 'abasin',      lat: 39.64, lon: -105.87, site: 'https://www.arapahoebasin.com/',         lifts: 9,  runs: 147, passes: ['ikon'], direct: { kind: 'alterra', feedUrl: 'https://v4.mtnfeed.com/resorts/arapahoe-basin.json' } },
  { name: 'Eldora',           slug: 'eldora',      lat: 39.94, lon: -105.58, site: 'https://www.eldora.com/',                lifts: 10, runs: 53,  passes: ['ikon'], direct: { kind: 'powdr', apiUrl: 'https://api.eldora.com/api/v1/dor/drupal/lifts' } },
  { name: 'Vail',             slug: 'vail',        lat: 39.64, lon: -106.37, site: 'https://www.vail.com/',                  lifts: 32, runs: 195, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.vail.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' } },
  { name: 'Breckenridge',     slug: 'breckenridge',lat: 39.48, lon: -106.04, site: 'https://www.breckenridge.com/',          lifts: 35, runs: 187, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.breckenridge.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' } },
  { name: 'Keystone',         slug: 'keystone',    lat: 39.60, lon: -105.94, site: 'https://www.keystone.com/',              lifts: 21, runs: 128, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.keystone.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' } },
  { name: 'Beaver Creek',     slug: 'beavercreek', lat: 39.60, lon: -106.52, site: 'https://www.beavercreek.com/',           lifts: 24, runs: 167, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.beavercreek.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' } },
  { name: 'Crested Butte',    slug: 'crestedbutte',lat: 38.87, lon: -106.99, site: 'https://www.skicb.com/',                 lifts: 15, runs: 121, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.skicb.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' } },
  { name: 'Telluride',        slug: 'telluride',   lat: 37.94, lon: -107.87, site: 'https://tellurideskiresort.com/',        lifts: 17, runs: 149, passes: ['epic'], direct: { kind: 'html', parser: 'telluride', pageUrl: 'https://tellurideskiresort.com/snow-report/' } },
  { name: 'Loveland',         slug: 'loveland',    lat: 39.68, lon: -105.90, site: 'https://www.skiloveland.com/',           lifts: 12, runs: 94,  passes: ['indy'] },
  { name: 'Powderhorn',       slug: 'powderhorn',  lat: 39.06, lon: -108.15, site: 'https://www.powderhorn.com/',            lifts: 5,  runs: 56,  passes: ['indy'] },
  { name: 'Sunlight',         slug: 'sunlight',    lat: 39.40, lon: -107.34, site: 'https://sunlightmtn.com/',              lifts: 4,  runs: 72,  passes: ['indy'] },
  { name: 'Granby Ranch',     slug: 'granbyranch', lat: 40.03, lon: -105.98, site: 'https://granbyranch.com/',               lifts: 6,  runs: 47,  passes: ['indy'], direct: { kind: 'html', parser: 'granbyranch', pageUrl: 'https://www.granbyranch.com/mountain-report/' } },
  { name: 'Echo Mountain',    slug: 'echomtn',     lat: 39.69, lon: -105.58, site: 'https://echomntn.com/',                  lifts: 3,  runs: 13,  passes: ['indy'] },
  { name: 'Monarch',          slug: 'monarch',     lat: 38.51, lon: -106.33, site: 'https://skimonarch.com/',                lifts: 9,  runs: 80,  passes: [], direct: { kind: 'html', parser: 'monarch', pageUrl: 'https://www.skimonarch.com/conditions/' } },
  { name: 'Wolf Creek',       slug: 'wolfcreek',   lat: 37.47, lon: -106.80, site: 'https://wolfcreekski.com/',              lifts: 10, runs: 133, passes: [], direct: { kind: 'html', parser: 'wolfcreek', pageUrl: 'https://wolfcreekski.com/snow-report/' } },
  { name: 'Purgatory',        slug: 'purgatory',   lat: 37.63, lon: -107.81, site: 'https://www.purgatoryresort.com/',       lifts: 12, runs: 115, passes: [], direct: { kind: 'html', parser: 'purgatory', pageUrl: 'https://www.purgatoryresort.com/snow-report/' } },
  { name: 'Silverton',        slug: 'silverton',   lat: 37.88, lon: -107.67, site: 'https://silvertonmountain.com/',         lifts: 1,  runs: 0,   passes: [] },
];

/* Roads to the resorts. `route` must match CDOT's `properties.route`
   exactly ("US 40", not "US-40"). `passNote` is static geography: the
   named pass is on this corridor. `lonEastOf` (CO-82 only): closures whose
   geometry lies entirely east of this longitude are the Independence Pass
   seasonal closure — the Glenwood Springs → Aspen stretch stays open, so
   they are shown as a note, not a road closure. */
const ROADS = [
  { id: 'i70',    label: 'I-70',    sub: 'Denver – Summit County – Vail – Glenwood Springs', route: 'I-70',   passNote: 'Eisenhower Tunnel · Vail Pass' },
  { id: 'us40',   label: 'US-40',   sub: 'Denver – Winter Park – Steamboat Springs',          route: 'US 40',  passNote: 'Berthoud Pass · Rabbit Ears Pass' },
  { id: 'co9',    label: 'CO-9',    sub: 'Silverthorne – Breckenridge',                        route: 'CO 9',   passNote: 'Hoosier Pass' },
  { id: 'co82',   label: 'CO-82',   sub: 'Glenwood Springs – Aspen',                          route: 'CO 82',  passNote: 'Independence Pass closes for winter', lonEastOf: -106.83 },
  { id: 'us285',  label: 'US-285',  sub: 'Denver – Fairplay – Poncha Springs (Monarch)',       route: 'US 285', passNote: 'Kenosha Pass · Poncha Pass' },
  { id: 'us50',   label: 'US-50',   sub: 'Pueblo – Monarch Pass – Gunnison',                   route: 'US 50',  passNote: 'Monarch Pass' },
  { id: 'us160',  label: 'US-160',  sub: 'Walsenburg – Wolf Creek Pass – Pagosa Springs',      route: 'US 160', passNote: 'Wolf Creek Pass · La Veta Pass' },
  { id: 'us550',  label: 'US-550',  sub: 'Durango – Silverton',                                route: 'US 550', passNote: 'Molas Pass · Red Mountain Pass' },
  { id: 'co145',  label: 'CO-145',  sub: 'Placerville – Telluride',                            route: 'CO 145', passNote: 'Lizard Head Pass' },
  { id: 'us6',    label: 'US-6',    sub: 'Loveland Pass (I-70 alternate)',                     route: 'US 6',   passNote: 'Loveland Pass' },
];

/* NWS grid points resolved once (Dec 1, 2026) via api.weather.gov /points —
   hardcoded so the Worker never does the 2-step lookup per request.
   BOU = NWS Denver/Boulder, GJT = NWS Grand Junction, PUB = NWS Pueblo. */
const PLACES = [
  { name: 'Denver',            lat: 39.74, lon: -104.99, nws: { office: 'BOU', x: 63,  y: 62 } },
  { name: 'Summit County',     lat: 39.57, lon: -106.10, nws: { office: 'BOU', x: 24,  y: 57 } },
  { name: 'Aspen',             lat: 39.19, lon: -106.82, nws: { office: 'GJT', x: 156, y: 102 } },
  { name: 'Vail',              lat: 39.64, lon: -106.37, nws: { office: 'GJT', x: 174, y: 121 } },
  { name: 'Steamboat Springs', lat: 40.49, lon: -107.00, nws: { office: 'GJT', x: 155, y: 161 } },
  { name: 'Telluride',         lat: 37.94, lon: -107.87, nws: { office: 'GJT', x: 114, y: 49 } },
  { name: 'Crested Butte',     lat: 38.87, lon: -106.99, nws: { office: 'GJT', x: 149, y: 88 } },
  { name: 'Winter Park',       lat: 39.89, lon: -105.76, nws: { office: 'BOU', x: 37,  y: 70 } },
  { name: 'Eldora',            lat: 39.94, lon: -105.58, nws: { office: 'BOU', x: 43,  y: 72 } },
  { name: 'Monarch',           lat: 38.51, lon: -106.33, nws: { office: 'PUB', x: 36,  y: 81 } },
  { name: 'Wolf Creek',        lat: 37.47, lon: -106.80, nws: { office: 'PUB', x: 15,  y: 36 } },
  { name: 'Purgatory',         lat: 37.63, lon: -107.81, nws: { office: 'GJT', x: 115, y: 35 } },
  { name: 'Sunlight',          lat: 39.40, lon: -107.34, nws: { office: 'GJT', x: 139, y: 113 } },
  { name: 'Powderhorn',        lat: 39.06, lon: -108.15, nws: { office: 'GJT', x: 110, y: 103 } },
  { name: 'Silverton',         lat: 37.90, lon: -107.68, nws: { office: 'GJT', x: 121, y: 47 } },
];

async function fetchTimeout(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
  } finally { clearTimeout(t); }
}

async function fetchJSON(url, ms, opts = {}) {
  const r = await fetchTimeout(url, ms, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}

async function fetchText(url, ms) {
  const r = await fetchTimeout(url, ms);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

/* ---- CDOT COtrip events (one statewide call) ---- */
/* Feature properties: route ("I-70"), tooltip (short plain text),
   description (HTML with data-test-desc-type='roadClosures' |
   'winterDriving' | 'chainLaws' | 'roadReports'), icon ('tg_closure',
   'tg_lane_closure', 'driving_wet'/'driving_icy'/'driving_wind', ...),
   eventType (routine/standard/critical), active, startTime {time (ms)}.
   Only currently-effective events count: active must not be false and
   startTime must not be in the future (the feed also carries planned /
   scheduled closures days out). */
function descTypeOf(feature) {
  const d = (feature.properties && feature.properties.description) || '';
  const m = d.match(/data-test-desc-type='([^']+)'/);
  return m ? m[1] : null;
}

function featureLonRange(feature) {
  // Returns [minLon, maxLon] over the geometry, or null if none.
  const g = feature.geometry;
  if (!g || !g.coordinates) return null;
  let min = Infinity, max = -Infinity;
  const walk = (c) => {
    if (typeof c[0] === 'number') { if (c[0] < min) min = c[0]; if (c[0] > max) max = c[0]; }
    else for (const x of c) walk(x);
  };
  walk(g.coordinates);
  return min === Infinity ? null : [min, max];
}

function summarizeRoad(road, features, nowMs) {
  const events = (features || []).filter((f) => {
    const p = f.properties || {};
    if (p.route !== road.route) return false;
    if (p.active === false) return false;
    const start = p.startTime && p.startTime.time;
    if (start && start > nowMs) return false; // planned, not yet in effect
    return true;
  });
  let closed = [], chain = [], winter = [], reports = [], passNotes = [];
  for (const f of events) {
    const p = f.properties || {};
    const tip = p.tooltip || p.title || '';
    const dt = descTypeOf(f);
    const isClosure = p.icon === 'tg_closure' || /road closed/i.test(tip);
    if (isClosure && road.lonEastOf != null) {
      // Independence Pass segment only (CO-82): note, not a closure of
      // the Glenwood Springs → Aspen stretch.
      const range = featureLonRange(f);
      if (range && range[0] > road.lonEastOf) { passNotes.push(tip); continue; }
    }
    if (isClosure) closed.push(tip);
    else if (dt === 'chainLaws' || /chain law|traction law/i.test(tip)) chain.push(tip);
    else if (dt === 'winterDriving' || /^driving_/.test(p.icon || '')) winter.push(tip);
    else reports.push(tip);
  }
  let badge = 'open', badgeLabel = 'Open — no incidents reported', detail = '';
  let carRule = 'No chain law active — Traction Law applies Sept 1–May 31 on mountain corridors';
  if (closed.length) {
    badge = 'closed'; badgeLabel = 'Closed';
    detail = closed.slice(0, 3).join(' ');
    carRule = 'Road closed to all traffic';
  } else if (chain.length) {
    badge = 'chains'; badgeLabel = 'Chain / traction law in effect';
    detail = chain.slice(0, 3).join(' ');
    carRule = 'Chains required — Chain Law in effect (AWD/4WD with adequate tread otherwise)';
  } else if (winter.length) {
    badge = 'chains'; badgeLabel = 'Winter driving conditions';
    detail = winter.slice(0, 3).join(' ');
    carRule = 'Traction Law in effect (Sept 1–May 31): AWD/4WD with 3/16″ tread or chains required';
  } else if (reports.length) {
    badge = 'open'; badgeLabel = 'Open — incidents reported';
    detail = reports.slice(0, 3).join(' ');
  }
  if (passNotes.length) {
    detail += (detail ? ' ' : '') + passNotes.slice(0, 2).join(' ');
    if (badge === 'open' && !reports.length) badgeLabel = 'Open — Independence Pass closed for winter';
  }
  return {
    id: road.id, badge, badgeLabel, detail, carRule,
    controls: [],
    closures: closed.map((c) => ({ type: 'Closure', where: c, detail: '', delay: '' })),
    notes: road.passNote || null,
  };
}

/* ---- Direct lift status ---- */
/* One retry on failure: the Alterra/POWDR feeds occasionally return an
   HTML error page or time out (observed on the Tahoe site Dec 1, 2026).
   The retry adds at most 5 fetches (3 Alterra + 2 POWDR) in the worst
   case, keeping the total under the 50-subrequest limit (36 + 5 + 1 = 42). */
async function retryOnce(fn, delayMs = 500) {
  try { return await fn(); }
  catch (e) {
    await new Promise((r) => setTimeout(r, delayMs));
    return fn();
  }
}

function numOrNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (s === '' || s === '--' || s.toLowerCase() === 'n/a') return null;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

/* Resort-reported snow from the mtnpowder SnowReport. "--"/"N/A" become
   null; 24h prefers the AllMountain figure, falling back to mid-mountain
   then base. Returns null when nothing usable is reported. */
function parseAlterraSnow(sr) {
  if (!sr) return null;
  const baseRangeRaw = sr.SnowBaseRangeIn != null ? String(sr.SnowBaseRangeIn).trim() : '';
  const baseRange = baseRangeRaw !== '' && baseRangeRaw !== '--' ? baseRangeRaw : null;
  const last24 = numOrNull(sr.AllMountain && sr.AllMountain.Last24HoursIn)
    ?? numOrNull(sr.MidMountainArea && sr.MidMountainArea.Last24HoursIn)
    ?? numOrNull(sr.BaseArea && sr.BaseArea.Last24HoursIn);
  const storm = numOrNull(sr.StormTotalIn);
  const season = numOrNull(sr.SeasonTotalIn);
  const condRaw = sr.BaseConditions != null ? String(sr.BaseConditions).trim() : '';
  const conditions = condRaw !== '' && condRaw !== '--' && condRaw.toLowerCase() !== 'n/a' ? condRaw : null;
  const updated = sr.LastUpdate || null;
  if (baseRange == null && last24 == null && storm == null && season == null && conditions == null) return null;
  return { baseRangeIn: baseRange, last24In: last24, stormIn: storm, seasonIn: season, conditions, updated };
}

/* Alterra (Steamboat, Winter Park, Arapahoe Basin): two-step. The resort's
   public mtnfeed JSON hands out a bearer token + resort IDs; the mtnpowder
   feed then returns live lifts AND a resort-reported SnowReport.
   Steamboat resortId 6, Winter Park 5, Arapahoe Basin 93 (verified live
   Dec 1, 2026: Steamboat 7/24, Winter Park 6/26, A-Basin 4/9). */
async function fetchAlterra(resort) {
  const feed = await fetchJSON(resort.direct.feedUrl, 5000);
  const token = feed.bearerToken;
  const ids = feed.resortIds;
  if (!token || !Array.isArray(ids) || !ids.length) throw new Error('mtnfeed: no bearer token / resort IDs');
  const q = ids.map((id) => `resortId[]=${encodeURIComponent(id)}`).join('&');
  const data = await fetchJSON(`https://mtnpowder.com/feed/v3.json?bearer_token=${encodeURIComponent(token)}&${q}`, 6000);
  if (!data || !Array.isArray(data.Resorts) || !data.Resorts.length) throw new Error('mtnpowder: no Resorts');
  let open = 0, total = 0;
  for (const rz of data.Resorts) {
    for (const area of rz.MountainAreas || []) {
      for (const lift of area.Lifts || []) {
        total++;
        const s = String(lift.StatusEnglish || '').toLowerCase();
        const icon = String(lift.StatusIcon || '').toLowerCase();
        if (s === 'open' || (!s && (icon === 'open' || icon === 'ouvert'))) open++;
      }
    }
  }
  if (!total) throw new Error('mtnpowder: no lifts listed');
  const sr = (data.Resorts.find((rz) => rz.SnowReport) || {}).SnowReport || null;
  return { liftsOpen: open, liftsTotal: total, status: open > 0 ? 'open' : 'closed', snow: parseAlterraSnow(sr) };
}

/* Vail/Epic (Vail, Breckenridge, Keystone, Beaver Creek, Crested Butte):
   the resort's own terrain-and-lift-status.aspx page embeds the lift board
   as JSON in a <script type="module"> line: `FR.TerrainStatusFeed = {...};`.
   Same parser as the Tahoe site. NOTE: verified Dec 1, 2026 that these
   pages are Akamai-blocked from datacenter fetches (vail.com 403;
   breckenridge/beavercreek/skicb return the 1,868-byte Akamai error page;
   keystone.com's .aspx path 404s on its new site), so these resorts show
   "unavailable" for now — the fetcher stays in case the Worker's egress
   works. */
async function fetchEpic(resort) {
  const html = await fetchText(resort.direct.pageUrl, 8000);
  const candidates = [];
  for (const line of html.split('\n')) {
    const i = line.indexOf('FR.TerrainStatusFeed');
    if (i < 0) continue;
    const eq = line.indexOf(' = ', i);
    if (eq < 0) continue;
    let jsonText = line.slice(eq + 3).trim();
    if (jsonText.endsWith(';')) jsonText = jsonText.slice(0, -1);
    try { candidates.push(JSON.parse(jsonText)); } catch (e) { /* not JSON, keep looking */ }
  }
  let feed = null;
  for (const c of candidates) {
    if (c && Array.isArray(c.Lifts) && typeof c.Date === 'string' && !c.Date.includes('Date(')) { feed = c; break; }
  }
  if (!feed) feed = candidates.find((c) => c && Array.isArray(c.Lifts)) || null;
  if (!feed) throw new Error('epic: no TerrainStatusFeed JSON found in page');
  const lifts = feed.Lifts;
  if (!lifts.length) return { liftsOpen: 0, liftsTotal: 0, status: 'closed' };
  const open = lifts.filter((l) => l.Status === 'Open').length;
  return { liftsOpen: open, liftsTotal: lifts.length, status: open > 0 ? 'open' : 'closed' };
}

/* POWDR (Copper Mountain, Eldora): plain JSON array of lifts.
   Verified live Dec 1, 2026: Copper 5/23, Eldora 2/10. */
async function fetchPowdr(resort) {
  const lifts = await fetchJSON(resort.direct.apiUrl, 6000);
  if (!Array.isArray(lifts) || !lifts.length) throw new Error('powdr: no lift list');
  const open = lifts.filter((l) => l.status === 'open').length;
  return { liftsOpen: open, liftsTotal: lifts.length, status: open > 0 ? 'open' : 'closed' };
}

/* ---- Direct lift status from resort HTML snow-report pages ----
   Each parser returns { liftsOpen, liftsTotal } or throws if the page
   shape changed; any parse failure degrades to "status unavailable",
   never a guess. All five verified live Dec 1, 2026.
   htmlToText strips scripts/styles/tags AND decodes entities — the
   Purgatory page renders its counts with &nbsp; between the words
   ("3&nbsp;of&nbsp;12&nbsp;Lifts&nbsp;Open"), which breaks a plain
   whitespace regex if left encoded. */
function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#8211;|&#8212;/g, '–')
    .replace(/&#8220;|&#8221;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMonarch(html) {
  // skimonarch.com/conditions: "Lifts Open: 2 of 9 Trails Open: 31 of 80".
  const text = htmlToText(html);
  const m = text.match(/Lifts Open:\s*(\d+)\s*of\s*(\d+)/i);
  if (!m) throw new Error('monarch: no Lifts Open line');
  return { liftsOpen: Number(m[1]), liftsTotal: Number(m[2]) };
}

function parseWolfCreek(html) {
  // wolfcreekski.com/snow-report: "Terrain report 100 % Open 10 lifts open".
  const text = htmlToText(html);
  const m = text.match(/(\d+)\s*lifts open/i);
  if (!m) throw new Error('wolfcreek: no lifts-open line');
  return { liftsOpen: Number(m[1]), liftsTotal: 10 };
}

function parsePurgatory(html) {
  // purgatoryresort.com/snow-report: "37 of 115 Trails Open 3 of 12 Lifts Open".
  const text = htmlToText(html);
  const m = text.match(/(\d+)\s*of\s*(\d+)\s*Lifts Open/i);
  if (!m) throw new Error('purgatory: no Lifts Open line');
  return { liftsOpen: Number(m[1]), liftsTotal: Number(m[2]) };
}

function parseGranbyRanch(html) {
  // granbyranch.com/mountain-report: "3 / 6 LIFTS OPEN".
  const text = htmlToText(html);
  const m = text.match(/(\d+)\s*\/\s*(\d+)\s*LIFTS\s*OPEN/i);
  if (!m) throw new Error('granbyranch: no LIFTS OPEN line');
  return { liftsOpen: Number(m[1]), liftsTotal: Number(m[2]) };
}

function parseTelluride(html) {
  // tellurideskiresort.com/snow-report: "Lifts Status 1 /17 lifts open".
  const text = htmlToText(html);
  const m = text.match(/Lifts Status\s*(\d+)\s*\/\s*(\d+)\s*lifts open/i);
  if (!m) throw new Error('telluride: no Lifts Status line');
  return { liftsOpen: Number(m[1]), liftsTotal: Number(m[2]) };
}

async function fetchHtmlLift(resort) {
  const html = await fetchText(resort.direct.pageUrl, 8000);
  const parsers = {
    monarch: parseMonarch, wolfcreek: parseWolfCreek, purgatory: parsePurgatory,
    granbyranch: parseGranbyRanch, telluride: parseTelluride,
  };
  const parse = parsers[resort.direct.parser];
  if (!parse) throw new Error('html: unknown parser ' + resort.direct.parser);
  const r = parse(html);
  return { liftsOpen: r.liftsOpen, liftsTotal: r.liftsTotal, status: r.liftsOpen > 0 ? 'open' : 'closed' };
}

/* Try the resort's direct source; returns null on any failure. Never
   guesses. Resorts with no direct source return "unknown" with no fetch
   attempted — Liftie is bot-blocked from the Worker (verified on the
   Tahoe site), so there is no fallback worth the subrequests. */
async function fetchResortLift(resort) {
  if (!resort.direct) {
    return { ...resort, status: 'unknown', liftsOpen: null, runsOpen: null, source: 'unavailable' };
  }
  try {
    let r;
    if (resort.direct.kind === 'alterra') r = await retryOnce(() => fetchAlterra(resort));
    else if (resort.direct.kind === 'epic') r = await fetchEpic(resort);
    else if (resort.direct.kind === 'powdr') r = await retryOnce(() => fetchPowdr(resort));
    else if (resort.direct.kind === 'html') r = await fetchHtmlLift(resort);
    else return { ...resort, status: 'unknown', liftsOpen: null, runsOpen: null, source: 'unavailable' };
    return { ...resort, liftsOpen: r.liftsOpen, runsOpen: null, status: r.status, source: 'direct', snow: r.snow || null };
  } catch (e) {
    return { ...resort, status: 'unknown', liftsOpen: null, runsOpen: null, source: 'unavailable' };
  }
}

/* ---- Open-Meteo (one multi-location call, 4 models, 7 days) ---- */
const OM_MODELS = ['best_match', 'gfs_seamless', 'ecmwf_ifs025', 'icon_seamless'];
function meteoURL(locs) {
  const lat = locs.map((l) => l.lat).join(',');
  const lon = locs.map((l) => l.lon).join(',');
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&daily=temperature_2m_max,temperature_2m_min,snowfall_sum,wind_speed_10m_max` +
    `&current=temperature_2m,wind_speed_10m,snowfall` +
    `&timezone=America%2FDenver&forecast_days=7` +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch` +
    `&models=${OM_MODELS.join(',')}`;
}

function modelVal(d, base, model, j) {
  const v = d[`${base}_${model}`] && d[`${base}_${model}`][j];
  return v == null ? null : v;
}

function normalizeMeteo(raw, locs) {
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((r, i) => {
    const d = r.daily || {};
    const days = (d.time || []).map((t, j) => {
      const snows = OM_MODELS.map((m) => modelVal(d, 'snowfall_sum', m, j)).filter((v) => v != null);
      const hi = modelVal(d, 'temperature_2m_max', 'best_match', j) ?? modelVal(d, 'temperature_2m_max', 'gfs_seamless', j);
      const lo = modelVal(d, 'temperature_2m_min', 'best_match', j) ?? modelVal(d, 'temperature_2m_min', 'gfs_seamless', j);
      const wind = modelVal(d, 'wind_speed_10m_max', 'best_match', j) ?? modelVal(d, 'wind_speed_10m_max', 'gfs_seamless', j);
      const snowIn = modelVal(d, 'snowfall_sum', 'best_match', j) ?? (snows.length ? snows[0] : 0);
      return {
        date: t,
        hiF: hi == null ? null : Math.round(hi),
        loF: lo == null ? null : Math.round(lo),
        snowIn: Math.round((snowIn || 0) * 10) / 10,
        snowLo: snows.length ? Math.round(Math.min(...snows) * 10) / 10 : null,
        snowHi: snows.length ? Math.round(Math.max(...snows) * 10) / 10 : null,
        windMph: wind == null ? null : Math.round(wind),
      };
    });
    const c = r.current || {};
    const temp = c.temperature_2m ?? c.temperature_2m_best_match ?? null;
    const wind = c.wind_speed_10m ?? c.wind_speed_10m_best_match ?? null;
    const snow = c.snowfall ?? c.snowfall_best_match ?? null;
    return {
      name: locs[i].name,
      current: temp != null
        ? { tempF: Math.round(temp), windMph: wind == null ? null : Math.round(wind), snowIn: snow || 0 }
        : null,
      days,
    };
  });
}

/* ---- Open-Meteo hourly (15 places): snowfall + freezing level ---- */
function meteoHourlyURL(locs) {
  const lat = locs.map((l) => l.lat).join(',');
  const lon = locs.map((l) => l.lon).join(',');
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&hourly=snowfall,freezing_level_height` +
    `&timezone=America%2FDenver&forecast_days=7` +
    `&precipitation_unit=inch`;
}

function normalizeHourly(raw, locs) {
  const arr = Array.isArray(raw) ? raw : [raw];
  const out = {};
  arr.forEach((r, i) => {
    const h = r.hourly || {};
    const times = h.time || [];
    const snow = h.snowfall || [];
    const flh = h.freezing_level_height || [];
    const byDate = {};
    times.forEach((t, k) => {
      const date = t.slice(0, 10);
      const hour = Number(t.slice(11, 13));
      const s = snow[k] || 0;
      const b = byDate[date] || (byDate[date] = { day: 0, night: 0, flhSnow: [], flhAll: [] });
      if (hour >= 6 && hour < 18) b.day += s; else b.night += s;
      if (flh[k] != null) {
        b.flhAll.push(flh[k]);
        if (s > 0.05) b.flhSnow.push(flh[k]);
      }
    });
    const days = {};
    for (const [date, b] of Object.entries(byDate)) {
      const flhList = b.flhSnow.length ? b.flhSnow : b.flhAll;
      const levelFt = flhList.length ? Math.round(median(flhList) * 3.28084 / 100) * 100 : null;
      days[date] = {
        snowDay: Math.round(b.day * 10) / 10,
        snowNight: Math.round(b.night * 10) / 10,
        snowLevelFt: levelFt,
      };
    }
    out[locs[i].name] = days;
  });
  return out;
}

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/* ---- NWS (api.weather.gov): human-adjusted grid forecast ---- */
const NWS_UA = 'colorado-conditions-site (colorado.jeffventures.org)';
const MM_PER_IN = 25.4;
const M_PER_IN = 39.3701;

async function fetchNWS(place) {
  const { office, x, y } = place.nws;
  const j = await fetchJSON(`https://api.weather.gov/gridpoints/${office}/${x},${y}`, 8000, {
    headers: { 'User-Agent': NWS_UA, Accept: 'application/geo+json' },
  });
  return parseNWSGrid(j);
}

function parseNWSGrid(j) {
  const props = (j && j.properties) || {};
  const snowUom = (props.snowfallAmount && props.snowfallAmount.uom) || '';
  const snowFactor = snowUom.indexOf('mm') !== -1 ? 1 / MM_PER_IN : M_PER_IN;
  const fmtDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver', year: 'numeric', month: '2-digit', day: '2-digit' });
  const byDate = {};
  const bucket = (values, fn) => {
    for (const v of values || []) {
      if (!v || !v.validTime || v.value == null) continue;
      const start = new Date(v.validTime.split('/')[0]);
      if (Number.isNaN(start.getTime())) continue;
      const date = fmtDay.format(start);
      const b = byDate[date] || (byDate[date] = { snowRaw: 0, hiC: -Infinity, loC: Infinity, windKmh: 0 });
      fn(b, v.value);
    }
  };
  bucket(props.snowfallAmount && props.snowfallAmount.values, (b, v) => { b.snowRaw += v; });
  bucket(props.temperature && props.temperature.values, (b, v) => { b.hiC = Math.max(b.hiC, v); b.loC = Math.min(b.loC, v); });
  bucket(props.windSpeed && props.windSpeed.values, (b, v) => { b.windKmh = Math.max(b.windKmh, v); });
  const c2f = (c) => Math.round(c * 9 / 5 + 32);
  return Object.keys(byDate).sort().slice(0, 7).map((date) => {
    const b = byDate[date];
    return {
      date,
      snowIn: Math.round(b.snowRaw * snowFactor * 10) / 10,
      hiF: b.hiC === -Infinity ? null : c2f(b.hiC),
      loF: b.loC === Infinity ? null : c2f(b.loC),
      windMph: Math.round(b.windKmh * 0.621371),
    };
  });
}

/* ---- /api/conditions ---- */
const CDOT_EVENTS_URL = 'https://api-511x-co.carsprogram.org/events/map-features?eventClassifications=roadClosures,roadReports,winterDriving,chainLaws';

async function buildConditions() {
  const nowMs = Date.now();
  const meteoLocs = PLACES.concat(RESORTS.map((r) => ({ name: r.name, lat: r.lat, lon: r.lon })));

  const [cdot, meteo, meteoHourly, nwsList, resortLifts] = await Promise.all([
    retryOnce(() => fetchJSON(CDOT_EVENTS_URL, 10000, { headers: { 'content-language': 'en' } })).catch(() => null),
    fetchJSON(meteoURL(meteoLocs), 12000).catch(() => null),
    fetchJSON(meteoHourlyURL(PLACES), 12000).catch(() => null),
    Promise.all(PLACES.map((p) => fetchNWS(p).catch(() => null))),
    Promise.all(RESORTS.map(fetchResortLift)),
  ]);
  const cdotFeatures = cdot && Array.isArray(cdot.features) ? cdot.features : null;

  const roads = ROADS.map((road) => summarizeRoad(road, cdotFeatures, nowMs));

  // Weather: Open-Meteo multi-model base; NWS headline snow for the 15 places;
  // hourly snow level + day/night splits for the 15 places.
  const wxAll = meteo ? normalizeMeteo(meteo, meteoLocs) : [];
  const wxByName = {};
  wxAll.forEach((w) => { wxByName[w.name] = w; });
  const hourlyByName = meteoHourly ? normalizeHourly(meteoHourly, PLACES) : {};
  const nwsByName = {};
  nwsList.forEach((n, i) => { if (n) nwsByName[PLACES[i].name] = n; });

  for (const p of PLACES) {
    let w = wxByName[p.name];
    const nwsDays = nwsByName[p.name];
    if (!w && nwsDays) {
      w = { name: p.name, current: null, days: nwsDays.map((d) => ({ ...d, snowLo: null, snowHi: null, snowSrc: 'nws' })) };
      wxByName[p.name] = w;
    }
    if (!w) continue;
    const nwsMap = {};
    (nwsDays || []).forEach((d) => { nwsMap[d.date] = d; });
    const hourlyMap = hourlyByName[p.name] || {};
    w.days = w.days.map((d) => {
      const n = nwsMap[d.date];
      const h = hourlyMap[d.date];
      return {
        ...d,
        snowIn: n ? n.snowIn : d.snowIn,
        snowSrc: n ? 'nws' : 'open-meteo',
        hiF: d.hiF ?? (n ? n.hiF : null),
        loF: d.loF ?? (n ? n.loF : null),
        windMph: d.windMph ?? (n ? n.windMph : null),
        snowDay: h ? h.snowDay : null,
        snowNight: h ? h.snowNight : null,
        snowLevelFt: h ? h.snowLevelFt : null,
      };
    });
    w.snowSrc = w.days.some((d) => d.snowSrc === 'nws') ? 'nws' : 'open-meteo';
  }

  const resorts = resortLifts.map((r) => ({
    name: r.name, site: r.site,
    liftsTotal: r.lifts, runsTotal: r.runs,
    liftsOpen: r.liftsOpen, runsOpen: r.runsOpen,
    status: r.status,
    source: r.source,
    passes: r.passes || [],
    snow: r.snow || null,
    statusNote: r.status === 'unknown' ? 'Live lift status unavailable — check the resort site.' : null,
  }));

  const directCount = resortLifts.filter((r) => r.source === 'direct').length;
  const nwsCount = Object.keys(nwsByName).length;

  return {
    updatedAt: new Date().toISOString(),
    roads,
    resorts,
    weather: PLACES.map((p) => wxByName[p.name]).filter(Boolean),
    resortWx: wxByName,
    sources: {
      cdot: cdotFeatures ? 'live' : 'unavailable',
      cdotEvents: cdotFeatures ? cdotFeatures.length : 0,
      directLifts: directCount,
      nws: nwsCount ? 'live' : 'unavailable',
      nwsPlaces: nwsCount,
      openMeteo: meteo ? 'live' : 'unavailable',
    },
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/conditions') {
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), request);
      let res = await cache.match(cacheKey);
      if (!res) {
        try {
          const data = await buildConditions();
          res = new Response(JSON.stringify(data), {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
              'Access-Control-Allow-Origin': '*',
            },
          });
          await cache.put(cacheKey, res.clone());
        } catch (e) {
          return new Response(JSON.stringify({ error: 'conditions unavailable', detail: String(e) }), {
            status: 502, headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return res;
    }

    if (url.pathname === '/api/health') {
      return new Response(JSON.stringify({ ok: true, time: new Date().toISOString() }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Everything else: static files from ./public (index.html).
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Static assets binding (ASSETS) is not configured.', { status: 500 });
  },
};
