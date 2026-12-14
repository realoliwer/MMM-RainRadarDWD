# Changelog - MMM-RainRadarDWD

All notable changes to this project will be documented in this file.


## [1.1.0] - Unreleased
### What's New (User-Facing)
- **Fluid, Pixel-Free Cloud Animation:** Rain and snow clouds now glide smoothly across the map without blocky pixel edges or cross-fade flickering (`smoothAnimation: true`).
- **Real Precipitation Countdown:** Shows when precipitation starts at your exact location and how long it will last (e.g., `Rain in ~15 Min (~40 Min)` / `Regen aktuell (~35 Min)`), or `Rain nearby (≤5 km)` / `Regen in der Nähe (≤5 km)` when a shower is only passing within your `rainSearchRadius`.
- **2-Hour Rain Intensity Bar Chart & Unobstructed Map:** A new mini sparkline (`showRainChart: true`) displays the 2-hour precipitation intensity strictly for your exact location, docked together with a slim single-row bottom legend in a black footer below the map so no map area is covered.
- **Top Timeline Progress Bar & Loop Pause:** A subtle progress bar with a yellow `NOW` marker sits right at the top edge above the timestamp (`showTimeline: true`), and the animation pauses briefly on the last forecast frame before restarting (`loopEndDelay: 1500` ms).
- **Automatic German & English Translations:** Follows MagicMirror²'s global `language` setting automatically (with English fallback for other languages), plus a per-module `language` option (`"auto"`, `"de"`, `"en"`) to override the mirror language if desired.
- **Better Drizzle Filtering (`minPrecipitation`):** Configurable minimum precipitation threshold in `mm/h` (default `0.1`) prevents negligible drizzle from triggering the radar.
- **Dark & Bright Map Modes, Mirror Fine-Tuning & Multi-Instance Support:** Switch between the inverted dark mirror map (`darkMode: true`, default) and a full-color bright OSM map for wall dashboards (`darkMode: false`), adjust contrast directly in `config.js` via `mapOpacity`, `radarOpacity` (`0.7`), and `mapTileUrl`, or run multiple independent radar locations side by side on the same mirror.
- **Clear API Outage & Stale-Data Notice (`showErrorStatus`):** If the Bright Sky API is unreachable for 3+ consecutive attempts, the module displays a compact localized status notice with the reason (e.g., `HTTP 502`, timeout, or network error) even when `alwaysVisible: false`, or an inline stale-data warning on the visible map — and automatically clears it once the API recovers.

### Upgrade & Configuration Notes (No Breaking Changes)
- **Drop-in upgrade:** All existing `1.0.x` configurations keep working without changes — no options were removed or renamed, and still **no `npm install`** is required.
- **Cleaner `config.js` with automatic translations:** Existing `text*` options still work as custom overrides, or you can remove them to use `translations/de.json` / `translations/en.json` automatically (`textRainExpected` etc. are only used when `showCountdown: false`).
- **New default options you can customize or turn off:** `smoothAnimation` (`true`), `darkMode` (`true`; set `false` for a bright full-color dashboard map), `showCountdown` (`true`), `showRainChart` (`true`), `showTimeline` (`true`), `showErrorStatus` (`true`), `loopEndDelay` (`1500` ms), `minPrecipitation` (`0.1` mm/h; set `0` to trigger on any trace `> 0`), `language` (`"auto"`), `mapOpacity` (`null` = auto `0.4` dark / `1.0` bright), `radarOpacity` (`0.7`), and `mapTileUrl`.
- **`frameStep` vs. `smoothAnimation`:** In the default smooth mode (`smoothAnimation: true`), all official 5-minute DWD frames are always rendered for fluid cloud morphing (timestamps advance in 5-minute steps while `frameStep` only scales overall playback speed with `animationSpeed`). Set `smoothAnimation: false` if you want discrete jumps per `frameStep` (e.g., every 10 minutes).
- **Custom CSS note:** For multi-instance compatibility and the new docked footer, styling now uses class selectors (`.rainradar-wrapper`, `.rainradar-time`, `.rainradar-canvas`, `.rainradar-footer`, `.legend-docked`) instead of global `#rainradar-*` IDs or `.radar-cloud-layer`.

### Technical Changes & Maintenance
- **Zero External Libraries & Zero CDN:** Removed OpenLayers (~700 KB) and `cdn.jsdelivr.net` completely; extracted a self-contained modular `radarRenderer.js` with a native OSM slippy-tile basemap, exact DWD polar-stereographic projection, value-space Gaussian smoothing + bilinear interpolation, mirror-optimized RGBA LUT, and VSync-synced `requestAnimationFrame` advection morphing.
- **Single-Source Bright Sky `/radar` Pipeline:** Replaced DWD GeoServer WMS multi-layer requests with Bright Sky `/radar` compressed 1×1 km DWD RV grids (lightweight dry-weather probe, full-viewport fetch only when active, compact Base64 Byte-RLE Socket.IO transfer, automatic `bbox` + downsampling for country zooms `zoomLevel <= 6`, and conditional single `/weather` lookup only for precipitation type).
- **Multi-Instance Backend, Structured Logging & Fair Use:** Isolated per-instance state and timers in `node_helper.js` via `this.identifier`, switched to MagicMirror's native `logger` (`require("logger")`) with reliable module-level `DEBUG` output (centerPeak vs. areaPeak, grid/canvas stats, tile counts) and quieter `INFO` logging (state transitions only, `suspend`/`resume` moved to `DEBUG`), added `User-Agent` headers and exponential retry backoff (30s → max 5 min), added visible `Radar: DWD` attribution + full license links (`dl-de/by-2-0`, `ODbL`, `CC-BY-SA 2.0`, `fixthemap`), hardened the attribution link for Electron touch/kiosk mirrors, wrapped browser scripts in IIFEs, set `requiresVersion: "2.25.0"`, and updated `engines.node` to `>=20.18.1`.
- **Validation, Tests & CI:** Added `config.schema.json` (100% synced with `defaults`), a zero-dependency `node:test` unit test suite (`npm test`), and a GitHub Actions CI workflow (`.github/workflows/ci.yml`) running ESLint and tests on Node 22 & 24.

