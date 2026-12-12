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

function createFakeEl(tag) {
    const classes = new Set();
    return {
        tagName: tag.toUpperCase(),
        id: "",
        className: "",
        href: "",
        target: "",
        rel: "",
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
}

function createModuleHarness(mirrorLanguage = "en", customFetch = null) {
    let registered = null;
    const domById = {};
    const scheduledTimeouts = [];
    const logs = [];
    const stats = {
        observerDisconnected: 0,
        mapDisposed: 0,
        layersDisposed: 0,
        sourcesDisposed: 0,
        tileOpts: null,
        xyzOpts: null
    };

    const mirrorDict = mirrorLanguage === "de" ? deTranslations : enTranslations;

    function registerTree(el) {
        if (el.id) domById[el.id] = el;
        for (const c of el.children || []) registerTree(c);
    }

    let nextTimerId = 1;
    const sandbox = {
        console, Date, Math, Object, String, Array, Number, Boolean,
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
        AbortSignal,
        Log: {
            info: (m) => logs.push(["INFO", m]),
            error: (m) => logs.push(["ERROR", m])
        },
        document: {
            createElement: createFakeEl,
            createTextNode: (t) => ({ nodeType: 3, textContent: t }),
            getElementById: (id) => domById[id] || null
        },
        ResizeObserver: class {
            observe() {}
            disconnect() { stats.observerDisconnected++; }
        },
        fetch: customFetch || (async (url) => {
            if (typeof url === "string" && url.endsWith(".json")) {
                const filePath = path.join(repoRoot, url);
                return { ok: true, json: async () => JSON.parse(fs.readFileSync(filePath, "utf8")) };
            }
            return { ok: true, headers: { get: () => "image/png" } };
        }),
        ol: {
            Map: class {
                constructor() { this.layers = []; }
                addLayer(l) { this.layers.push(l); }
                removeLayer(l) { this.layers = this.layers.filter(x => x !== l); }
                setTarget() {}
                updateSize() {}
                dispose() { stats.mapDisposed++; }
            },
            View: class {},
            proj: { fromLonLat: (c) => c },
            layer: {
                Tile: class { constructor(opts) { stats.tileOpts = opts; } },
                Image: class {
                    constructor(opts) { this._opacity = opts.opacity; this._source = opts.source; }
                    setOpacity(v) { this._opacity = v; }
                    getOpacity() { return this._opacity; }
                    getSource() { return this._source; }
                    dispose() { stats.layersDisposed++; }
                }
            },
            source: {
                XYZ: class { constructor(opts) { stats.xyzOpts = opts; } },
                ImageWMS: class {
                    constructor(opts) { this.params = opts.params; }
                    updateParams(p) { Object.assign(this.params, p); }
                    dispose() { stats.sourcesDisposed++; }
                }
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

    return { mod: registered, domById, scheduledTimeouts, logs, stats, context };
}

describe("MMM-RainRadarDWD.js & metadata", () => {
    it("does not pollute the global Electron renderer scope and declares requiresVersion", () => {
        const { mod, context } = createModuleHarness();
        assert.equal(context.LOG_LEVELS, undefined);
        assert.equal(context.DWD_WMS_URL, undefined);
        assert.equal(mod.requiresVersion, "2.25.0");
    });

    it("keeps config.schema.json and translations/en.json + de.json 100% synchronized", () => {
        const { mod } = createModuleHarness();
        const defKeys = Object.keys(mod.defaults).sort();
        const schemaKeys = Object.keys(schema.properties).sort();
        assert.deepEqual(schemaKeys, defKeys);

        for (const key of defKeys) {
            assert.strictEqual(schema.properties[key].default, mod.defaults[key], `Default mismatch for ${key}`);
        }

        assert.deepEqual(Object.keys(enTranslations).sort(), Object.keys(deTranslations).sort());
        assert.deepEqual({ ...mod.getTranslations() }, {
            en: "translations/en.json",
            de: "translations/de.json"
        });
    });

    it("renders Option A layout with top timeline above timestamp, docked footer, and safe OSM link", () => {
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
        assert.equal(stage.children[1].id, "rainradar-timeline");
        assert.equal(stage.children[2].id, "rainradar-time");
        assert.ok(footer.children.some(c => c.id === "rainradar-sparkline"));
        assert.ok(footer.children.some(c => c.className === "legend-docked"));

        // Verify visible DWD + Electron-safe OSM attribution
        const attribution = stage.children.find(c => c.className === "rainradar-attribution");
        assert.ok(attribution.children[0].textContent.includes("DWD"));
        const link = attribution.children.find(c => c.tagName === "A");
        assert.equal(link.target, "_blank");
        assert.equal(link.rel, "noopener noreferrer");

        // Verify showTimeline: false omits timeline bar
        mod.config.showTimeline = false;
        mod.updateDom();
        assert.equal(domById["rainradar-timeline"], undefined);
    });

    it("supports Mirror language, per-module language override, and legacy text* overrides", async () => {
        const { mod, domById } = createModuleHarness("en");
        mod.config = { logLevel: "NONE", language: "de", textForecast: "Mein Text" };
        mod.start();
        mod.showRadar = true;
        mod.currentPrecipType = "rain";
        mod.rainSummary = { isOngoing: true, startsInMin: 0, durationMin: 35, continuesBeyondForecast: false };
        mod.rainTimeline = [{ mins: 0, rateMmH: 0.6 }];
        mod.updateDom();

        await mod.loadCustomTranslations();

        assert.equal(domById["rainradar-legend-light"].textContent, "Leicht");
        assert.equal(domById["rainradar-legend-heavy"].textContent, "Stark");
        assert.equal(mod.formatCountdownText(), "Regen aktuell (~35 Min)");
        assert.equal(mod.t("FORECAST", null, "textForecast"), "Mein Text");
        assert.equal(mod.t("PAST", null, "textPast"), "Vergangenheit");

        // Verify nearby-only countdown text in German and English
        mod.config.rainSearchRadius = 5;
        mod.rainSummary = { isNearbyOnly: true, isOngoing: true, startsInMin: 0, durationMin: 0, continuesBeyondForecast: false };
        assert.equal(mod.formatCountdownText(), "Regen in der Nähe (≤5 km)");

        // Switch back to auto (English mirror)
        mod.config.language = "auto";
        await mod.loadCustomTranslations();
        assert.equal(mod.formatCountdownText(), "Rain nearby (≤5 km)");
        mod.rainSummary = { isNearbyOnly: false, isOngoing: true, startsInMin: 0, durationMin: 35, continuesBeyondForecast: false };
        assert.equal(mod.formatCountdownText(), "Rain now (~35 Min)");
    });

    it("applies mirror fine-tuning options, loopEndDelay, suspend/resume, and disposes resources on hide", async () => {
        const { mod, domById, scheduledTimeouts, stats } = createModuleHarness("en");
        mod.config = {
            logLevel: "NONE",
            timePast: 20,
            timeFuture: 20,
            frameStep: 20, // 3 frames: -20, 0, +20
            animationSpeed: 1000,
            loopEndDelay: 1500,
            mapOpacity: 0.55,
            radarOpacity: 0.85,
            mapTileUrl: "https://custom.tiles.example/{z}/{x}/{y}.png"
        };
        mod.start();
        mod.showRadar = true;
        mod.currentPrecipType = "rain";
        mod.rainSummary = { isOngoing: false, startsInMin: 15, durationMin: 40, continuesBeyondForecast: false };
        mod.updateDom();

        await mod.updateRadarData();

        assert.equal(stats.tileOpts.opacity, 0.55);
        assert.equal(stats.xyzOpts.url, "https://custom.tiles.example/{z}/{x}/{y}.png");
        assert.equal(mod.radarLayers[0].layer.getOpacity(), 0.85);
        assert.equal(domById["rainradar-timeline-now"].style.left, "50.0%");

        // Frame 0 -> 1000ms, Frame 1 -> 1000ms, Frame 2 (last) -> 1000 + 1500 = 2500ms
        assert.equal(scheduledTimeouts[0].delay, 1000);
        scheduledTimeouts[0].fn();
        assert.equal(scheduledTimeouts[1].delay, 1000);
        scheduledTimeouts[1].fn();
        assert.equal(scheduledTimeouts[2].delay, 2500);

        // Suspend stops animation; resume restarts animation even when baseTime hasn't changed
        mod.suspend();
        assert.equal(mod.animationTimer, null);
        mod.resume();
        await new Promise((resolve) => setImmediate(resolve));
        assert.notEqual(mod.animationTimer, null);

        // Hide cleans up ResizeObserver, map, layers, and sources
        const layerCount = mod.radarLayers.length;
        mod.socketNotificationReceived("SHOW_RADAR", { show: false });
        assert.equal(stats.observerDisconnected, 1);
        assert.equal(stats.mapDisposed, 1);
        assert.equal(stats.layersDisposed, layerCount);
        assert.equal(stats.sourcesDisposed, layerCount);
        assert.equal(mod.animationTimer, null);
    });

    it("falls back -5 min on DWD XML response and aborts map init if hidden during in-flight ping", async () => {
        // Case 1: DWD server returns XML (frame not computed yet) -> -5 min fallback
        const { mod: xmlMod } = createModuleHarness("en", async () => ({
            ok: true,
            headers: { get: () => "application/vnd.ogc.se_xml" }
        }));
        xmlMod.config = { logLevel: "NONE" };
        xmlMod.start();

        const expectedFloor = new Date();
        expectedFloor.setMilliseconds(0);
        expectedFloor.setSeconds(0);
        expectedFloor.setMinutes(Math.floor(expectedFloor.getMinutes() / 5) * 5);

        const baseTime = await xmlMod.resolveLatestBaseTime();
        assert.equal(expectedFloor.getTime() - baseTime.getTime(), 5 * 60000);

        // Case 2: Module is hidden while pre-flight ping is still in-flight -> no ghost map created
        let releasePing;
        const { mod: abortMod } = createModuleHarness("en", () => new Promise((resolve) => {
            releasePing = () => resolve({ ok: true, headers: { get: () => "image/png" } });
        }));
        abortMod.config = { logLevel: "NONE" };
        abortMod.start();
        abortMod.showRadar = true;
        abortMod.updateDom();

        const updatePromise = abortMod.updateRadarData();
        abortMod.socketNotificationReceived("SHOW_RADAR", { show: false });
        releasePing();
        await updatePromise;

        assert.equal(abortMod.map, null);
        assert.equal(abortMod.animationTimer, null);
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

        // When legend is also disabled, footer stays hidden and no legend element is created
        mod.config.showLegend = false;
        mod.updateDom();
        assert.equal(domById["rainradar-footer"].style.display, "none");
        assert.equal(domById["rainradar-custom-legend"], undefined);
    });
});
