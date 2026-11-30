# crime-map

A map of Atlanta Police Department incident reports since 1997, and the
long-term archive behind it.

**Site: <https://rck109d.github.io/crime-map/>**

- Every incident as a point, colored by NIBRS class, or binned into a
  hexagon density map
- Filter by date range, offense, UCR Part I, firearm involvement, family
  violence, neighborhood / NPU / police zone, a street, or an area you draw
  on the map
- Daily trend lines with adjustable smoothing, a time-of-week grid, and
  rankings by offense and area
- Search for a street, an address, an intersection or a neighborhood; the
  index is built from the archive, so nothing typed leaves the browser.
  Separate tabs search businesses and landmarks through Photon or Nominatim
  (OpenStreetMap), and say plainly that those send what you type
- Tap any spot for the incidents there, each with links to the other
  incidents at its address and on its street; download the filtered set as
  CSV or KML
- Every view has a shareable URL

The data lives in [`data/`](data/) as plain monthly CSV files, refreshed from
APD's open data portal every day. Rows APD later edits or removes are kept in
a separate change log, so its revisions can be studied; see [`data/SCHEMA.md`](data/SCHEMA.md) for
layout, columns and caveats.

## How it fits together

```
APD open data (ArcGIS)
   │  crimemap load            daily, GitHub Actions
   ▼
data/nibrs/YYYY/YYYY-MM.csv    committed: the source of truth
   │  crimemap build-site      on every deploy
   ▼
manifest.json, points-YYYY.bin, detail/YYYY-MM.json, search.json    not committed
   │
   ▼
frontend/ (TypeScript, Preact, MapLibre)  →  GitHub Pages
```

GitHub Pages only serves files, so there is no server: the Python backend
turns the archive into compact files (about 0.45 MB per year of incidents),
and the browser filters and counts them itself. Per-incident text such as
addresses is fetched a month at a time, only when an incident is opened.

| Path | What |
|---|---|
| `data/nibrs/` | The archive: APD's data as it currently stands (committed) |
| `data/historical/` | APD's pre-NIBRS records, 1997-2020, loaded once from its historical layers by `crimemap load-historical` (committed) |
| `data/nibrs-changes/` | Change log: rows APD removed, and earlier versions of rows it edited |
| `backend/` | Python: `crimemap load` (archive) and `crimemap build-site` (site data) |
| `frontend/` | The web app |
| `testdata/site/` | The golden site: a small synthetic build both halves test against (see [Testing](#testing)) |
| `.github/workflows/update-data.yml` | Daily refresh that commits new data |
| `.github/workflows/pages.yml` | Builds and deploys the site after each refresh or code change |
| `.github/workflows/test.yml` | Lint, unit, component, contract, and end-to-end tests |

## Refreshing the data

The workflow runs every day. To run it by hand: **Actions → Update incident
data → Run workflow**, optionally with a date range. From a terminal:

```sh
gh workflow run update-data.yml                          # last 90 days
gh workflow run update-data.yml -f start=2024-01-01 -f end=2024-12-31
gh workflow run update-data.yml -f full=true             # entire layer
```

APD republishes the whole layer about once an hour, and for a minute or so it
is empty or half loaded. The loader therefore only accepts a fetch whose
responses all come from one publication and whose record count is unchanged
after a pause, retrying for several minutes otherwise. It also refuses to
write a refresh that would leave under 90% of the records already archived
for its range; pass `force` to override that.

## Running locally

Requires [uv](https://docs.astral.sh/uv/) and Node 22. The backend uses only
the Python standard library (plus, on Windows only, `tzdata`, since Windows
has no time zone database of its own).

```sh
cd backend
uv run crimemap load                                  # last 90 days into ../data
uv run crimemap load --start 2026-11-01 --end 2026-11-01
uv run crimemap load --all                            # full reload (~3 minutes)
uv run crimemap build-site                            # write frontend/public/data

cd ../frontend
npm install
npm run dev                                           # http://localhost:5173
```

## Testing

```sh
cd backend
uv run pytest                      # everything; add --cov for coverage
uv run python tests/golden.py      # rewrite testdata/site/ after a format change

cd ../frontend
npm test                           # unit, component and contract tests (Vitest)
npm run test:coverage              # the same, with a report in coverage/
npx playwright install chromium    # once, for the end-to-end suite
npm run test:e2e                   # builds the site, then drives it in Chromium
CRIMEMAP_SITE_DIR=public/data npm run test:contract   # check a real build too
```

Nothing in either suite touches the network or depends on today's date:

- **Backend.** The ArcGIS layer is a fake (`tests/support.py`) that answers the
  loader's real queries and can stage republishes mid-fetch; the clock (`now`)
  and every wait (`sleep`) are parameters, and a fixture fails any test that
  opens a socket. `crimemap.cli.main` takes the layer factory, clock and sleep,
  so whole commands run in tests.
- **The golden site.** `backend/tests/golden.py` runs the real `load` and
  `build-site` pipeline over a seeded synthetic layer (plus the historical
  fixtures) and commits the result to `testdata/site/`. `test_golden.py` fails
  if the builder's output drifts from it; the frontend's `contract.test.ts`
  reads those same files through the app's real loader. A format change
  therefore has to update both sides in one commit.
- **Frontend.** The app state is a factory, `createAppState(deps)` in
  `src/appState.ts`, taking its loader, compute worker, URL, storage, and
  colour-scheme query; `src/state.ts` builds the page's one instance from the
  browser. Tests build their own from the in-memory fakes in `src/test/`, which
  can hold back a download or a worker reply to stage races. The map's geometry
  (`src/map/features.ts`) and outside place search (`src/data/placeSearch.ts`,
  with an injected network and clock) are plain modules. Component tests render
  against the golden site in happy-dom, with MapLibre replaced by spies.
- **End to end.** Playwright (`e2e/`) runs the production build in desktop and
  phone layouts. Data requests are answered from the golden site, the basemap
  and place-search services from canned responses, and any other outside
  request, uncaught error, or console error fails the test. Expected counts
  come from running the app's own state over the golden data in Node.

CI runs all of these, plus a separate job that builds the real archive and
runs the contract test against it; the deploy runs that check too, so data the
app cannot read is never published.

One-time setup for a fork: in the repository's **Settings → Pages**, set
**Source** to **GitHub Actions**.

## History

This repository began in 2015 as a Groovy loader for APD's former map service,
which wrote incidents to a local MongoDB through Tor. That service is gone; the
Groovy code remains in git history. Its predecessor,
[`atl-pd-data`](https://github.com/rck109d/atl-pd-data), was a Java desktop
tool with a map explorer, heat maps, smoothed daily-crime graphs, polygon
selection and KML export; the web app here carries those features forward.