## [1.0.2] - 2026-12-11
### Changed
- Refactored `MMM-RainRadarDWD.js` and `node_helper.js` into smaller helper methods with safer DOM construction (`textContent` instead of `innerHTML`) and moved inline styles into `MMM-RainRadarDWD.css`.
- Improved Bright Sky weather polling with `Promise.allSettled`, request timeouts (`AbortSignal.timeout`), and earliest-event selection across `rainSearchRadius` scan points.
- Added `rainSearchRadius` to module `defaults`, enforced proper ESLint `sourceType` per file, and updated `README.md`.

### Fixed
- Fixed Bright Sky API queries by passing both `date` (including the 60-minute backward buffer) and `last_date` so ongoing hours and midnight crossovers are reliably included.
- Fixed radar animation staying frozen after `suspend()` / `resume()` when the DWD base timestamp had not yet advanced.
- Fixed memory and timer leaks (`ResizeObserver` disconnect, OpenLayers layer/source/map disposal on hide, `domCheckTimer` cleanup, and `node_helper.js` `stop()` lifecycle).
- Fixed `logLevel: "NONE"` being ignored due to falsy `0` fallback, and avoided overlapping radar frames when updating layers.
- Fixed `alwaysVisible: true` showing a precipitation-expected label even when no precipitation is forecast.
- Fixed invalid `"type": "common.js"` and encoding issue in `package.json`.

### Chores
- Updated `globals` in devDependencies to `17.15.0`
- Updated `eslint` in devDependencies to `10.16.0`
- Fixed critical transitive devDependency vulnerability in `cross-spawn` via `npm audit fix`

## [1.0.1] - 2026-08-29
### Changed
- Switch from Carto to OSM FOSSGIS e.V. as map provider (Carto requires API Key now)

### Chores
- Updated globals in devDependencies to 17.8.0
- Updated eslint in devDependencies to 10.8.0

## [1.0.0] - 2026-07-18
### Added
- Added exact expected precipitation timestamps to logs to simplify debugging.
- Implemented MagicMirror lifecycle methods `suspend()` and `resume()` to pause OpenLayers animations and background polling when the module is hidden (e.g. by a carousel), saving CPU resources.

### Changed
- Replaced frontend `console.log` calls with the native MagicMirror `Log` object for better system integration.

### Fixed
- Fixed an interval leak in `node_helper.js` where multiple `CONFIG` notifications would spawn overlapping weather-check intervals.
- Fixed a bug in `MMM-RainRadarDWD.css` where the entire CSS code was accidentally duplicated.

## [0.9.6] - 2026-06-28
### Chores
- Updated globals in devDependencies to 17.7.0
- Updated eslint in devDependencies to 10.6.0

## [0.9.5] - 2026-05-05
### Fixed
- Tried to fix the empy Map issue after module got hidden once

### Chores
- Updated globals in devDependencies to 17.6.0
- Updated eslint in devDependencies to 10.3.0

## [0.9.4] - 2026-04-13
### Changed
- Updated lint in scripts (removed unnessary . at end of line)
- Updated globals in devDependencies to 17.5.0

### Fixed
- Electron did not render the map anymore after update of Electron


## [0.9.3] - 2026-04-10
### Added
- Added a dynamic "ping" to the DWD server. The module now requests a microscopic 2x2 pixel image every 2 minutes to check if the latest radar frame is online, ensuring the "NOW" frame is always as current as possible without triggering 404 errors.
- Added an independent background refresh loop to the frontend. The radar timeline and timestamps now update continuously while the module is visible, completely decoupled from the Bright Sky API polling interval.
- Added defineconfig to eslint.config.mjs
- Added eslint script to package.json

### Changed
- added code comments to make it easier to understand why we did certain things in a year or two ;)
- Optimized map rendering by skipping unnecessary OpenLayers updates if the latest available DWD base time hasn't changed.
- updated Eslint to 10.2.0

## [0.9.2] - 2026-04-02
### Added
- Added `rainSearchRadius` to `config.js`. The module can now perform a cross-scan (Center, North, South, East, West) to detect precipitation passing slightly off-center.

### Changed
- Enhanced PM2 debug logging to explicitly state where in the radius the precipitation was detected (e.g., `[West]`).
- Completed README.md configuration options in table

### Fixed
- Fixed a timing bug where the currently running hour was ignored by the API evaluation (added a 60-minute backward buffer).
- Fixed duplicate `[MMM-RainRadarDWD]` prefix in the terminal logs by cleaning up the custom log function.

## [0.9.1] - 2026-04-02
### Added
- Added `.gitignore` to keep the repository clean
- Added modern ESLint flat configuration (`eslint.config.mjs`)
- Added `CODE_OF_CONDUCT.md`
- Added GitHub Dependabot configuration (`.github/dependabot.yml`)
- Added an "Update" instructions section to the `README.md`.

### Changed
- Updated `README.md` links to point to the new `MagicMirrorOrg` organization (formerly `MichMich`).
- Fixed a missing trailing comma in the `config.js` example within the `README.md`.

### Fixed
- Fixed an invalid JSON syntax error (trailing comma) in the `keywords` array of `package.json`.

## [0.9.0] - 2026-03-31
### Added
- Initial Beta Release.
