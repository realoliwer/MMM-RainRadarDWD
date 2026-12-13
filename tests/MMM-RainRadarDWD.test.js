const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const moduleSource = fs.readFileSync(path.join(repoRoot, "MMM-RainRadarDWD.js"), "utf8");
const enTranslations = JSON.parse(fs.readFileSync(path.join(repoRoot, "translations", "en.json"), "utf8"));
const deTranslations = JSON.parse(fs.readFileSync(path.join(repoRoot, "translations", "de.json"), "utf8"));
const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.schema.json"), "utf8"));

function createFakeEl(tag, putImageCalls) {
    const classes = new Set();
    const el = {
        tagName: tag.toUpperCase(),
        id: "",
        className: "",
        href: "",
        target: "",
        rel: "",
        width: 0,
        height: 0,
        clientWidth: 350,
        clientHeight: 280,
        classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            contains: (c) => classes.has(c),
            toggle: (c, force) => (force ? classes.add(c) : classes.delete(c))
        },
        style: {
            _vars: {},
            setProperty(k, v) { this._vars[k] = v; }
        },
        children: [],
        textContent: "",
        appendChild(c) { this.children.push(c); return c; },
        replaceChildren(...cs) { this.children = cs; }
    };

    if (tag.toLowerCase() === "canvas") {
        el.getContext = () => ({
            createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
            putImageData: (imgData, x, y) => { putImageCalls.push({ imgData, x, y }); }
        });
    }

    return el;
}

function createModuleHarness(mirrorLanguage = "en") {
    let registered = null;
    const domById = {};
    const scheduledTimeouts = [];
    const putImageCalls = [];
    const logs = [];
    const stats = {
        observerDisconnected: 0,
        mapDisposed: 0,
        tileOpts: null,
        xyzOpts: null
    };

    const mirrorDict = mirrorLanguage === "de" ? deTranslations : (mirrorLanguage === "en" ? enTranslations : {});

    function registerTree(el) {
        if (el.id) domById[el.id] = el;
        for (const c of el.children || []) registerTree(c);
    }

    let nextTimerId = 1;
    const sandbox = {
        console, Date, Math, Object, String, Array, Number, Boolean, Float32Array, Uint8ClampedArray,
        setInterval: (fn, delay) => {
            const id = nextTimerId++;
            scheduledTimeouts.push({ id, fn, delay, isInterval: true, cleared: false });
            return id;
        },
        clearInterval: (id) => {
            const entry = scheduledTimeouts.find(t => t.id === id);
            if (entry) entry.cleared = true;
        },
        setTimeout: (fn, delay) => {
            const id = nextTimerId++;
            scheduledTimeouts.push({ id, fn, delay, cleared: false });
            return id;
        },
        clearTimeout: (id) => {
            const entry = scheduledTimeouts.find(t => t.id === id);
            if (entry) entry.cleared = true;
        },
        Log: {
            info: (m) => logs.push(["INFO", m]),
            error: (m) => logs.push(["ERROR", m])
        },
        document: {
            createElement: (tag) => createFakeEl(tag, putImageCalls),
            createTextNode: (t) => ({ nodeType: 3, textContent: t }),
            getElementById: (id) => domById[id] || null
        },
        ResizeObserver: class {
            observe() {}
            disconnect() { stats.observerDisconnected++; }
        },
        fetch: async (url) => {
            const filePath = path.join(repoRoot, url);
            return { ok: true, json: async () => JSON.parse(fs.readFileSync(filePath, "utf8")) };
        },
        ol: {
            Map: class {
                setTarget() {}
                updateSize() {}
                dispose() { stats.mapDisposed++; }
            },
            View: class {},
            proj: { fromLonLat: (c) => c },
            layer: {
                Tile: class { constructor(opts) { stats.tileOpts = opts; } }
            },
            source: {
                XYZ: class { constructor(opts) { stats.xyzOpts = opts; } }
            }
        },
        Module: {
            register(name, def) {
                registered = Object.assign({
                    name,
                    config: {},
                    sendSocketNotification() {},
                    file: (relPath) => relPath,
                    translate: (key, vars) => {
                        const tmpl = mirrorDict[key] ?? key;
                        if (!vars) return tmpl;
                        return tmpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
                    },
                    updateDom() {
                        const root = this.getDom();
                        Object.keys(domById).forEach(k => delete domById[k]);
                        registerTree(root);
                    }
                }, def);
            }
        }
    };

    const context = vm.createContext(sandbox);
    vm.runInContext(moduleSource, context);

    return { mod: registered, domById, scheduledTimeouts, putImageCalls, logs, stats, context };
}

