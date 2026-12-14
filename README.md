# MMM-RainRadarDWD
This module has been developed mostly by vibe coding with an AI as I am not a real developer. If you want to take over the module and maintain the code, please feel free to contact me. I just wanted to get a solution for myself and happy to share the result for now =)

A smart Rain & Snow Radar module for [MagicMirror²](https://github.com/MagicMirrorOrg/MagicMirror) using data from GERMAN weather service (DWD). Hence it is only working for areas in Germany!

It displays smooth, animated radar data (past and forecast) from the official **Deutscher Wetterdienst (DWD)** on a lightweight native dark (or bright dashboard) map — **zero external CDN libraries, zero `npm install` required**.

To keep your mirror clean, the module acts smartly: It stays completely hidden during sunny weather and only pops up if rain, snow, sleet, or hail is expected at your location within your configured timeframe.

## Features
* **Smooth Value-Space Radar Canvas (Zero Pixel Edges):** Renders raw 5-minute DWD 1×1 km precipitation grids from Bright Sky `/radar` onto a single hardware-friendly Canvas overlay using bilinear + Gaussian value-space interpolation, custom mirror-optimized color LUT, and motion-vector advection morphing (`smoothAnimation`) — eliminating blocky WMS pixels and cross-fade flickering.
* **Smart Visibility (5-Minute Radar Precision):** Uses a lightweight single-request Bright Sky `/radar` check during dry weather and fetches the full radar animation grid only when precipitation is detected (or `alwaysVisible: true`), keeping map clouds, countdown, and sparkline 100% synchronized.
* **Real Rain Countdown & Intensity Sparkline:** Displays when precipitation starts and how long it is expected to last (e.g., `Rain in ~15 Min (~40 Min)`), plus an optional 2-hour intensity bar chart docked cleanly below the map so no map area is covered.
* **Precipitation Detection:** Automatically determines whether to expect rain, snow, sleet, or hail via Bright Sky `/weather` (only queried when precipitation is actually detected).
* **Official Data:** Uses official DWD RV radar data (up to 2 hours past and 2 hours nowcast in 5-minute resolution) via Bright Sky `/radar`.
* **Automatic Localization:** Supports MagicMirror²'s built-in translation system (`en` and `de` included) automatically matching your mirror's language, with an optional per-module `language` override (`"auto"`, `"de"`, `"en"`) and optional per-label text overrides.
* **Zero External Libraries & Zero CDN:** Built-in lightweight OSM slippy-tile basemap and modular `radarRenderer.js` — no OpenLayers, no external CDN, no `npm install` required.
* **Multi-Instance Ready:** Supports multiple independent radar instances on the same mirror (e.g., home + workplace) with isolated state, timers, and DOM.
* **Mirror & Dashboard Display:** Supports both an inverted dark mirror map (`darkMode: true`, default) and a bright full-color OSM map for wall dashboards (`darkMode: false`), plus a subtle timeline progress bar with a `NOW` marker at the top edge above the timestamp (`showTimeline`), VSync-synced `requestAnimationFrame` playback, configurable pause at the end of the loop, and opacity/tile fine-tuning.
* **Resource Friendly:** Automatically pauses radar animations when hidden or suspended (e.g., in page carousels), uses lightweight single-request probes during dry weather, and cleans up map resources when hidden.

  
![Demo](rainradar.gif)

## Installation

1. Navigate into your MagicMirror `modules` folder:
   ```bash
   cd ~/MagicMirror/modules
   ```
2. Clone this repository:
   ```bash
   git clone https://github.com/realoliwer/MMM-RainRadarDWD.git
   ```
3. Restart your MagicMirror, e.g. with:
   ```bash
   pm2 restart MagicMirror
   ```
   No additional `npm install` is required!

## Update

To update the module to the latest version, navigate to your module folder and pull the latest changes:

1. Pull the changes:
   ```bash
   cd ~/MagicMirror/modules/MMM-RainRadarDWD
   git pull
   ```
2. Restart your mirror:
   ```bash
   pm2 restart MagicMirror
   ```

## Configuration

Add the module to your `config/config.js` file. All parameters are optional and will fall back to defaults if omitted. There are quite a number of configuration options available, but you only need to configure `lat` and `lon` for your location to make the module work!

Basic configuration:
```javascript
{
    module: "MMM-RainRadarDWD",
    position: "top_right",
    config: {
        lat: 53.5511,
        lon: 9.9937,
    }
},
```

Configuration with all parameters and short explanation (see also table below):
```javascript
{
    module: "MMM-RainRadarDWD",
    position: "top_right",
    config: {
        lat: 53.5511,                  // Latitude (e.g., Hamburg)
        lon: 9.9937,                   // Longitude
        
        // --- Visibility & Logic ---
        alwaysVisible: false,          // TRUE: map is always there. FALSE: pops up only if rain/snow is coming.
        showIfRainWithin: 120,         // Timeframe (minutes) to check for upcoming precipitation.
        rainSearchRadius: 0,           // Area scan radius in km around your location (0 = exact 1x1 km cell, max 50 km).
        minPrecipitation: 0.1,         // Minimum precipitation rate in mm/h to trigger the radar (0 = any detection).
        
        // --- Time Frames (DWD Limits: max 120 past, max 120 future) ---
        timePast: 60,                  // How many minutes into the past to animate?
        timeFuture: 120,               // How many minutes into the future to animate?

        // --- Animation & Playback ---
        smoothAnimation: true,         // TRUE: fluid motion-morphed clouds using all 5-min DWD frames (~18 FPS). FALSE: discrete jumps per frameStep.
        frameStep: 10,                 // Only skips frames when smoothAnimation is FALSE (min 5). In smooth mode, scales playback speed with animationSpeed.
        animationSpeed: 2000,          // Duration of one frameStep interval in ms (controls overall playback speed)
        loopEndDelay: 1500,            // Extra pause (ms) on the last forecast frame before restarting loop
        
        // --- Appearance & Mirror Fine-Tuning ---
        width: "350px",                // Module width
        height: "350px",               // Module height
        border: "none",                // e.g., "2px solid #ffffff"
        zoomLevel: 9,                  // Map Zoom (9-10 recommended for region view)
        cloudBlur: 12,                 // Softens radar pixels (0 = sharp grid, higher = softer clouds)
        darkMode: true,                // TRUE: dark inverted map for mirrors. FALSE: bright full-color OSM map for dashboards.
        mapOpacity: null,              // Base map opacity (0.0 - 1.0; null = auto: 0.4 in darkMode, 1.0 in bright mode)
        radarOpacity: 0.7,             // Radar cloud overlay opacity (0.0 - 1.0)
        mapTileUrl: "https://tile.openstreetmap.de/{z}/{x}/{y}.png", // Custom XYZ tile server URL
        markerSymbol: "fa-home",       // FontAwesome icon for your location
        markerColor: "#ff0000",        // Color of the center marker
        
        // --- Overlays & Legend ---
        showLegend: true,              // Show the custom CSS color scale (docks compactly below map when "bottom")
        legendPosition: "bottom",      // Options: "top", "bottom", "left", "right"
        showCountdown: true,           // Show start & duration countdown (e.g. "Rain in ~15 Min (~40 Min)")
        showRainChart: true,           // Show 2-hour mini precipitation intensity bar chart below the map
        showTimeline: true,            // Show subtle animation progress bar with NOW marker at the top edge (set false to hide)
        showErrorStatus: true,         // Show compact outage/error status notice if the API is unreachable (set false to stay hidden)
        
        // --- Language ---
        language: "auto",              // "auto" (uses MagicMirror language), "de", or "en"
        
        // --- System ---
        updateInterval: 600000,        // Check Bright Sky radar API every 10 minutes (auto-capped to 5 min while visible)
        logLevel: "ERROR"              // "NONE", "ERROR", "INFO", "DEBUG"
    }
},
```

## Configuration Options

| Parameter | Type | Default | Description |
|---|---|---|---|
| `lat` | Number | `53.5511` | Latitude of your location. |
| `lon` | Number | `9.9937` | Longitude of your location. |
| `alwaysVisible` | Boolean | `false` | If `true`, the map is always shown (without a precipitation-expected label if no precipitation is detected). If `false`, it acts smartly and only shows up when precipitation is detected. |
| `showIfRainWithin`| Number | `120` | If `alwaysVisible` is `false`, the module checks if precipitation is expected within this amount of minutes using 5-minute DWD radar data. |
| `rainSearchRadius`| Number | `0` | Area scan radius in km around your location (`0` checks the exact 1×1 km DWD radar cell; up to `50` km in a single `/radar` request) used to trigger map visibility when storms pass nearby. The 2-hour sparkline and countdown still reflect your exact location (showing `Rain nearby (≤X km)` if only the surrounding radius is affected). |
| `minPrecipitation`| Number | `0.1` | Minimum precipitation rate in `mm/h` required to trigger the radar (e.g., `0.1` for light rain, `0.5` to ignore drizzle, `0` for any detection). |
| `timePast` | Number | `60` | How many minutes into the past the radar should show. Max: 120. |
| `timeFuture` | Number | `120` | How many minutes into the future the forecast should show. Max: 120. |
| `smoothAnimation`| Boolean | `true` | Continuously morph and advect clouds across **all 5-minute DWD frames** for fluid motion (`false` disables morphing and jumps discretely per `frameStep`). |
| `frameStep` | Number | `10` | **Works with `smoothAnimation`:** When `smoothAnimation: false`, sets the discrete minute jumps between displayed frames (minimum `5`, rounded to 5-min steps). When `smoothAnimation: true`, all 5-minute frames are always shown and `frameStep` only scales overall playback speed together with `animationSpeed`. |
| `animationSpeed`| Number | `2000` | Milliseconds per `frameStep` interval (controls overall playback speed in both smooth and discrete mode). |
| `loopEndDelay`| Number | `1500` | Extra pause in milliseconds on the last forecast frame before the loop restarts (`0` disables the pause). |
| `width` | String | `"350px"` | Width of the module container. |
| `height` | String | `"350px"` | Height of the module container. |
| `border` | String | `"none"` | CSS border property (e.g., `"2px solid #fff"`). |
| `zoomLevel` | Number | `9` | Initial map zoom. (9-10 recommended for regional view). |
| `cloudBlur` | Number | `12` | Value-space Gaussian smoothing strength applied to the raw radar grid before coloring (`0` = crisp bilinear interpolation only; higher values create softer cloud edges). |
| `darkMode` | Boolean | `true` | `true` applies an inverted dark map style for two-way mirrors; `false` renders bright full-color OSM tiles ideal for wall dashboards. |
| `mapOpacity` | Number\|null | `null` | Opacity (`0.0`–`1.0`) of the base map. Leave `null` for automatic defaults (`0.4` when `darkMode: true`, `1.0` when `darkMode: false`). |
| `radarOpacity` | Number | `0.7` | Opacity (`0.0`–`1.0`) of the radar cloud layer for mirror contrast fine-tuning. |
| `mapTileUrl` | String | `"https://tile.openstreetmap.de/{z}/{x}/{y}.png"` | Custom XYZ map tile URL template (`{z}`, `{x}`, `{y}`, optional `{s}` subdomain). |
| `markerSymbol` | String | `"fa-home"` | FontAwesome icon name for the center location marker. |
| `markerColor` | String | `"#ff0000"`| Color of the center location marker. |
| `showLegend` | Boolean | `true` | Show the custom CSS color scale (renders as a compact docked bar below the map when `legendPosition` is `"bottom"`). |
| `legendPosition`| String | `"bottom"`| Position of the legend. Options: `"top"`, `"bottom"` (docked below map), `"left"`, `"right"`. |
| `showCountdown`| Boolean | `true` | Show the real-time start/duration countdown (e.g. `Rain in ~15 Min (~40 Min)`) below the frame timestamp. |
| `showRainChart`| Boolean | `true` | Show the 2-hour mini precipitation intensity sparkline bar chart for your exact location docked cleanly below the map. |
| `showTimeline`| Boolean | `true` | Show the subtle animation progress bar with a `NOW` marker at the top edge above the timestamp (`false` hides it). |
| `showErrorStatus`| Boolean | `true` | Show a compact localized status notice (including the reason, e.g. HTTP 502 / timeout / network) if Bright Sky is unreachable for 3+ consecutive checks, or an inline stale-data warning while the map is visible (`false` keeps the module silent during outages). |
| `language` | String | `"auto"` | Module language. `"auto"` follows your MagicMirror's global `language` setting (automatically falling back to English for unsupported languages); set `"de"` or `"en"` to override it just for this module. |
| `updateInterval`| Number | `600000` | How often (in milliseconds) to check the Bright Sky radar API when hidden. Default is 10 minutes (`600000`); while visible, refreshes automatically at least every 5 minutes. Minimum is 1 minute (`60000`). |
| `logLevel` | String | `"ERROR"` | Terminal output verbosity. Choose `"NONE"`, `"ERROR"`, `"INFO"`, or `"DEBUG"`. |

<details>
<summary>Optional Text Overrides (Legacy)</summary>

Labels are translated automatically via `translations/de.json` and `translations/en.json`, so manual `text*` entries are no longer needed. Existing `1.0.x` text options still work as optional overrides (`default: null`):

`textPast`, `textNow`, `textForecast`, `textRainExpected`, `textSnowExpected`, `textSleetExpected`, `textHailExpected`, `textLoading`, `textLight`, `textHeavy`

</details>

## Zoom Levels Reference

Web Mercator uses a logarithmic scale for zoom levels (wide country zooms `4–6` automatically cover Germany via downsampled Bright Sky radar boxes):

* **4 – 6:** Country level (e.g., all of Germany).
* **7 – 8:** State level (good to see incoming fronts from afar).
* **9 – 10:** Regional level (best balance between overview and detail — recommended).
* **11 – 13:** City / District level (you can see parts of your city).
* **14+:** Street level (not recommended, as radar cells are 1×1 km).

## Credits & Attribution

This module relies on several amazing open data sources and open-source projects. By using this module, you agree to their respective terms of use:

* **Weather & Radar Data:** Deutscher Wetterdienst (DWD). Data provided under the [Datenlizenz Deutschland – Namensnennung – Version 2.0 (`dl-de/by-2-0`)](https://www.govdata.de/dl-de/by-2-0) (raw 1×1 km RV precipitation grids are spatially interpolated, advected, and color-mapped on Canvas for smooth mirror display).
* **API Endpoint:** Weather & 5-minute radar queries are powered by the open-source [Bright Sky API](https://brightsky.dev/) (MIT License), serving official DWD Open Data.
* **Base Map:** Map tiles by [FOSSGIS e.V.](https://www.fossgis.de/) ([CC-BY-SA 2.0](https://creativecommons.org/licenses/by-sa/2.0/)), map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) ([ODbL](https://opendatacommons.org/licenses/odbl/)) — [Report a map issue](https://www.openstreetmap.org/fixthemap). Please respect FOSSGIS fair-use guidelines; you can configure an alternative tile server via `mapTileUrl`.

## License
MIT License
