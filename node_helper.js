const zlib = require("node:zlib");
const NodeHelper = require("node_helper");
const Log = require("logger");

const LOG_LEVELS = { NONE: 0, ERROR: 1, INFO: 2, DEBUG: 3 };
const BRIGHTSKY_RADAR_URL = "https://api.brightsky.dev/radar";
const BRIGHTSKY_WEATHER_URL = "https://api.brightsky.dev/weather";
const USER_AGENT = "MMM-RainRadarDWD/1.1.0 (+https://github.com/realoliwer/MMM-RainRadarDWD)";
const REQUEST_TIMEOUT_MS = 15000;
const RETRY_BASE_DELAY_MS = 30000;
const RETRY_MAX_DELAY_MS = 300000;
const RADAR_SLOT_MINUTES = 5;
const SPARKLINE_HORIZON_MINUTES = 120;
const MAX_SEARCH_RADIUS_KM = 50;
const MAX_RADAR_DISTANCE_METERS = 200000;
const MIN_MAP_DISTANCE_METERS = 20000;
const VISIBLE_POLL_INTERVAL_MS = 5 * 60 * 1000;
const VALID_PRECIP_CONDITIONS = new Set(["rain", "snow", "sleet", "hail"]);

module.exports = NodeHelper.create({
    start: function() {
        this.config = null;
        this.updateTimer = null;
        this.retryTimer = null;
        this.retryAttempts = 0;
        this.isCheckingWeather = false;
        this.lastShown = false;
    },

    stop: function() {
        this.clearTimers();
        this.retryAttempts = 0;
        this.lastShown = false;
    },

    clearTimers: function() {
        if (this.updateTimer) {
            clearInterval(this.updateTimer);
            this.updateTimer = null;
        }
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
    },

    log: function(level, message) {
        const configuredKey = (this.config?.logLevel || "INFO").toUpperCase();
        const configLevel = LOG_LEVELS[configuredKey] ?? LOG_LEVELS.INFO;
        const msgLevel = LOG_LEVELS[level] ?? LOG_LEVELS.INFO;

        if (msgLevel <= configLevel) {
            const prefix = `[${this.name || "MMM-RainRadarDWD"}] `;
            if (level === "ERROR") {
                Log.error(prefix + message);
            } else if (level === "DEBUG") {
                Log.debug(prefix + message);
            } else {
                Log.info(prefix + message);
            }
        }
    },

    socketNotificationReceived: function(notification, payload) {
        if (notification === "CONFIG") {
            this.config = payload;
            this.retryAttempts = 0;
            this.lastShown = false;
            this.log("INFO", "Configuration received. Starting radar monitor...");

            this.clearTimers();
            this.checkWeather();
            this.scheduleRegularUpdates(false);
        }
    },

    scheduleRegularUpdates: function(isVisible) {
        if (this.updateTimer) {
            clearInterval(this.updateTimer);
        }
        const configuredInterval = Math.max(Number(this.config?.updateInterval) || 600000, 60000);
        // When the radar is visible, cap polling at 5 minutes to stay aligned with DWD 5-min updates.
        const interval = isVisible ? Math.min(configuredInterval, VISIBLE_POLL_INTERVAL_MS) : configuredInterval;
        this.updateTimer = setInterval(() => {
            this.log("DEBUG", "Regular update interval reached.");
            this.checkWeather();
        }, interval);
    },

    /**
     * Calculates the required Bright Sky /radar crop distance (in meters) to cover
     * the visible OpenLayers viewport completely with a small margin.
     */
    computeMapDistanceMeters: function(config) {
        const lat = Number(config.lat) || 53.5511;
        const zoom = Number(config.zoomLevel) || 9;
        const widthPx = parseFloat(config.width) || 350;
        const heightPx = parseFloat(config.height) || 350;
        const radiusKm = Math.max(0, Math.min(Number(config.rainSearchRadius) || 0, MAX_SEARCH_RADIUS_KM));

        const cosLat = Math.max(Math.abs(Math.cos(lat * Math.PI / 180)), 0.1);
        const metersPerPixel = (156543.03392 * cosLat) / (2 ** zoom);
        const halfDiagonalPx = Math.hypot(widthPx, heightPx) / 2;
        // 1.25x margin covers slight polar-stereographic rotation + advection shifts cleanly.
        const viewportMeters = Math.ceil(halfDiagonalPx * metersPerPixel * 1.25);

        return Math.max(
            MIN_MAP_DISTANCE_METERS,
            Math.round(radiusKm * 1000),
            Math.min(viewportMeters, MAX_RADAR_DISTANCE_METERS)
        );
    },

    /**
     * Decodes a Bright Sky precipitation_5 field (either compressed base64 zlib Uint16 or plain 2D array)
     * into a flat Uint16Array of length rows * cols (values in 0.01 mm / 5 min).
     */
    decodePrecipitationGrid: function(precipField, rows, cols) {
        const expectedLen = rows * cols;
        if (typeof precipField === "string") {
            const rawBuf = zlib.inflateSync(Buffer.from(precipField, "base64"));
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
            for (let r = 0; r < rows; r++) {
                const row = precipField[r];
                if (!Array.isArray(row)) {
                    idx += cols;
                    continue;
                }
                for (let c = 0; c < cols; c++) {
                    const v = row[c];
                    values[idx++] = typeof v === "number" && v > 0 ? Math.min(65535, Math.round(v)) : 0;
                }
            }
        }
        return values;
    },

    /**
     * Compact zero-run-length encoding for Socket.IO transfer:
     * negative numbers = count of consecutive zeros (e.g. -50 => 50 zeros),
     * positive numbers = raw precipitation value (0.01 mm / 5 min).
     */
    rleEncodeGrid: function(values) {
        const out = [];
        let zeroRun = 0;

        for (let i = 0; i < values.length; i++) {
            const v = values[i];
            if (v === 0) {
                zeroRun++;
            } else {
                if (zeroRun > 0) {
                    out.push(-zeroRun);
                    zeroRun = 0;
                }
                out.push(v);
            }
        }
        if (zeroRun > 0) {
            out.push(-zeroRun);
        }
        return out;
    },

    /**
     * Fetches 5-minute DWD RV radar data from Bright Sky /radar in a single compressed request.
     */
    fetchRadarData: async function(lat, lon, distanceMeters, startIso, endIso) {
        const clampedDistance = Math.max(0, Math.min(Math.round(distanceMeters), MAX_RADAR_DISTANCE_METERS));

        const params = new URLSearchParams({
            lat: String(lat),
            lon: String(lon),
            distance: String(clampedDistance),
            format: "compressed",
            date: startIso,
            last_date: endIso
        });
        const url = `${BRIGHTSKY_RADAR_URL}?${params.toString()}`;

        this.log("DEBUG", `[Radar] Requesting Lat: ${lat}, Lon: ${lon}, Distance: ${clampedDistance}m`);
        this.log("DEBUG", `[Radar] URL: ${url}`);

        const res = await fetch(url, {
            headers: { "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (!res.ok) {
            throw new Error(`Radar API status ${res.status}`);
        }
        const data = await res.json();
        const bbox = Array.isArray(data.bbox) && data.bbox.length === 4 ? data.bbox : null;
        const rawFrames = Array.isArray(data.radar) ? data.radar : [];
        let rows = 1;
        let cols = 1;

        if (bbox) {
            rows = Math.max(1, bbox[2] - bbox[0] + 1);
            cols = Math.max(1, bbox[3] - bbox[1] + 1);
        } else if (rawFrames.length > 0 && Array.isArray(rawFrames[0].precipitation_5)) {
            rows = Math.max(1, rawFrames[0].precipitation_5.length);
            cols = Math.max(1, Array.isArray(rawFrames[0].precipitation_5[0]) ? rawFrames[0].precipitation_5[0].length : 1);
        }

        const frames = rawFrames.map(frame => ({
            timestamp: frame.timestamp,
            values: this.decodePrecipitationGrid(frame.precipitation_5, rows, cols)
        }));

        return {
            frames,
            bbox,
            rows,
            cols,
            latlonPosition: data.latlon_position || null
        };
    },

    /**
     * Fetches hourly weather condition from Bright Sky /weather (1 single request)
     * strictly to classify precipitation type (rain / snow / sleet / hail).
     */
    fetchPrecipitationType: async function(lat, lon, targetTimestampMs) {
        const windowStart = new Date(targetTimestampMs - 60 * 60000).toISOString();
        const windowEnd = new Date(targetTimestampMs + 60 * 60000).toISOString();

        const params = new URLSearchParams({
            lat: String(lat),
            lon: String(lon),
            date: windowStart,
            last_date: windowEnd
        });
        const url = `${BRIGHTSKY_WEATHER_URL}?${params.toString()}`;

        this.log("DEBUG", `[Weather] Fetching precipitation type from ${url}`);

        try {
            const res = await fetch(url, {
                headers: { "User-Agent": USER_AGENT },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            });
            if (!res.ok) {
                throw new Error(`Status ${res.status}`);
            }
            const data = await res.json();
            const records = Array.isArray(data.weather) ? data.weather : [];

            let bestMatch = null;
            let bestDelta = Infinity;

            for (const rec of records) {
                if (!VALID_PRECIP_CONDITIONS.has(rec.condition)) continue;
                const delta = Math.abs(new Date(rec.timestamp).getTime() - targetTimestampMs);
                if (delta < bestDelta) {
                    bestDelta = delta;
                    bestMatch = rec.condition;
                }
            }

            if (bestMatch) {
                this.log("DEBUG", `[Weather] Detected precipitation type: ${bestMatch}`);
                return bestMatch;
            }
        } catch (error) {
            this.log("ERROR", `[Weather] Precipitation type lookup failed (${error.message}). Falling back to 'rain'.`);
        }

        return "rain";
    },

    /**
     * Resolves the center (row, col) indices of the user's exact location within the cropped radar grid.
     */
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

    /**
     * Finds the maximum raw precipitation value (0.01 mm / 5 min) inside the square radius
     * (in km/cells) around (centerRow, centerCol) on the flat Uint16Array grid.
     */
    getMaxValueInRadius: function(values, rows, cols, centerRow, centerCol, radiusKm) {
        const rCells = Math.max(0, Math.round(Number(radiusKm) || 0));
        const rMin = Math.max(0, centerRow - rCells);
        const rMax = Math.min(rows - 1, centerRow + rCells);
        const cMin = Math.max(0, centerCol - rCells);
        const cMax = Math.min(cols - 1, centerCol + rCells);

        let maxVal = 0;
        for (let r = rMin; r <= rMax; r++) {
            const rowOffset = r * cols;
            for (let c = cMin; c <= cMax; c++) {
                const val = values[rowOffset + c];
                if (val > maxVal) maxVal = val;
            }
        }
        return maxVal;
    },

    /**
     * Evaluates decoded Bright Sky /radar frames against minPrecipitation (mm/h),
     * showIfRainWithin (min), and rainSearchRadius (km).
     * - Visibility trigger uses the rainSearchRadius sub-window around the center cell.
     * - Sparkline timeline & primary countdown strictly use the exact center 1x1 km cell.
     */
    analyzeRadarFrames: function(radarData, nowMs, showIfRainWithin, minPrecipitation, rainSearchRadius = 0) {
        const { frames, rows, cols, latlonPosition } = radarData;
        const thresholdMmH = Math.max(0, Number(minPrecipitation) || 0);
        const triggerLimitMs = nowMs + showIfRainWithin * 60000;
        const activeStartMs = nowMs - RADAR_SLOT_MINUTES * 60000;
        const sparklineEndMs = nowMs + SPARKLINE_HORIZON_MINUTES * 60000;
        const center = this.getCenterIndices(rows, cols, latlonPosition);
        const centerIndex = center.row * cols + center.col;

        const isAboveThreshold = (raw, rateMmH) => raw > 0 && (thresholdMmH === 0 ? true : rateMmH >= thresholdMmH);

        const slots = frames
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
                // 0.01 mm per 5 min * 12 = mm/h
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
            .filter(slot => Number.isFinite(slot.timestampMs) && slot.timestampMs >= activeStartMs)
            .sort((a, b) => a.timestampMs - b.timestampMs);

        // Compact 2h sparkline timeline strictly for the user's exact location (center cell)
        const rainTimeline = slots
            .filter(slot => slot.timestampMs <= sparklineEndMs)
            .map(slot => ({
                mins: Math.max(0, slot.minsFromNow),
                rateMmH: slot.centerRateMmH
            }));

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
                rainTimeline
            };
        }

        // Precipitation only detected within rainSearchRadius, while exact center stays dry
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
                    firstTimestamp: firstAreaWet.timestamp
                },
                rainTimeline
            };
        }

        const firstWet = slots[firstCenterWetIndex];
        const isOngoing = firstWet.timestampMs <= nowMs || firstWet.minsFromNow <= 0;
        const startsInMin = isOngoing ? 0 : Math.max(5, Math.round(firstWet.minsFromNow / 5) * 5);

        // Measure the continuous precipitation episode at the exact location (allowing one 5-min gap)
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
                firstTimestamp: firstWet.timestamp
            },
            rainTimeline
        };
    },

    /**
     * Builds the compact RLE-encoded radar grid payload for smooth frontend Canvas rendering.
     */
    buildRadarGridPayload: function(radarData, nowMs, timePast, timeFuture) {
        const clampedPast = Math.max(0, Math.min(Number(timePast) || 0, 120));
        const clampedFuture = Math.max(0, Math.min(Number(timeFuture) || 0, 120));
        // Floor nowMs to the latest 5-minute radar slot so frame offsets stay cleanly aligned.
        const baseNowMs = Math.floor(nowMs / (RADAR_SLOT_MINUTES * 60000)) * (RADAR_SLOT_MINUTES * 60000);
        const startMs = baseNowMs - clampedPast * 60000;
        const endMs = baseNowMs + clampedFuture * 60000;

        const frames = radarData.frames
            .map(frame => ({
                timestamp: frame.timestamp,
                timestampMs: new Date(frame.timestamp).getTime(),
                values: frame.values
            }))
            .filter(f => Number.isFinite(f.timestampMs) && f.timestampMs >= startMs && f.timestampMs <= endMs)
            .sort((a, b) => a.timestampMs - b.timestampMs)
            .map(f => ({
                timestamp: f.timestamp,
                mins: Math.round((f.timestampMs - baseNowMs) / 60000),
                rle: this.rleEncodeGrid(f.values)
            }));

        return {
            bbox: radarData.bbox,
            rows: radarData.rows,
            cols: radarData.cols,
            frames
        };
    },

    getNextRetryDelayMs: function() {
        return Math.min(RETRY_BASE_DELAY_MS * (2 ** this.retryAttempts), RETRY_MAX_DELAY_MS);
    },

    scheduleRetry: function() {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
        }
        const delayMs = this.getNextRetryDelayMs();
        this.retryAttempts++;
        this.log("INFO", `Network not ready or API unreachable. Scheduling automatic retry in ${Math.round(delayMs / 1000)} seconds...`);

        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.log("INFO", "Executing scheduled retry after previous failure...");
            this.checkWeather();
        }, delayMs);
    },

    async checkWeather() {
        if (!this.config || this.isCheckingWeather) {
            return;
        }

        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }

        this.isCheckingWeather = true;
        const {
            lat,
            lon,
            showIfRainWithin = 120,
            alwaysVisible = false,
            rainSearchRadius = 0,
            minPrecipitation = 0.1,
            timePast = 60,
            timeFuture = 120
        } = this.config;

        try {
            this.log("DEBUG", "--- RADAR WEATHER CHECK STARTED ---");

            const nowMs = Date.now();
            const clampedPast = Math.max(0, Math.min(Number(timePast) || 0, 120));
            const clampedFuture = Math.max(0, Math.min(Number(timeFuture) || 0, 120));
            const mapDistanceMeters = this.computeMapDistanceMeters(this.config);
            const detectDistanceMeters = Math.round(Math.max(0, Math.min(Number(rainSearchRadius) || 0, MAX_SEARCH_RADIUS_KM)) * 1000);
            const forecastHorizon = Math.max(showIfRainWithin, SPARKLINE_HORIZON_MINUTES, clampedFuture);

            let radarData;
            let analysis;

            // If alwaysVisible or already showing radar, fetch the full viewport + past/future grid in 1 request.
            if (alwaysVisible || this.lastShown) {
                const startIso = new Date(nowMs - Math.max(clampedPast, RADAR_SLOT_MINUTES) * 60000).toISOString();
                const endIso = new Date(nowMs + forecastHorizon * 60000).toISOString();
                radarData = await this.fetchRadarData(lat, lon, mapDistanceMeters, startIso, endIso);
                analysis = this.analyzeRadarFrames(radarData, nowMs, showIfRainWithin, minPrecipitation, rainSearchRadius);
            } else {
                // Lightweight dry-weather check using only rainSearchRadius (~few KB).
                const startIso = new Date(nowMs - RADAR_SLOT_MINUTES * 60000).toISOString();
                const endIso = new Date(nowMs + Math.max(showIfRainWithin, SPARKLINE_HORIZON_MINUTES) * 60000).toISOString();
                const probeData = await this.fetchRadarData(lat, lon, detectDistanceMeters, startIso, endIso);
                analysis = this.analyzeRadarFrames(probeData, nowMs, showIfRainWithin, minPrecipitation, rainSearchRadius);

                if (analysis.hasPrecipitation) {
                    const fullStartIso = new Date(nowMs - Math.max(clampedPast, RADAR_SLOT_MINUTES) * 60000).toISOString();
                    const fullEndIso = new Date(nowMs + forecastHorizon * 60000).toISOString();
                    radarData = await this.fetchRadarData(lat, lon, mapDistanceMeters, fullStartIso, fullEndIso);
                    analysis = this.analyzeRadarFrames(radarData, nowMs, showIfRainWithin, minPrecipitation, rainSearchRadius);
                } else {
                    radarData = probeData;
                }
            }

            let precipType = null;
            if (analysis.hasPrecipitation) {
                precipType = await this.fetchPrecipitationType(lat, lon, analysis.rainSummary.firstTimestampMs);
            }

            const shouldShow = alwaysVisible || analysis.hasPrecipitation;
            const radarGrid = shouldShow
                ? this.buildRadarGridPayload(radarData, nowMs, clampedPast, clampedFuture)
                : null;

            if (analysis.hasPrecipitation) {
                const { isNearbyOnly, isOngoing, startsInMin, durationMin, peakRateMmH } = analysis.rainSummary;
                const timingInfo = isNearbyOnly
                    ? `nearby within ${rainSearchRadius} km`
                    : (isOngoing ? `ongoing (~${durationMin} min)` : `in ~${startsInMin} min (~${durationMin} min)`);
                this.log(
                    "INFO",
                    `Precipitation detected (${precipType}, ${timingInfo}, peak ${peakRateMmH} mm/h, threshold ${minPrecipitation} mm/h). Radar will be shown.`
                );
            } else if (!alwaysVisible) {
                this.log(
                    "INFO",
                    `No precipitation >= ${minPrecipitation} mm/h expected within ${showIfRainWithin} min (radius ${rainSearchRadius} km). Hiding radar.`
                );
            } else {
                this.log("DEBUG", "No precipitation detected, keeping radar visible due to alwaysVisible.");
            }

            if (shouldShow !== this.lastShown) {
                this.lastShown = shouldShow;
                this.scheduleRegularUpdates(shouldShow);
            }

            this.retryAttempts = 0;
            this.sendSocketNotification("SHOW_RADAR", {
                show: shouldShow,
                precipType,
                rainSummary: analysis.rainSummary,
                rainTimeline: analysis.rainTimeline,
                radarGrid
            });
        } catch (error) {
            this.log("ERROR", `Radar check failed: ${error.message}`);
            this.scheduleRetry();
        } finally {
            this.isCheckingWeather = false;
        }
    }
});