function makeRleFromMatrix(rows, cols, fillFn) {
    const out = [];
    let zeros = 0;
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const v = fillFn(r, c);
            if (v === 0) {
                zeros++;
            } else {
                if (zeros > 0) {
                    out.push(-zeros);
                    zeros = 0;
                }
                out.push(v);
            }
        }
    }
    if (zeros > 0) out.push(-zeros);
    return out;
}

describe("MMM-RainRadarDWD.js & metadata", () => {
    it("does not pollute the global Electron renderer scope and declares requiresVersion", () => {
        const { mod, context } = createModuleHarness();
        assert.equal(context.LOG_LEVELS, undefined);
        assert.equal(context.COLOR_STOPS, undefined);
        assert.equal(mod.requiresVersion, "2.25.0");
    });

    it("keeps config.schema.json and translations/en.json + de.json 100% synchronized with valid placeholders", () => {
        const { mod } = createModuleHarness();
        const defKeys = Object.keys(mod.defaults).sort();
        const schemaKeys = Object.keys(schema.properties).sort();
        assert.deepEqual(schemaKeys, defKeys);

        for (const key of defKeys) {
            assert.strictEqual(schema.properties[key].default, mod.defaults[key], `Default mismatch for ${key}`);
        }

        const enKeys = Object.keys(enTranslations).sort();
        const deKeys = Object.keys(deTranslations).sort();
        assert.deepEqual(enKeys, deKeys);

        const extractPlaceholders = (str) => (str.match(/\{\w+\}/g) || []).sort();
        for (const key of enKeys) {
            assert.equal(typeof enTranslations[key], "string");
            assert.equal(typeof deTranslations[key], "string");
            assert.ok(enTranslations[key].trim().length > 0, `Empty en translation for ${key}`);
            assert.ok(deTranslations[key].trim().length > 0, `Empty de translation for ${key}`);
            assert.deepEqual(
                extractPlaceholders(deTranslations[key]),
                extractPlaceholders(enTranslations[key]),
                `Placeholder mismatch for ${key}`
            );
        }

        assert.deepEqual({ ...mod.getTranslations() }, {
            en: "translations/en.json",
            de: "translations/de.json"
        });
    });

    it("renders Option A layout with single radar canvas, top timeline above timestamp, docked footer, and DWD + OSM attribution", () => {
        const { mod, domById } = createModuleHarness("de");
        mod.config = { logLevel: "NONE", showTimeline: true, showLegend: true, legendPosition: "bottom", showRainChart: true };
        mod.start();
        mod.showRadar = true;
        mod.rainTimeline = [{ mins: 0, rateMmH: 0 }, { mins: 5, rateMmH: 0.8 }, { mins: 10, rateMmH: 5.0 }];
        mod.updateDom();

        const stage = domById["rainradar-map-stage"];
        const footer = domById["rainradar-footer"];
        assert.ok(stage);
        assert.ok(footer);
        assert.equal(stage.children[0].id, "rainradar-map");
        assert.equal(stage.children[1].id, "rainradar-canvas");
        assert.equal(stage.children[2].id, "rainradar-timeline");
        assert.equal(stage.children[3].id, "rainradar-time");
        assert.ok(footer.children.some(c => c.id === "rainradar-sparkline"));
        assert.ok(footer.children.some(c => c.className === "legend-docked"));

        const attribution = stage.children.find(c => c.className === "rainradar-attribution");
        assert.ok(attribution.children[0].textContent.includes("DWD"));
        const link = attribution.children.find(c => c.tagName === "A");
        assert.equal(link.target, "_blank");
        assert.equal(link.rel, "noopener noreferrer");

        mod.config.showTimeline = false;
        mod.updateDom();
        assert.equal(domById["rainradar-timeline"], undefined);
    });

    it("supports Mirror language, per-module language override, nearby countdown, and legacy text* overrides", async () => {
        const { mod, domById } = createModuleHarness("en");
        mod.config = { logLevel: "NONE", language: "de", textForecast: "Mein Text" };
        mod.start();
        mod.showRadar = true;
        mod.currentPrecipType = "rain";
        mod.rainSummary = { isNearbyOnly: false, isOngoing: true, startsInMin: 0, durationMin: 35, continuesBeyondForecast: false };
        mod.rainTimeline = [{ mins: 0, rateMmH: 0.6 }];
        mod.updateDom();

        await mod.loadCustomTranslations();

        assert.equal(domById["rainradar-legend-light"].textContent, "Leicht");
        assert.equal(domById["rainradar-legend-heavy"].textContent, "Stark");
        assert.equal(mod.formatCountdownText(), "Regen aktuell (~35 Min)");
        assert.equal(mod.t("FORECAST", null, "textForecast"), "Mein Text");
        assert.equal(mod.t("PAST", null, "textPast"), "Vergangenheit");

        mod.config.rainSearchRadius = 5;
        mod.rainSummary = { isNearbyOnly: true, isOngoing: true, startsInMin: 0, durationMin: 0, continuesBeyondForecast: false };
        assert.equal(mod.formatCountdownText(), "Regen in der Nähe (≤5 km)");

        mod.config.language = "auto";
        await mod.loadCustomTranslations();
        assert.equal(mod.formatCountdownText(), "Rain nearby (≤5 km)");
        mod.rainSummary = { isNearbyOnly: false, isOngoing: true, startsInMin: 0, durationMin: 35, continuesBeyondForecast: false };
        assert.equal(mod.formatCountdownText(), "Rain now (~35 Min)");

        // Unsupported global language (e.g. French) + unsupported module language falls back cleanly to English
        const { mod: frMod, logs: frLogs } = createModuleHarness("fr");
        frMod.config = { logLevel: "ERROR", language: "fr" };
        frMod.start();
        await frMod.loadCustomTranslations();
        assert.ok(frLogs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("Unsupported module language")));
        assert.equal(frMod.t("PAST"), "PAST");
        assert.equal(frMod.t("LOADING"), "Loading data...");
        assert.equal(frMod.t("COUNTDOWN_UPCOMING", { precip: "Rain", minutes: 15, duration: "~30" }), "Rain in ~15 Min (~30 Min)");
    });

    it("projects map center accurately to DWD radar cell and applies value-space Gaussian smoothing cleanly", () => {
        const { mod, domById } = createModuleHarness("en");
        mod.config = { logLevel: "NONE", lat: 53.5511, lon: 9.9937, zoomLevel: 9 };
        mod.start();
        mod.showRadar = true;
        mod.updateDom();

        // Bright Sky reference for Hamburg (53.5511, 9.9937): absCol = 542.765, absRow = 304.388
        const bbox = [254, 493, 354, 593];
        mod.radarBbox = bbox;
        mod.gridRows = 101;
        mod.gridCols = 101;

        const canvasEl = domById["rainradar-canvas"];
        const mapEl = domById["rainradar-map"];
        assert.equal(mod.buildProjectionLut(canvasEl, mapEl), true);

        const midPx = Math.floor(mod.canvasWidth / 2);
        const midPy = Math.floor(mod.canvasHeight / 2);
        const centerIdx = midPy * mod.canvasWidth + midPx;
        const expectedLocalCol = 542.765 - bbox[1];
        const expectedLocalRow = 304.388 - bbox[0];
        assert.ok(Math.abs(mod.pixelToCol[centerIdx] - expectedLocalCol) < 0.5, "Center col must map accurately");
        assert.ok(Math.abs(mod.pixelToRow[centerIdx] - expectedLocalRow) < 0.5, "Center row must map accurately");

        // Value-space Gaussian smoothing: cloudBlur=0 leaves spike untouched, cloudBlur=12 smooths smoothly
        const raw = new Float32Array(25);
        raw[12] = 10.0;
        assert.strictEqual(mod.smoothGridInValueSpace(raw, 5, 5, 0), raw);

        const smoothed = mod.smoothGridInValueSpace(raw, 5, 5, 12);
        assert.ok(smoothed[12] < 10.0 && smoothed[12] > 0.5, "Peak should soften smoothly");
        assert.ok(smoothed[11] > 0 && smoothed[13] > 0 && smoothed[7] > 0 && smoothed[17] > 0, "Neighbors receive smooth energy");
    });

    it("estimates cloud advection motion vectors accurately and renders smooth non-empty RGBA pixels onto canvas", () => {
        const { mod, domById, putImageCalls, stats } = createModuleHarness("en");
        mod.config = {
            logLevel: "NONE",
            lat: 53.5511,
            lon: 9.9937,
            zoomLevel: 9,
            mapOpacity: 0.55,
            radarOpacity: 0.85,
            mapTileUrl: "https://custom.tiles.example/{z}/{x}/{y}.png",
            cloudBlur: 6,
            smoothAnimation: true
        };
        mod.start();
        mod.showRadar = true;
        mod.currentPrecipType = "rain";
        mod.updateDom();

        // Build a 41x41 DWD grid around Hamburg (row ~304, col ~543) with a rain blob shifting (+2 cols, -1 row)
        const rows = 41;
        const cols = 41;
        const bbox = [284, 523, 324, 563];
        const blobAt = (cr, cc) => (r, c) => {
            const d2 = (r - cr) ** 2 + (c - cc) ** 2;
            return d2 <= 25 ? Math.round(40 * Math.exp(-d2 / 10)) : 0;
        };

        const baseMs = Date.UTC(2026, 11, 13, 10, 0, 0);
        const radarGrid = {
            bbox,
            rows,
            cols,
            frames: [
                { timestamp: new Date(baseMs - 5 * 60000).toISOString(), mins: -5, rle: makeRleFromMatrix(rows, cols, blobAt(20, 20)) },
                { timestamp: new Date(baseMs).toISOString(), mins: 0, rle: makeRleFromMatrix(rows, cols, blobAt(19, 22)) },
                { timestamp: new Date(baseMs + 5 * 60000).toISOString(), mins: 5, rle: makeRleFromMatrix(rows, cols, blobAt(18, 24)) }
            ]
        };

        mod.pendingRadarGrid = radarGrid;
        mod.applyRadarUpdate();

        // Verify custom map options & projection LUT
        assert.equal(stats.tileOpts.opacity, 0.55);
        assert.equal(stats.xyzOpts.url, "https://custom.tiles.example/{z}/{x}/{y}.png");
        assert.ok(mod.pixelToCol && mod.pixelToRow);

        // Verify advection motion vector accurately detected (+2 cols, -1 row)
        assert.equal(mod.motionVectors.length, 2);
        assert.equal(mod.motionVectors[0].dx, 2);
        assert.equal(mod.motionVectors[0].dy, -1);

        // Verify canvas rendered real colored RGBA pixels at center and transparent pixels outside blob
        assert.ok(putImageCalls.length >= 1);
        const data = putImageCalls[0].imgData.data;
        let coloredPixels = 0;
        let transparentPixels = 0;
        for (let i = 3; i < data.length; i += 4) {
            if (data[i] > 0) coloredPixels++;
            else transparentPixels++;
        }
        assert.ok(coloredPixels > 50, "Center rain blob should render colored pixels");
        assert.ok(transparentPixels > 50, "Dry surroundings should remain transparent");

        // Verify mid-frame morphed render (progress = 0.5) & NOW marker at 50%
        mod.renderRadarAtProgress(0.5);
        assert.equal(domById["rainradar-timeline-now"].style.left, "50.0%");
        assert.equal(domById["rainradar-timeline-progress"].style.width, "25.0%");

        // Suspend stops animation; resume restarts it; hide cleans up everything
        mod.suspend();
        assert.equal(mod.animationTimer, null);
        mod.resume();
        assert.notEqual(mod.animationTimer, null);

        mod.socketNotificationReceived("SHOW_RADAR", { show: false });
        assert.equal(stats.observerDisconnected, 1);
        assert.equal(stats.mapDisposed, 1);
        assert.equal(mod.radarFrames.length, 0);
        assert.equal(mod.pixelToCol, null);
        assert.equal(mod.animationTimer, null);
    });

    it("supports discrete stepping with loopEndDelay when smoothAnimation is false", () => {
        const { mod, scheduledTimeouts } = createModuleHarness("en");
        mod.config = {
            logLevel: "NONE",
            smoothAnimation: false,
            frameStep: 10,
            animationSpeed: 1000,
            loopEndDelay: 1500
        };
        mod.start();
        mod.showRadar = true;
        mod.updateDom();

        const baseMs = Date.UTC(2026, 11, 13, 10, 0, 0);
        const emptyRle = [-9];
        mod.pendingRadarGrid = {
            bbox: [303, 542, 305, 544],
            rows: 3,
            cols: 3,
            frames: [
                { timestamp: new Date(baseMs - 10 * 60000).toISOString(), mins: -10, rle: emptyRle },
                { timestamp: new Date(baseMs - 5 * 60000).toISOString(), mins: -5, rle: emptyRle },
                { timestamp: new Date(baseMs).toISOString(), mins: 0, rle: emptyRle },
                { timestamp: new Date(baseMs + 5 * 60000).toISOString(), mins: 5, rle: emptyRle },
                { timestamp: new Date(baseMs + 10 * 60000).toISOString(), mins: 10, rle: emptyRle }
            ]
        };
        mod.applyRadarUpdate();

        // Discrete mode with frameStep=10 filters to -10, 0, +10 (3 frames)
        assert.equal(mod.radarFrames.length, 3);
        assert.equal(scheduledTimeouts[0].delay, 1000);
        scheduledTimeouts[0].fn();
        assert.equal(scheduledTimeouts[1].delay, 1000);
        scheduledTimeouts[1].fn();
        assert.equal(scheduledTimeouts[2].delay, 2500); // animationSpeed + loopEndDelay
    });

    it("hides footer and renders overlay legend on map stage when sparkline is off and legend is side/top/off", () => {
        const { mod, domById } = createModuleHarness("en");
        mod.config = {
            logLevel: "NONE",
            showRainChart: false,
            showLegend: true,
            legendPosition: "right"
        };
        mod.start();
        mod.showRadar = true;
        mod.updateDom();

        const stage = domById["rainradar-map-stage"];
        const footer = domById["rainradar-footer"];
        assert.equal(footer.style.display, "none");
        const sideLegend = stage.children.find(c => c.id === "rainradar-custom-legend");
        assert.ok(sideLegend);
        assert.equal(sideLegend.className, "legend-vertical legend-pos-right");

        mod.config.showLegend = false;
        mod.updateDom();
        assert.equal(domById["rainradar-footer"].style.display, "none");
        assert.equal(domById["rainradar-custom-legend"], undefined);
    });
});
