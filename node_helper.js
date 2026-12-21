const zlib = require("node:zlib");
const NodeHelper = require("node_helper");
const Log = require("logger");
const { version: MODULE_VERSION } = require("./package.json");
const {
    DWD_GRID_MAX_ROW,
    DWD_GRID_MAX_COL,
    MAX_GRID_ROWS: MAX_DWD_ROWS,
    MAX_GRID_COLS: MAX_DWD_COLS,
    QUANT_MAX_MMH,
    lonLatToDwdPixel,
    parsePixelDimension,
    parseFiniteNumber,
    isValidDwdBbox
} = require("./radarRenderer.js");

const LOG_LEVELS = { NONE: 0, ERROR: 1, INFO: 2, DEBUG: 3 };
const BRIGHTSKY_RADAR_URL = "https://api.brightsky.dev/radar";
const BRIGHTSKY_WEATHER_URL = "https://api.brightsky.dev/weather";
const BRIGHTSKY_ALERTS_URL = "https://api.brightsky.dev/alerts";
const USER_AGENT = `MMM-RainRadarDWD/${MODULE_VERSION} (+https://github.com/realoliwer/MMM-RainRadarDWD)`;
const REQUEST_TIMEOUT_MS = 15000;
const RETRY_BASE_DELAY_MS = 30000;
const RETRY_MAX_DELAY_MS = 300000;
const ERROR_REMINDER_INTERVAL_MS = 60 * 60 * 1000;
const ERROR_DISPLAY_AFTER_FAILURES = 3;
const STALE_HIDE_AFTER_MS = 30 * 60 * 1000;
const RADAR_SLOT_MINUTES = 5;
const SPARKLINE_HORIZON_MINUTES = 120;
const MAX_SEARCH_RADIUS_KM = 50;
const MAX_DISTANCE_PARAM_METERS = 200000;
const MIN_MAP_DISTANCE_METERS = 20000;
const MAX_OUTPUT_GRID_DIM = 220;
const VISIBLE_POLL_INTERVAL_MS = 5 * 60 * 1000;
const MAX_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_INSTANCES = 20;
const MAX_RADAR_FRAMES = 120;
const MAX_RADAR_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_WEATHER_RESPONSE_BYTES = 1 * 1024 * 1024;
const MAX_ALERTS_RESPONSE_BYTES = 2 * 1024 * 1024;
const VALID_PRECIP_CONDITIONS = new Set(["rain", "snow", "sleet", "hail"]);
const ALERT_SEVERITY_RANK = { minor: 1, moderate: 2, severe: 3, extreme: 4 };
const DEPRECATED_TEXT_KEYS = [
    "textPast", "textNow", "textForecast",
    "textRainExpected", "textSnowExpected", "textSleetExpected", "textHailExpected",
    "textLoading", "textLight", "textHeavy"
];

function parseValidCoordinate(value, min, max) {
    if (value === null || value === undefined || typeof value === "boolean") return null;
    if (typeof value === "string" && value.trim() === "") return null;
    const num = Number(value);
    return Number.isFinite(num) && num >= min && num <= max ? num : null;
}

function classifyError(error) {
    const msg = typeof error?.message === "string" ? error.message : "";
    const causeMsg = typeof error?.cause?.message === "string" ? error.cause.message : "";
    const httpMatch = msg.match(/status (\d{3})/);
    if (httpMatch) return { code: "API_HTTP", status: Number(httpMatch[1]) };
    if (error?.name === "TimeoutError" || /timeout|aborted/i.test(msg)) return { code: "TIMEOUT", status: null };
    if (/redirect/i.test(msg) || /redirect/i.test(causeMsg)) return { code: "INVALID_RESPONSE", status: null };
    if (/fetch failed|enotfound|econnrefused|econnreset|etimedout|network/i.test(msg)) return { code: "NETWORK", status: null };
    if (
        error instanceof SyntaxError
        || (typeof error?.code === "string" && error.code.startsWith("Z_"))
        || /content-type|size limit|invalid json|valid json|unexpected end of json|compressed radar grid/i.test(msg)
    ) {
        return { code: "INVALID_RESPONSE", status: null };
    }
    return { code: "UNKNOWN", status: null };
}

function resetInstanceCounters(state) {
    state.retryAttempts = 0;
    state.consecutiveFailures = 0;
    state.lastErrorLogMs = 0;
    state.lastSuccessMs = 0;
    state.lastShown = false;
    state.hasCheckedOnce = false;
    state.isOutOfCoverage = false;
}

function dedupeSortedByTimestamp(items) {
    const byTs = new Map();
    for (const item of items) {
        byTs.set(item.timestampMs, item);
    }
    return [...byTs.values()].sort((a, b) => a.timestampMs - b.timestampMs);
}

