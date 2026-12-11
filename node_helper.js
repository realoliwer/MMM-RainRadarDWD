const NodeHelper = require("node_helper");

const LOG_LEVELS = { NONE: 0, ERROR: 1, INFO: 2, DEBUG: 3 };
const BRIGHTSKY_API_URL = "https://api.brightsky.dev/weather";
const REQUEST_TIMEOUT_MS = 15000;
const RETRY_DELAY_MS = 30000;
const KM_PER_DEGREE_LAT = 111.32;

module.exports = NodeHelper.create({
    start: function() {
        this.config = null;
        this.updateTimer = null;
        this.retryTimer = null;
        this.isCheckingWeather = false;
    },

    stop: function() {
        this.clearTimers();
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
            if (level === "ERROR") {
                console.error(message);
            } else {
                console.log(message);
            }
        }
    },

    socketNotificationReceived: function(notification, payload) {
        if (notification === "CONFIG") {
            this.config = payload;
            this.log("INFO", "Configuration received. Starting weather monitor...");

            this.clearTimers();
            this.checkWeather();

            const interval = Math.max(this.config.updateInterval || 600000, 60000);
            this.updateTimer = setInterval(() => {
                this.log("DEBUG", "Regular update interval reached.");
                this.checkWeather();
            }, interval);
        }
    },

    buildScanLocations: function(lat, lon, rainSearchRadius) {
        const locations = [{ lat, lon, name: "Center" }];

        // Cross-scan (N/S/E/W) catches nearby storm cells on the ~2x2km DWD grid.
        if (rainSearchRadius > 0) {
            const latOffset = rainSearchRadius / KM_PER_DEGREE_LAT;
            const cosLat = Math.max(Math.abs(Math.cos(lat * Math.PI / 180)), 0.01);
            const lonOffset = rainSearchRadius / (KM_PER_DEGREE_LAT * cosLat);

            locations.push(
                { lat: lat + latOffset, lon, name: "North" },
                { lat: lat - latOffset, lon, name: "South" },
                { lat, lon: lon + lonOffset, name: "East" },
                { lat, lon: lon - lonOffset, name: "West" }
            );
            this.log("DEBUG", `Search Radius active: ${rainSearchRadius}km. Scanning 5 points around base location.`);
        } else {
            this.log("DEBUG", "Scanning exact location only.");
        }

        return locations;
    },

    fetchLocationWeather: async function(loc, startIso, endIso) {
        const params = new URLSearchParams({
            lat: String(loc.lat),
            lon: String(loc.lon),
            date: startIso,
            last_date: endIso
        });
        const url = `${BRIGHTSKY_API_URL}?${params.toString()}`;

        this.log("DEBUG", `[${loc.name}] Requesting Lat: ${loc.lat}, Lon: ${loc.lon}`);
        this.log("DEBUG", `[${loc.name}] URL: ${url}`);

        const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (!res.ok) {
            throw new Error(`Status ${res.status}`);
        }
        const data = await res.json();
        return { name: loc.name, weather: Array.isArray(data.weather) ? data.weather : [] };
    },

    findEarliestPrecipitation: function(responses, checkStart, limit) {
        let earliestEvent = null;
        let earliestTime = Infinity;

        for (const response of responses) {
            const relevantHours = response.weather.filter(h => {
                const fTime = new Date(h.timestamp);
                return fTime >= checkStart && fTime <= limit;
            });

            const eventAtLocation = relevantHours.find(h => h.precipitation > 0);
            if (!eventAtLocation) {
                this.log("DEBUG", `[${response.name}] All clear.`);
                continue;
            }

            const eventTimestamp = new Date(eventAtLocation.timestamp).getTime();
            const eventTimeStr = new Date(eventTimestamp).toLocaleTimeString();
            this.log(
                "DEBUG",
                `[${response.name}] Hit! Precipitation: ${eventAtLocation.precipitation} mm | Condition: ${eventAtLocation.condition} | Expected at: ${eventTimeStr}`
            );

            if (eventTimestamp < earliestTime) {
                earliestTime = eventTimestamp;
                earliestEvent = {
                    ...eventAtLocation,
                    locationName: response.name
                };
            }
        }

        return earliestEvent;
    },

    scheduleRetry: function() {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
        }
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.log("INFO", "Executing scheduled retry after previous failure...");
            this.checkWeather();
        }, RETRY_DELAY_MS);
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
        const { lat, lon, showIfRainWithin = 120, alwaysVisible = false, rainSearchRadius = 0 } = this.config;

        try {
            this.log("DEBUG", "--- WEATHER CHECK STARTED ---");

            const locations = this.buildScanLocations(lat, lon, rainSearchRadius);
            const now = new Date();

            // Subtract 60 minutes so hourly forecasts covering the currently active hour are included.
            const checkStart = new Date(now.getTime() - 60 * 60000);
            const limit = new Date(now.getTime() + showIfRainWithin * 60000);

            this.log("DEBUG", `Looking for rain between ${checkStart.toLocaleTimeString()} and ${limit.toLocaleTimeString()}`);

            const startIso = checkStart.toISOString();
            const endIso = limit.toISOString();
            const settledResults = await Promise.allSettled(
                locations.map(loc => this.fetchLocationWeather(loc, startIso, endIso))
            );

            const responses = [];
            const errors = [];
            settledResults.forEach((result, idx) => {
                if (result.status === "fulfilled") {
                    responses.push(result.value);
                } else {
                    const locName = locations[idx].name;
                    const errMsg = result.reason?.message || String(result.reason);
                    errors.push(`[${locName}] ${errMsg}`);
                    this.log("ERROR", `[${locName}] Weather fetch failed: ${errMsg}`);
                }
            });

            if (responses.length === 0) {
                throw new Error(errors.join("; ") || "All Bright Sky API requests failed.");
            }

            const upcomingEvent = this.findEarliestPrecipitation(responses, checkStart, limit);

            if (!alwaysVisible) {
                if (upcomingEvent) {
                    const upcomingTime = new Date(upcomingEvent.timestamp).toLocaleTimeString();
                    this.log(
                        "INFO",
                        `Precipitation detected nearby at [${upcomingEvent.locationName}] (${upcomingEvent.precipitation} mm, expected at ${upcomingTime}). Radar will be shown.`
                    );
                    this.sendSocketNotification("SHOW_RADAR", {
                        show: true,
                        precipType: upcomingEvent.condition || "rain"
                    });
                } else {
                    this.log("INFO", "No precipitation expected in the given timeframe or radius. Hiding radar.");
                    this.sendSocketNotification("SHOW_RADAR", { show: false });
                }
            } else {
                this.sendSocketNotification("SHOW_RADAR", {
                    show: true,
                    precipType: upcomingEvent ? (upcomingEvent.condition || "rain") : null
                });
            }
        } catch (error) {
            this.log("ERROR", `Fetch failed: ${error.message}`);
            this.log("INFO", "Network not ready or API unreachable. Scheduling automatic retry in 30 seconds...");
            this.scheduleRetry();
        } finally {
            this.isCheckingWeather = false;
        }
    }
});
