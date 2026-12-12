(() => {
    "use strict";

    const LOG_LEVELS = { NONE: 0, ERROR: 1, INFO: 2, DEBUG: 3 };
    const DWD_WMS_URL = "https://maps.dwd.de/geoserver/dwd/wms";
    const DWD_RADAR_LAYER = "dwd:Niederschlagsradar";
    const DEFAULT_MAP_TILE_URL = "https://tile.openstreetmap.de/{z}/{x}/{y}.png";
    const RADAR_REFRESH_MS = 2 * 60 * 1000;
    const DOM_CHECK_INTERVAL_MS = 50;
    const DOM_CHECK_MAX_RETRIES = 50;
    const PING_TIMEOUT_MS = 10000;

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
        if (this.radarLayers.length > 0) {
            this.updateTimeOverlay(this.radarLayers[this.currentStep]);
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
        this.isUpdatingRadar = false;
        this.currentPrecipType = null;
        this.rainSummary = null;
        this.rainTimeline = [];
        this.customTranslations = null;
        this.map = null;
        this.resizeObserver = null;
        this.radarLayers = [];
        this.animationTimer = null;
        this.domCheckTimer = null;
        this.radarUpdateInterval = null;
        this.currentStep = 0;
        this.lastBaseTime = null;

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
        wrapper.style.setProperty("--cloud-blur", `${this.config.cloudBlur}px`);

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

        // Map stage keeps OpenLayers, marker, top HUD, and side/top overlays centered accurately.
        const mapStage = document.createElement("div");
        mapStage.id = "rainradar-map-stage";

        const mapEl = document.createElement("div");
        mapEl.id = "rainradar-map";
        mapStage.appendChild(mapEl);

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

        // Option A: Outside footer below the map for 2h sparkline and bottom legend.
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
                // Square-root scale keeps light rain visible while distinguishing heavy downpours.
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

    updateTimeline: function(frameIndex) {
        if (!this.config.showTimeline || this.radarLayers.length === 0) return;

        const progressEl = document.getElementById("rainradar-timeline-progress");
        const nowMarkerEl = document.getElementById("rainradar-timeline-now");
        const total = this.radarLayers.length;
        const item = this.radarLayers[frameIndex];

        if (progressEl && item) {
            const pct = total > 1 ? (frameIndex / (total - 1)) * 100 : 100;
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
            const firstMins = this.radarLayers[0].mins;
            const lastMins = this.radarLayers[total - 1].mins;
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

    socketNotificationReceived: function(notification, payload) {
        if (notification !== "SHOW_RADAR" || !payload) return;

        if (payload.show) {
            const wasHidden = !this.showRadar;
            this.showRadar = true;
            this.currentPrecipType = payload.precipType ?? null;
            this.rainSummary = payload.rainSummary ?? null;
            this.rainTimeline = Array.isArray(payload.rainTimeline) ? payload.rainTimeline : [];

            if (wasHidden) {
                // Inject the map container before initializing OpenLayers so the canvas measures properly.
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
                    this.updateRadarData();
                    this.startRadarUpdateInterval();
                }
            }
        } else {
            this.showRadar = false;
            this.currentPrecipType = null;
            this.rainSummary = null;
            this.rainTimeline = [];
            this.clearDomCheckTimer();
            this.stopAnimation();
            this.stopRadarUpdateInterval();
            this.destroyMap();
            this.updateDom(500);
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
                this.updateRadarData();
                this.startRadarUpdateInterval();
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
        this.log("INFO", "Module suspended. Stopping radar updates and animation.");
        this.clearDomCheckTimer();
        this.stopAnimation();
        this.stopRadarUpdateInterval();
    },

    resume: function() {
        this.isSuspended = false;
        this.log("INFO", "Module resumed. Restarting radar updates and animation.");
        if (!this.showRadar) return;

        if (!this.map && !document.getElementById("rainradar-map")) {
            this.waitForMapContainer();
        } else {
            this.updateRadarData();
            this.startRadarUpdateInterval();
        }
    },

    startRadarUpdateInterval: function() {
        // Background check every 2 minutes decouples radar frames from weather API polling.
        if (!this.radarUpdateInterval) {
            this.log("DEBUG", "Starting dynamic 2-minute background ping to check for new DWD images.");
            this.radarUpdateInterval = setInterval(() => {
                this.updateRadarData();
            }, RADAR_REFRESH_MS);
        }
    },

    stopRadarUpdateInterval: function() {
        if (this.radarUpdateInterval) {
            this.log("DEBUG", "Stopping radar frame background update (module hidden or suspended).");
            clearInterval(this.radarUpdateInterval);
            this.radarUpdateInterval = null;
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

        for (const item of this.radarLayers) {
            if (this.map) {
                this.map.removeLayer(item.layer);
            }
            const source = item.layer.getSource();
            if (source) {
                source.dispose();
            }
            item.layer.dispose();
        }
        this.radarLayers = [];

        if (this.map) {
            this.map.setTarget(null);
            this.map.dispose();
            this.map = null;
        }

        this.lastBaseTime = null;
        this.currentStep = 0;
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
                    this.log("DEBUG", "Map container size changed. Forcing OpenLayers redraw.");
                    this.map.updateSize();
                }
            });
            this.resizeObserver.observe(mapContainer);
        }
    },

    formatIsoTimestamp: function(date) {
        return date.toISOString().split(".")[0] + "Z";
    },

    resolveLatestBaseTime: async function() {
        // Floor to the current 5-minute interval (e.g., 08:04 -> 08:00).
        const candidateTime = new Date();
        candidateTime.setMilliseconds(0);
        candidateTime.setSeconds(0);
        candidateTime.setMinutes(Math.floor(candidateTime.getMinutes() / 5) * 5);
        const timeStr = this.formatIsoTimestamp(candidateTime);

        // Pre-flight 2x2px ping checks whether the newest DWD frame is already computed.
        const testUrl = `${DWD_WMS_URL}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&FORMAT=image/png&TRANSPARENT=true&LAYERS=${DWD_RADAR_LAYER}&TIME=${timeStr}&WIDTH=2&HEIGHT=2&CRS=EPSG:3857&BBOX=1113194,6621293,1113200,6621300`;

        try {
            const fetchOptions = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                ? { signal: AbortSignal.timeout(PING_TIMEOUT_MS) }
                : {};
            const res = await fetch(testUrl, fetchOptions);
            const contentType = res.headers.get("content-type");

            if (!res.ok || (contentType && contentType.includes("xml"))) {
                this.log("DEBUG", `DWD image for ${timeStr} not ready yet. Using -5 min fallback.`);
                return new Date(candidateTime.getTime() - 5 * 60000);
            }

            this.log("DEBUG", `DWD image for ${timeStr} is online! Setting to NOW.`);
            return candidateTime;
        } catch (error) {
            this.log("DEBUG", `Ping failed: ${error.message}. Falling back -5 mins.`);
            return new Date(candidateTime.getTime() - 5 * 60000);
        }
    },

    syncRadarLayers: function(baseTime) {
        const clampedPast = Math.max(0, Math.min(this.config.timePast, 120));
        const clampedFuture = Math.max(0, Math.min(this.config.timeFuture, 120));
        const step = Math.max(this.config.frameStep, 5);

        let frameIndex = 0;

        for (let mins = -clampedPast; mins <= clampedFuture; mins += step) {
            const frameTime = new Date(baseTime.getTime() + mins * 60000);
            const frameTimeStr = this.formatIsoTimestamp(frameTime);

            if (!this.radarLayers[frameIndex]) {
                const wmsSource = new ol.source.ImageWMS({
                    url: DWD_WMS_URL,
                    params: { LAYERS: DWD_RADAR_LAYER, TIME: frameTimeStr },
                    ratio: 1,
                    serverType: "geoserver",
                    crossOrigin: "anonymous"
                });

                const layer = new ol.layer.Image({
                    className: "radar-cloud-layer",
                    opacity: 0,
                    visible: true,
                    source: wmsSource
                });

                this.radarLayers.push({ layer, time: frameTime, mins });
                this.map.addLayer(layer);
            } else {
                const entry = this.radarLayers[frameIndex];
                entry.time = frameTime;
                entry.mins = mins;
                entry.layer.setOpacity(0);
                entry.layer.getSource().updateParams({ TIME: frameTimeStr });
            }
            frameIndex++;
        }

        while (this.radarLayers.length > frameIndex) {
            const oldLayer = this.radarLayers.pop();
            this.map.removeLayer(oldLayer.layer);
            const source = oldLayer.layer.getSource();
            if (source) {
                source.dispose();
            }
            oldLayer.layer.dispose();
        }
    },

    updateRadarData: async function() {
        if (typeof ol === "undefined" || this.isUpdatingRadar || !this.showRadar || this.isSuspended) {
            return;
        }

        this.isUpdatingRadar = true;
        try {
            const baseTime = await this.resolveLatestBaseTime();

            // Abort if the module was hidden or suspended while the pre-flight ping was in-flight.
            if (!this.showRadar || this.isSuspended) {
                return;
            }

            if (this.lastBaseTime && this.lastBaseTime.getTime() === baseTime.getTime() && this.map) {
                this.log("DEBUG", "Base time hasn't changed. Skipping OpenLayers update to save CPU.");
                // Ensure animation is running again after suspend/resume even when baseTime did not advance.
                if (!this.animationTimer && this.radarLayers.length > 0) {
                    this.startAnimation(false);
                } else if (this.radarLayers.length > 0) {
                    this.updateTimeOverlay(this.radarLayers[this.currentStep]);
                }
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

            this.lastBaseTime = baseTime;
            this.syncRadarLayers(baseTime);
            this.startAnimation(true);
        } finally {
            this.isUpdatingRadar = false;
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

    showFrame: function(index) {
        if (this.radarLayers.length === 0) return;

        const radarOpacity = this.clampOpacity(this.config.radarOpacity, 0.7);
        const safeIndex = ((index % this.radarLayers.length) + this.radarLayers.length) % this.radarLayers.length;
        for (let i = 0; i < this.radarLayers.length; i++) {
            this.radarLayers[i].layer.setOpacity(i === safeIndex ? radarOpacity : 0);
        }
        this.currentStep = safeIndex;
        this.updateTimeOverlay(this.radarLayers[safeIndex]);
        this.updateTimeline(safeIndex);
    },

    scheduleNextFrame: function() {
        if (this.radarLayers.length === 0 || this.isSuspended || !this.showRadar) {
            this.animationTimer = null;
            return;
        }

        const baseDelay = Math.max(200, Number(this.config.animationSpeed) || 2000);
        const endDelay = Math.max(0, Number(this.config.loopEndDelay) || 0);
        const isLastFrame = this.radarLayers.length > 1 && this.currentStep === this.radarLayers.length - 1;
        const delay = isLastFrame ? baseDelay + endDelay : baseDelay;

        this.animationTimer = setTimeout(() => {
            if (this.radarLayers.length === 0 || this.isSuspended || !this.showRadar) {
                this.animationTimer = null;
                return;
            }

            const radarOpacity = this.clampOpacity(this.config.radarOpacity, 0.7);
            const prevIndex = this.currentStep % this.radarLayers.length;
            this.radarLayers[prevIndex].layer.setOpacity(0);

            this.currentStep = (prevIndex + 1) % this.radarLayers.length;
            const currentItem = this.radarLayers[this.currentStep];
            currentItem.layer.setOpacity(radarOpacity);
            this.updateTimeOverlay(currentItem);
            this.updateTimeline(this.currentStep);

            this.scheduleNextFrame();
        }, delay);
    },

    startAnimation: function(resetToFirst = true) {
        this.stopAnimation();
        if (this.radarLayers.length === 0) return;

        const initialStep = resetToFirst ? 0 : (this.currentStep % this.radarLayers.length);
        this.showFrame(initialStep);
        this.scheduleNextFrame();
    }
    });
})();
