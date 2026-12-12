# MMM-RainRadarDWD
This module has been developed mostly by vibe coding with an AI as I am not a real developer. If you want to take over the module and maintaine the code, please feel free to contact me. I just wanted to get a solution for myself and happy to share the result for now =)

A smart Rain & Snow Radar module for [MagicMirror²](https://github.com/MagicMirrorOrg/MagicMirror) using data from GERMAN weather service (DWD). Hence it is only working for areas in Germany!

It displays animated radar data (past and forecast) from the official **Deutscher Wetterdienst (DWD)** on an OpenLayers map. 

To keep your mirror clean, the module acts smartly: It stays completely hidden during sunny weather and only pops up if rain, snow, sleet, or hail is expected at your location within your configured timeframe.

## Features
* **Smart Visibility (5-Minute Radar Precision):** Uses Bright Sky's `/radar` endpoint (exact DWD 1×1 km 5-minute RV data) to detect precipitation within your configured radius in a single request – 100% synchronized with the clouds shown on the map.
* **Real Rain Countdown & Intensity Sparkline:** Displays when precipitation starts and how long it is expected to last (e.g., `Rain in ~15 Min (~40 Min)`), plus an optional 2-hour intensity bar chart docked cleanly below the map so no map area is covered.
* **Precipitation Detection:** Automatically determines whether to expect rain, snow, sleet, or hail via Bright Sky `/weather` (only queried when precipitation is actually detected).
* **Official Data:** Uses DWD WMS `dwd:Niederschlagsradar` for up to 2 hours of past measurements and 2 hours of future forecasting (Nowcast).
* **Mirror-Ready Display:** Includes a subtle timeline progress bar with a `NOW` marker right at the top edge above the timestamp (can be turned off via `showTimeline: false`), configurable pause at the end of the loop, and opacity/tile fine-tuning for two-way mirrors.
* **Resource Friendly:** Automatically pauses animations and background updates when hidden or suspended (e.g., in page carousels), and cleans up map resources when not needed.

  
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
3. Restart your MagicMirror;e.g. with
   ```bash
   pm2 restart MagicMirror.
   ```
  No additional npm install is required! 

## Update

To update the module to the latest version, navigate to your module folder and pull the latest changes:
  1. pull the changes
   ```Bash
   cd ~/MagicMirror/modules/MMM-RainRadarDWD
   git pull
   ```
  2. restart your mirror
   ```bash
   pm2 restart MagicMirror.
   ```
## Configuration

Add the module to your config/config.js file. All parameters are optional and will fall back to defaults if omitted. There are quite a number of configuration options available, but you only need to configure lat and lon for your location to make the module work!

Basic configuration:
```
{
    module: "MMM-RainRadarDWD",
    position: "top_right",
    config: {
        lat: 53.5511,
        lon: 9.9937,
    }
},
```

Configuration with all parameters and short explanation (see also table below)
```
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
        frameStep: 10,                 // Minutes per frame jump (Recommended: 5 or 10)
        
        // --- Appearance & Mirror Fine-Tuning ---
        width: "350px",                // Module width
        height: "350px",               // Module height
        border: "none",                // e.g., "2px solid #ffffff"
        zoomLevel: 9,                  // Map Zoom (9-10 recommended for region view)
        cloudBlur: 12,                 // Softens radar pixels (0 = sharp grid, higher = softer clouds)
        mapOpacity: 0.4,               // Base map opacity (0.0 - 1.0) for two-way mirror tuning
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
        
        // --- Language & Text ---
        textPast: "PAST",
        textNow: "NOW",
        textForecast: "FORECAST",
        textRainExpected: " - Rain expected:",
        textSnowExpected: " - Snow expected:",
        textSleetExpected: " - Sleet expected:",
        textHailExpected: " - Hail expected:",
        textPrecipRain: "Rain",
        textPrecipSnow: "Snow",
        textPrecipSleet: "Sleet",
        textPrecipHail: "Hail",
        textIn: "in",
        textMin: "Min",
        textNowShort: "now",
        textLoading: "Loading data...",
        textLight: "Light",            // Legend text for light rain
        textHeavy: "Heavy",            // Legend text for heavy rain/hail
        
        // --- System ---
        animationSpeed: 2000,          // Duration of one frame in ms (2000ms recommended for smooth fade)
        loopEndDelay: 1500,            // Extra pause (ms) on the last forecast frame before restarting loop
        updateInterval: 600000,        // Check Bright Sky radar API every 10 minutes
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
| `rainSearchRadius`| Number | `0` | Area scan radius in km around your location (`0` checks the exact 1×1 km DWD radar cell; up to `50` km scanned in a single `/radar` request). |
| `minPrecipitation`| Number | `0.1` | Minimum precipitation rate in `mm/h` required to trigger the radar (e.g., `0.1` for light rain, `0.5` to ignore drizzle, `0` for any detection). |
| `timePast` | Number | `60` | How many minutes into the past the radar should show. Max: 120. |
| `timeFuture` | Number | `120` | How many minutes into the future the forecast should show. Max: 120. |
| `frameStep` | Number | `10` | The minute increments between frames. Default is 10. Minimum is 5. |
| `animationSpeed`| Number | `2000` | Milliseconds per frame. `2000` is highly recommended to allow the CSS cross-fade animation to look smooth. |
| `loopEndDelay`| Number | `1500` | Extra pause in milliseconds on the last forecast frame before the loop restarts (`0` disables the pause). |
| `updateInterval`| Number | `600000` | How often (in milliseconds) to check the Bright Sky radar API for upcoming precipitation. Default is 10 minutes (`600000`). Minimum is 1 minute (`60000`). |
| `width` | String | `"350px"` | Width of the module container. |
| `height` | String | `"350px"` | Height of the module container. |
| `border` | String | `"none"` | CSS border property (e.g., `"2px solid #fff"`). |
| `zoomLevel` | Number | `9` | Initial map zoom. (9-10 recommended for regional view). |
| `cloudBlur` | Number | `12` | CSS blur applied to the radar layer. `0` shows the raw grid. Higher values create softer clouds. |
| `mapOpacity` | Number | `0.4` | Opacity (`0.0`–`1.0`) of the dark base map for mirror contrast fine-tuning. |
| `radarOpacity` | Number | `0.7` | Opacity (`0.0`–`1.0`) of the radar cloud layer for mirror contrast fine-tuning. |
| `mapTileUrl` | String | `"https://tile.openstreetmap.de/{z}/{x}/{y}.png"` | Custom XYZ map tile URL template (`{z}`, `{x}`, `{y}`). |
| `markerSymbol` | String | `"fa-home"` | FontAwesome icon name for the center location marker. |
| `markerColor` | String | `"#ff0000"`| Color of the center location marker. |
| `showLegend` | Boolean | `true` | Show the custom CSS color scale (renders as a compact docked bar below the map when `legendPosition` is `"bottom"`). |
| `legendPosition`| String | `"bottom"`| Position of the legend. Options: `"top"`, `"bottom"` (docked below map), `"left"`, `"right"`. |
| `showCountdown`| Boolean | `true` | Show the real-time start/duration countdown (e.g. `Rain in ~15 Min (~40 Min)`) below the frame timestamp. |
| `showRainChart`| Boolean | `true` | Show the 2-hour mini precipitation intensity sparkline bar chart docked cleanly below the map. |
| `showTimeline`| Boolean | `true` | Show the subtle animation progress bar with a `NOW` marker at the top edge above the timestamp (`false` hides it). |
| `textPast` | String | `"PAST"` | Label used for past radar frames. |
| `textNow` | String | `"NOW"` | Label used for the current time frame. |
| `textForecast` | String | `"FORECAST"`| Label used for future forecast frames. |
| `textRainExpected`| String | `" - Rain expected:"`| Fallback label appended when `showCountdown` is `false` and rain is detected. |
| `textSnowExpected`| String | `" - Snow expected:"`| Fallback label appended when `showCountdown` is `false` and snow is detected. |
| `textSleetExpected`| String| `" - Sleet expected:"`| Fallback label appended when `showCountdown` is `false` and sleet is detected. |
| `textHailExpected`| String | `" - Hail expected:"`| Fallback label appended when `showCountdown` is `false` and hail is detected. |
| `textPrecipRain` | String | `"Rain"` | Precipitation noun used in the countdown banner for rain. |
| `textPrecipSnow` | String | `"Snow"` | Precipitation noun used in the countdown banner for snow. |
| `textPrecipSleet` | String | `"Sleet"` | Precipitation noun used in the countdown banner for sleet. |
| `textPrecipHail` | String | `"Hail"` | Precipitation noun used in the countdown banner for hail. |
| `textIn` | String | `"in"` | Preposition used in countdown (e.g., `Rain in ~15 Min`). |
| `textMin` | String | `"Min"` | Minutes unit label used in timestamp and countdown. |
| `textNowShort` | String | `"now"` | Word used when precipitation is already ongoing (e.g., `Rain now (~30 Min)`). |
| `textLoading` | String | `"Loading data..."`| Initial text shown while fetching DWD data. |
| `textLight` | String | `"Light"` | Text for the lowest value on the legend. |
| `textHeavy` | String | `"Heavy"` | Text for the highest value on the legend. |
| `logLevel` | String | `"ERROR"` | Terminal output verbosity. Choose `"NONE"`, `"ERROR"`, `"INFO"`, or `"DEBUG"`. |
## Zoom Levels Reference

OpenLayers uses a logarithmic scale for zoom levels. Depending on your preference, set zoomLevel to:
    4 - 6: Country level (e.g., all of Germany).
    7 - 8: State level (Good to see incoming fronts from afar).
    9 - 10: Regional level (Best balance between overview and detail. Recommended).
    11 - 13: City/District level (You can see parts of your city).
    14+: Street level (Not recommended, as radar pixels will become too large).

## Credits & Attribution

This module relies on several amazing open data sources and open-source projects. By using this module, you agree to their respective terms of use.

Weather & Radar Data: Deutscher Wetterdienst (DWD). Data provided under the Datenlizenz Deutschland - Namensnennung - Version 2.0.
API Endpoint: Weather condition checks are powered by the open-source Bright Sky API.
Base Map: Map tiles by FOSSGIS e.V., Data by OpenStreetMap, under ODbL.
Map Engine: Powered by OpenLayers.

## License
MIT License
