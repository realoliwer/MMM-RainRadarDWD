const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

const helperPath = path.resolve(__dirname, "..", "node_helper.js");

function loadFreshHelper() {
    const notifications = [];
    const logs = [];
    const origLoad = Module._load;

    Module._load = function(request, parent, isMain) {
        if (request === "node_helper") {
            return {
                create(def) {
                    return Object.assign({
                        name: "MMM-RainRadarDWD",
                        sendSocketNotification(notification, payload) {
                            notifications.push({ notification, payload });
                        }
                    }, def);
                }
            };
        }
        if (request === "logger") {
            return {
                info: (msg) => logs.push(["INFO", msg]),
                debug: (msg) => logs.push(["DEBUG", msg]),
                error: (msg) => logs.push(["ERROR", msg])
            };
        }
        return origLoad.call(this, request, parent, isMain);
    };

    try {
        delete require.cache[helperPath];
        const helper = require(helperPath);
        helper.start();
        return { helper, notifications, logs };
    } finally {
        Module._load = origLoad;
    }
}

describe("node_helper.js", () => {
    let origFetch;
    let helper;
    let notifications;
    let logs;

    beforeEach(() => {
        origFetch = global.fetch;
        ({ helper, notifications, logs } = loadFreshHelper());
    });

    afterEach(() => {
        helper.stop();
        global.fetch = origFetch;
    });

    function makeSlot(nowMs, minsOffset, rawVal) {
        return {
            timestamp: new Date(nowMs + minsOffset * 60000).toISOString(),
            precipitation_5: [[0, 0], [0, rawVal]]
        };
    }

    it("respects logLevel NONE, ERROR, INFO, DEBUG and prefixes via MagicMirror logger", () => {
        helper.config = { logLevel: "NONE" };
        helper.log("ERROR", "hidden");
        assert.equal(logs.length, 0);

        helper.config = { logLevel: "DEBUG" };
        helper.log("ERROR", "err-msg");
        helper.log("INFO", "info-msg");
        helper.log("DEBUG", "dbg-msg");
        assert.deepEqual(logs, [
            ["ERROR", "[MMM-RainRadarDWD] err-msg"],
            ["INFO", "[MMM-RainRadarDWD] info-msg"],
            ["DEBUG", "[MMM-RainRadarDWD] dbg-msg"]
        ]);
    });

    it("queries only /radar (with User-Agent & distance) and skips /weather when below minPrecipitation", async () => {
        const nowMs = Date.now();
        const requests = [];

        global.fetch = async (url, options) => {
            requests.push({ url, options });
            return {
                ok: true,
                json: async () => ({
                    radar: [makeSlot(nowMs, 0, 0), makeSlot(nowMs, 5, 1), makeSlot(nowMs, 10, 2)] // max 0.24 mm/h
                })
            };
        };

        helper.config = {
            lat: 53.5511,
            lon: 9.9937,
            showIfRainWithin: 120,
            alwaysVisible: false,
            rainSearchRadius: 5,
            minPrecipitation: 0.5,
            logLevel: "NONE"
        };

        await helper.checkWeather();

        assert.equal(requests.length, 1);
        assert.match(requests[0].url, /\/radar\?/);
        assert.match(requests[0].url, /distance=5000/);
        assert.match(requests[0].options.headers["User-Agent"], /^MMM-RainRadarDWD\//);
        assert.equal(notifications.length, 1);
        assert.equal(notifications[0].payload.show, false);
        assert.equal(notifications[0].payload.rainSummary, null);
        assert.equal(notifications[0].payload.rainTimeline.length, 3);
    });

    it("detects upcoming precipitation, queries /weather once for precipType, and computes countdown", async () => {
        const nowMs = Date.now();
        const urls = [];

        global.fetch = async (url) => {
            urls.push(url);
            if (url.includes("/radar")) {
                return {
                    ok: true,
                    json: async () => ({
                        radar: [
                            makeSlot(nowMs, 0, 0),
                            makeSlot(nowMs, 5, 0),
                            makeSlot(nowMs, 10, 0),
                            makeSlot(nowMs, 15, 5),  // 0.6 mm/h
                            makeSlot(nowMs, 20, 10), // 1.2 mm/h
                            makeSlot(nowMs, 25, 0),  // 1-slot gap tolerated
                            makeSlot(nowMs, 30, 8),  // 0.96 mm/h
                            makeSlot(nowMs, 35, 0),
                            makeSlot(nowMs, 40, 0)
                        ]
                    })
                };
            }
            return {
                ok: true,
                json: async () => ({
                    weather: [{ timestamp: new Date(nowMs + 15 * 60000).toISOString(), condition: "snow" }]
                })
            };
        };

        helper.config = {
            lat: 53.5511,
            lon: 9.9937,
            showIfRainWithin: 120,
            alwaysVisible: false,
            rainSearchRadius: 3,
            minPrecipitation: 0.1,
            logLevel: "NONE"
        };

        await helper.checkWeather();

        assert.equal(urls.length, 2);
        assert.match(urls[0], /\/radar\?/);
        assert.match(urls[1], /\/weather\?/);

        const p = notifications[0].payload;
        assert.equal(p.show, true);
        assert.equal(p.precipType, "snow");
        assert.equal(p.rainSummary.isOngoing, false);
        assert.equal(p.rainSummary.startsInMin, 15);
        assert.equal(p.rainSummary.durationMin, 20);
        assert.equal(p.rainSummary.continuesBeyondForecast, false);
        assert.equal(p.rainSummary.peakRateMmH, 1.2);
    });

    it("detects ongoing precipitation continuing beyond forecast and falls back to rain if /weather fails", async () => {
        const nowMs = Date.now();

        global.fetch = async (url) => {
            if (url.includes("/radar")) {
                return {
                    ok: true,
                    json: async () => ({
                        radar: [makeSlot(nowMs, 0, 15), makeSlot(nowMs, 5, 20), makeSlot(nowMs, 10, 25)]
                    })
                };
            }
            return { ok: false, status: 503 };
        };

        helper.config = {
            lat: 53.5511,
            lon: 9.9937,
            showIfRainWithin: 120,
            alwaysVisible: false,
            rainSearchRadius: 0,
            minPrecipitation: 0.1,
            logLevel: "NONE"
        };

        await helper.checkWeather();

        const p = notifications[0].payload;
        assert.equal(p.show, true);
        assert.equal(p.precipType, "rain");
        assert.equal(p.rainSummary.isOngoing, true);
        assert.equal(p.rainSummary.startsInMin, 0);
        assert.equal(p.rainSummary.durationMin, 15);
        assert.equal(p.rainSummary.continuesBeyondForecast, true);
    });

    it("keeps radar visible without precipType when alwaysVisible is true and dry", async () => {
        const nowMs = Date.now();
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                radar: [makeSlot(nowMs, 0, 0), makeSlot(nowMs, 5, 0)]
            })
        });

        helper.config = {
            lat: 53.5511,
            lon: 9.9937,
            showIfRainWithin: 120,
            alwaysVisible: true,
            rainSearchRadius: 0,
            minPrecipitation: 0.1,
            logLevel: "NONE"
        };

        await helper.checkWeather();

        const p = notifications[0].payload;
        assert.equal(p.show, true);
        assert.equal(p.precipType, null);
        assert.equal(p.rainSummary, null);
    });

    it("logs errors, uses exponential retry backoff on /radar failure, and guards against overlapping runs", async () => {
        let fetchCount = 0;
        let resolvePending;
        const pendingPromise = new Promise((resolve) => { resolvePending = resolve; });

        global.fetch = async () => {
            fetchCount++;
            await pendingPromise;
            return { ok: false, status: 500 };
        };

        helper.config = {
            lat: 53.5511,
            lon: 9.9937,
            showIfRainWithin: 120,
            alwaysVisible: false,
            rainSearchRadius: 0,
            minPrecipitation: 0.1,
            logLevel: "ERROR"
        };

        assert.equal(helper.getNextRetryDelayMs(), 30000);

        const firstRun = helper.checkWeather();
        // Second call while first is still in-flight must be ignored by isCheckingWeather guard
        await helper.checkWeather();
        assert.equal(fetchCount, 1);

        resolvePending();
        await firstRun;

        assert.equal(notifications.length, 0);
        assert.ok(logs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("Radar check failed")));
        assert.notEqual(helper.retryTimer, null);
        assert.equal(helper.retryAttempts, 1);
        assert.equal(helper.getNextRetryDelayMs(), 60000);

        // Verify backoff caps cleanly at 300s (5 min)
        helper.retryAttempts = 10;
        assert.equal(helper.getNextRetryDelayMs(), 300000);

        // Verify backoff resets to 0 on a successful check
        global.fetch = async () => ({ ok: true, json: async () => ({ radar: [] }) });
        await helper.checkWeather();
        assert.equal(helper.retryAttempts, 0);

        helper.stop();
        assert.equal(helper.retryTimer, null);
    });
});
