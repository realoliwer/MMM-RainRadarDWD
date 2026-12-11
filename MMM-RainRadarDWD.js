const LOG_LEVELS = { NONE: 0, ERROR: 1, INFO: 2, DEBUG: 3 };
const DWD_WMS_URL = "https://maps.dwd.de/geoserver/dwd/wms";
const DWD_RADAR_LAYER = "dwd:Niederschlagsradar";
const RADAR_OPACITY = 0.7;
const RADAR_REFRESH_MS = 2 * 60 * 1000;
const DOM_CHECK_INTERVAL_MS = 50;
const DOM_CHECK_MAX_RETRIES = 50;
const PING_TIMEOUT_MS = 10000;

Module.register("MMM-RainRadarDWD", {
    defaults: {
        lat: 53.5511,
        lon: 9.9937,
        zoomLevel: 9,
        updateInterval: 10 * 60 * 1000,
        showIfRainWithin: 120,
        rainSearchRadius: 0,
        alwaysVisible: false,

        timePast: 60,
        timeFuture: 120,
        frameStep: 10,
        animationSpeed: 2000,

        width: "350px",
        height: "350px",
        border: "none",
        markerSymbol: "fa-home",
        markerColor: "#ff0000",
        cloudBlur: 12,

        showLegend: true,
        legendPosition: "bottom",

        textPast: "PAST",
        textNow: "NOW",
        textForecast: "FORECAST",
        textRainExpected: " - Rain expected:",
        textSnowExpected: " - Snow expected:",
        textSleetExpected: " - Sleet expected:",
        textHailExpected: " - Hail expected:",
        textLoading: "Loading data...",
        textLight: "Light",
        textHeavy: "Heavy",

        logLevel: "ERROR"
    },

    getScripts: function() {
        // Load OpenLayers via CDN so users don't need to run 'npm install'.
        return ["https://cdn.jsdelivr.net/npm/ol@v8.2.0/dist/ol.js"];
    },

    getStyles: function() {
        return ["MMM-RainRadarDWD.css", "font-awesome.css", "https://cdn.jsdelivr.net/npm/ol@v8.2.0/ol.css"];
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

    start: function() {
        this.config = Object.assign({}, this.defaults, this.config);

        this.showRadar = false;
        this.isSuspended = false;
        this.isUpdatingRadar = false;
        this.currentPrecipType = null;
        this.map = null;
        this.resizeObserver = null;
        this.radarLayers = [];
        this.animationTimer = null;
        this.domCheckTimer = null;
        this.radarUpdateInterval = null;
        this.currentStep = 0;
        this.lastBaseTime = null;

        this.log("INFO", "Module version 1.0.2 started.");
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

        const mapEl = document.createElement("div");
        mapEl.id = "rainradar-map";
        wrapper.appendChild(mapEl);

        const timeEl = document.createElement("div");
        timeEl.id = "rainradar-time";
        timeEl.textContent = this.config.textLoading;
        wrapper.appendChild(timeEl);

        if (this.config.showLegend) {
            wrapper.appendChild(this.buildLegendElement());
        }

        const markerEl = document.createElement("div");
        markerEl.className = "rainradar-marker";
        markerEl.style.color = this.config.markerColor;
        const iconEl = document.createElement("i");
        iconEl.className = `fas ${this.config.markerSymbol}`;
        markerEl.appendChild(iconEl);
        wrapper.appendChild(markerEl);

        const attributionEl = document.createElement("div");
        attributionEl.className = "rainradar-attribution";
        attributionEl.appendChild(document.createTextNode("© "));
        const osmLink = document.createElement("a");
        osmLink.href = "https://www.openstreetmap.org/copyright";
        osmLink.textContent = "OpenStreetMap";
        attributionEl.appendChild(osmLink);
        attributionEl.appendChild(document.createTextNode(" contributors"));
        wrapper.appendChild(attributionEl);

        return wrapper;
    },

    buildLegendElement: function() {
        const validPositions = ["top", "bottom", "left", "right"];
        const pos = validPositions.includes(this.config.legendPosition) ? this.config.legendPosition : "bottom";
        const orientationClass = (pos === "top" || pos === "bottom") ? "legend-horizontal" : "legend-vertical";

        const legendEl = document.createElement("div");
        legendEl.id = "rainradar-custom-legend";
        legendEl.className = `${orientationClass} legend-pos-${pos}`;

        const barEl = document.createElement("div");
        barEl.className = "legend-bar";
        legendEl.appendChild(barEl);

        const labelsEl = document.createElement("div");
        labelsEl.className = "legend-labels";

        const lightLabel = document.createElement("span");
        lightLabel.textContent = this.config.textLight;
        labelsEl.appendChild(lightLabel);

        const heavyLabel = document.createElement("span");
        heavyLabel.textContent = this.config.textHeavy;
        labelsEl.appendChild(heavyLabel);

        legendEl.appendChild(labelsEl);
        return legendEl;
    },

    socketNotificationReceived: function(notification, payload) {
        if (notification !== "SHOW_RADAR" || !payload) return;

        if (payload.show) {
            const wasHidden = !this.showRadar;
            this.showRadar = true;
            this.currentPrecipType = payload.precipType ?? null;

            if (wasHidden) {
                // Inject the map container before initializing OpenLayers so the canvas measures properly.
                this.updateDom(0);
                if (!this.isSuspended) {
                    this.waitForMapContainer();
                }
            } else if (!this.isSuspended) {
                this.updateRadarData();
                this.startRadarUpdateInterval();
            }
        } else {
            this.showRadar = false;
            this.currentPrecipType = null;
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
            clearInterval(this.animationTimer);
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
        this.map = new ol.Map({
            target: mapContainer,
            layers: [
                new ol.layer.Tile({
                    className: "osmdark-map",
                    opacity: 0.4,
                    source: new ol.source.XYZ({
                        url: "https://tile.openstreetmap.de/{z}/{x}/{y}.png",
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

        const precipTexts = {
            rain: this.config.textRainExpected,
            snow: this.config.textSnowExpected,
            sleet: this.config.textSleetExpected,
            hail: this.config.textHailExpected
        };
        return precipTexts[this.currentPrecipType] ?? this.config.textRainExpected;
    },

    updateTimeOverlay: function(item) {
        const timeEl = document.getElementById("rainradar-time");
        if (!timeEl || !item) return;

        const expectedText = this.getExpectedPrecipText();
        let tag;
        let tagColor;

        if (item.mins < 0) {
            tag = this.config.textPast;
            tagColor = "#aaaaaa";
        } else if (item.mins === 0) {
            tag = this.config.textNow + expectedText;
            tagColor = "#ffff00";
        } else {
            tag = this.config.textForecast + expectedText;
            tagColor = "#00ff00";
        }

        const minDisplay = item.mins > 0 ? `+${item.mins}` : String(item.mins);
        const hours = String(item.time.getHours()).padStart(2, "0");
        const minutes = String(item.time.getMinutes()).padStart(2, "0");

        const tagSpan = document.createElement("span");
        tagSpan.className = "rainradar-tag";
        tagSpan.style.color = tagColor;
        tagSpan.textContent = tag;

        timeEl.replaceChildren(
            tagSpan,
            document.createTextNode(` ${minDisplay} Min (${hours}:${minutes})`)
        );
    },

    showFrame: function(index) {
        if (this.radarLayers.length === 0) return;

        const safeIndex = ((index % this.radarLayers.length) + this.radarLayers.length) % this.radarLayers.length;
        for (let i = 0; i < this.radarLayers.length; i++) {
            this.radarLayers[i].layer.setOpacity(i === safeIndex ? RADAR_OPACITY : 0);
        }
        this.currentStep = safeIndex;
        this.updateTimeOverlay(this.radarLayers[safeIndex]);
    },

    startAnimation: function(resetToFirst = true) {
        this.stopAnimation();
        if (this.radarLayers.length === 0) return;

        const initialStep = resetToFirst ? 0 : (this.currentStep % this.radarLayers.length);
        this.showFrame(initialStep);

        this.animationTimer = setInterval(() => {
            if (this.radarLayers.length === 0) return;

            const prevIndex = this.currentStep % this.radarLayers.length;
            this.radarLayers[prevIndex].layer.setOpacity(0);

            this.currentStep = (prevIndex + 1) % this.radarLayers.length;
            const currentItem = this.radarLayers[this.currentStep];
            currentItem.layer.setOpacity(RADAR_OPACITY);
            this.updateTimeOverlay(currentItem);
        }, this.config.animationSpeed);
    }
});
