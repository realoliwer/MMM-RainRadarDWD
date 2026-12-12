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
const VALID_PRECIP_CONDITIONS = new Set(["rain", "snow", "sleet", "hail"]);

module.exports = NodeHelper.create({
    start: function() {
        this.config = null;
        this.updateTimer = null;
        this.retryTimer = null;
        this.retryAttempts = 0;
        this.isCheckingWeather = false;
    },

    stop: function() {
        this.clearTimers();
        this.retryAttempts = 0;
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
            this.log("INFO", "Configuration received. Starting radar monitor...");

            this.clearTimers();
            this.checkWeather();

            const interval = Math.max(this.config.updateInterval || 600000, 60000);
            this.updateTimer = setInterval(() => {
                this.log("DEBUG", "Regular update interval reached.");
                this.checkWeather();
            }, interval);
        }
    },

    /**
     * Fetches 5-minute DWD RV radar data from Bright Sky /radar in a single request.
     * Each grid value is in 0.01 mm per 5 minutes (x 0.12 = mm/h).
     */
    fetchRadarData: async function(lat, lon, rainSearchRadius, startIso, endIso) {
        const clampedRadiusKm = Math.max(0, Math.min(Number(rainSearchRadius) || 0, MAX_SEARCH_RADIUS_KM));
        const distanceMeters = Math.round(clampedRadiusKm * 1000);

        const params = new URLSearchParams({
            lat: String(lat),
            lon: String(lon),
            distance: String(distanceMeters),
            format: "plain",
            date: startIso,
            last_date: endIso
        });
        const url = `${BRIGHTSKY_RADAR_URL}?${params.toString()}`;

        this.log("DEBUG", `[Radar] Requesting Lat: ${lat}, Lon: ${lon}, Distance: ${distanceMeters}m`);
        this.log("DEBUG", `[Radar] URL: ${url}`);

        const res = await fetch(url, {
            headers: { "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (!res.ok) {
            throw new Error(`Radar API status ${res.status}`);
        }
        const data = await res.json();
        return Array.isArray(data.radar) ? data.radar : [];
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
     * Finds the maximum raw precipitation value (0.01 mm / 5 min) in a 2D radar grid.
     */
    getMaxGridValue: function(grid) {
        if (!Array.isArray(grid)) return 0;
        let maxVal = 0;
        for (const row of grid) {
            if (!Array.isArray(row)) continue;
            for (const val of row) {
                if (typeof val === "number" && val > maxVal) {
                    maxVal = val;
                }
            }
        }
        return maxVal;
    },

    /**
     * Evaluates Bright Sky /radar frames against minPrecipitation (mm/h) and showIfRainWithin (min).
     * Returns visibility trigger, countdown summary (start/duration/peak), and 2h sparkline points.
     */
    analyzeRadarFrames: function(radarFrames, nowMs, showIfRainWithin, minPrecipitation) {
        const thresholdMmH = Math.max(0, Number(minPrecipitation) || 0);
        const triggerLimitMs = nowMs + showIfRainWithin * 60000;
        const activeStartMs = nowMs - RADAR_SLOT_MINUTES * 60000;
        const sparklineEndMs = nowMs + SPARKLINE_HORIZON_MINUTES * 60000;

        const slots = radarFrames
            .map(frame => {
                const timestampMs = new Date(frame.timestamp).getTime();
                const rawMax = this.getMaxGridValue(frame.precipitation_5);
                // 0.01 mm per 5 min * 12 = mm/h
                const rateMmH = Number((rawMax * 0.12).toFixed(2));
                const isWet = rawMax > 0 && (thresholdMmH === 0 ? true : rateMmH >= thresholdMmH);
                return {
                    timestamp: frame.timestamp,
                    timestampMs,
                    minsFromNow: Math.round((timestampMs - nowMs) / 60000),
                    rawMax,
                    rateMmH,
                    isWet
                };
            })
            .filter(slot => Number.isFinite(slot.timestampMs) && slot.timestampMs >= activeStartMs)
            .sort((a, b) => a.timestampMs - b.timestampMs);

        // Compact 2h timeline for the optional mini intensity sparkline
        const rainTimeline = slots
            .filter(slot => slot.timestampMs <= sparklineEndMs)
            .map(slot => ({
                mins: Math.max(0, slot.minsFromNow),
                rateMmH: slot.rateMmH
            }));

        const firstWetIndex = slots.findIndex(
            slot => slot.isWet && slot.timestampMs <= triggerLimitMs
        );

        if (firstWetIndex === -1) {
            return {
                hasPrecipitation: false,
                rainSummary: null,
                rainTimeline
            };
        }

        const firstWet = slots[firstWetIndex];
        const isOngoing = firstWet.timestampMs <= nowMs || firstWet.minsFromNow <= 0;
        const startsInMin = isOngoing ? 0 : Math.max(5, Math.round(firstWet.minsFromNow / 5) * 5);

        // Measure the continuous precipitation episode (allowing a single 5-min gap for patchy showers)
        let lastWetIndex = firstWetIndex;
        let peakRateMmH = firstWet.rateMmH;
        let dryStreak = 0;

        for (let i = firstWetIndex + 1; i < slots.length; i++) {
            if (slots[i].isWet) {
                lastWetIndex = i;
                dryStreak = 0;
                if (slots[i].rateMmH > peakRateMmH) {
                    peakRateMmH = slots[i].rateMmH;
                }
            } else {
                dryStreak++;
                if (dryStreak > 1) break;
            }
        }

        const episodeSlotCount = (lastWetIndex - firstWetIndex) + 1;
        const durationMin = episodeSlotCount * RADAR_SLOT_MINUTES;
        const continuesBeyondForecast = lastWetIndex === slots.length - 1;

        return {
            hasPrecipitation: true,
            rainSummary: {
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
            minPrecipitation = 0.1
        } = this.config;

        try {
            this.log("DEBUG", "--- RADAR WEATHER CHECK STARTED ---");

            const nowMs = Date.now();
            const horizonMinutes = Math.max(showIfRainWithin, SPARKLINE_HORIZON_MINUTES);
            const startIso = new Date(nowMs - RADAR_SLOT_MINUTES * 60000).toISOString();
            const endIso = new Date(nowMs + horizonMinutes * 60000).toISOString();

            const radarFrames = await this.fetchRadarData(lat, lon, rainSearchRadius, startIso, endIso);
            const analysis = this.analyzeRadarFrames(radarFrames, nowMs, showIfRainWithin, minPrecipitation);

            let precipType = null;
            if (analysis.hasPrecipitation) {
                precipType = await this.fetchPrecipitationType(lat, lon, analysis.rainSummary.firstTimestampMs);
            }

            const shouldShow = alwaysVisible || analysis.hasPrecipitation;

            if (analysis.hasPrecipitation) {
                const { isOngoing, startsInMin, durationMin, peakRateMmH } = analysis.rainSummary;
                const timingInfo = isOngoing ? `ongoing (~${durationMin} min)` : `in ~${startsInMin} min (~${durationMin} min)`;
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

            this.retryAttempts = 0;
            this.sendSocketNotification("SHOW_RADAR", {
                show: shouldShow,
                precipType,
                rainSummary: analysis.rainSummary,
                rainTimeline: analysis.rainTimeline
            });
        } catch (error) {
            this.log("ERROR", `Radar check failed: ${error.message}`);
            this.scheduleRetry();
        } finally {
            this.isCheckingWeather = false;
        }
    }
});
