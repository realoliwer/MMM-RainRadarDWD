# MMM-RainRadarDWD
This module has been developed mostly by vibe coding with an AI as I am not a real developer. If you want to take over the module and maintain the code, please feel free to contact me. I just wanted to get a solution for myself and happy to share the result for now =)

A smart Rain & Snow Radar module for [MagicMirror²](https://github.com/MagicMirrorOrg/MagicMirror) using data from GERMAN weather service (DWD). Hence it is only working for areas in Germany!

It displays smooth, animated radar data (past and forecast) from the official **Deutscher Wetterdienst (DWD)** on a clean dark mirror (or bright dashboard) map — **zero external libraries, zero `npm install` required**.

To keep your mirror clean, the module acts smartly: It stays completely hidden during sunny weather and only pops up if rain, snow, sleet, or hail is expected at your location within your configured timeframe.

## Features
* **Smooth, Pixel-Free Radar Animation:** Rain and snow clouds glide smoothly across the map — showing up to 2 hours of past movement and 2 hours of official DWD forecast.
* **Smart Auto-Hide:** Stays completely hidden during dry weather and only appears when precipitation is expected at your location (or within a configurable radius) — with customizable drizzle filtering.
* **Rain Countdown & 2-Hour Bar Chart:** Tells you at a glance when rain starts and how long it will last (e.g., `Rain in ~15 Min (~40 Min)`), paired with a compact 2-hour intensity chart with live underline cursor (and an ultra-compact `chartOnly` mode without map tiles).
* **Rain, Snow, Sleet, Hail & DWD Warnings:** Automatically detects the type of incoming precipitation (German and English included) and displays an official color-coded DWD weather warning badge when alerts are active.
* **Mirror & Dashboard Ready:** Choose between a sleek dark map optimized for two-way mirrors and a bright full-color map with a dedicated high-contrast radar palette for wall dashboards, plus multi-instance `locationLabel` support and automatic alignment in any MagicMirror² position.
* **Lightweight & Plug-and-Play:** No `npm install`, no external libraries, and automatically pauses animations when hidden or switched away (e.g., in page carousels).

  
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
        displayMode: "map",            // "map" (full radar map + chart) or "chartOnly" (ultra-compact 2h chart & countdown, 0% GPU)
        locationLabel: null,           // Optional short title (e.g. "Home", "Office") for multi-instance setups
        showIfRainWithin: 120,         // Timeframe (minutes) to check for upcoming precipitation.
        rainSearchRadius: 0,           // Area scan radius in km around your location (0 = exact 1x1 km cell, max 50 km).
        minPrecipitation: 0.1,         // Minimum precipitation rate in mm/h to trigger the radar (0 = any detection).
        
        // --- Time Frames (DWD Limits: max 120 past, max 120 future) ---
        timePast: 60,                  // How many minutes into the past to animate?
        timeFuture: 120,               // How many minutes into the future to animate?

        // --- Animation & Playback ---
        smoothAnimation: true,         // TRUE: fluid motion-morphed clouds using all 5-min DWD frames. FALSE: discrete jumps per frameStep.
        animationFps: 15,              // Target FPS in smooth mode (1-30; 15 is Raspberry Pi friendly, lower to 8-10 on older Pis)
        frameStep: 10,                 // Only skips frames when smoothAnimation is FALSE (min 5). In smooth mode, scales playback speed with animationSpeed.
        animationSpeed: 2000,          // Duration of one frameStep interval in ms (controls overall playback speed)
        nowFrameDelay: 0,              // Optional extra pause (ms) on the NOW (0 min) frame (e.g. 800; 0 disables pause)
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
        markerSymbol: "fa-home",       // FontAwesome icon for your location (set null or "" to hide marker)
        markerColor: "#ff0000",        // Color of the center marker
        
        // --- Overlays & Legend ---
        showLegend: true,              // Show the custom CSS color scale (docks compactly below map when "bottom")
        legendPosition: "bottom",      // Options: "top", "bottom", "left", "right"
        showCountdown: true,           // Show start & duration countdown (e.g. "Rain in ~15 Min (~40 Min)")
        showRainChart: true,           // Show 2-hour mini precipitation intensity bar chart with live cursor below the map
        showTimeline: true,            // Show subtle animation progress bar with NOW marker at the top edge (set false to hide)
        showAlerts: true,              // Show compact official DWD weather warning badge (via Bright Sky /alerts) when active
        showSearchRadius: false,       // Draw a subtle dashed circle on the map for your rainSearchRadius (when > 0 km)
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
| `displayMode` | String | `"map"` | `"map"` renders the full radar map with sparkline; `"chartOnly"` renders a compact 2-hour bar chart & countdown card without map tiles or canvas GPU usage (great for small mirrors or a second location). |
| `locationLabel` | String\|null | `null` | Optional short label (e.g. `"Home"`, `"Office"`) prefixed in the header to distinguish multiple instances. |
| `showIfRainWithin`| Number | `120` | If `alwaysVisible` is `false`, the module checks if precipitation is expected within this amount of minutes using 5-minute DWD radar data. |
| `rainSearchRadius`| Number | `0` | Area scan radius in km around your location (`0` checks the exact 1×1 km DWD radar cell; up to `50` km in a single `/radar` request) used to trigger map visibility when storms pass nearby. The 2-hour sparkline and countdown still reflect your exact location (showing `Rain nearby (≤X km)` if only the surrounding radius is affected). |
| `minPrecipitation`| Number | `0.1` | Minimum precipitation rate in `mm/h` required to trigger the radar (e.g., `0.1` for light rain, `0.5` to ignore drizzle, `0` for any detection). |
| `timePast` | Number | `60` | How many minutes into the past the radar should show. Max: 120. |
| `timeFuture` | Number | `120` | How many minutes into the future the forecast should show. Max: 120. |
| `smoothAnimation`| Boolean | `true` | Continuously morph and advect clouds across **all 5-minute DWD frames** for fluid motion (`false` disables morphing and jumps discretely per `frameStep`). |
| `animationFps` | Number | `15` | Target frame rate (`1`–`30` FPS) when `smoothAnimation: true`. Defaults to `15` FPS for low Raspberry Pi GPU usage (lower to `8`–`10` on older Pis or set `smoothAnimation: false` for minimal load). Automatically pauses when PIR/screen-off notifications (`USER_PRESENCE`, `SCREEN_OFF`, `MONITOR_OFF`) are received. |
| `frameStep` | Number | `10` | **Works with `smoothAnimation`:** When `smoothAnimation: false`, sets the discrete minute jumps between displayed frames (minimum `5`, rounded to 5-min steps). When `smoothAnimation: true`, all 5-minute frames are always shown and `frameStep` only scales overall playback speed together with `animationSpeed`. |
| `animationSpeed`| Number | `2000` | Milliseconds per `frameStep` interval (controls overall playback speed in both smooth and discrete mode). |
| `nowFrameDelay` | Number | `0` | Optional extra pause in milliseconds when crossing the `NOW` (`0 min`) frame (e.g., `800`) to highlight current precipitation (`0` disables the pause). |
| `loopEndDelay`| Number | `1500` | Extra pause in milliseconds on the last forecast frame before the loop restarts (`0` disables the pause). |
| `width` | String | `"350px"` | Width of the module container. |
| `height` | String | `"350px"` | Height of the module container. |
| `border` | String | `"none"` | CSS border property (e.g., `"2px solid #fff"`). |
| `zoomLevel` | Number | `9` | Initial map zoom. (9-10 recommended for regional view). |
| `cloudBlur` | Number | `12` | Value-space Gaussian smoothing strength applied to the raw radar grid before coloring (`0` = crisp bilinear interpolation only; higher values create softer cloud edges). |
| `darkMode` | Boolean | `true` | `true` applies an inverted dark map style for two-way mirrors; `false` renders bright full-color OSM tiles with a high-contrast precipitation color palette ideal for wall dashboards. |
| `mapOpacity` | Number\|null | `null` | Opacity (`0.0`–`1.0`) of the base map. Leave `null` for automatic defaults (`0.4` when `darkMode: true`, `1.0` when `darkMode: false`). |
| `radarOpacity` | Number | `0.7` | Opacity (`0.0`–`1.0`) of the radar cloud layer for mirror contrast fine-tuning. |
| `mapTileUrl` | String | `"https://tile.openstreetmap.de/{z}/{x}/{y}.png"` | Custom XYZ map tile URL template (`{z}`, `{x}`, `{y}`, optional `{s}` subdomain). |
| `markerSymbol` | String\|null | `"fa-home"` | FontAwesome icon name for the center location marker (set `null` or `""` to hide the marker, useful on small displays or wide country zooms). |
| `markerColor` | String | `"#ff0000"`| Color of the center location marker. |
| `showLegend` | Boolean | `true` | Show the custom CSS color scale (renders as a compact docked bar outside the map when `legendPosition` is `"bottom"` or `"top"`). |
| `legendPosition`| String | `"bottom"`| Position of the legend. Options: `"bottom"` (docked below map), `"top"` (docked above map), `"left"`, `"right"`. |
| `showCountdown`| Boolean | `true` | Show the real-time start/duration countdown (e.g. `Rain in ~15 Min (~40 Min)`) below the frame timestamp. |
| `showRainChart`| Boolean | `true` | Show the 2-hour mini precipitation intensity sparkline bar chart for your exact location docked cleanly below the map, with a live underline cursor synchronized to the forecast animation (automatically collapses into a compact dry summary row when no precipitation is expected). |
| `showTimeline`| Boolean | `true` | Show the subtle animation progress bar with a `NOW` marker at the top edge above the timestamp (`false` hides it). |
| `showAlerts` | Boolean | `true` | Display a compact color-coded official DWD weather warning badge (Level 1–4 via Bright Sky `/alerts`) when an alert is active for your location (`false` disables the lookup). |
| `showSearchRadius` | Boolean | `false` | Draw a subtle dashed circle around the center marker visualizing your configured `rainSearchRadius` in km. |
| `showErrorStatus`| Boolean | `true` | Show a compact localized status notice (including the reason, e.g. out of DWD coverage / HTTP 502 / timeout / network) if coordinates are outside DWD coverage or Bright Sky is unreachable for 3+ consecutive checks, or an inline stale-data warning while the map is visible (`false` keeps the module silent). |
| `language` | String | `"auto"` | Module language. `"auto"` follows your MagicMirror's global `language` setting (automatically falling back to English for unsupported languages); set `"de"` or `"en"` to override it just for this module. |
| `updateInterval`| Number | `600000` | How often (in milliseconds) to check the Bright Sky radar API when hidden. Default is 10 minutes (`600000`); while visible, refreshes automatically at least every 5 minutes. Minimum is 1 minute (`60000`). |
| `logLevel` | String | `"ERROR"` | Terminal output verbosity. Choose `"NONE"`, `"ERROR"`, `"INFO"`, or `"DEBUG"`. |

<details>
<summary>Deprecated Text Overrides (1.0.x Compatibility)</summary>

> **Deprecated:** The manual `text*` options from version `1.0.x` are deprecated as of `2.0.0` and will be removed in a future release. Labels are now translated automatically via `translations/de.json` and `translations/en.json` using the `language` setting (`"auto"`, `"de"`, `"en"`). Please remove these options from your `config.js` when upgrading (`default: null`):

`textPast`, `textNow`, `textForecast`, `textRainExpected`, `textSnowExpected`, `textSleetExpected`, `textHailExpected`, `textLoading`, `textLight`, `textHeavy`

</details>

## Performance Tips (Raspberry Pi & Low-Power Hardware)

The radar canvas is tuned for low GPU usage by default (`animationFps: 15`, compact internal canvas, dirty-rect uploads, dry-frame skipping, and automatic pause when PIR/screen-off notifications like `USER_PRESENCE` or `SCREEN_OFF` arrive). If you run MagicMirror² on older or lower-power hardware (such as a Raspberry Pi Zero 2 W or Pi 3) and notice elevated `electron --type=gpu-process` CPU usage while the radar is visible:

* **Check GPU acceleration:** On Raspberry Pi, make sure Electron hardware acceleration is enabled (`ELECTRON_ENABLE_GPU=1` — when set to `0`, software rendering in `gpu-process` causes high CPU load for any Canvas animation).
* **Lower the frame rate:** Set `animationFps: 8` or `10` (still smooth for slow-moving clouds, noticeably less GPU load).
* **Or switch to discrete stepping:** Set `smoothAnimation: false` (updates the canvas only once per `animationSpeed` interval, near-zero GPU load).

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
