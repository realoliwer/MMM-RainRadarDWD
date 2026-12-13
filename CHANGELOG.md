# Changelog - MMM-RainRadarDWD

All notable changes to this project will be documented in this file.


## [1.1.0] - Unreleased
### Added
- Replaced OpenLayers (~700 KB CDN dependency) and DWD GeoServer WMS multi-layer rendering with a completely self-contained, zero-CDN rendering engine (`radarRenderer.js`): native OSM slippy-tile basemap + single-Canvas DWD radar renderer powered directly by Bright Sky `/radar` compressed 1×1 km RV grids, applying exact polar-stereographic projection, value-space Gaussian smoothing & bilinear interpolation before coloring through a mirror-optimized RGBA LUT, and VSync-synced `requestAnimationFrame` motion-vector advection morphing (`smoothAnimation`, default `true`).
- Added true multi-instance support (`this.identifier` per instance in `node_helper.js` and scoped DOM refs / class-based CSS in the frontend) so multiple radar locations can run side by side on one mirror.
- Added compact Base64 Byte-RLE quantized grid encoding (~6×–8× smaller Socket.IO payloads) and automatic DWD `bbox` + block downsampling for country-wide zoom levels (`zoomLevel <= 6`).
- Added native MagicMirror² translation support (`translations/en.json` and `translations/de.json`) automatically following your mirror's global `language` setting, plus a per-module `language` option (`"auto"`, `"de"`, `"en"`) to override the mirror language if desired.
- Switched smart visibility detection to the Bright Sky `/radar` endpoint (official DWD 5-minute 1×1 km RV radar grid) with a lightweight dry-weather probe and single-request full-viewport fetch when active, querying `/weather` only when precipitation is detected to determine the precipitation type (`rain`/`snow`/`sleet`/`hail`).
- Added real precipitation countdown banner (`showCountdown`, e.g., `Rain in ~15 Min (~40 Min)` / `Regen aktuell (~35 Min)` for your exact location, or `Rain nearby (≤5 km)` / `Regen in der Nähe (≤5 km)` when precipitation is only passing within `rainSearchRadius`), automatically localized via `translations/`.
- Added optional 2-hour mini precipitation intensity sparkline (`showRainChart`) strictly reflecting your exact location (center 1×1 km DWD radar cell) and docked cleanly below the map together with a compact single-row bottom legend (`legendPosition: "bottom"`), keeping the map unobstructed.
- Added configurable minimum precipitation threshold `minPrecipitation` (in `mm/h`, default `0.1`) to filter out negligible drizzle.
- Added configurable pause at the end of each animation loop (`loopEndDelay`, default `1500` ms) and a subtle timeline progress bar with a `NOW` marker at the top edge above the timestamp (`showTimeline`, can be disabled with `false`).
- Added mirror fine-tuning options `mapOpacity` (default `0.4`), `radarOpacity` (default `0.7`), and `mapTileUrl`.
- Added `config.schema.json` for MagicMirror² configuration validation and editor/GUI support.
- Added built-in zero-dependency unit test suite (`npm test` via `node --test`) and GitHub Actions CI workflow (`.github/workflows/ci.yml`) running ESLint and unit tests on Node 22 & 24 for pushes and pull requests.

### Changed
- Removed `cdn.jsdelivr.net` / OpenLayers external script & stylesheet dependencies completely (zero CDN dependencies, zero `npm install` required).
- Streamlined `README.md` configuration by replacing the individual `text*` options in the main example and options table with `language: "auto"`, keeping the legacy `text*` options documented as optional overrides for backwards compatibility.
- Aligned with MagicMirror², Node.js, Electron, and API fair-use/license best practices: wrapped browser scripts in IIFEs to prevent global scope collisions, added `requiresVersion: "2.25.0"`, switched `node_helper.js` to MagicMirror's native `logger` (`require("logger")`), added a `User-Agent` header and exponential retry backoff (30s → max 5 min) for Bright Sky requests, added visible `Radar: DWD` attribution on the map and full license links (`dl-de/by-2-0`, `ODbL`, `CC-BY-SA 2.0`, `fixthemap`) in `README.md`, hardened the attribution overlay for touchscreen/kiosk Electron mirrors, and updated `engines.node` to `>=20.18.1`.

### Upgrade Notes (No Breaking Changes)
- Existing configurations continue to work without changes; no config options from `1.0.x` were removed or renamed.
- **Automatic translations:** German and English labels are now applied automatically based on MagicMirror's global `language` setting (or the new per-module `language: "de"` / `"en"` option). Any existing `text*` options in your `config.js` still take precedence as custom overrides – or you can remove them to keep your `config.js` much cleaner (`textRainExpected` etc. are only used when `showCountdown: false`).
- **New default UI, Canvas renderer & multi-instance CSS:** `smoothAnimation`, `showCountdown`, `showRainChart`, `showTimeline` (top progress bar above the timestamp; set `false` to hide), and `loopEndDelay` (`1500` ms) are active out of the box and can be disabled individually. When `showRainChart` is active or `legendPosition` is `"bottom"`, they render in a docked footer (`.rainradar-footer`) below the map inside your configured `height` so the map stays unobstructed. For multi-instance compatibility, styling now uses class selectors (`.rainradar-wrapper`, `.rainradar-time`, `.rainradar-canvas`, `.rainradar-footer`, `.legend-docked`) instead of global `#rainradar-*` IDs.
- **Sensitivity & radius:** `minPrecipitation` now defaults to `0.1` mm/h (set `0` to trigger on any trace `> 0` as before). `rainSearchRadius` keeps the same `km` unit and now scans the full area around your location (up to `50` km) in a single request.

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
