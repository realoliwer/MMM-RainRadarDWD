(() => {
    "use strict";

    const LOG_LEVELS = { NONE: 0, ERROR: 1, INFO: 2, DEBUG: 3 };
    const DEFAULT_MAP_TILE_URL = "https://tile.openstreetmap.de/{z}/{x}/{y}.png";
    const DOM_CHECK_INTERVAL_MS = 50;
    const DOM_CHECK_MAX_RETRIES = 50;
    const MAX_CANVAS_DIM = 240;
    const SMOOTH_TICK_MS = 55;
    const LUT_SIZE = 1024;
    const LUT_MAX_MMH = 30;

    // Exact DWD RADOLAN / RV Polar-Stereographic ellipsoid constants (0.000-pixel accuracy vs Bright Sky)
    const DWD_A = 6378137.0;
    const DWD_B = 6356752.3142451802;
    const DWD_E = Math.sqrt(1 - (DWD_B * DWD_B) / (DWD_A * DWD_A));
    const DWD_LON0 = (10 * Math.PI) / 180;
    const DWD_LAT_TS = (60 * Math.PI) / 180;
    const DWD_X0 = 543196.83521776402;
    const DWD_Y0 = 3622588.8619310018;
    const DWD_MC = Math.cos(DWD_LAT_TS) / Math.sqrt(1 - DWD_E * DWD_E * (Math.sin(DWD_LAT_TS) ** 2));
    const DWD_TC = calcStereoT(DWD_LAT_TS);
    const MERCATOR_HALF_WORLD = 20037508.342789244;
    const MERCATOR_RES_Z0 = 156543.03392804097;

    function calcStereoT(phi) {
        const eSin = DWD_E * Math.sin(phi);
        return Math.tan(Math.PI / 4 - phi / 2) / Math.pow((1 - eSin) / (1 + eSin), DWD_E / 2);
    }

    function lonLatToDwdPixel(lonDeg, latDeg) {
        const phi = (latDeg * Math.PI) / 180;
        const lam = (lonDeg * Math.PI) / 180;
        const rho = (DWD_A * DWD_MC * calcStereoT(phi)) / DWD_TC;
        const col = (rho * Math.sin(lam - DWD_LON0) + DWD_X0) / 1000;
        const row = (rho * Math.cos(lam - DWD_LON0) - DWD_Y0) / 1000;
        return { col, row };
    }

    function smoothstep(edge0, edge1, x) {
        const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
        return t * t * (3 - 2 * t);
    }

    function lerp(a, b, t) {
        return a + (b - a) * t;
    }

    // Color stops matching the DWD intensity legend & 2h sparkline
    const COLOR_STOPS = [
        { mmh: 0.06, r: 0, g: 229, b: 255, a: 0.0 },
        { mmh: 0.25, r: 0, g: 229, b: 255, a: 0.58 },
        { mmh: 1.20, r: 0, g: 255, b: 85, a: 0.80 },
        { mmh: 4.00, r: 255, g: 238, b: 0, a: 0.90 },
        { mmh: 10.0, r: 255, g: 136, b: 0, a: 0.95 },
        { mmh: 22.0, r: 255, g: 23, b: 68, a: 0.98 },
        { mmh: 30.0, r: 255, g: 0, b: 255, a: 1.0 }
    ];

    function buildColorLut(radarOpacity) {
        const lut = new Uint8ClampedArray(LUT_SIZE * 4);
        for (let i = 0; i < LUT_SIZE; i++) {
            // Quadratic mapping allocates higher precision to light/moderate rain (0..4 mm/h).
            const norm = i / (LUT_SIZE - 1);
            const mmh = norm * norm * LUT_MAX_MMH;
            const offset = i * 4;

            if (mmh <= COLOR_STOPS[0].mmh) {
                lut[offset] = 0;
                lut[offset + 1] = 0;
                lut[offset + 2] = 0;
                lut[offset + 3] = 0;
                continue;
            }

            let s0 = COLOR_STOPS[0];
            let s1 = COLOR_STOPS[COLOR_STOPS.length - 1];
            for (let s = 0; s < COLOR_STOPS.length - 1; s++) {
                if (mmh >= COLOR_STOPS[s].mmh && mmh <= COLOR_STOPS[s + 1].mmh) {
                    s0 = COLOR_STOPS[s];
                    s1 = COLOR_STOPS[s + 1];
                    break;
                }
            }

            const span = Math.max(1e-6, s1.mmh - s0.mmh);
            const t = s0 === COLOR_STOPS[0]
                ? smoothstep(s0.mmh, s1.mmh, mmh)
                : Math.max(0, Math.min(1, (mmh - s0.mmh) / span));

            lut[offset] = Math.round(lerp(s0.r, s1.r, t));
            lut[offset + 1] = Math.round(lerp(s0.g, s1.g, t));
            lut[offset + 2] = Math.round(lerp(s0.b, s1.b, t));
            lut[offset + 3] = Math.round(lerp(s0.a, s1.a, t) * radarOpacity * 255);
        }
        return lut;
    }

    const SUPPORTED_TRANSLATIONS = {
        en: "translations/en.json",
        de: "translations/de.json"
    };
    const FALLBACK_TRANSLATIONS = {
        PAST: "PAST",
        NOW: "NOW",
        FORECAST: "FORECAST",
        RAIN_EXPECTED: " - Rain expected:",
        SNOW_EXPECTED: " - Snow expected:",
        SLEET_EXPECTED: " - Sleet expected:",
        HAIL_EXPECTED: " - Hail expected:",
        PRECIP_RAIN: "Rain",
        PRECIP_SNOW: "Snow",
        PRECIP_SLEET: "Sleet",
        PRECIP_HAIL: "Hail",
        COUNTDOWN_NOW: "{precip} now ({duration} Min)",
        COUNTDOWN_UPCOMING: "{precip} in ~{minutes} Min ({duration} Min)",
        COUNTDOWN_NEARBY: "{precip} nearby (≤{radius} km)",
        LOADING: "Loading data...",
        LIGHT: "Light",
        HEAVY: "Heavy",
        MIN: "Min"
    };

    Module.register("MMM-RainRadarDWD", {
        requiresVersion: "2.25.0",

        defaults: {
            lat: 53.5511,
            lon: 9.9937,
            zoomLevel: 9,
            updateInterval: 10 * 60 * 1000,
            showIfRainWithin: 120,
            rainSearchRadius: 0,
            minPrecipitation: 0.1,
            alwaysVisible: false,

            timePast: 60,
            timeFuture: 120,
            frameStep: 10,
            animationSpeed: 2000,
            loopEndDelay: 1500,
            smoothAnimation: true,

            width: "350px",
            height: "350px",
            border: "none",
            markerSymbol: "fa-home",
            markerColor: "#ff0000",
            cloudBlur: 12,
            mapOpacity: 0.4,
            radarOpacity: 0.7,
            mapTileUrl: DEFAULT_MAP_TILE_URL,

            showLegend: true,
            legendPosition: "bottom",
            showCountdown: true,
            showRainChart: true,
            showTimeline: true,

            // --- Language & Optional Text Overrides ---
            language: "auto",
            textPast: null,
            textNow: null,
            textForecast: null,
            textRainExpected: null,
            textSnowExpected: null,
            textSleetExpected: null,
            textHailExpected: null,
            textLoading: null,
            textLight: null,
            textHeavy: null,

            logLevel: "ERROR"
        },

        getScripts: function() {
            // Load OpenLayers via CDN so users don't need to run 'npm install'.
            return ["https://cdn.jsdelivr.net/npm/ol@v8.2.0/dist/ol.js"];
        },

        getStyles: function() {
            return ["MMM-RainRadarDWD.css", "font-awesome.css", "https://cdn.jsdelivr.net/npm/ol@v8.2.0/ol.css"];
        },

        getTranslations: function() {
            return SUPPORTED_TRANSLATIONS;
        },

        interpolateTemplate: function(template, vars) {
            if (!vars || typeof template !== "string") return template;
            return template.replace(/\{(\w+)\}/g, (match, key) => (
                Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match
            ));
        },

        t: function(key, vars = null, overrideConfigKey = null) {
            if (overrideConfigKey) {
                const overrideVal = this.config?.[overrideConfigKey];
                if (typeof overrideVal === "string" && overrideVal.length > 0) {
                    return this.interpolateTemplate(overrideVal, vars);
                }
            }

            if (this.customTranslations && typeof this.customTranslations[key] === "string") {
                return this.interpolateTemplate(this.customTranslations[key], vars);
            }

            if (typeof this.translate === "function") {
                const translated = vars ? this.translate(key, vars) : this.translate(key);
                if (translated && translated !== key) {
                    return translated;
                }
            }

            const fallback = FALLBACK_TRANSLATIONS[key] ?? key;
            return this.interpolateTemplate(fallback, vars);
        },

        loadCustomTranslations: async function() {
            const lang = typeof this.config.language === "string"
                ? this.config.language.trim().toLowerCase()
                : "auto";

            if (!lang || lang === "auto") {
                this.customTranslations = null;
                return;
            }

            const relPath = SUPPORTED_TRANSLATIONS[lang];
            if (!relPath) {
                this.log("ERROR", `Unsupported module language '${this.config.language}'. Falling back to MagicMirror language.`);
                this.customTranslations = null;
                return;
            }

            if (typeof this.file !== "function" || typeof fetch !== "function") {
                return;
            }

            try {
                const res = await fetch(this.file(relPath));
                if (!res.ok) {
                    throw new Error(`Status ${res.status}`);
                }
                this.customTranslations = await res.json();
                this.log("DEBUG", `Loaded custom module language override: '${lang}'.`);
                this.refreshTranslatedLabels();
            } catch (error) {
                this.log("ERROR", `Failed to load translation file '${relPath}': ${error.message}`);
                this.customTranslations = null;
            }
        },

        refreshTranslatedLabels: function() {
            if (!this.showRadar) return;

            const lightEl = document.getElementById("rainradar-legend-light");
            if (lightEl) lightEl.textContent = this.t("LIGHT", null, "textLight");

            const heavyEl = document.getElementById("rainradar-legend-heavy");
            if (heavyEl) heavyEl.textContent = this.t("HEAVY", null, "textHeavy");

            this.updateRainChart();
            if (this.radarFrames.length > 0) {
                const idx = Math.min(Math.floor(this.animProgress), this.radarFrames.length - 1);
                this.updateTimeOverlay(this.radarFrames[idx]);
            } else {
                const timeEl = document.getElementById("rainradar-time");
                if (timeEl) timeEl.textContent = this.t("LOADING", null, "textLoading");
            }
        },

        log: function(level, message) {
            const configuredKey = (this.config?.logLevel || "INFO").toUpperCase();
            const configLevel = LOG_LEVELS[configuredKey] ?? LOG_LEVELS.INFO;
            const msgLevel = LOG_LEVELS[level] ?? LOG_LEVELS.INFO;

            if (msgLevel <= configLevel) {
                const prefix = `[${this.name}] `;
                if (level === "ERROR") {
                    Log.error(prefix + message);
                } else {
                    Log.info(prefix + message);
                }
            }
        },

        clampOpacity: function(value, fallback) {
            const num = Number(value);
            if (!Number.isFinite(num)) return fallback;
            return Math.max(0, Math.min(1, num));
        },

        start: function() {
            this.config = Object.assign({}, this.defaults, this.config);

            this.showRadar = false;
            this.isSuspended = false;
            this.currentPrecipType = null;
            this.rainSummary = null;
            this.rainTimeline = [];
            this.customTranslations = null;

            this.map = null;
            this.resizeObserver = null;
            this.domCheckTimer = null;
            this.animationTimer = null;

            // Smooth Canvas renderer state
            this.pendingRadarGrid = null;
            this.radarBbox = null;
            this.gridRows = 0;
            this.gridCols = 0;
            this.radarFrames = [];
            this.motionVectors = [];
            this.colorLut = buildColorLut(this.clampOpacity(this.config.radarOpacity, 0.7));
            this.canvasWidth = 0;
            this.canvasHeight = 0;
            this.pixelToCol = null;
            this.pixelToRow = null;
            this.imageData = null;
            this.animProgress = 0;
            this.lastTickMs = 0;
            this.lastDisplayedFrameIdx = -1;

            this.log("INFO", "Module version 1.1.0 started.");
            this.loadCustomTranslations();
            this.sendSocketNotification("CONFIG", this.config);
        },

        getDom: function() {
            const wrapper = document.createElement("div");
            wrapper.id = "rainradar-wrapper";
            wrapper.style.width = this.config.width;
            wrapper.style.height = this.config.height;
            wrapper.style.border = this.config.border;

            if (!this.showRadar) {
                wrapper.style.display = "none";
                return wrapper;
            }

            const hasChart = Boolean(this.config.showRainChart && this.rainTimeline.length > 0);
            const hasCountdown = Boolean(this.config.showCountdown && this.rainSummary);
            const legendPos = this.getValidLegendPosition();
            const hasDockedLegend = Boolean(this.config.showLegend && legendPos === "bottom");

            if (hasChart) wrapper.classList.add("has-rain-chart");
            if (this.config.showTimeline) wrapper.classList.add("has-timeline");
            if (hasCountdown) wrapper.classList.add("has-countdown");

            // Map stage holds OpenLayers basemap, single smooth radar canvas, marker, and top HUD.
            const mapStage = document.createElement("div");
            mapStage.id = "rainradar-map-stage";

            const mapEl = document.createElement("div");
            mapEl.id = "rainradar-map";
            mapStage.appendChild(mapEl);

            const canvasEl = document.createElement("canvas");
            canvasEl.id = "rainradar-canvas";
            canvasEl.className = this.config.cloudBlur > 0 ? "radar-canvas radar-canvas-soft" : "radar-canvas";
            mapStage.appendChild(canvasEl);

            if (this.config.showTimeline) {
                mapStage.appendChild(this.buildTimelineElement());
            }

            const timeEl = document.createElement("div");
            timeEl.id = "rainradar-time";
            timeEl.textContent = this.t("LOADING", null, "textLoading");
            mapStage.appendChild(timeEl);

            if (this.config.showLegend && !hasDockedLegend) {
                mapStage.appendChild(this.buildLegendElement(false));
            }

            const markerEl = document.createElement("div");
            markerEl.className = "rainradar-marker";
            markerEl.style.color = this.config.markerColor;
            const iconEl = document.createElement("i");
            iconEl.className = `fas ${this.config.markerSymbol}`;
            markerEl.appendChild(iconEl);
            mapStage.appendChild(markerEl);

            const attributionEl = document.createElement("div");
            attributionEl.className = "rainradar-attribution";
            attributionEl.appendChild(document.createTextNode("Radar: DWD · © "));
            const osmLink = document.createElement("a");
            osmLink.href = "https://www.openstreetmap.org/copyright";
            osmLink.target = "_blank";
            osmLink.rel = "noopener noreferrer";
            osmLink.textContent = "OpenStreetMap";
            attributionEl.appendChild(osmLink);
            mapStage.appendChild(attributionEl);

            wrapper.appendChild(mapStage);

            // Docked outside footer below the map for 2h sparkline and compact bottom legend.
            const footerEl = document.createElement("div");
            footerEl.id = "rainradar-footer";
            if (this.config.showRainChart) {
                footerEl.appendChild(this.buildRainChartElement());
            }
            if (hasDockedLegend) {
                footerEl.appendChild(this.buildLegendElement(true));
            }
            footerEl.style.display = (hasChart || hasDockedLegend) ? "flex" : "none";
            wrapper.appendChild(footerEl);

            return wrapper;
        },

        getValidLegendPosition: function() {
            const validPositions = ["top", "bottom", "left", "right"];
            return validPositions.includes(this.config.legendPosition) ? this.config.legendPosition : "bottom";
        },

        buildLegendElement: function(docked) {
            const legendEl = document.createElement("div");
            legendEl.id = "rainradar-custom-legend";

            if (docked) {
                legendEl.className = "legend-docked";

                const lightLabel = document.createElement("span");
                lightLabel.id = "rainradar-legend-light";
                lightLabel.className = "legend-docked-label";
                lightLabel.textContent = this.t("LIGHT", null, "textLight");

                const barEl = document.createElement("div");
                barEl.className = "legend-bar";

                const heavyLabel = document.createElement("span");
                heavyLabel.id = "rainradar-legend-heavy";
                heavyLabel.className = "legend-docked-label";
                heavyLabel.textContent = this.t("HEAVY", null, "textHeavy");

                legendEl.appendChild(lightLabel);
                legendEl.appendChild(barEl);
                legendEl.appendChild(heavyLabel);
                return legendEl;
            }

            const pos = this.getValidLegendPosition();
            const orientationClass = (pos === "top" || pos === "bottom") ? "legend-horizontal" : "legend-vertical";
            legendEl.className = `${orientationClass} legend-pos-${pos}`;

            const barEl = document.createElement("div");
            barEl.className = "legend-bar";
            legendEl.appendChild(barEl);

            const labelsEl = document.createElement("div");
            labelsEl.className = "legend-labels";

            const lightLabel = document.createElement("span");
            lightLabel.id = "rainradar-legend-light";
            lightLabel.textContent = this.t("LIGHT", null, "textLight");
            labelsEl.appendChild(lightLabel);

            const heavyLabel = document.createElement("span");
            heavyLabel.id = "rainradar-legend-heavy";
            heavyLabel.textContent = this.t("HEAVY", null, "textHeavy");
            labelsEl.appendChild(heavyLabel);

            legendEl.appendChild(labelsEl);
            return legendEl;
        },

        buildRainChartElement: function() {
            const container = document.createElement("div");
            container.id = "rainradar-sparkline";
            this.populateRainChart(container);
            return container;
        },

        getIntensityColor: function(rateMmH) {
            if (rateMmH < 0.5) return "#00ffff";
            if (rateMmH < 1.5) return "#00ff00";
            if (rateMmH < 4.0) return "#ffff00";
            if (rateMmH < 10.0) return "#ffaa00";
            if (rateMmH < 20.0) return "#ff0000";
            return "#ff00ff";
        },

        populateRainChart: function(container) {
            if (!container) return;

            if (!this.rainTimeline || this.rainTimeline.length === 0) {
                container.style.display = "none";
                container.replaceChildren();
                return;
            }

            container.style.display = "flex";
            const barsEl = document.createElement("div");
            barsEl.className = "sparkline-bars";

            for (const point of this.rainTimeline) {
                const bar = document.createElement("div");
                bar.className = "sparkline-bar";
                const rate = Number(point.rateMmH) || 0;

                if (rate > 0) {
                    const ratio = Math.min(1, Math.sqrt(rate / 10));
                    const heightPct = Math.max(15, Math.round(ratio * 100));
                    bar.style.height = `${heightPct}%`;
                    bar.style.backgroundColor = this.getIntensityColor(rate);
                } else {
                    bar.classList.add("sparkline-bar-dry");
                }
                barsEl.appendChild(bar);
            }

            const axisEl = document.createElement("div");
            axisEl.className = "sparkline-axis";

            const startLbl = document.createElement("span");
            startLbl.textContent = this.t("NOW", null, "textNow");
            const midLbl = document.createElement("span");
            midLbl.textContent = "+1h";
            const endLbl = document.createElement("span");
            endLbl.textContent = "+2h";

            axisEl.appendChild(startLbl);
            axisEl.appendChild(midLbl);
            axisEl.appendChild(endLbl);

            container.replaceChildren(barsEl, axisEl);
        },

        updateRainChart: function() {
            const wrapper = document.getElementById("rainradar-wrapper");
            const chartEl = document.getElementById("rainradar-sparkline");
            const footerEl = document.getElementById("rainradar-footer");
            const hasChart = Boolean(this.config.showRainChart && this.rainTimeline.length > 0);
            const hasDockedLegend = Boolean(this.config.showLegend && this.getValidLegendPosition() === "bottom");

            if (wrapper) {
                wrapper.classList.toggle("has-rain-chart", hasChart);
            }
            if (chartEl) {
                this.populateRainChart(chartEl);
            }
            if (footerEl) {
                footerEl.style.display = (hasChart || hasDockedLegend) ? "flex" : "none";
            }
        },

        buildTimelineElement: function() {
            const track = document.createElement("div");
            track.id = "rainradar-timeline";

            const progress = document.createElement("div");
            progress.id = "rainradar-timeline-progress";
            progress.className = "timeline-progress";
            track.appendChild(progress);

            const nowMarker = document.createElement("div");
            nowMarker.id = "rainradar-timeline-now";
            nowMarker.className = "timeline-now-marker";
            track.appendChild(nowMarker);

            return track;
        },

        updateTimeline: function(progressFloat) {
            if (!this.config.showTimeline || this.radarFrames.length === 0) return;

            const progressEl = document.getElementById("rainradar-timeline-progress");
            const nowMarkerEl = document.getElementById("rainradar-timeline-now");
            const total = this.radarFrames.length;
            const clampedProgress = Math.max(0, Math.min(progressFloat, total - 1));
            const frameIdx = Math.min(Math.round(clampedProgress), total - 1);
            const item = this.radarFrames[frameIdx];

            if (progressEl && item) {
                const pct = total > 1 ? (clampedProgress / (total - 1)) * 100 : 100;
                progressEl.style.width = `${pct.toFixed(1)}%`;
                if (item.mins < 0) {
                    progressEl.style.backgroundColor = "#aaaaaa";
                } else if (item.mins === 0) {
                    progressEl.style.backgroundColor = "#ffff00";
                } else {
                    progressEl.style.backgroundColor = "#00ff00";
                }
            }

            if (nowMarkerEl) {
                const firstMins = this.radarFrames[0].mins;
                const lastMins = this.radarFrames[total - 1].mins;
                const span = lastMins - firstMins;

                if (span > 0 && firstMins <= 0 && lastMins >= 0) {
                    const nowPct = ((0 - firstMins) / span) * 100;
                    nowMarkerEl.style.display = "block";
                    nowMarkerEl.style.left = `${nowPct.toFixed(1)}%`;
                } else {
                    nowMarkerEl.style.display = "none";
                }
            }
        },

        // --- Smooth Value-Space Radar Decoding, Gaussian Smoothing, Motion Estimation & Canvas Rendering ---

        rleDecodeToMmH: function(rle, expectedLen) {
            const out = new Float32Array(expectedLen);
            let idx = 0;
            for (let i = 0; i < rle.length && idx < expectedLen; i++) {
                const token = rle[i];
                if (token < 0) {
                    idx += -token;
                } else {
                    // 0.01 mm per 5 min * 12 = mm/h
                    out[idx++] = token * 0.12;
                }
            }
            return out;
        },

        /**
         * Separable Gaussian smoothing applied directly on the raw numeric mm/h grid
         * BEFORE coloring so cloud contours stay crisp and organic without muddy RGB blur.
         */
        smoothGridInValueSpace: function(grid, rows, cols, cloudBlur) {
            const blurVal = Math.max(0, Number(cloudBlur) || 0);
            if (blurVal === 0 || rows < 3 || cols < 3) {
                return grid;
            }

            // Map legacy pixel cloudBlur (default 12) cleanly to a grid sigma in km (~1.45 km at 12).
            const sigma = Math.min(2.2, Math.sqrt(blurVal) * 0.42);
            const radius = Math.max(1, Math.ceil(sigma * 2));
            const kernelSize = radius * 2 + 1;
            const kernel = new Float32Array(kernelSize);
            let sum = 0;
            for (let k = -radius; k <= radius; k++) {
                const w = Math.exp(-(k * k) / (2 * sigma * sigma));
                kernel[k + radius] = w;
                sum += w;
            }
            for (let k = 0; k < kernelSize; k++) {
                kernel[k] /= sum;
            }

            const temp = new Float32Array(rows * cols);
            const out = new Float32Array(rows * cols);

            // Horizontal pass
            for (let r = 0; r < rows; r++) {
                const rowOff = r * cols;
                for (let c = 0; c < cols; c++) {
                    let acc = 0;
                    for (let k = -radius; k <= radius; k++) {
                        const cc = c + k;
                        const clampedC = cc < 0 ? 0 : (cc >= cols ? cols - 1 : cc);
                        acc += grid[rowOff + clampedC] * kernel[k + radius];
                    }
                    temp[rowOff + c] = acc;
                }
            }

            // Vertical pass
            for (let r = 0; r < rows; r++) {
                const rowOff = r * cols;
                for (let c = 0; c < cols; c++) {
                    let acc = 0;
                    for (let k = -radius; k <= radius; k++) {
                        const rr = r + k;
                        const clampedR = rr < 0 ? 0 : (rr >= rows ? rows - 1 : rr);
                        acc += temp[clampedR * cols + c] * kernel[k + radius];
                    }
                    out[rowOff + c] = acc;
                }
            }

            return out;
        },

        /**
         * Estimates dominant cloud advection shift (dx, dy in grid cells) between two consecutive
         * 5-minute frames via fast downsampled block matching for smooth motion morphing.
         */
        estimateMotionVector: function(gridA, gridB, rows, cols) {
            const maxShift = 5;
            if (rows < maxShift * 3 || cols < maxShift * 3) {
                return { dx: 0, dy: 0 };
            }

            const stride = Math.max(2, Math.floor(Math.max(rows, cols) / 36));
            let hasSignal = false;
            for (let i = 0; i < gridA.length; i += stride) {
                if (gridA[i] > 0.08) {
                    hasSignal = true;
                    break;
                }
            }
            if (!hasSignal) {
                return { dx: 0, dy: 0 };
            }

            let bestDx = 0;
            let bestDy = 0;
            let bestScore = Infinity;

            for (let dy = -maxShift; dy <= maxShift; dy++) {
                for (let dx = -maxShift; dx <= maxShift; dx++) {
                    let ssd = 0;
                    let samples = 0;

                    for (let r = maxShift; r < rows - maxShift; r += stride) {
                        const rowA = r * cols;
                        const rowB = (r + dy) * cols;
                        for (let c = maxShift; c < cols - maxShift; c += stride) {
                            const va = gridA[rowA + c];
                            const vb = gridB[rowB + c + dx];
                            if (va > 0.05 || vb > 0.05) {
                                const diff = va - vb;
                                ssd += diff * diff;
                                samples++;
                            }
                        }
                    }

                    if (samples === 0) continue;
                    // Tiny zero-motion preference prevents jitter on static or uniform fields.
                    const score = (ssd / samples) + 0.002 * (dx * dx + dy * dy);
                    if (score < bestScore) {
                        bestScore = score;
                        bestDx = dx;
                        bestDy = dy;
                    }
                }
            }

            return { dx: bestDx, dy: bestDy };
        },

        sampleGridBilinear: function(grid, rows, cols, col, row) {
            if (col < 0 || row < 0 || col > cols - 1 || row > rows - 1) {
                return 0;
            }
            const c0 = Math.floor(col);
            const r0 = Math.floor(row);
            const c1 = c0 < cols - 1 ? c0 + 1 : c0;
            const r1 = r0 < rows - 1 ? r0 + 1 : r0;
            const fc = col - c0;
            const fr = row - r0;

            const row0 = r0 * cols;
            const row1 = r1 * cols;
            const v00 = grid[row0 + c0];
            const v10 = grid[row0 + c1];
            const v01 = grid[row1 + c0];
            const v11 = grid[row1 + c1];

            const top = v00 + (v10 - v00) * fc;
            const bot = v01 + (v11 - v01) * fc;
            return top + (bot - top) * fr;
        },

        /**
         * Precomputes exact DWD local (col, row) coordinates for every render canvas pixel.
         * Runs only on init, resize, or bbox change — zero trigonometry during animation!
         */
        buildProjectionLut: function(canvasEl, mapContainer) {
            if (!canvasEl || !this.radarBbox || this.gridRows <= 0 || this.gridCols <= 0) {
                return false;
            }

            const cssW = (mapContainer && mapContainer.clientWidth) || parseFloat(this.config.width) || 350;
            const cssH = (mapContainer && mapContainer.clientHeight) || parseFloat(this.config.height) || 350;
            if (cssW <= 0 || cssH <= 0) return false;

            const scale = Math.min(1, MAX_CANVAS_DIM / Math.max(cssW, cssH));
            const canvasW = Math.max(1, Math.round(cssW * scale));
            const canvasH = Math.max(1, Math.round(cssH * scale));

            canvasEl.width = canvasW;
            canvasEl.height = canvasH;
            this.canvasWidth = canvasW;
            this.canvasHeight = canvasH;

            const totalPixels = canvasW * canvasH;
            this.pixelToCol = new Float32Array(totalPixels);
            this.pixelToRow = new Float32Array(totalPixels);

            const ctx = typeof canvasEl.getContext === "function" ? canvasEl.getContext("2d") : null;
            this.imageData = ctx && typeof ctx.createImageData === "function"
                ? ctx.createImageData(canvasW, canvasH)
                : { width: canvasW, height: canvasH, data: new Uint8ClampedArray(totalPixels * 4) };

            const centerLon = Number(this.config.lon) || 9.9937;
            const centerLat = Number(this.config.lat) || 53.5511;
            const zoom = Number(this.config.zoomLevel) || 9;

            const cx = (centerLon / 180) * MERCATOR_HALF_WORLD;
            const cy = Math.log(Math.tan(((90 + centerLat) * Math.PI) / 360)) * DWD_A;
            const resCss = MERCATOR_RES_Z0 / (2 ** zoom);
            const bboxTop = this.radarBbox[0];
            const bboxLeft = this.radarBbox[1];

            let idx = 0;
            for (let py = 0; py < canvasH; py++) {
                const dyCss = ((py + 0.5) / canvasH - 0.5) * cssH;
                const my = cy - dyCss * resCss;
                const latDeg = (2 * Math.atan(Math.exp(my / DWD_A)) - Math.PI / 2) * (180 / Math.PI);

                for (let px = 0; px < canvasW; px++) {
                    const dxCss = ((px + 0.5) / canvasW - 0.5) * cssW;
                    const mx = cx + dxCss * resCss;
                    const lonDeg = (mx / MERCATOR_HALF_WORLD) * 180;

                    const dwd = lonLatToDwdPixel(lonDeg, latDeg);
                    this.pixelToCol[idx] = dwd.col - bboxLeft;
                    this.pixelToRow[idx] = dwd.row - bboxTop;
                    idx++;
                }
            }

            return true;
        },

        ingestRadarGrid: function(radarGrid) {
            if (!radarGrid || !Array.isArray(radarGrid.frames) || radarGrid.frames.length === 0) {
                return false;
            }

            const { bbox, rows, cols, frames } = radarGrid;
            const expectedLen = rows * cols;
            const prevBbox = this.radarBbox;
            const bboxChanged = !prevBbox || !bbox
                || prevBbox[0] !== bbox[0] || prevBbox[1] !== bbox[1]
                || prevBbox[2] !== bbox[2] || prevBbox[3] !== bbox[3];

            this.radarBbox = bbox;
            this.gridRows = rows;
            this.gridCols = cols;
            this.colorLut = buildColorLut(this.clampOpacity(this.config.radarOpacity, 0.7));

            const useDiscreteStep = !this.config.smoothAnimation;
            const stepMins = Math.max(5, Number(this.config.frameStep) || 10);
            const selectedFrames = useDiscreteStep
                ? frames.filter((f, idx) => idx === 0 || idx === frames.length - 1 || f.mins % stepMins === 0)
                : frames;

            this.radarFrames = selectedFrames.map(frame => {
                const decoded = this.rleDecodeToMmH(frame.rle, expectedLen);
                const smoothed = this.smoothGridInValueSpace(decoded, rows, cols, this.config.cloudBlur);
                return {
                    time: new Date(frame.timestamp),
                    mins: frame.mins,
                    grid: smoothed
                };
            });

            // Precompute motion vectors between consecutive 5-min frames for smooth cloud advection.
            this.motionVectors = [];
            if (this.config.smoothAnimation && this.radarFrames.length > 1) {
                for (let i = 0; i < this.radarFrames.length - 1; i++) {
                    this.motionVectors.push(
                        this.estimateMotionVector(
                            this.radarFrames[i].grid,
                            this.radarFrames[i + 1].grid,
                            rows,
                            cols
                        )
                    );
                }
            }

            const canvasEl = document.getElementById("rainradar-canvas");
            const mapContainer = document.getElementById("rainradar-map");
            if (canvasEl && (bboxChanged || !this.pixelToCol)) {
                this.buildProjectionLut(canvasEl, mapContainer);
            }

            return this.radarFrames.length > 0;
        },

        renderRadarAtProgress: function(progressFloat) {
            if (this.radarFrames.length === 0) return;

            const total = this.radarFrames.length;
            const clamped = Math.max(0, Math.min(progressFloat, total - 1));
            const idxA = Math.floor(clamped);
            const idxB = Math.min(idxA + 1, total - 1);
            const frac = clamped - idxA;

            const canvasEl = document.getElementById("rainradar-canvas");
            const ctx = canvasEl && typeof canvasEl.getContext === "function" ? canvasEl.getContext("2d") : null;

            if (ctx && this.pixelToCol && this.pixelToRow && this.imageData) {
                const gridA = this.radarFrames[idxA].grid;
                const gridB = this.radarFrames[idxB].grid;
                const rows = this.gridRows;
                const cols = this.gridCols;
                const data = this.imageData.data;
                const lut = this.colorLut;
                const invMax = 1 / LUT_MAX_MMH;
                const lutMaxIdx = LUT_SIZE - 1;
                const totalPixels = this.canvasWidth * this.canvasHeight;

                const isMorphed = frac > 0.001 && idxA !== idxB;
                const mv = isMorphed && this.motionVectors[idxA] ? this.motionVectors[idxA] : { dx: 0, dy: 0 };
                const shiftAx = -frac * mv.dx;
                const shiftAy = -frac * mv.dy;
                const shiftBx = (1 - frac) * mv.dx;
                const shiftBy = (1 - frac) * mv.dy;
                const invFrac = 1 - frac;

                for (let i = 0; i < totalPixels; i++) {
                    const col = this.pixelToCol[i];
                    const row = this.pixelToRow[i];
                    let rate;

                    if (isMorphed) {
                        const va = this.sampleGridBilinear(gridA, rows, cols, col + shiftAx, row + shiftAy);
                        const vb = this.sampleGridBilinear(gridB, rows, cols, col + shiftBx, row + shiftBy);
                        rate = invFrac * va + frac * vb;
                    } else {
                        rate = this.sampleGridBilinear(gridA, rows, cols, col, row);
                    }

                    const outOff = i * 4;
                    if (rate <= 0.06) {
                        data[outOff] = 0;
                        data[outOff + 1] = 0;
                        data[outOff + 2] = 0;
                        data[outOff + 3] = 0;
                    } else {
                        const norm = rate >= LUT_MAX_MMH ? 1 : Math.sqrt(rate * invMax);
                        const lutOff = Math.round(norm * lutMaxIdx) * 4;
                        data[outOff] = lut[lutOff];
                        data[outOff + 1] = lut[lutOff + 1];
                        data[outOff + 2] = lut[lutOff + 2];
                        data[outOff + 3] = lut[lutOff + 3];
                    }
                }

                if (typeof ctx.putImageData === "function") {
                    ctx.putImageData(this.imageData, 0, 0);
                }
            }

            const displayIdx = Math.min(Math.round(clamped), total - 1);
            if (displayIdx !== this.lastDisplayedFrameIdx) {
                this.lastDisplayedFrameIdx = displayIdx;
                this.updateTimeOverlay(this.radarFrames[displayIdx]);
            }
            this.updateTimeline(clamped);
        },

        socketNotificationReceived: function(notification, payload) {
            if (notification !== "SHOW_RADAR" || !payload) return;

            if (payload.show) {
                const wasHidden = !this.showRadar;
                this.showRadar = true;
                this.currentPrecipType = payload.precipType ?? null;
                this.rainSummary = payload.rainSummary ?? null;
                this.rainTimeline = Array.isArray(payload.rainTimeline) ? payload.rainTimeline : [];
                if (payload.radarGrid) {
                    this.pendingRadarGrid = payload.radarGrid;
                }

                if (wasHidden) {
                    this.updateDom(0);
                    if (!this.isSuspended) {
                        this.waitForMapContainer();
                    }
                } else {
                    const wrapper = document.getElementById("rainradar-wrapper");
                    if (wrapper) {
                        wrapper.classList.toggle("has-countdown", Boolean(this.config.showCountdown && this.rainSummary));
                    }
                    this.updateRainChart();
                    if (!this.isSuspended) {
                        this.applyRadarUpdate();
                    }
                }
            } else {
                this.showRadar = false;
                this.currentPrecipType = null;
                this.rainSummary = null;
                this.rainTimeline = [];
                this.pendingRadarGrid = null;
                this.clearDomCheckTimer();
                this.stopAnimation();
                this.destroyMap();
                this.updateDom(500);
            }
        },

        applyRadarUpdate: function() {
            if (typeof ol === "undefined" || !this.showRadar || this.isSuspended) {
                return;
            }

            if (!this.map) {
                const mapContainer = document.getElementById("rainradar-map");
                if (!mapContainer) {
                    this.log("DEBUG", "Map container not in DOM yet. Skipping initialization.");
                    return;
                }
                this.initMap(mapContainer);
            }

            if (this.pendingRadarGrid) {
                const grid = this.pendingRadarGrid;
                this.pendingRadarGrid = null;
                if (this.ingestRadarGrid(grid)) {
                    this.lastDisplayedFrameIdx = -1;
                    this.startAnimation(true);
                    return;
                }
            }

            if (this.radarFrames.length > 0) {
                if (!this.animationTimer) {
                    this.startAnimation(false);
                } else {
                    const idx = Math.min(Math.round(this.animProgress), this.radarFrames.length - 1);
                    this.updateTimeOverlay(this.radarFrames[idx]);
                }
            }
        },

        waitForMapContainer: function() {
            this.clearDomCheckTimer();
            let retries = 0;

            this.domCheckTimer = setInterval(() => {
                if (!this.showRadar || this.isSuspended) {
                    this.clearDomCheckTimer();
                    return;
                }

                if (document.getElementById("rainradar-map")) {
                    this.clearDomCheckTimer();
                    this.updateRainChart();
                    this.applyRadarUpdate();
                    return;
                }

                if (++retries > DOM_CHECK_MAX_RETRIES) {
                    this.clearDomCheckTimer();
                    this.log("ERROR", "Timed out waiting for #rainradar-map container in DOM.");
                }
            }, DOM_CHECK_INTERVAL_MS);
        },

        clearDomCheckTimer: function() {
            if (this.domCheckTimer) {
                clearInterval(this.domCheckTimer);
                this.domCheckTimer = null;
            }
        },

        suspend: function() {
            this.isSuspended = true;
            this.log("INFO", "Module suspended. Stopping radar animation.");
            this.clearDomCheckTimer();
            this.stopAnimation();
        },

        resume: function() {
            this.isSuspended = false;
            this.log("INFO", "Module resumed. Restarting radar animation.");
            if (!this.showRadar) return;

            if (!this.map && !document.getElementById("rainradar-map")) {
                this.waitForMapContainer();
            } else {
                this.applyRadarUpdate();
            }
        },

        stopAnimation: function() {
            if (this.animationTimer) {
                clearTimeout(this.animationTimer);
                this.animationTimer = null;
            }
        },

        destroyMap: function() {
            if (this.resizeObserver) {
                this.resizeObserver.disconnect();
                this.resizeObserver = null;
            }

            if (this.map) {
                this.map.setTarget(null);
                this.map.dispose();
                this.map = null;
            }

            this.radarBbox = null;
            this.gridRows = 0;
            this.gridCols = 0;
            this.radarFrames = [];
            this.motionVectors = [];
            this.pixelToCol = null;
            this.pixelToRow = null;
            this.imageData = null;
            this.animProgress = 0;
            this.lastDisplayedFrameIdx = -1;
        },

        initMap: function(mapContainer) {
            const mapOpacity = this.clampOpacity(this.config.mapOpacity, 0.4);
            const mapTileUrl = this.config.mapTileUrl || DEFAULT_MAP_TILE_URL;

            this.map = new ol.Map({
                target: mapContainer,
                layers: [
                    new ol.layer.Tile({
                        className: "osmdark-map",
                        opacity: mapOpacity,
                        source: new ol.source.XYZ({
                            url: mapTileUrl,
                            crossOrigin: "anonymous",
                            referrerPolicy: "no-referrer-when-downgrade"
                        })
                    })
                ],
                view: new ol.View({
                    center: ol.proj.fromLonLat([this.config.lon, this.config.lat]),
                    zoom: this.config.zoomLevel
                }),
                controls: []
            });

            if (typeof ResizeObserver !== "undefined") {
                this.resizeObserver = new ResizeObserver(() => {
                    if (this.map) {
                        this.log("DEBUG", "Map container size changed. Updating OpenLayers and radar canvas.");
                        this.map.updateSize();
                        const canvasEl = document.getElementById("rainradar-canvas");
                        if (canvasEl && this.radarBbox) {
                            this.buildProjectionLut(canvasEl, mapContainer);
                            this.renderRadarAtProgress(this.animProgress);
                        }
                    }
                });
                this.resizeObserver.observe(mapContainer);
            }
        },

        getExpectedPrecipText: function() {
            if (!this.currentPrecipType) return "";

            const keyMap = {
                rain: ["RAIN_EXPECTED", "textRainExpected"],
                snow: ["SNOW_EXPECTED", "textSnowExpected"],
                sleet: ["SLEET_EXPECTED", "textSleetExpected"],
                hail: ["HAIL_EXPECTED", "textHailExpected"]
            };
            const [transKey, overrideKey] = keyMap[this.currentPrecipType] ?? keyMap.rain;
            return this.t(transKey, null, overrideKey);
        },

        getPrecipNoun: function() {
            const keyMap = {
                rain: "PRECIP_RAIN",
                snow: "PRECIP_SNOW",
                sleet: "PRECIP_SLEET",
                hail: "PRECIP_HAIL"
            };
            return this.t(keyMap[this.currentPrecipType] ?? "PRECIP_RAIN");
        },

        formatCountdownText: function() {
            if (!this.config.showCountdown || !this.rainSummary) return "";

            const precip = this.getPrecipNoun();
            const { isNearbyOnly, isOngoing, startsInMin, durationMin, continuesBeyondForecast } = this.rainSummary;

            if (isNearbyOnly) {
                return this.t("COUNTDOWN_NEARBY", { precip, radius: this.config.rainSearchRadius });
            }

            const duration = `${continuesBeyondForecast ? ">" : "~"}${durationMin}`;
            if (isOngoing) {
                return this.t("COUNTDOWN_NOW", { precip, duration });
            }
            return this.t("COUNTDOWN_UPCOMING", { precip, minutes: startsInMin, duration });
        },

        updateTimeOverlay: function(item) {
            const timeEl = document.getElementById("rainradar-time");
            if (!timeEl || !item) return;

            const countdownText = this.formatCountdownText();
            const expectedText = countdownText ? "" : this.getExpectedPrecipText();
            let tag;
            let tagColor;

            if (item.mins < 0) {
                tag = this.t("PAST", null, "textPast");
                tagColor = "#aaaaaa";
            } else if (item.mins === 0) {
                tag = this.t("NOW", null, "textNow") + expectedText;
                tagColor = "#ffff00";
            } else {
                tag = this.t("FORECAST", null, "textForecast") + expectedText;
                tagColor = "#00ff00";
            }

            const minDisplay = item.mins > 0 ? `+${item.mins}` : String(item.mins);
            const hours = String(item.time.getHours()).padStart(2, "0");
            const minutes = String(item.time.getMinutes()).padStart(2, "0");

            const frameRow = document.createElement("div");
            frameRow.className = "rainradar-time-row";

            const tagSpan = document.createElement("span");
            tagSpan.className = "rainradar-tag";
            tagSpan.style.color = tagColor;
            tagSpan.textContent = tag;

            frameRow.appendChild(tagSpan);
            frameRow.appendChild(document.createTextNode(` ${minDisplay} ${this.t("MIN")} (${hours}:${minutes})`));

            if (countdownText) {
                const countdownRow = document.createElement("div");
                countdownRow.className = "rainradar-countdown";
                countdownRow.textContent = countdownText;
                timeEl.replaceChildren(frameRow, countdownRow);
            } else {
                timeEl.replaceChildren(frameRow);
            }
        },

        scheduleNextFrame: function() {
            if (this.radarFrames.length === 0 || this.isSuspended || !this.showRadar) {
                this.animationTimer = null;
                return;
            }

            const maxIdx = this.radarFrames.length - 1;
            const baseSpeedMs = Math.max(200, Number(this.config.animationSpeed) || 2000);
            const endDelay = Math.max(0, Number(this.config.loopEndDelay) || 0);

            if (!this.config.smoothAnimation || maxIdx === 0) {
                const isLast = maxIdx > 0 && Math.round(this.animProgress) >= maxIdx;
                const delay = isLast ? baseSpeedMs + endDelay : baseSpeedMs;

                this.animationTimer = setTimeout(() => {
                    if (this.radarFrames.length === 0 || this.isSuspended || !this.showRadar) {
                        this.animationTimer = null;
                        return;
                    }
                    this.animProgress = isLast ? 0 : Math.min(maxIdx, Math.round(this.animProgress) + 1);
                    this.renderRadarAtProgress(this.animProgress);
                    this.scheduleNextFrame();
                }, delay);
                return;
            }

            // Smooth continuous advection animation (~18 FPS, gentle on Raspberry Pi CPU).
            const stepMins = Math.max(5, Number(this.config.frameStep) || 10);
            const segmentMs = Math.max(200, baseSpeedMs * (5 / stepMins));
            const atEnd = this.animProgress >= maxIdx;

            if (atEnd) {
                this.animationTimer = setTimeout(() => {
                    if (this.radarFrames.length === 0 || this.isSuspended || !this.showRadar) {
                        this.animationTimer = null;
                        return;
                    }
                    this.animProgress = 0;
                    this.lastTickMs = Date.now();
                    this.renderRadarAtProgress(0);
                    this.scheduleNextFrame();
                }, baseSpeedMs * 0.4 + endDelay);
                return;
            }

            this.animationTimer = setTimeout(() => {
                if (this.radarFrames.length === 0 || this.isSuspended || !this.showRadar) {
                    this.animationTimer = null;
                    return;
                }
                const now = Date.now();
                const dt = this.lastTickMs > 0 ? Math.min(250, Math.max(16, now - this.lastTickMs)) : SMOOTH_TICK_MS;
                this.lastTickMs = now;
                this.animProgress = Math.min(maxIdx, this.animProgress + (dt / segmentMs));
                this.renderRadarAtProgress(this.animProgress);
                this.scheduleNextFrame();
            }, SMOOTH_TICK_MS);
        },

        startAnimation: function(resetToFirst = true) {
            this.stopAnimation();
            if (this.radarFrames.length === 0) return;

            const maxIdx = this.radarFrames.length - 1;
            this.animProgress = resetToFirst ? 0 : Math.max(0, Math.min(this.animProgress, maxIdx));
            this.lastTickMs = Date.now();
            this.lastDisplayedFrameIdx = -1;
            this.renderRadarAtProgress(this.animProgress);
            this.scheduleNextFrame();
        }
    });
})();