module.exports = NodeHelper.create({
    start: function() {
        this.instances = new Map();
    },

    stop: function() {
        for (const state of this.instances.values()) {
            this.clearInstanceTimers(state);
            resetInstanceCounters(state);
        }
        this.instances.clear();
    },

    getOrCreateInstance: function(instanceId = "default") {
        const key = String(instanceId || "default").slice(0, 128);
        if (!this.instances.has(key)) {
            if (this.instances.size >= MAX_INSTANCES) {
                this.log("ERROR", `[${key}] Maximum instance limit (${MAX_INSTANCES}) reached. Ignoring new instance.`);
                return null;
            }
            this.instances.set(key, {
                instanceId: key,
                config: null,
                updateTimer: null,
                updateIntervalMs: null,
                retryTimer: null,
                retryAttempts: 0,
                consecutiveFailures: 0,
                lastErrorLogMs: 0,
                lastSuccessMs: 0,
                isCheckingWeather: false,
                configVersion: 0,
                lastShown: false,
                hasCheckedOnce: false
            });
        }
        return this.instances.get(key);
    },

    clearInstanceTimers: function(state) {
        if (!state) return;
        if (state.updateTimer) {
            clearInterval(state.updateTimer);
            state.updateTimer = null;
        }
        state.updateIntervalMs = null;
        if (state.retryTimer) {
            clearTimeout(state.retryTimer);
            state.retryTimer = null;
        }
    },

    isInstanceActive: function(state) {
        return Boolean(state && this.instances && this.instances.get(state.instanceId) === state);
    },

    formatInstanceTag: function(instanceId) {
        if (!this.instances || this.instances.size <= 1) return "";
        const key = String(instanceId || "default");
        const rawLabel = this.instances.get(key)?.config?.locationLabel;
        const safeLabel = typeof rawLabel === "string"
            ? rawLabel.replace(/[\r\n[\]]+/g, " ").trim().slice(0, 40)
            : "";
        return safeLabel ? `[${safeLabel}] ` : `[${key}] `;
    },

    logOutageFailure: function(state, message, errorInfo = { code: "UNKNOWN", status: null }) {
        const now = Date.now();
        state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
        const tag = this.formatInstanceTag(state.instanceId);

        if (state.consecutiveFailures === 1) {
            state.lastErrorLogMs = now;
            this.log("ERROR", `${tag}${message}`, state.config);
        } else if (now - (state.lastErrorLogMs || 0) >= ERROR_REMINDER_INTERVAL_MS) {
            state.lastErrorLogMs = now;
            this.log(
                "ERROR",
                `${tag}API still unavailable (${state.consecutiveFailures} consecutive failures, latest: ${message})`,
                state.config
            );
        } else {
            this.log(
                "DEBUG",
                `${tag}API failure #${state.consecutiveFailures} (ERROR log throttled during ongoing outage): ${message}`,
                state.config
            );
        }

        if (state.consecutiveFailures >= ERROR_DISPLAY_AFTER_FAILURES) {
            const isStale = !state.lastSuccessMs || (now - state.lastSuccessMs >= STALE_HIDE_AFTER_MS);
            const errorCode = errorInfo.code || "UNKNOWN";
            const errorStatus = Number.isInteger(errorInfo.status) ? errorInfo.status : null;
            if (state.consecutiveFailures === ERROR_DISPLAY_AFTER_FAILURES) {
                const statusSuffix = errorStatus !== null ? ` (${errorStatus})` : "";
                this.log(
                    "INFO",
                    `${tag}Showing outage status notice after ${state.consecutiveFailures} consecutive failures (code=${errorCode}${statusSuffix}, stale=${isStale}).`,
                    state.config
                );
            }
            if (!state.config?.alwaysVisible && isStale && state.lastShown) {
                state.lastShown = false;
                this.log(
                    "INFO",
                    `${tag}Hiding stale radar map after prolonged API outage; switching back to hidden polling interval.`,
                    state.config
                );
                this.scheduleRegularUpdates(state, false);
            }
            this.sendSocketNotification("RADAR_ERROR", {
                instanceId: state.instanceId,
                code: errorCode,
                status: errorStatus,
                consecutiveFailures: state.consecutiveFailures,
                isStale
            });
        }
    },

    log: function(level, message, config = null) {
        const activeConfig = config || this.instances?.values().next().value?.config;
        const configuredKey = String(activeConfig?.logLevel || "ERROR").toUpperCase();
        const configLevel = Object.prototype.hasOwnProperty.call(LOG_LEVELS, configuredKey)
            ? LOG_LEVELS[configuredKey]
            : LOG_LEVELS.ERROR;
        const msgLevel = Object.prototype.hasOwnProperty.call(LOG_LEVELS, level)
            ? LOG_LEVELS[level]
            : LOG_LEVELS.INFO;

        if (msgLevel <= configLevel) {
            if (level === "ERROR") {
                Log.error(message);
            } else if (level === "DEBUG") {
                // Route module-level DEBUG via Log.info so MagicMirror's default global logLevel doesn't swallow it.
                Log.info(`[DEBUG] ${message}`);
            } else {
                Log.info(message);
            }
        }
    },

    socketNotificationReceived: function(notification, payload) {
        if (notification === "CLIENT_DEBUG" && payload && typeof payload === "object" && !Array.isArray(payload)) {
            const state = this.instances.get(String(payload.instanceId || "default"));
            if (!state || !state.config || String(state.config.logLevel || "ERROR").toUpperCase() !== "DEBUG") {
                return;
            }
            if (typeof payload.message !== "string" || payload.message.length === 0) {
                return;
            }
            const safeMsg = payload.message.replace(/[\r\n]+/g, " ").slice(0, 300);
            this.log("DEBUG", `${this.formatInstanceTag(state.instanceId)}[Client] ${safeMsg}`, state.config);
            return;
        }

        if (notification === "CONFIG" && payload && typeof payload === "object" && !Array.isArray(payload)) {
            const instanceId = payload.instanceId || "default";
            const state = this.getOrCreateInstance(instanceId);
            if (!state) return;
            state.config = payload;
            state.configVersion = (state.configVersion || 0) + 1;
            resetInstanceCounters(state);
            const {
                lat,
                lon,
                zoomLevel = 9,
                rainSearchRadius = 0,
                minPrecipitation = 0.1,
                alwaysVisible = false
            } = payload;
            this.log(
                "INFO",
                `${this.formatInstanceTag(state.instanceId)}Radar monitor started (lat=${lat}, lon=${lon}, zoom=${zoomLevel}, radius=${rainSearchRadius}km, minPrecip=${minPrecipitation}mm/h, alwaysVisible=${alwaysVisible}).`,
                state.config
            );
            const usedDeprecatedTextKeys = DEPRECATED_TEXT_KEYS.filter(
                k => typeof payload[k] === "string" && payload[k].length > 0
            );
            if (usedDeprecatedTextKeys.length > 0 && String(payload.logLevel || "ERROR").toUpperCase() !== "NONE") {
                const warnMsg = `${this.formatInstanceTag(state.instanceId)}Deprecated config option(s) in use (${usedDeprecatedTextKeys.join(", ")}). These 1.0.x text overrides will be removed in a future release; please remove them to use built-in translations.`;
                if (typeof Log.warn === "function") {
                    Log.warn(warnMsg);
                } else {
                    Log.info(warnMsg);
                }
            }

            this.clearInstanceTimers(state);
            this.checkWeather(state.instanceId);
            this.scheduleRegularUpdates(state, Boolean(alwaysVisible));
        }
    },

    scheduleRegularUpdates: function(state, isVisible) {
        if (!this.isInstanceActive(state) || state.isOutOfCoverage) return;
        const configuredInterval = parseFiniteNumber(state.config?.updateInterval, 600000, 60000, MAX_UPDATE_INTERVAL_MS);
        // When the radar is visible, cap polling at 5 minutes to stay aligned with DWD 5-min updates.
        const interval = isVisible ? Math.min(configuredInterval, VISIBLE_POLL_INTERVAL_MS) : configuredInterval;
        if (state.updateTimer && state.updateIntervalMs === interval) {
            return;
        }
        if (state.updateTimer) {
            clearInterval(state.updateTimer);
        }
        state.updateIntervalMs = interval;
        const tag = this.formatInstanceTag(state.instanceId);
        this.log("DEBUG", `${tag}Polling interval set to ${Math.round(interval / 1000)}s (visible=${isVisible}).`, state.config);
        state.updateTimer = setInterval(() => {
            if (state.retryTimer) {
                this.log("DEBUG", `${this.formatInstanceTag(state.instanceId)}Skipping regular poll while retry backoff is active.`, state.config);
                return;
            }
            this.log("DEBUG", `${this.formatInstanceTag(state.instanceId)}Regular update interval reached.`, state.config);
            this.checkWeather(state.instanceId);
        }, interval);
    },

    /**
     * Calculates the required radar extent (either distance <= 200 km or a wider DWD bbox for country zoom <= 6).
     */
    computeViewportQuery: function(config) {
        const lat = parseValidCoordinate(config.lat, -90, 90) ?? 53.5511;
        const lon = parseValidCoordinate(config.lon, -180, 180) ?? 9.9937;
        const zoom = parseFiniteNumber(config.zoomLevel, 9, 1, 18);
        const widthPx = parsePixelDimension(config.width, 350);
        const heightPx = parsePixelDimension(config.height, 350);
        const radiusKm = Math.max(0, Math.min(Number(config.rainSearchRadius) || 0, MAX_SEARCH_RADIUS_KM));

        const cosLat = Math.max(Math.abs(Math.cos(lat * Math.PI / 180)), 0.1);
        const metersPerPixel = (156543.03392 * cosLat) / (2 ** zoom);
        const halfDiagonalPx = Math.hypot(widthPx, heightPx) / 2;
        const viewportMeters = Math.ceil(halfDiagonalPx * metersPerPixel * 1.25);

        const neededMeters = Math.max(MIN_MAP_DISTANCE_METERS, Math.round(radiusKm * 1000), viewportMeters);
        if (neededMeters <= MAX_DISTANCE_PARAM_METERS) {
            return { mode: "distance", distanceMeters: neededMeters };
        }

        // Wide/country zoom (e.g. zoomLevel 4-6): compute a centered DWD bbox covering up to the full DWD grid.
        const halfSpanKm = Math.min(MAX_DWD_ROWS, Math.ceil(neededMeters / 1000));
        const center = lonLatToDwdPixel(lon, lat);
        const top = Math.max(0, Math.min(DWD_GRID_MAX_ROW, Math.floor(center.row - halfSpanKm)));
        const left = Math.max(0, Math.min(DWD_GRID_MAX_COL, Math.floor(center.col - halfSpanKm)));
        const bottom = Math.max(top, Math.min(DWD_GRID_MAX_ROW, Math.ceil(center.row + halfSpanKm)));
        const right = Math.max(left, Math.min(DWD_GRID_MAX_COL, Math.ceil(center.col + halfSpanKm)));

        return {
            mode: "bbox",
            bbox: [top, left, bottom, right],
            latlonPosition: { x: center.col - left, y: center.row - top }
        };
    },

    /**
     * Decodes a Bright Sky precipitation_5 field (compressed base64 zlib Uint16 or plain 2D array)
     * into a flat Uint16Array of length rows * cols (values in 0.01 mm / 5 min).
     */
    decodePrecipitationGrid: function(precipField, rows, cols) {
        const safeRows = Math.max(1, Math.min(Math.trunc(Number(rows) || 1), MAX_DWD_ROWS));
        const safeCols = Math.max(1, Math.min(Math.trunc(Number(cols) || 1), MAX_DWD_COLS));
        const expectedLen = safeRows * safeCols;
        if (typeof precipField === "string") {
            const maxOutputLength = Math.max(1024, expectedLen * 2);
            if (precipField.length > maxOutputLength * 2) {
                throw new Error("Compressed radar grid exceeds maximum allowed size");
            }
            const rawBuf = zlib.inflateSync(Buffer.from(precipField, "base64"), { maxOutputLength });
            const values = new Uint16Array(expectedLen);
            const count = Math.min(expectedLen, Math.floor(rawBuf.length / 2));
            for (let i = 0; i < count; i++) {
                values[i] = rawBuf.readUInt16LE(i * 2);
            }
            return values;
        }

        const values = new Uint16Array(expectedLen);
        if (Array.isArray(precipField)) {
            let idx = 0;
            for (let r = 0; r < safeRows; r++) {
                const row = precipField[r];
                if (!Array.isArray(row)) {
                    idx += safeCols;
                    continue;
                }
                for (let c = 0; c < safeCols; c++) {
                    const v = row[c];
                    values[idx++] = typeof v === "number" && v > 0 ? Math.min(65535, Math.round(v)) : 0;
                }
            }
        }
        return values;
    },

    /**
     * Downsamples a large radar grid by an integer block factor (e.g. 2x or 4x for wide country zooms)
     * using block average weighted slightly toward peak so thin rain fronts remain visible.
     */
    downsampleGrid: function(values, rows, cols, scale) {
        const safeScale = Number.isFinite(Number(scale)) ? Math.floor(Number(scale)) : 1;
        if (safeScale <= 1) {
            return { values, rows, cols };
        }
        const outRows = Math.ceil(rows / safeScale);
        const outCols = Math.ceil(cols / safeScale);
        const out = new Uint16Array(outRows * outCols);

        for (let or = 0; or < outRows; or++) {
            const rStart = or * safeScale;
            const rEnd = Math.min(rows, rStart + safeScale);
            for (let oc = 0; oc < outCols; oc++) {
                const cStart = oc * safeScale;
                const cEnd = Math.min(cols, cStart + safeScale);
                let sum = 0;
                let max = 0;
                let count = 0;
                for (let r = rStart; r < rEnd; r++) {
                    const rowOff = r * cols;
                    for (let c = cStart; c < cEnd; c++) {
                        const v = values[rowOff + c];
                        sum += v;
                        if (v > max) max = v;
                        count++;
                    }
                }
                const avg = count > 0 ? sum / count : 0;
                out[or * outCols + oc] = Math.round(avg * 0.65 + max * 0.35);
            }
        }
        return { values: out, rows: outRows, cols: outCols };
    },

    /**
     * Quantizes raw 0.01 mm/5min values to 1 byte (quadratic 0..35 mm/h) and applies compact
     * Base64 Byte-RLE (0 + count for zeros, 1..255 for wet cells) — 6x-8x smaller than JSON arrays.
     */
    quantizeAndByteRleEncode: function(values) {
        const bytes = [];
        let zeroRun = 0;

        const flushZeros = () => {
            while (zeroRun > 0) {
                const chunk = Math.min(255, zeroRun);
                bytes.push(0, chunk);
                zeroRun -= chunk;
            }
        };

        for (let i = 0; i < values.length; i++) {
            const raw = values[i];
            if (raw === 0) {
                zeroRun++;
            } else {
                flushZeros();
                const mmh = raw * 0.12;
                const q = Math.max(1, Math.min(255, Math.round(Math.sqrt(Math.min(mmh, QUANT_MAX_MMH) / QUANT_MAX_MMH) * 255)));
                bytes.push(q);
            }
        }
        flushZeros();

        return Buffer.from(bytes).toString("base64");
    },

    /**
     * Fetches JSON from Bright Sky with SSRF redirect blocking, Content-Type validation,
     * and streaming byte-size limits to prevent memory-exhaustion DoS.
     */
    fetchJsonSafe: async function(url, maxBytes, label) {
        const res = await fetch(url, {
            headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        const cancelBody = async () => {
            try {
                if (res.body && typeof res.body.cancel === "function") {
                    await res.body.cancel();
                }
            } catch {
                // Ignore stream cleanup errors
            }
        };
        if (!res.ok) {
            await cancelBody();
            throw new Error(`${label} status ${res.status}`);
        }

        const headers = res.headers;
        if (headers && typeof headers.get === "function") {
            const contentType = headers.get("content-type");
            if (contentType && !contentType.toLowerCase().includes("json")) {
                await cancelBody();
                throw new Error(`${label} unexpected content-type`);
            }
            const contentLength = Number(headers.get("content-length"));
            if (Number.isFinite(contentLength) && contentLength > maxBytes) {
                await cancelBody();
                throw new Error(`${label} response exceeds size limit`);
            }
        }

        let data;
        if (res.body && typeof res.body.getReader === "function") {
            const reader = res.body.getReader();
            const chunks = [];
            let totalBytes = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!value || !value.byteLength) continue;
                    totalBytes += value.byteLength;
                    if (totalBytes > maxBytes) {
                        await reader.cancel();
                        throw new Error(`${label} response exceeds size limit`);
                    }
                    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
                }
            } finally {
                if (typeof reader.releaseLock === "function") {
                    reader.releaseLock();
                }
            }
            data = JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8"));
        } else {
            data = await res.json();
        }

        if (!data || typeof data !== "object" || Array.isArray(data)) {
            throw new Error(`${label} invalid JSON payload`);
        }
        return data;
    },

    /**
     * Fetches 5-minute DWD RV radar data from Bright Sky /radar in a single compressed request.
     * Supports either distance-based queries (<= 200 km) or bbox queries (country-wide zoom <= 6).
     */
    fetchRadarData: async function(lat, lon, query, startIso, endIso, config) {
        const params = new URLSearchParams({
            format: "compressed",
            date: startIso,
            last_date: endIso
        });

        if (query.mode === "bbox") {
            params.set("bbox", query.bbox.join(","));
        } else {
            const clampedDistance = Math.max(0, Math.min(Math.round(query.distanceMeters), MAX_DISTANCE_PARAM_METERS));
            params.set("lat", String(lat));
            params.set("lon", String(lon));
            params.set("distance", String(clampedDistance));
        }

        const url = `${BRIGHTSKY_RADAR_URL}?${params.toString()}`;
        const tag = this.formatInstanceTag(config?.instanceId);
        this.log("DEBUG", `${tag}[Radar] URL: ${url}`, config);

        const data = await this.fetchJsonSafe(url, MAX_RADAR_RESPONSE_BYTES, "Radar API");
        const bbox = isValidDwdBbox(data.bbox)
            ? data.bbox
            : (query.mode === "bbox" && isValidDwdBbox(query.bbox) ? query.bbox : null);
        const rawFrames = Array.isArray(data.radar)
            ? data.radar.slice(0, MAX_RADAR_FRAMES).filter(f => f && typeof f === "object")
            : [];
        let rows = 1;
        let cols = 1;

        if (bbox) {
            rows = Math.max(1, Math.min(Math.trunc(bbox[2] - bbox[0] + 1), MAX_DWD_ROWS));
            cols = Math.max(1, Math.min(Math.trunc(bbox[3] - bbox[1] + 1), MAX_DWD_COLS));
        } else if (rawFrames.length > 0 && Array.isArray(rawFrames[0].precipitation_5)) {
            rows = Math.max(1, Math.min(rawFrames[0].precipitation_5.length, MAX_DWD_ROWS));
            cols = Math.max(1, Math.min(Array.isArray(rawFrames[0].precipitation_5[0]) ? rawFrames[0].precipitation_5[0].length : 1, MAX_DWD_COLS));
        }

        const frames = rawFrames.map(frame => ({
            timestamp: frame.timestamp,
            values: this.decodePrecipitationGrid(frame.precipitation_5, rows, cols)
        }));

        let latlonPosition = data.latlon_position || query.latlonPosition || null;
        if (!latlonPosition && bbox) {
            const center = lonLatToDwdPixel(lon, lat);
            latlonPosition = { x: center.col - bbox[1], y: center.row - bbox[0] };
        }

        return {
            frames,
            bbox,
            rows,
            cols,
            latlonPosition
        };
    },

    /**
     * Fetches hourly weather condition from Bright Sky /weather (1 single request)
     * strictly to classify precipitation type (rain / snow / sleet / hail).
     */
    fetchPrecipitationType: async function(lat, lon, targetTimestampMs, config) {
        const windowStart = new Date(targetTimestampMs - 60 * 60000).toISOString();
        const windowEnd = new Date(targetTimestampMs + 60 * 60000).toISOString();

        const params = new URLSearchParams({
            lat: String(lat),
            lon: String(lon),
            date: windowStart,
            last_date: windowEnd
        });
        const url = `${BRIGHTSKY_WEATHER_URL}?${params.toString()}`;
        const tag = this.formatInstanceTag(config?.instanceId);
        this.log("DEBUG", `${tag}[Weather] Fetching precipitation type from ${url}`, config);

        try {
            const data = await this.fetchJsonSafe(url, MAX_WEATHER_RESPONSE_BYTES, "Weather API");
            const records = Array.isArray(data.weather) ? data.weather : [];

            let bestMatch = null;
            let bestDelta = Infinity;

            for (const rec of records) {
                if (!rec || typeof rec !== "object" || !VALID_PRECIP_CONDITIONS.has(rec.condition)) continue;
                const delta = Math.abs(new Date(rec.timestamp).getTime() - targetTimestampMs);
                if (delta < bestDelta) {
                    bestDelta = delta;
                    bestMatch = rec.condition;
                }
            }

            if (bestMatch) {
                this.log("DEBUG", `${tag}[Weather] Detected precipitation type: ${bestMatch}`, config);
                return bestMatch;
            }
        } catch (error) {
            this.log("INFO", `${tag}[Weather] Precipitation type lookup failed (${error.message}). Falling back to 'rain'.`, config);
        }

        return "rain";
    },

    /**
     * Fetches official active DWD weather warnings for the configured coordinates
     * from Bright Sky /alerts and returns the highest-severity active alert (or null).
     */
    fetchActiveAlert: async function(lat, lon, nowMs, config) {
        const params = new URLSearchParams({
            lat: String(lat),
            lon: String(lon)
        });
        const url = `${BRIGHTSKY_ALERTS_URL}?${params.toString()}`;
        const tag = this.formatInstanceTag(config?.instanceId);
        this.log("DEBUG", `${tag}[Alerts] Fetching active DWD alerts from ${url}`, config);

        try {
            const data = await this.fetchJsonSafe(url, MAX_ALERTS_RESPONSE_BYTES, "Alerts API");
            const records = Array.isArray(data.alerts) ? data.alerts : [];
            const active = [];

            for (const rec of records) {
                if (!rec || typeof rec !== "object") continue;
                if (typeof rec.status === "string" && rec.status.toLowerCase() !== "actual") continue;
                const expiresMs = rec.expires ? new Date(rec.expires).getTime() : NaN;
                if (Number.isFinite(expiresMs) && expiresMs <= nowMs) continue;
                const sevKey = typeof rec.severity === "string" ? rec.severity.toLowerCase() : "minor";
                const rank = Object.prototype.hasOwnProperty.call(ALERT_SEVERITY_RANK, sevKey)
                    ? ALERT_SEVERITY_RANK[sevKey]
                    : 1;
                const eventDe = typeof rec.event_de === "string" ? rec.event_de.trim().slice(0, 64) : "";
                const eventEn = typeof rec.event_en === "string" ? rec.event_en.trim().slice(0, 64) : "";
                if (!eventDe && !eventEn) continue;
                const onsetMs = rec.onset ? new Date(rec.onset).getTime() : nowMs;
                active.push({
                    severity: Object.prototype.hasOwnProperty.call(ALERT_SEVERITY_RANK, sevKey) ? sevKey : "minor",
                    rank,
                    onsetMs: Number.isFinite(onsetMs) ? onsetMs : nowMs,
                    eventDe: eventDe || eventEn,
                    eventEn: eventEn || eventDe,
                    onset: typeof rec.onset === "string" ? rec.onset : null,
                    expires: typeof rec.expires === "string" ? rec.expires : null
                });
            }

            if (active.length === 0) {
                return null;
            }

            active.sort((a, b) => (b.rank - a.rank) || (a.onsetMs - b.onsetMs));
            const top = active[0];
            this.log(
                "DEBUG",
                `${tag}[Alerts] Active DWD alert: ${top.eventDe} (severity=${top.severity}, total=${active.length})`,
                config
            );
            return {
                severity: top.severity,
                eventDe: top.eventDe,
                eventEn: top.eventEn,
                onset: top.onset,
                expires: top.expires,
                count: active.length
            };
        } catch (error) {
            const level = typeof error?.message === "string" && error.message.includes("status 404") ? "DEBUG" : "INFO";
            this.log(level, `${tag}[Alerts] DWD alert lookup failed (${error.message}).`, config);
            return null;
        }
    },

    getCenterIndices: function(rows, cols, latlonPosition) {
        const fallbackRow = Math.floor(rows / 2);
        const fallbackCol = Math.floor(cols / 2);
        const rawRow = typeof latlonPosition?.y === "number" && Number.isFinite(latlonPosition.y)
            ? Math.round(latlonPosition.y)
            : fallbackRow;
        const rawCol = typeof latlonPosition?.x === "number" && Number.isFinite(latlonPosition.x)
            ? Math.round(latlonPosition.x)
            : fallbackCol;
        return {
            row: Math.max(0, Math.min(rawRow, rows - 1)),
            col: Math.max(0, Math.min(rawCol, cols - 1))
        };
    },

    getMaxValueInRadius: function(values, rows, cols, centerRow, centerCol, radiusKm) {
        const rCells = Math.max(0, Math.min(Math.round(Number(radiusKm) || 0), MAX_SEARCH_RADIUS_KM));
        const rCellsSq = rCells * rCells;
        const rMin = Math.max(0, centerRow - rCells);
        const rMax = Math.min(rows - 1, centerRow + rCells);
        const cMin = Math.max(0, centerCol - rCells);
        const cMax = Math.min(cols - 1, centerCol + rCells);

        let maxVal = 0;
        for (let r = rMin; r <= rMax; r++) {
            const dr = r - centerRow;
            const drSq = dr * dr;
            const rowOffset = r * cols;
            for (let c = cMin; c <= cMax; c++) {
                const dc = c - centerCol;
                if (drSq + dc * dc > rCellsSq) continue;
                const val = values[rowOffset + c];
                if (val > maxVal) maxVal = val;
            }
        }
        return maxVal;
    },

    /**
     * Evaluates full-resolution Bright Sky /radar frames against minPrecipitation (mm/h),
     * showIfRainWithin (min), and rainSearchRadius (km).
     */
    analyzeRadarFrames: function(radarData, nowMs, showIfRainWithin, minPrecipitation, rainSearchRadius = 0) {
        const { frames, rows, cols, latlonPosition } = radarData;
        const thresholdMmH = Math.max(0, Number(minPrecipitation) || 0);
        const baseNowMs = Math.floor(nowMs / (RADAR_SLOT_MINUTES * 60000)) * (RADAR_SLOT_MINUTES * 60000);
        const triggerLimitMs = nowMs + showIfRainWithin * 60000;
        const activeStartMs = nowMs - RADAR_SLOT_MINUTES * 60000;
        const sparklineEndMs = baseNowMs + SPARKLINE_HORIZON_MINUTES * 60000;
        const center = this.getCenterIndices(rows, cols, latlonPosition);
        const centerIndex = center.row * cols + center.col;

        const isAboveThreshold = (raw, rateMmH) => raw > 0 && (thresholdMmH === 0 ? true : rateMmH >= thresholdMmH);

        const slots = dedupeSortedByTimestamp(frames
            .map(frame => {
                const timestampMs = new Date(frame.timestamp).getTime();
                const centerRaw = frame.values[centerIndex] || 0;
                const areaRaw = this.getMaxValueInRadius(
                    frame.values,
                    rows,
                    cols,
                    center.row,
                    center.col,
                    rainSearchRadius
                );
                const centerRateMmH = Number((centerRaw * 0.12).toFixed(2));
                const areaRateMmH = Number((areaRaw * 0.12).toFixed(2));
                return {
                    timestamp: frame.timestamp,
                    timestampMs,
                    minsFromNow: Math.round((timestampMs - nowMs) / 60000),
                    centerRateMmH,
                    areaRateMmH,
                    isCenterWet: isAboveThreshold(centerRaw, centerRateMmH),
                    isAreaWet: isAboveThreshold(areaRaw, areaRateMmH)
                };
            })
            .filter(slot => Number.isFinite(slot.timestampMs) && slot.timestampMs > activeStartMs));

        const rainTimeline = slots
            .filter(slot => slot.timestampMs >= baseNowMs && slot.timestampMs <= sparklineEndMs)
            .map(slot => ({
                mins: Math.round((slot.timestampMs - baseNowMs) / 60000),
                rateMmH: slot.centerRateMmH
            }));

        let centerPeakMmH = 0;
        let areaPeakMmH = 0;
        for (const slot of slots) {
            if (slot.timestampMs <= triggerLimitMs) {
                if (slot.centerRateMmH > centerPeakMmH) centerPeakMmH = slot.centerRateMmH;
                if (slot.areaRateMmH > areaPeakMmH) areaPeakMmH = slot.areaRateMmH;
            }
        }
        const stats = { centerPeakMmH, areaPeakMmH };

        const firstCenterWetIndex = slots.findIndex(
            slot => slot.isCenterWet && slot.timestampMs <= triggerLimitMs
        );
        const firstAreaWetIndex = slots.findIndex(
            slot => slot.isAreaWet && slot.timestampMs <= triggerLimitMs
        );

        if (firstAreaWetIndex === -1) {
            return {
                hasPrecipitation: false,
                rainSummary: null,
                rainTimeline,
                stats
            };
        }

        if (firstCenterWetIndex === -1) {
            const firstAreaWet = slots[firstAreaWetIndex];
            const peakAreaRateMmH = slots
                .filter(slot => slot.isAreaWet && slot.timestampMs <= triggerLimitMs)
                .reduce((max, slot) => Math.max(max, slot.areaRateMmH), firstAreaWet.areaRateMmH);

            return {
                hasPrecipitation: true,
                rainSummary: {
                    isNearbyOnly: true,
                    isOngoing: firstAreaWet.timestampMs <= nowMs || firstAreaWet.minsFromNow <= 0,
                    startsInMin: Math.max(0, Math.round(firstAreaWet.minsFromNow / 5) * 5),
                    durationMin: 0,
                    continuesBeyondForecast: false,
                    peakRateMmH: peakAreaRateMmH,
                    firstTimestampMs: firstAreaWet.timestampMs,
                    firstTimestamp: new Date(firstAreaWet.timestampMs).toISOString()
                },
                rainTimeline,
                stats
            };
        }

        const firstWet = slots[firstCenterWetIndex];
        const isOngoing = firstWet.timestampMs <= nowMs || firstWet.minsFromNow <= 0;
        const startsInMin = isOngoing ? 0 : Math.max(5, Math.round(firstWet.minsFromNow / 5) * 5);

        let lastWetIndex = firstCenterWetIndex;
        let peakRateMmH = firstWet.centerRateMmH;
        let dryStreak = 0;

        for (let i = firstCenterWetIndex + 1; i < slots.length; i++) {
            if (slots[i].isCenterWet) {
                lastWetIndex = i;
                dryStreak = 0;
                if (slots[i].centerRateMmH > peakRateMmH) {
                    peakRateMmH = slots[i].centerRateMmH;
                }
            } else {
                dryStreak++;
                if (dryStreak > 1) break;
            }
        }

        const episodeSlotCount = (lastWetIndex - firstCenterWetIndex) + 1;
        const durationMin = episodeSlotCount * RADAR_SLOT_MINUTES;
        const continuesBeyondForecast = lastWetIndex === slots.length - 1;

        return {
            hasPrecipitation: true,
            rainSummary: {
                isNearbyOnly: false,
                isOngoing,
                startsInMin,
                durationMin,
                continuesBeyondForecast,
                peakRateMmH,
                firstTimestampMs: firstWet.timestampMs,
                firstTimestamp: new Date(firstWet.timestampMs).toISOString()
            },
            rainTimeline,
            stats
        };
    },

    /**
     * Builds the compact Base64 Byte-RLE radar grid payload (auto-downsampled if grid > 220 cells).
     */
    buildRadarGridPayload: function(radarData, nowMs, timePast, timeFuture) {
        const clampedPast = parseFiniteNumber(timePast, 0, 0, 120);
        const clampedFuture = parseFiniteNumber(timeFuture, 0, 0, 120);
        const baseNowMs = Math.floor(nowMs / (RADAR_SLOT_MINUTES * 60000)) * (RADAR_SLOT_MINUTES * 60000);
        const startMs = baseNowMs - clampedPast * 60000;
        const endMs = baseNowMs + clampedFuture * 60000;

        const scale = Math.max(1, Math.ceil(Math.max(radarData.rows, radarData.cols) / MAX_OUTPUT_GRID_DIM));
        let outRows = radarData.rows;
        let outCols = radarData.cols;

        const frames = dedupeSortedByTimestamp(radarData.frames
            .map(frame => ({
                timestamp: frame.timestamp,
                timestampMs: new Date(frame.timestamp).getTime(),
                values: frame.values
            }))
            .filter(f => Number.isFinite(f.timestampMs) && f.timestampMs >= startMs && f.timestampMs <= endMs))
            .map(f => {
                const ds = this.downsampleGrid(f.values, radarData.rows, radarData.cols, scale);
                outRows = ds.rows;
                outCols = ds.cols;
                return {
                    timestamp: new Date(f.timestampMs).toISOString(),
                    mins: Math.round((f.timestampMs - baseNowMs) / 60000),
                    b64: this.quantizeAndByteRleEncode(ds.values)
                };
            });

        return {
            bbox: radarData.bbox,
            rows: outRows,
            cols: outCols,
            scale,
            frames
        };
    },

    getNextRetryDelayMs: function(stateOrAttempts = 0) {
        const attempts = typeof stateOrAttempts === "object" && stateOrAttempts !== null
            ? stateOrAttempts.retryAttempts
            : Number(stateOrAttempts) || 0;
        return Math.min(RETRY_BASE_DELAY_MS * (2 ** attempts), RETRY_MAX_DELAY_MS);
    },

    scheduleRetry: function(state) {
        if (!this.isInstanceActive(state)) return;
        if (state.retryTimer) {
            clearTimeout(state.retryTimer);
        }
        const delayMs = this.getNextRetryDelayMs(state);
        state.retryAttempts++;
        const retryLogLevel = state.retryAttempts === 1 ? "INFO" : "DEBUG";
        this.log(
            retryLogLevel,
            `${this.formatInstanceTag(state.instanceId)}Network not ready or API unreachable. Scheduling automatic retry in ${Math.round(delayMs / 1000)} seconds...`,
            state.config
        );

        state.retryTimer = setTimeout(() => {
            state.retryTimer = null;
            this.log("DEBUG", `${this.formatInstanceTag(state.instanceId)}Executing scheduled retry after previous failure...`, state.config);
            this.checkWeather(state.instanceId);
        }, delayMs);
    },

    async checkWeather(instanceId = "default") {
        const state = this.instances.get(String(instanceId || "default"));
        if (!state || !state.config || state.isCheckingWeather) {
            return;
        }

        if (state.retryTimer) {
            clearTimeout(state.retryTimer);
            state.retryTimer = null;
        }

        state.isCheckingWeather = true;
        const runVersion = state.configVersion || 0;
        const isCurrentRun = () => this.isInstanceActive(state) && (state.configVersion || 0) === runVersion;
        const config = state.config;
        const {
            lat,
            lon,
            showIfRainWithin = 120,
            alwaysVisible = false,
            rainSearchRadius = 0,
            minPrecipitation = 0.1,
            timePast = 60,
            timeFuture = 120
        } = config;

        const parsedLat = parseValidCoordinate(lat, -90, 90);
        const parsedLon = parseValidCoordinate(lon, -180, 180);
        if (parsedLat === null || parsedLon === null) {
            this.log("ERROR", `${this.formatInstanceTag(state.instanceId)}Invalid coordinates configured (lat=${lat}, lon=${lon}).`, config);
            state.isCheckingWeather = false;
            return;
        }

        const dwdPx = lonLatToDwdPixel(parsedLon, parsedLat);
        const isInsideDwdGrid = Number.isFinite(dwdPx.row) && Number.isFinite(dwdPx.col)
            && dwdPx.row >= 0 && dwdPx.row <= DWD_GRID_MAX_ROW
            && dwdPx.col >= 0 && dwdPx.col <= DWD_GRID_MAX_COL;
        if (!isInsideDwdGrid) {
            state.isOutOfCoverage = true;
            state.lastShown = false;
            this.clearInstanceTimers(state);
            this.log(
                "ERROR",
                `${this.formatInstanceTag(state.instanceId)}Configured coordinates (lat=${parsedLat}, lon=${parsedLon}) are outside DWD radar coverage. Stopping polling for this instance.`,
                config
            );
            this.sendSocketNotification("RADAR_ERROR", {
                instanceId: state.instanceId,
                code: "OUT_OF_COVERAGE",
                status: null,
                consecutiveFailures: 1,
                isStale: true
            });
            state.isCheckingWeather = false;
            return;
        }

        try {
            const tag = this.formatInstanceTag(state.instanceId);
            this.log("DEBUG", `${tag}--- RADAR WEATHER CHECK STARTED ---`, config);

            const nowMs = Date.now();
            const baseNowMs = Math.floor(nowMs / (RADAR_SLOT_MINUTES * 60000)) * (RADAR_SLOT_MINUTES * 60000);
            const clampedShowWithin = parseFiniteNumber(showIfRainWithin, 120, 5, 120);
            const clampedPast = parseFiniteNumber(timePast, 60, 0, 120);
            const clampedFuture = parseFiniteNumber(timeFuture, 120, 0, 120);
            const clampedSearchRadius = parseFiniteNumber(rainSearchRadius, 0, 0, MAX_SEARCH_RADIUS_KM);
            const isChartOnly = String(config.displayMode || "map").toLowerCase() === "chartonly";
            const viewportQuery = isChartOnly ? null : this.computeViewportQuery(config);
            const detectDistanceMeters = Math.round(clampedSearchRadius * 1000);
            const forecastHorizon = Math.max(clampedShowWithin, SPARKLINE_HORIZON_MINUTES, clampedFuture);
            const fullStartMs = Math.min(baseNowMs - clampedPast * 60000, nowMs - RADAR_SLOT_MINUTES * 60000);

            const fetchFull = async () => {
                const startIso = new Date(fullStartMs).toISOString();
                const endIso = new Date(nowMs + forecastHorizon * 60000).toISOString();
                const data = await this.fetchRadarData(parsedLat, parsedLon, viewportQuery, startIso, endIso, config);
                return { data, analysis: this.analyzeRadarFrames(data, nowMs, clampedShowWithin, minPrecipitation, clampedSearchRadius) };
            };

            let radarData;
            let analysis;
            let executedQuery = viewportQuery;
            let usedProbeOnly = false;

            if (!isChartOnly && (alwaysVisible || state.lastShown)) {
                ({ data: radarData, analysis } = await fetchFull());
            } else {
                const startIso = new Date(nowMs - RADAR_SLOT_MINUTES * 60000).toISOString();
                const endIso = new Date(nowMs + Math.max(clampedShowWithin, SPARKLINE_HORIZON_MINUTES) * 60000).toISOString();
                const probeQuery = { mode: "distance", distanceMeters: detectDistanceMeters };
                const probeData = await this.fetchRadarData(parsedLat, parsedLon, probeQuery, startIso, endIso, config);
                if (!isCurrentRun()) {
                    return;
                }
                analysis = this.analyzeRadarFrames(probeData, nowMs, clampedShowWithin, minPrecipitation, clampedSearchRadius);
                if (!isChartOnly && analysis.hasPrecipitation) {
                    ({ data: radarData, analysis } = await fetchFull());
                } else {
                    radarData = probeData;
                    executedQuery = probeQuery;
                    usedProbeOnly = true;
                }
            }

            if (!isCurrentRun()) {
                return;
            }

            if (radarData.frames.length === 0) {
                this.logOutageFailure(
                    state,
                    `No radar frames returned by Bright Sky (verify lat=${parsedLat}, lon=${parsedLon} is within DWD coverage).`,
                    { code: "NO_DATA", status: null }
                );
                this.scheduleRetry(state);
                return;
            }

            const shouldShow = alwaysVisible || analysis.hasPrecipitation;
            const wantsAlerts = shouldShow && config.showAlerts !== false;
            const [precipType, activeAlert] = await Promise.all([
                analysis.hasPrecipitation
                    ? this.fetchPrecipitationType(parsedLat, parsedLon, analysis.rainSummary.firstTimestampMs, config)
                    : Promise.resolve(null),
                wantsAlerts
                    ? this.fetchActiveAlert(parsedLat, parsedLon, nowMs, config)
                    : Promise.resolve(null)
            ]);
            if (!isCurrentRun()) {
                return;
            }

            const radarGrid = (shouldShow && !isChartOnly)
                ? this.buildRadarGridPayload(radarData, nowMs, clampedPast, clampedFuture)
                : null;

            if (shouldShow && !isChartOnly && (!radarGrid || !isValidDwdBbox(radarGrid.bbox))) {
                this.logOutageFailure(
                    state,
                    "Bright Sky radar response did not include a valid DWD bounding box.",
                    { code: "INVALID_RESPONSE", status: null }
                );
                this.scheduleRetry(state);
                return;
            }

            if (analysis.rainTimeline.length === 0 || (shouldShow && !isChartOnly && radarGrid.frames.length === 0)) {
                this.logOutageFailure(
                    state,
                    "No radar frames matched the active time window (check system clock or DWD data freshness).",
                    { code: "STALE_DATA", status: null }
                );
                this.scheduleRetry(state);
                return;
            }

            state.lastSuccessMs = Date.now();
            if (state.consecutiveFailures > 0) {
                const failedCount = state.consecutiveFailures;
                state.consecutiveFailures = 0;
                state.lastErrorLogMs = 0;
                this.log(
                    "INFO",
                    `${tag}Bright Sky API recovered after ${failedCount} failed attempt${failedCount === 1 ? "" : "s"}.`,
                    config
                );
            }

            const thresholdMmH = Math.max(0, Number(minPrecipitation) || 0);
            const queryDesc = executedQuery.mode === "bbox"
                ? `bbox(${executedQuery.bbox.join(",")})`
                : `distance(${executedQuery.distanceMeters}m)`;
            const gridDesc = radarGrid
                ? `${radarGrid.rows}x${radarGrid.cols} (scale=${radarGrid.scale}, frames=${radarGrid.frames.length})`
                : `${usedProbeOnly ? "probe" : "full"}(${radarData.rows}x${radarData.cols}, frames=${radarData.frames.length})`;
            const tl = analysis.rainTimeline;
            const tlWet = tl.filter(p => p.rateMmH > 0).length;
            const sparklineDesc = tl.length > 0
                ? `${tl.length}(${tl[0].mins}..${tl[tl.length - 1].mins}m, wet=${tlWet})`
                : "0";
            this.log(
                "DEBUG",
                `${tag}Analysis: centerPeak=${analysis.stats.centerPeakMmH} mm/h, areaPeak(${clampedSearchRadius}km)=${analysis.stats.areaPeakMmH} mm/h, threshold=${thresholdMmH} mm/h | query=${queryDesc}, grid=${gridDesc}, sparkline=${sparklineDesc}`,
                config
            );

            const visibilityChanged = !state.hasCheckedOnce || shouldShow !== state.lastShown;
            const statusLogLevel = visibilityChanged ? "INFO" : "DEBUG";

            if (analysis.hasPrecipitation) {
                const { isNearbyOnly, isOngoing, startsInMin, durationMin, continuesBeyondForecast, peakRateMmH } = analysis.rainSummary;
                const durPrefix = continuesBeyondForecast ? ">" : "~";
                const timingInfo = isNearbyOnly
                    ? `nearby within ${clampedSearchRadius} km`
                    : (isOngoing ? `ongoing (${durPrefix}${durationMin} min)` : `in ~${startsInMin} min (${durPrefix}${durationMin} min)`);
                this.log(
                    statusLogLevel,
                    `${tag}Precipitation detected (${precipType}, ${timingInfo}, peak ${peakRateMmH} mm/h, threshold ${thresholdMmH} mm/h). Radar shown.`,
                    config
                );
            } else if (!alwaysVisible) {
                this.log(
                    statusLogLevel,
                    `${tag}No precipitation >= ${thresholdMmH} mm/h expected within ${clampedShowWithin} min (radius ${clampedSearchRadius} km). Radar hidden.`,
                    config
                );
            } else {
                this.log(statusLogLevel, `${tag}No precipitation detected, keeping radar visible due to alwaysVisible.`, config);
            }

            state.hasCheckedOnce = true;
            if (shouldShow !== state.lastShown) {
                state.lastShown = shouldShow;
                this.scheduleRegularUpdates(state, shouldShow);
            }

            state.retryAttempts = 0;
            this.sendSocketNotification("SHOW_RADAR", {
                instanceId: state.instanceId,
                show: shouldShow,
                precipType,
                activeAlert,
                rainSummary: analysis.rainSummary,
                rainTimeline: analysis.rainTimeline,
                radarGrid
            });
        } catch (error) {
            if (!isCurrentRun()) {
                return;
            }
            this.logOutageFailure(state, `Radar check failed: ${error.message}`, classifyError(error));
            this.scheduleRetry(state);
        } finally {
            state.isCheckingWeather = false;
            if (this.isInstanceActive(state) && (state.configVersion || 0) !== runVersion) {
                this.checkWeather(state.instanceId);
            }
        }
    }
});
