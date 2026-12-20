const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const zlib = require("node:zlib");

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
                warn: (msg) => logs.push(["WARN", msg]),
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

function encodeCompressedGrid(grid2d) {
    const rows = grid2d.length;
    const cols = grid2d[0].length;
    const buf = Buffer.alloc(rows * cols * 2);
    let idx = 0;
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            buf.writeUInt16LE(grid2d[r][c], idx * 2);
            idx++;
        }
    }
    return zlib.deflateSync(buf).toString("base64");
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

    function configureInstance(config, instanceId = "inst_1") {
        const state = helper.getOrCreateInstance(instanceId);
        state.config = Object.assign({ instanceId }, config);
        return state;
    }

    function makeSlot(nowMs, minsOffset, centerVal, edgeVal = 0, compressed = true) {
        const grid = [
            [edgeVal, 0, 0],
            [0, centerVal, 0],
            [0, 0, 0]
        ];
        return {
            timestamp: new Date(nowMs + minsOffset * 60000).toISOString(),
            precipitation_5: compressed ? encodeCompressedGrid(grid) : grid
        };
    }

    it("respects logLevel NONE, ERROR, INFO, DEBUG and routes DEBUG via Log.info so MagicMirror does not swallow it", () => {
        const cfgNone = { logLevel: "NONE" };
        helper.log("ERROR", "hidden", cfgNone);
        assert.equal(logs.length, 0);

        const cfgDebug = { logLevel: "DEBUG" };
        helper.log("ERROR", "err-msg", cfgDebug);
        helper.log("INFO", "info-msg", cfgDebug);
        helper.log("DEBUG", "dbg-msg", cfgDebug);
        assert.deepEqual(logs, [
            ["ERROR", "err-msg"],
            ["INFO", "info-msg"],
            ["INFO", "[DEBUG] dbg-msg"]
        ]);

        // Deprecated 1.0.x text* options emit a visible WARN in PM2 even under default logLevel: "ERROR"
        logs.length = 0;
        global.fetch = async () => ({ ok: false, status: 500 });
        helper.socketNotificationReceived("CONFIG", {
            instanceId: "dep_warn",
            lat: 53.5511,
            lon: 9.9937,
            textPast: "Alt",
            logLevel: "ERROR"
        });
        assert.ok(logs.some(([lvl, msg]) => lvl === "WARN" && msg.includes("Deprecated config option(s)") && msg.includes("textPast")));

        // CLIENT_DEBUG relays frontend PIR/perf logs to PM2 only when logLevel === "DEBUG", sanitizing newlines
        logs.length = 0;
        helper.socketNotificationReceived("CLIENT_DEBUG", { instanceId: "dep_warn", message: "should-be-ignored" });
        assert.equal(logs.length, 0);
        configureInstance({ logLevel: "DEBUG" }, "dbg_client");
        helper.socketNotificationReceived("CLIENT_DEBUG", { instanceId: "dbg_client", message: "[PIR] screenOff=true\ninjected" });
        assert.ok(logs.some(([lvl, msg]) => lvl === "INFO" && msg.includes("[DEBUG]") && msg.includes("[Client] [PIR] screenOff=true injected")));
        helper.instances.delete("dbg_client");

        const depState = helper.instances.get("dep_warn");
        helper.clearInstanceTimers(depState);
        helper.instances.delete("dep_warn");
    });

    it("logs ERROR on invalid coordinates and avoids repeating unchanged INFO logs on steady weather", async () => {
        const nowMs = Date.now();
        for (const bad of [
            { lat: "invalid", lon: 9.9937 },
            { lat: "", lon: 9.9937 },
            { lat: null, lon: 9.9937 },
            { lat: false, lon: 9.9937 },
            { lat: 999, lon: 9.9937 }
        ]) {
            logs.length = 0;
            configureInstance(Object.assign({ logLevel: "ERROR" }, bad), "bad_coords");
            await helper.checkWeather("bad_coords");
            assert.ok(
                logs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("Invalid coordinates")),
                `Expected invalid coordinate error for ${JSON.stringify(bad)}`
            );
        }

        // Steady dry weather + invalid showIfRainWithin clamps safely without throwing; first check logs INFO, second logs nothing
        logs.length = 0;
        let lastUrl = "";
        global.fetch = async (url) => {
            lastUrl = url;
            return {
                ok: true,
                json: async () => ({
                    bbox: [303, 542, 305, 544],
                    latlon_position: { x: 1.0, y: 1.0 },
                    radar: [makeSlot(nowMs, 0, 0)]
                })
            };
        };
        configureInstance({
            lat: 53.5511, lon: 9.9937, alwaysVisible: false, showIfRainWithin: "abc", minPrecipitation: 0.1, logLevel: "INFO"
        }, "steady");

        await helper.checkWeather("steady");
        assert.match(lastUrl, /date=/);
        const firstInfoCount = logs.filter(([lvl]) => lvl === "INFO").length;
        assert.equal(firstInfoCount, 1);

        await helper.checkWeather("steady");
        const secondInfoCount = logs.filter(([lvl]) => lvl === "INFO").length;
        assert.equal(secondInfoCount, 1, "Unchanged visibility state should not spam INFO logs");
    });

    it("computes distance queries for regional zoom, bbox queries for country zoom (<=6), and downsamples + Byte-RLE encodes", () => {
        const regional = helper.computeViewportQuery({
            lat: 53.5511, lon: 9.9937, zoomLevel: 9, width: "350px", height: "350px", rainSearchRadius: 0
        });
        assert.equal(regional.mode, "distance");
        assert.ok(regional.distanceMeters >= 50000 && regional.distanceMeters <= 80000);

        const country = helper.computeViewportQuery({
            lat: 51.1657, lon: 10.4515, zoomLevel: 5, width: "350px", height: "350px", rainSearchRadius: 0
        });
        assert.equal(country.mode, "bbox");
        assert.equal(country.bbox.length, 4);
        assert.ok(country.bbox[2] - country.bbox[0] > 400);

        // Wide country zoom from Hamburg or Munich covers all of Germany without cutting off North/South at 450 km
        const hamburgWide = helper.computeViewportQuery({
            lat: 53.5511, lon: 9.9937, zoomLevel: 5, width: "350px", height: "350px", rainSearchRadius: 0
        });
        assert.equal(hamburgWide.mode, "bbox");
        assert.ok(hamburgWide.bbox[2] >= 950, `Expected southern Germany covered (got bottom=${hamburgWide.bbox[2]})`);
        const munichWide = helper.computeViewportQuery({
            lat: 48.1351, lon: 11.5820, zoomLevel: 5, width: "350px", height: "350px", rainSearchRadius: 0
        });
        assert.equal(munichWide.mode, "bbox");
        assert.ok(munichWide.bbox[0] <= 200, `Expected northern Germany covered (got top=${munichWide.bbox[0]})`);

        // Clamps zoomLevel to [1, 18], treats null/empty/boolean as default 9 (matching radarRenderer), and falls back to 350px
        const zOver = helper.computeViewportQuery({ lat: 53.5511, lon: 9.9937, zoomLevel: 25, width: "25rem", height: "100%" });
        const zMax = helper.computeViewportQuery({ lat: 53.5511, lon: 9.9937, zoomLevel: 18, width: "350px", height: "350px" });
        assert.deepEqual(zOver, zMax);
        for (const badZoom of [null, "", false, undefined, NaN]) {
            const q = helper.computeViewportQuery({ lat: 53.5511, lon: 9.9937, zoomLevel: badZoom, width: "350px", height: "350px" });
            assert.deepEqual(q, regional, `Invalid zoomLevel (${String(badZoom)}) must fall back to zoom 9`);
        }

        // Euclidean circle check in getMaxValueInRadius: diagonal (0,0) is sqrt(2) > 1 km, cardinal (0,1) is 1 km
        const diagOnly = new Uint16Array([
            25, 0, 0,
            0, 0, 0,
            0, 0, 0
        ]);
        assert.equal(helper.getMaxValueInRadius(diagOnly, 3, 3, 1, 1, 1), 0);
        assert.equal(helper.getMaxValueInRadius(diagOnly, 3, 3, 1, 1, 2), 25);
        const cardinalOnly = new Uint16Array([
            0, 25, 0,
            0, 0, 0,
            0, 0, 0
        ]);
        assert.equal(helper.getMaxValueInRadius(cardinalOnly, 3, 3, 1, 1, 1), 25);

        // Downsampling a 4x4 grid by factor 2 -> 2x2 grid
        const raw4x4 = new Uint16Array([
            0, 0, 10, 10,
            0, 0, 10, 10,
            0, 0, 0, 0,
            0, 0, 0, 0
        ]);
        const ds = helper.downsampleGrid(raw4x4, 4, 4, 2);
        assert.equal(ds.rows, 2);
        assert.equal(ds.cols, 2);
        assert.equal(ds.values[0], 0);
        assert.equal(ds.values[1], 10);

        // Compact Base64 Byte-RLE encodes zeros + quantized non-zero values
        const b64 = helper.quantizeAndByteRleEncode(new Uint16Array([0, 0, 0, 10, 0, 0]));
        const decodedBytes = Buffer.from(b64, "base64");
        assert.equal(decodedBytes[0], 0);
        assert.equal(decodedBytes[1], 3);
        assert.ok(decodedBytes[2] > 0);
        assert.equal(decodedBytes[3], 0);
        assert.equal(decodedBytes[4], 2);
    });

    it("uses lightweight dry-weather probe (1 request only) and skips /weather when below minPrecipitation", async () => {
        const nowMs = Date.now();
        const requests = [];

        global.fetch = async (url, options) => {
            requests.push({ url, options });
            return {
                ok: true,
                json: async () => ({
                    bbox: [303, 542, 305, 544],
                    latlon_position: { x: 1.0, y: 1.0 },
                    radar: [makeSlot(nowMs, 0, 0), makeSlot(nowMs, 5, 1), makeSlot(nowMs, 10, 2)]
                })
            };
        };

        configureInstance({
            lat: 53.5511, lon: 9.9937, showIfRainWithin: 120, alwaysVisible: false,
            rainSearchRadius: 5, minPrecipitation: 0.5, logLevel: "NONE"
        }, "home_mirror");

        await helper.checkWeather("home_mirror");

        assert.equal(requests.length, 1);
        assert.match(requests[0].url, /\/radar\?/);
        assert.match(requests[0].url, /format=compressed/);
        assert.match(requests[0].url, /distance=5000/);
        assert.match(requests[0].options.headers["User-Agent"], /^MMM-RainRadarDWD\//);
        assert.equal(notifications.length, 1);
        assert.equal(notifications[0].payload.instanceId, "home_mirror");
        assert.equal(notifications[0].payload.show, false);
        assert.equal(notifications[0].payload.radarGrid, null);
    });

    it("isolates multiple independent instances with separate locations and instanceId notifications", async () => {
        const nowMs = Date.now();
        global.fetch = async (url) => {
            if (url.includes("/weather")) {
                return { ok: true, json: async () => ({ weather: [{ timestamp: new Date(nowMs).toISOString(), condition: "rain" }] }) };
            }
            const isMunich = url.includes("48.1351");
            return {
                ok: true,
                json: async () => ({
                    bbox: [303, 542, 305, 544],
                    latlon_position: { x: 1.0, y: 1.0 },
                    radar: [makeSlot(nowMs, 0, isMunich ? 20 : 0)]
                })
            };
        };

        configureInstance({
            lat: 53.5511, lon: 9.9937, alwaysVisible: false, minPrecipitation: 0.1, logLevel: "NONE"
        }, "hamburg");
        configureInstance({
            lat: 48.1351, lon: 11.5820, alwaysVisible: false, minPrecipitation: 0.1, logLevel: "NONE"
        }, "munich");

        await Promise.all([helper.checkWeather("hamburg"), helper.checkWeather("munich")]);

        const byId = Object.fromEntries(notifications.map(n => [n.payload.instanceId, n.payload]));
        assert.equal(byId.hamburg.show, false);
        assert.equal(byId.munich.show, true);
        assert.equal(byId.munich.precipType, "rain");
        assert.ok(byId.munich.radarGrid && typeof byId.munich.radarGrid.frames[0].b64 === "string");
    });

    it("detects upcoming precipitation, builds compact b64 radarGrid, queries /weather once, and computes countdown", async () => {
        const nowMs = Date.now();
        const urls = [];

        global.fetch = async (url) => {
            urls.push(url);
            if (url.includes("/radar")) {
                return {
                    ok: true,
                    json: async () => ({
                        bbox: [303, 542, 305, 544],
                        latlon_position: { x: 1.0, y: 1.0 },
                        radar: [
                            makeSlot(nowMs, 0, 0),
                            makeSlot(nowMs, 5, 0),
                            makeSlot(nowMs, 10, 0),
                            makeSlot(nowMs, 15, 5),
                            makeSlot(nowMs, 20, 10),
                            makeSlot(nowMs, 25, 0),
                            makeSlot(nowMs, 30, 8),
                            makeSlot(nowMs, 35, 0),
                            makeSlot(nowMs, 40, 0)
                        ]
                    })
                };
            }
            if (url.includes("/alerts")) {
                return { ok: true, json: async () => ({ alerts: [] }) };
            }
            return {
                ok: true,
                json: async () => ({
                    weather: [{ timestamp: new Date(nowMs + 15 * 60000).toISOString(), condition: "snow" }]
                })
            };
        };

        configureInstance({
            lat: 53.5511, lon: 9.9937, showIfRainWithin: 120, alwaysVisible: false,
            rainSearchRadius: 3, minPrecipitation: 0.1, timePast: 60, timeFuture: 120, logLevel: "NONE"
        });

        await helper.checkWeather("inst_1");

        assert.equal(urls.length, 4);
        assert.equal(urls.filter(u => u.includes("/weather")).length, 1);
        assert.equal(urls.filter(u => u.includes("/alerts")).length, 1);
        const p = notifications[0].payload;
        assert.equal(p.show, true);
        assert.equal(p.precipType, "snow");
        assert.equal(p.rainSummary.isNearbyOnly, false);
        assert.equal(p.rainSummary.startsInMin, 15);
        assert.equal(p.rainSummary.durationMin, 20);
        assert.equal(p.radarGrid.scale, 1);
        assert.equal(p.radarGrid.frames.length, 9);
        assert.equal(typeof p.radarGrid.frames[0].b64, "string");
    });

    it("triggers map with isNearbyOnly when rain is only in rainSearchRadius while keeping center sparkline dry", async () => {
        const nowMs = Date.now();
        global.fetch = async (url) => {
            if (url.includes("/radar")) {
                return {
                    ok: true,
                    json: async () => ({
                        bbox: [303, 542, 305, 544],
                        latlon_position: { x: 1.0, y: 1.0 },
                        radar: [makeSlot(nowMs, 0, 0, 15), makeSlot(nowMs, 5, 0, 20), makeSlot(nowMs, 10, 0, 0)]
                    })
                };
            }
            return { ok: true, json: async () => ({ weather: [{ timestamp: new Date(nowMs).toISOString(), condition: "rain" }] }) };
        };

        configureInstance({
            lat: 53.5511, lon: 9.9937, showIfRainWithin: 120, alwaysVisible: false,
            rainSearchRadius: 5, minPrecipitation: 0.1, logLevel: "NONE"
        });

        await helper.checkWeather("inst_1");

        const p = notifications[0].payload;
        assert.equal(p.show, true);
        assert.equal(p.rainSummary.isNearbyOnly, true);
        assert.deepEqual(p.rainTimeline.map(slot => slot.rateMmH), [0, 0, 0]);
    });

    it("detects ongoing precipitation continuing beyond forecast and falls back to rain if /weather fails", async () => {
        const nowMs = Date.now();
        global.fetch = async (url) => {
            if (url.includes("/radar")) {
                return {
                    ok: true,
                    json: async () => ({
                        bbox: [303, 542, 305, 544],
                        latlon_position: { x: 1.0, y: 1.0 },
                        radar: [makeSlot(nowMs, 0, 15), makeSlot(nowMs, 5, 20), makeSlot(nowMs, 10, 25)]
                    })
                };
            }
            return { ok: false, status: 503 };
        };

        configureInstance({
            lat: 53.5511, lon: 9.9937, showIfRainWithin: 120, alwaysVisible: false,
            rainSearchRadius: 0, minPrecipitation: 0.1, logLevel: "NONE"
        });

        await helper.checkWeather("inst_1");

        const p = notifications[0].payload;
        assert.equal(p.show, true);
        assert.equal(p.precipType, "rain");
        assert.equal(p.rainSummary.isOngoing, true);
        assert.equal(p.rainSummary.continuesBeyondForecast, true);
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

        const state = configureInstance({
            lat: 53.5511, lon: 9.9937, showIfRainWithin: 120, alwaysVisible: false,
            rainSearchRadius: 0, minPrecipitation: 0.1, logLevel: "ERROR"
        });

        assert.equal(helper.getNextRetryDelayMs(state), 30000);

        const firstRun = helper.checkWeather("inst_1");
        await helper.checkWeather("inst_1");
        assert.equal(fetchCount, 1);

        resolvePending();
        await firstRun;

        assert.equal(notifications.length, 0);
        assert.ok(logs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("Radar check failed")));
        assert.notEqual(state.retryTimer, null);
        assert.equal(state.retryAttempts, 1);
        assert.equal(helper.getNextRetryDelayMs(state), 60000);

        state.retryAttempts = 10;
        assert.equal(helper.getNextRetryDelayMs(state), 300000);

        // Empty radar: [] response logs ERROR, triggers retry, and does not hide active radar
        logs.length = 0;
        notifications.length = 0;
        state.retryAttempts = 0;
        state.consecutiveFailures = 0;
        global.fetch = async () => ({ ok: true, json: async () => ({ bbox: [0, 0, 0, 0], radar: [] }) });
        await helper.checkWeather("inst_1");
        assert.equal(notifications.length, 0);
        assert.equal(state.retryAttempts, 1);
        assert.ok(logs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("No radar frames")));

        // Valid recovery response resets retryAttempts to 0 and sends SHOW_RADAR
        const nowMs = Date.now();
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                bbox: [303, 542, 305, 544],
                latlon_position: { x: 1.0, y: 1.0 },
                radar: [makeSlot(nowMs, 0, 0)]
            })
        });
        await helper.checkWeather("inst_1");
        assert.equal(state.retryAttempts, 0);
        assert.equal(notifications.length, 1);

        // Non-string logLevel does not throw
        assert.doesNotThrow(() => helper.log("ERROR", "safe", { logLevel: 2 }));

        // Expired slot at exact nowMs - 5 min boundary is excluded by strict > activeStartMs
        const exactBoundaryMs = Date.UTC(2026, 11, 13, 10, 0, 0);
        const boundaryResult = helper.analyzeRadarFrames(
            {
                rows: 3,
                cols: 3,
                latlonPosition: { x: 1, y: 1 },
                frames: [
                    { timestamp: new Date(exactBoundaryMs - 5 * 60000).toISOString(), values: new Uint16Array([0, 0, 0, 0, 20, 0, 0, 0, 0]) },
                    { timestamp: new Date(exactBoundaryMs).toISOString(), values: new Uint16Array(9) }
                ]
            },
            exactBoundaryMs,
            120,
            0.1,
            0
        );
        assert.equal(boundaryResult.hasPrecipitation, false);
        assert.equal(boundaryResult.rainTimeline.length, 1);

        // Huge updateInterval is capped safely (prevents Node 32-bit timer overflow to 1ms)
        let capturedDelay = null;
        const origSetInterval = global.setInterval;
        const origClearInterval = global.clearInterval;
        global.setInterval = (fn, delay) => { capturedDelay = delay; return 123; };
        global.clearInterval = () => {};
        try {
            const hugeState = configureInstance({ updateInterval: 999999999999, logLevel: "NONE" }, "huge_interval");
            helper.scheduleRegularUpdates(hugeState, false);
            assert.equal(capturedDelay, 24 * 60 * 60 * 1000);
        } finally {
            global.setInterval = origSetInterval;
            global.clearInterval = origClearInterval;
        }

        helper.stop();
        assert.equal(helper.instances.size, 0);
    });

    it("hardens against zlib decompression bombs, oversized bbox/frames, invalid CONFIG payloads, and instance flooding", async () => {
        // 1) Zlib decompression bomb exceeding maxOutputLength throws cleanly instead of OOM
        const bombB64 = zlib.deflateSync(Buffer.alloc(100000)).toString("base64");
        assert.throws(() => helper.decodePrecipitationGrid(bombB64, 3, 3));

        // 2) Oversized bbox and excessive frame arrays are bounded safely
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                bbox: [0, 0, 1000000, 1000000],
                radar: Array.from({ length: 150 }, (_, i) => ({
                    timestamp: new Date(Date.now() + i * 60000).toISOString(),
                    precipitation_5: []
                }))
            })
        });
        const res = await helper.fetchRadarData(
            53.5511,
            9.9937,
            { mode: "distance", distanceMeters: 0 },
            new Date().toISOString(),
            new Date().toISOString(),
            { logLevel: "NONE" }
        );
        assert.equal(res.bbox, null);
        assert.equal(res.rows, 1);
        assert.equal(res.cols, 1);
        assert.equal(res.frames.length, 120);

        // 3) Malformed CONFIG payloads (primitives/arrays) are ignored
        helper.socketNotificationReceived("CONFIG", "not-an-object");
        helper.socketNotificationReceived("CONFIG", ["not-an-object"]);
        assert.equal(helper.instances.size, 0);

        // 4) Instance map is capped at 20 instances to prevent Socket.IO timer exhaustion
        for (let i = 0; i < 25; i++) {
            helper.getOrCreateInstance(`inst_${i}`);
        }
        assert.equal(helper.instances.size, 20);
        assert.equal(helper.getOrCreateInstance("inst_overflow"), null);

        // 5) Fuzz extreme values on downsampleGrid and computeViewportQuery (never emits NaN bbox)
        for (const v of [undefined, null, NaN, Infinity, -Infinity, 1.5, 999999999999, "abc"]) {
            const ds = helper.downsampleGrid(new Uint16Array(9), 3, 3, v);
            assert.ok(ds.rows >= 1 && ds.cols >= 1);
            const q = helper.computeViewportQuery({ lat: v, lon: v, zoomLevel: v, width: v, height: v, rainSearchRadius: v });
            if (q.mode === "bbox") {
                assert.ok(q.bbox.every(Number.isFinite));
            } else {
                assert.ok(Number.isFinite(q.distanceMeters));
            }
        }
    });

    it("enforces redirect:error, Content-Type & streaming byte limits in fetchJsonSafe and prevents post-stop zombie timers", async () => {
        // 1) Verifies redirect: "error" option, cancels unconsumed body on errors, and rejects HTML captive portals
        let capturedOpts = null;
        let bodyCancelled = 0;
        global.fetch = async (url, opts) => {
            capturedOpts = opts;
            return {
                ok: true,
                headers: { get: (k) => (k === "content-type" ? "text/html; charset=utf-8" : null) },
                body: { cancel: async () => { bodyCancelled++; } },
                json: async () => ({})
            };
        };
        await assert.rejects(() => helper.fetchJsonSafe("https://api.brightsky.dev/radar", 1024, "Radar API"), /unexpected content-type/);
        assert.equal(capturedOpts.redirect, "error");
        assert.equal(bodyCancelled, 1);

        global.fetch = async () => ({
            ok: false,
            status: 502,
            body: { cancel: async () => { bodyCancelled++; } }
        });
        await assert.rejects(() => helper.fetchJsonSafe("https://api.brightsky.dev/radar", 1024, "Radar API"), /status 502/);
        assert.equal(bodyCancelled, 2);

        // 2) Rejects oversized Content-Length and oversized streaming body (calling reader.cancel)
        global.fetch = async () => ({
            ok: true,
            headers: { get: (k) => (k === "content-length" ? "9999999" : "application/json") },
            json: async () => ({})
        });
        await assert.rejects(() => helper.fetchJsonSafe("https://api.brightsky.dev/radar", 1024, "Radar API"), /exceeds size limit/);

        let readerCancelled = false;
        global.fetch = async () => ({
            ok: true,
            headers: { get: (k) => (k === "content-type" ? "application/json" : null) },
            body: {
                getReader: () => ({
                    read: async () => ({ done: false, value: new Uint8Array(2048) }),
                    cancel: async () => { readerCancelled = true; },
                    releaseLock() {}
                })
            }
        });
        await assert.rejects(() => helper.fetchJsonSafe("https://api.brightsky.dev/radar", 1024, "Radar API"), /exceeds size limit/);
        assert.equal(readerCancelled, true);

        // 3) Rejects non-object JSON (null/array) and overlong base64 precipitation_5
        global.fetch = async () => ({ ok: true, json: async () => null });
        await assert.rejects(() => helper.fetchJsonSafe("https://api.brightsky.dev/radar", 1024, "Radar API"), /invalid JSON payload/);
        assert.throws(() => helper.decodePrecipitationGrid("A".repeat(5000), 3, 3), /exceeds maximum allowed size/);

        // 5) Deduplicates duplicate frame timestamps, computes exact border latlonPosition, and clamps falsy 0 options to minimum
        const nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
        const dupTs = new Date(nowMs).toISOString();
        const dupAnalysis = helper.analyzeRadarFrames({
            frames: [
                { timestamp: dupTs, values: new Uint16Array([10]) },
                { timestamp: dupTs, values: new Uint16Array([10]) }
            ],
            rows: 1,
            cols: 1,
            latlonPosition: { x: 0, y: 0 }
        }, nowMs, 120, 0.1, 0);
        assert.equal(dupAnalysis.rainSummary.durationMin, 5);
        assert.equal(dupAnalysis.rainTimeline.length, 1);

        const dupGrid = helper.buildRadarGridPayload({
            bbox: [304, 543, 304, 543],
            rows: 1,
            cols: 1,
            frames: [
                { timestamp: dupTs, values: new Uint16Array([10]) },
                { timestamp: dupTs, values: new Uint16Array([10]) }
            ]
        }, nowMs, 0, 0);
        assert.equal(dupGrid.frames.length, 1);

        // Border bbox without latlon_position derives exact pixel from lonLatToDwdPixel instead of bbox center
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                bbox: [0, 311, 338, 711],
                radar: []
            })
        });
        const borderData = await helper.fetchRadarData(55.0, 9.5, { mode: "distance", distanceMeters: 50000 }, dupTs, dupTs, { logLevel: "NONE" });
        assert.ok(borderData.latlonPosition && borderData.latlonPosition.y < 145, `Expected exact border row ~138, got ${borderData.latlonPosition?.y}`);

        // updateInterval: 0 clamps to minimum 60000ms (not default 600000ms)
        let capturedDelay = null;
        const origSetInt = global.setInterval;
        const origClrInt = global.clearInterval;
        global.setInterval = (_fn, d) => { capturedDelay = d; return 88; };
        global.clearInterval = () => {};
        try {
            const zeroIntState = configureInstance({ lat: 53.5511, lon: 9.9937, updateInterval: 0, logLevel: "NONE" }, "zero_int");
            helper.scheduleRegularUpdates(zeroIntState, false);
            assert.equal(capturedDelay, 60000);
            helper.clearInstanceTimers(zeroIntState);
            helper.instances.delete("zero_int");
        } finally {
            global.setInterval = origSetInt;
            global.clearInterval = origClrInt;
        }

        // 4) Calling stop() while checkWeather() is awaiting fetch leaves zero zombie timers or notifications
        let resolveSlowFetch;
        const slowFetchPromise = new Promise(resolve => { resolveSlowFetch = resolve; });
        global.fetch = async () => {
            await slowFetchPromise;
            return { ok: false, status: 500 };
        };
        notifications.length = 0;
        const state = configureInstance({ lat: 53.5511, lon: 9.9937, logLevel: "NONE" }, "stopping_inst");
        const inFlight = helper.checkWeather("stopping_inst");
        helper.stop();
        resolveSlowFetch();
        await inFlight;
        assert.equal(state.updateTimer, null);
        assert.equal(state.retryTimer, null);
        assert.equal(notifications.length, 0);

        // 5) Inverted/negative bbox rejected and superseded in-flight CONFIG automatically re-runs with latest config
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                bbox: [305, 544, 303, 542],
                radar: [{ timestamp: new Date().toISOString(), precipitation_5: [[0]] }]
            })
        });
        const badBboxRes = await helper.fetchRadarData(
            53.5511, 9.9937, { mode: "distance", distanceMeters: 0 },
            new Date().toISOString(), new Date().toISOString(), { logLevel: "NONE" }
        );
        assert.equal(badBboxRes.bbox, null);

        let resolveFirst;
        const firstPromise = new Promise(resolve => { resolveFirst = resolve; });
        const fetchedUrls = [];
        global.fetch = async (url) => {
            fetchedUrls.push(url);
            if (fetchedUrls.length === 1) await firstPromise;
            return {
                ok: true,
                json: async () => ({
                    bbox: [303, 542, 305, 544],
                    latlon_position: { x: 1, y: 1 },
                    radar: [{ timestamp: new Date().toISOString(), precipitation_5: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }]
                })
            };
        };
        helper.socketNotificationReceived("CONFIG", { instanceId: "race_inst", lat: 53.5511, lon: 9.9937, logLevel: "NONE" });
        helper.socketNotificationReceived("CONFIG", { instanceId: "race_inst", lat: 48.1351, lon: 11.5820, logLevel: "NONE" });
        resolveFirst();
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(fetchedUrls.length, 2);
        assert.match(fetchedUrls[1], /48\.1351/);

        // 6) Stale DWD frames outside active time window (e.g. unsynced Pi clock) log ERROR & schedule retry even when alwaysVisible is false
        logs.length = 0;
        notifications.length = 0;
        const staleTs = new Date(Date.now() - 5 * 60 * 60000).toISOString();
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                bbox: [303, 542, 305, 544],
                latlon_position: { x: 1, y: 1 },
                radar: [{ timestamp: staleTs, precipitation_5: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }]
            })
        });
        const staleState = configureInstance({
            lat: 53.5511, lon: 9.9937, alwaysVisible: false, timePast: 60, timeFuture: 120, logLevel: "ERROR"
        }, "stale_clock");
        await helper.checkWeather("stale_clock");
        assert.equal(notifications.length, 0);
        assert.equal(staleState.retryAttempts, 1);
        assert.ok(logs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("active time window")));
    });

    it("throttles repeated ERROR logs during prolonged API outages, logs recovery, and omits instance tag for single instance", async () => {
        const state = configureInstance({ lat: 53.5511, lon: 9.9937, logLevel: "INFO" }, "solo_inst");
        assert.equal(helper.formatInstanceTag("solo_inst"), "");

        // 1st failure logs ERROR immediately; 2nd & 3rd immediate failures are throttled (not logged as ERROR)
        // RADAR_ERROR notification is emitted starting from the 3rd consecutive failure with typed error code
        notifications.length = 0;
        state.lastShown = true;
        global.fetch = async () => ({ ok: false, status: 502 });
        await helper.checkWeather("solo_inst");
        await helper.checkWeather("solo_inst");
        assert.equal(notifications.filter(n => n.notification === "RADAR_ERROR").length, 0);
        await helper.checkWeather("solo_inst");
        const radarErrors = notifications.filter(n => n.notification === "RADAR_ERROR");
        assert.equal(radarErrors.length, 1);
        assert.equal(radarErrors[0].payload.code, "API_HTTP");
        assert.equal(radarErrors[0].payload.status, 502);
        assert.equal(radarErrors[0].payload.isStale, true);
        assert.equal(state.lastShown, false, "Stale outage with alwaysVisible:false should reset lastShown so retries use lightweight probe");

        const errorLogsAfter3 = logs.filter(([lvl]) => lvl === "ERROR");
        assert.equal(errorLogsAfter3.length, 1);
        assert.ok(!errorLogsAfter3[0][1].includes("[solo_inst]"), "Single instance should omit redundant instance tag");
        assert.ok(logs.some(([lvl, msg]) => lvl === "INFO" && msg.includes("Showing outage status notice")));
        assert.ok(logs.some(([lvl, msg]) => lvl === "INFO" && msg.includes("Hiding stale radar map")));

        // Malformed JSON / SyntaxError classifies as INVALID_RESPONSE (not UNKNOWN)
        const jsonErrState = configureInstance({ lat: 53.5511, lon: 9.9937, logLevel: "NONE" }, "json_err");
        jsonErrState.consecutiveFailures = 2;
        global.fetch = async () => ({
            ok: true,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => { throw new SyntaxError("Unexpected end of JSON input"); }
        });
        notifications.length = 0;
        await helper.checkWeather("json_err");
        const jsonErrNotif = notifications.find(n => n.notification === "RADAR_ERROR");
        assert.ok(jsonErrNotif);
        assert.equal(jsonErrNotif.payload.code, "INVALID_RESPONSE");

        // Blocked HTTP redirect (fetch failed + cause: unexpected redirect) classifies as INVALID_RESPONSE
        jsonErrState.consecutiveFailures = 2;
        global.fetch = async () => {
            const err = new TypeError("fetch failed");
            err.cause = new Error("unexpected redirect");
            throw err;
        };
        notifications.length = 0;
        await helper.checkWeather("json_err");
        const redirectNotif = notifications.find(n => n.notification === "RADAR_ERROR");
        assert.ok(redirectNotif);
        assert.equal(redirectNotif.payload.code, "INVALID_RESPONSE");

        // Radar response missing a valid bbox when showing map triggers INVALID_RESPONSE instead of sending unrenderable grid
        jsonErrState.config.alwaysVisible = true;
        jsonErrState.consecutiveFailures = 2;
        const freshNow = Date.now();
        global.fetch = async () => ({
            ok: true,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({
                bbox: null,
                radar: [makeSlot(freshNow, 0, 0, 0, false)]
            })
        });
        notifications.length = 0;
        await helper.checkWeather("json_err");
        const badBboxNotif = notifications.find(n => n.notification === "RADAR_ERROR");
        assert.ok(badBboxNotif);
        assert.equal(badBboxNotif.payload.code, "INVALID_RESPONSE");

        helper.clearInstanceTimers(jsonErrState);
        helper.instances.delete("json_err");

        // After >1 hour elapsed, an hourly ERROR reminder is logged
        global.fetch = async () => ({ ok: false, status: 502 });
        state.lastErrorLogMs = Date.now() - (61 * 60 * 1000);
        await helper.checkWeather("solo_inst");
        const errorLogsAfterHour = logs.filter(([lvl]) => lvl === "ERROR");
        assert.equal(errorLogsAfterHour.length, 2);
        assert.match(errorLogsAfterHour[1][1], /API still unavailable \(4 consecutive failures/);

        // When API recovers, logs INFO recovery and resets failure counter
        const nowMs = Date.now();
        global.fetch = async () => ({
            ok: true,
            json: async () => ({
                bbox: [303, 542, 305, 544],
                latlon_position: { x: 1, y: 1 },
                radar: [makeSlot(nowMs, 0, 0)]
            })
        });
        await helper.checkWeather("solo_inst");
        assert.equal(state.consecutiveFailures, 0);
        assert.ok(logs.some(([lvl, msg]) => lvl === "INFO" && msg.includes("recovered after 4 failed attempts")));

        // With 2 instances active, instance tag IS shown to disambiguate logs
        configureInstance({ lat: 48.1351, lon: 11.5820, logLevel: "INFO" }, "second_inst");
        assert.equal(helper.formatInstanceTag("solo_inst"), "[solo_inst] ");

        // updateTimer skips polling while retryTimer backoff is active, avoids redundant recreates, and restores hidden interval
        let intervalFn = null;
        let lastIntervalDelay = null;
        let setIntervalCalls = 0;
        const origSetInterval = global.setInterval;
        const origClearInterval = global.clearInterval;
        global.setInterval = (fn, delay) => { setIntervalCalls++; intervalFn = fn; lastIntervalDelay = delay; return 77; };
        global.clearInterval = () => {};
        try {
            const backoffState = configureInstance({ lat: 53.5511, lon: 9.9937, updateInterval: 600000, alwaysVisible: false, logLevel: "NONE" }, "backoff_inst");
            backoffState.lastShown = true;
            helper.scheduleRegularUpdates(backoffState, true);
            assert.equal(lastIntervalDelay, 300000);
            const callsBeforeDup = setIntervalCalls;
            helper.scheduleRegularUpdates(backoffState, true);
            assert.equal(setIntervalCalls, callsBeforeDup, "Same polling interval must not recreate active interval timer");

            let checkCalls = 0;
            const origCheck = helper.checkWeather;
            helper.checkWeather = () => { checkCalls++; };
            backoffState.retryTimer = 999;
            intervalFn();
            assert.equal(checkCalls, 0, "Regular updateTimer must not bypass active retryTimer backoff");
            backoffState.retryTimer = null;
            helper.checkWeather = origCheck;

            // 3 stale failures reset lastShown and restore 10-min hidden polling interval
            backoffState.consecutiveFailures = 2;
            helper.logOutageFailure(backoffState, "API 502", { code: "API_HTTP", status: 502 });
            assert.equal(backoffState.lastShown, false);
            assert.equal(lastIntervalDelay, 600000);
        } finally {
            global.setInterval = origSetInterval;
            global.clearInterval = origClearInterval;
        }
    });

    it("fetches highest-severity active DWD alert via /alerts and skips full viewport grid in chartOnly mode", async () => {
        const nowMs = Date.now();
        const urls = [];

        global.fetch = async (url) => {
            urls.push(url);
            if (url.includes("/radar")) {
                return {
                    ok: true,
                    json: async () => ({
                        bbox: [303, 542, 305, 544],
                        latlon_position: { x: 1.0, y: 1.0 },
                        radar: [makeSlot(nowMs, 0, 10), makeSlot(nowMs, 5, 12), makeSlot(nowMs, 10, 0)]
                    })
                };
            }
            if (url.includes("/alerts")) {
                return {
                    ok: true,
                    json: async () => ({
                        alerts: [
                            { status: "test", severity: "extreme", event_de: "TEST", event_en: "test", expires: new Date(nowMs + 3600000).toISOString() },
                            { status: "actual", severity: "severe", event_de: "ABGELAUFEN", event_en: "expired", expires: new Date(nowMs - 60000).toISOString() },
                            { status: "actual", severity: "minor", event_de: "WINDBÖEN", event_en: "wind gusts", onset: new Date(nowMs).toISOString(), expires: new Date(nowMs + 3600000).toISOString() },
                            { status: "actual", severity: "severe", event_de: "STARKREGEN", event_en: "heavy rain", onset: new Date(nowMs + 300000).toISOString(), expires: new Date(nowMs + 7200000).toISOString() }
                        ]
                    })
                };
            }
            return {
                ok: true,
                json: async () => ({
                    weather: [{ timestamp: new Date(nowMs).toISOString(), condition: "rain" }]
                })
            };
        };

        configureInstance({
            lat: 53.5511, lon: 9.9937, displayMode: "chartOnly", showAlerts: true,
            showIfRainWithin: 120, alwaysVisible: false, rainSearchRadius: 5, minPrecipitation: 0.1, logLevel: "NONE"
        });

        await helper.checkWeather("inst_1");

        // chartOnly only runs 1 lightweight probe /radar call (never full 56km viewport), plus /weather and /alerts
        assert.equal(urls.filter(u => u.includes("/radar")).length, 1);
        assert.ok(urls.find(u => u.includes("/radar")).includes("distance=5000"));
        assert.equal(urls.filter(u => u.includes("/alerts")).length, 1);

        const p = notifications[0].payload;
        assert.equal(p.show, true);
        assert.equal(p.radarGrid, null);
        assert.equal(p.activeAlert.severity, "severe");
        assert.equal(p.activeAlert.eventDe, "STARKREGEN");
        assert.equal(p.activeAlert.eventEn, "heavy rain");
        assert.equal(p.activeAlert.count, 2);

        // showAlerts: false skips /alerts lookup completely
        urls.length = 0;
        notifications.length = 0;
        configureInstance({
            lat: 53.5511, lon: 9.9937, displayMode: "chartOnly", showAlerts: false,
            showIfRainWithin: 120, alwaysVisible: false, rainSearchRadius: 5, minPrecipitation: 0.1, logLevel: "NONE"
        }, "inst_no_alerts");
        await helper.checkWeather("inst_no_alerts");
        assert.equal(urls.filter(u => u.includes("/alerts")).length, 0);
        assert.equal(notifications[0].payload.activeAlert, null);
    });

    it("detects out-of-coverage coordinates immediately, emits OUT_OF_COVERAGE without API requests, and stops polling", async () => {
        let fetchCount = 0;
        global.fetch = async () => {
            fetchCount++;
            throw new Error("Should not call Bright Sky for out-of-coverage coordinates");
        };

        helper.socketNotificationReceived("CONFIG", {
            instanceId: "inst_nyc",
            lat: 40.7128,
            lon: -74.0060,
            alwaysVisible: false,
            logLevel: "ERROR"
        });

        assert.equal(fetchCount, 0, "Must not send any HTTP request for out-of-coverage coordinates");
        const nycState = helper.instances.get("inst_nyc");
        assert.equal(nycState.isOutOfCoverage, true);
        assert.equal(nycState.updateTimer, null, "Must not start regular polling timer when out of coverage");
        assert.equal(nycState.retryTimer, null, "Must not schedule retries when out of coverage");

        const errNotif = notifications.find(n => n.notification === "RADAR_ERROR" && n.payload.instanceId === "inst_nyc");
        assert.ok(errNotif, "Must immediately send RADAR_ERROR for out-of-coverage coordinates");
        assert.equal(errNotif.payload.code, "OUT_OF_COVERAGE");
        assert.equal(errNotif.payload.isStale, true);
        assert.ok(logs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("outside DWD radar coverage")));
    });

    it("aligns rainTimeline slot minutes to baseNowMs (5-min slot boundary) so sparkline cursor never skips bar #2", () => {
        // 10:59:03 UTC -> baseNowMs is 10:55:00 UTC (4 minutes after the 5-min slot boundary)
        const baseSlotMs = Date.UTC(2026, 11, 20, 10, 55, 0);
        const nowMs = baseSlotMs + 4 * 60000 + 3000;
        const radarData = {
            bbox: [303, 542, 305, 544],
            rows: 3,
            cols: 3,
            latlonPosition: { x: 1, y: 1 },
            frames: [0, 5, 10, 15].map(offsetMin => {
                const values = new Uint16Array(9);
                values[4] = 5; // 0.6 mm/h
                return {
                    timestamp: new Date(baseSlotMs + offsetMin * 60000).toISOString(),
                    values
                };
            })
        };

        const analysis = helper.analyzeRadarFrames(radarData, nowMs, 120, 0.1, 0);
        const grid = helper.buildRadarGridPayload(radarData, nowMs, 0, 120);

        assert.deepEqual(
            analysis.rainTimeline.map(p => p.mins),
            [0, 5, 10, 15],
            "rainTimeline must align to 5-minute baseNowMs boundaries (0, 5, 10, 15)"
        );
        assert.deepEqual(
            analysis.rainTimeline.map(p => p.mins),
            grid.frames.map(f => f.mins),
            "rainTimeline minutes must match radarGrid frame minutes 1:1"
        );

        // Multi-instance log tag prefers sanitized locationLabel over raw instanceId
        configureInstance({ lat: 53.5511, lon: 9.9937, locationLabel: "Home\n[1]", logLevel: "NONE" }, "inst_a");
        configureInstance({ lat: 48.1351, lon: 11.5820, logLevel: "NONE" }, "inst_b");
        assert.equal(helper.formatInstanceTag("inst_a"), "[Home 1] ");
        assert.equal(helper.formatInstanceTag("inst_b"), "[inst_b] ");
    });
});
