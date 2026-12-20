const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const rendererSource = fs.readFileSync(path.join(repoRoot, "radarRenderer.js"), "utf8");
const moduleSource = fs.readFileSync(path.join(repoRoot, "MMM-RainRadarDWD.js"), "utf8");
const enTranslations = JSON.parse(fs.readFileSync(path.join(repoRoot, "translations", "en.json"), "utf8"));
const deTranslations = JSON.parse(fs.readFileSync(path.join(repoRoot, "translations", "de.json"), "utf8"));
const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.schema.json"), "utf8"));

function createFakeEl(tag, putImageCalls) {
    const classes = new Set();
    const el = {
        tagName: tag.toUpperCase(),
        className: "",
        dataset: {},
        href: "",
        target: "",
        rel: "",
        src: "",
        alt: "",
        decoding: "",
        crossOrigin: "",
        referrerPolicy: "",
        width: 0,
        height: 0,
        clientWidth: 350,
        clientHeight: 280,
        isConnected: true,
        classList: {
            add: (...cs) => cs.forEach(c => classes.add(c)),
            remove: (...cs) => cs.forEach(c => classes.delete(c)),
            contains: (c) => classes.has(c),
            toggle: (c, force) => (force ? classes.add(c) : classes.delete(c))
        },
        style: {
            _vars: {},
            setProperty(k, v) { this._vars[k] = v; }
        },
        children: [],
        textContent: "",
        _listeners: {},
        addEventListener(type, fn) {
            this._listeners[type] = this._listeners[type] || [];
            this._listeners[type].push(fn);
        },
        appendChild(c) { this.children.push(c); return c; },
        replaceChildren(...cs) { this.children = cs; }
    };

    if (tag.toLowerCase() === "canvas") {
        el.getContext = () => ({
            createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
            clearRect: (x, y, w, h) => { putImageCalls.push({ cleared: true, x, y, w, h }); },
            putImageData: (imgData, x, y, dx, dy, dw, dh) => { putImageCalls.push({ imgData, x, y, dx, dy, dw, dh }); }
        });
    }

    return el;
}

function createModuleHarness(mirrorLanguage = "en", identifier = "module_1_MMM-RainRadarDWD") {
    let registered = null;
    const scheduledTimeouts = [];
    const scheduledRafs = [];
    const putImageCalls = [];
    const logs = [];
    const sentSockets = [];
    const stats = {
        observerDisconnected: 0,
        observerCallbacks: [],
        updateDomCalls: 0
    };

    const mirrorDict = mirrorLanguage === "de" ? deTranslations : (mirrorLanguage === "en" ? enTranslations : {});

    let nextTimerId = 1;
    let nextRafId = 1;
    const sandbox = {
        console, Date, Math, Object, String, Array, Number, Boolean, Float32Array, Uint8Array, Uint8ClampedArray, Buffer,
        atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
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
        requestAnimationFrame: (fn) => {
            const id = nextRafId++;
            scheduledRafs.push({ id, fn, cancelled: false });
            return id;
        },
        cancelAnimationFrame: (id) => {
            const entry = scheduledRafs.find(r => r.id === id);
            if (entry) entry.cancelled = true;
        },
        Log: {
            info: (m) => logs.push(["INFO", m]),
            error: (m) => logs.push(["ERROR", m])
        },
        document: {
            hidden: false,
            _listeners: {},
            addEventListener(type, fn) {
                this._listeners[type] = this._listeners[type] || [];
                this._listeners[type].push(fn);
            },
            createElement: (tag) => createFakeEl(tag, putImageCalls),
            createTextNode: (t) => ({ nodeType: 3, textContent: t })
        },
        ResizeObserver: class {
            constructor(cb) {
                this._cb = cb;
                stats.observerCallbacks.push(cb);
            }
            observe() {}
            disconnect() { stats.observerDisconnected++; }
        },
        fetch: async (url) => {
            const filePath = path.join(repoRoot, url);
            return { ok: true, json: async () => JSON.parse(fs.readFileSync(filePath, "utf8")) };
        },
        Module: {
            register(name, def) {
                registered = Object.assign({
                    name,
                    identifier,
                    config: {},
                    sendSocketNotification(n, p) { sentSockets.push({ n, p }); },
                    file: (relPath) => relPath,
                    translate: (key, vars) => {
                        const tmpl = mirrorDict[key] ?? key;
                        if (!vars) return tmpl;
                        return tmpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
                    },
                    updateDom() {
                        stats.updateDomCalls++;
                        this.lastDom = this.getDom();
                    }
                }, def);
            }
        }
    };

    const context = vm.createContext(sandbox);
    vm.runInContext(rendererSource, context);
    vm.runInContext(moduleSource, context);

    return { mod: registered, scheduledTimeouts, scheduledRafs, putImageCalls, logs, sentSockets, stats, context };
}

function makeByteRleBase64(rows, cols, fillFn) {
    const bytes = [];
    let zeros = 0;
    const flushZeros = () => {
        while (zeros > 0) {
            const chunk = Math.min(255, zeros);
            bytes.push(0, chunk);
            zeros -= chunk;
        }
    };
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const raw = fillFn(r, c);
            if (raw <= 0) {
                zeros++;
            } else {
                flushZeros();
                const mmh = raw * 0.12;
                const q = Math.max(1, Math.min(255, Math.round(Math.sqrt(Math.min(mmh, 35) / 35) * 255)));
                bytes.push(q);
            }
        }
    }
    flushZeros();
    return Buffer.from(bytes).toString("base64");
}

describe("MMM-RainRadarDWD.js, radarRenderer.js & metadata", () => {
    it("has zero external CDN/OpenLayers dependencies, does not pollute global scope, and declares requiresVersion", () => {
        assert.ok(!moduleSource.includes("cdn.jsdelivr.net"), "Must not reference cdn.jsdelivr.net");
        assert.ok(!rendererSource.includes("cdn.jsdelivr.net"), "Renderer must not reference cdn.jsdelivr.net");
        assert.ok(!moduleSource.includes("ol.js"), "Must not depend on OpenLayers");

        const { mod, context } = createModuleHarness();
        assert.equal(context.LOG_LEVELS, undefined);
        assert.equal(context.COLOR_STOPS, undefined);
        assert.equal(mod.requiresVersion, "2.25.0");
        assert.deepEqual([...mod.getScripts()], ["radarRenderer.js"]);
        assert.deepEqual([...mod.getStyles()], ["MMM-RainRadarDWD.css", "font-awesome.css"]);

        // Electron renderer with CommonJS module.exports + window must still expose globalThis.MMMRainRadarDWD
        const electronCtx = vm.createContext({ window: {}, module: { exports: {} } });
        vm.runInContext(rendererSource, electronCtx);
        assert.equal(typeof electronCtx.module.exports.RadarCanvasRenderer, "function");
        assert.equal(typeof electronCtx.MMMRainRadarDWD?.RadarCanvasRenderer, "function");
        assert.equal(electronCtx.MMMRainRadarDWD.QUANT_MAX_MMH, 35);

        // Pure Node.js CommonJS load (no window) must export via module.exports without polluting globalThis
        const nodeCtx = vm.createContext({ module: { exports: {} } });
        vm.runInContext(rendererSource, nodeCtx);
        assert.equal(typeof nodeCtx.module.exports.lonLatToDwdPixel, "function");
        assert.equal(nodeCtx.MMMRainRadarDWD, undefined);
    });

    it("keeps config.schema.json and translations/en.json + de.json 100% synchronized with valid placeholders", () => {
        const { mod } = createModuleHarness();
        const defKeys = Object.keys(mod.defaults).sort();
        const schemaKeys = Object.keys(schema.properties).sort();
        assert.deepEqual(schemaKeys, defKeys);

        for (const key of defKeys) {
            assert.strictEqual(schema.properties[key].default, mod.defaults[key], `Default mismatch for ${key}`);
            if (key.startsWith("text")) {
                assert.strictEqual(schema.properties[key].deprecated, true, `Legacy option ${key} must be marked deprecated in schema`);
            }
        }

        const enKeys = Object.keys(enTranslations).sort();
        const deKeys = Object.keys(deTranslations).sort();
        assert.deepEqual(enKeys, deKeys);

        const extractPlaceholders = (str) => (str.match(/\{\w+\}/g) || []).sort();
        for (const key of enKeys) {
            assert.ok(enTranslations[key].trim().length > 0);
            assert.ok(deTranslations[key].trim().length > 0);
            assert.deepEqual(extractPlaceholders(deTranslations[key]), extractPlaceholders(enTranslations[key]));
        }

        assert.deepEqual({ ...mod.getTranslations() }, {
            en: "translations/en.json",
            de: "translations/de.json"
        });
    });

    it("renders class-based Option A layout with top timeline, docked footer, and DWD + safe OSM link", () => {
        const { mod } = createModuleHarness("de");
        mod.config = { logLevel: "NONE", showTimeline: true, showLegend: true, legendPosition: "bottom", showRainChart: true };
        mod.start();
        mod.showRadar = true;
        mod.rainTimeline = [{ mins: 0, rateMmH: 0 }, { mins: 5, rateMmH: 0.8 }, { mins: 10, rateMmH: 5.0 }];
        mod.updateDom();

        const stage = mod.domRefs.mapStage;
        const footer = mod.domRefs.footer;
        assert.ok(stage && footer);
        assert.equal(stage.children[0], mod.domRefs.map);
        assert.equal(stage.children[1], mod.domRefs.canvas);
        assert.equal(stage.children[2], mod.domRefs.timeline);
        assert.equal(stage.children[3], mod.domRefs.time);
        assert.ok(footer.children.includes(mod.domRefs.sparkline));
        assert.ok(mod.domRefs.legend.className.includes("legend-docked"));

        // Sparkline intensity colors match radarRenderer COLOR_STOPS smoothly (dark & high-contrast light mode)
        assert.equal(mod.getIntensityColor(0.25), "rgb(0, 229, 255)");
        assert.equal(mod.getIntensityColor(1.2), "rgb(0, 255, 85)");
        assert.equal(mod.getIntensityColor(4.0), "rgb(255, 238, 0)");
        assert.equal(mod.getIntensityColor(50.0), "rgb(255, 0, 255)");
        assert.equal(mod.domRefs.sparkline.children[0].children[1].style.backgroundColor, mod.getIntensityColor(0.8));

        mod.config.darkMode = false;
        assert.equal(mod.getIntensityColor(0.25), "rgb(0, 119, 255)");
        assert.equal(mod.getIntensityColor(1.2), "rgb(0, 184, 68)");
        assert.equal(mod.getIntensityColor(4.0), "rgb(230, 184, 0)");
        assert.equal(mod.getIntensityColor(50.0), "rgb(163, 0, 196)");
        mod.config.darkMode = true;

        const attribution = stage.children.find(c => c.className === "rainradar-attribution");
        assert.ok(attribution.children[0].textContent.includes("DWD"));
        const link = attribution.children.find(c => c.tagName === "A");
        assert.equal(link.target, "_blank");
        assert.equal(link.rel, "noopener noreferrer");

        mod.config.showTimeline = false;
        mod.updateDom();
        assert.equal(mod.domRefs.timeline, undefined);

        // legendPosition: "top" docks cleanly above mapStage without overlapping header or center marker
        mod.config.legendPosition = "top";
        mod.updateDom();
        assert.ok(mod.domRefs.topLegendBar, "legendPosition: 'top' should render docked topLegendBar");
        assert.equal(mod.domRefs.wrapper.children[0], mod.domRefs.topLegendBar);
        assert.equal(mod.domRefs.wrapper.children[1], mod.domRefs.mapStage);
        assert.ok(mod.domRefs.legend.className.includes("legend-docked"));
        assert.ok(mod.domRefs.wrapper.classList.contains("rainradar-container"));

        // width: "auto" must NOT attach rainradar-container (prevents container-type: inline-size collapse)
        mod.config.width = "auto";
        mod.updateDom();
        assert.equal(mod.domRefs.wrapper.classList.contains("rainradar-container"), false);
        mod.config.width = "350px";

        // markerSymbol: null or "" hides the center marker cleanly
        mod.config.markerSymbol = null;
        mod.updateDom();
        assert.equal(mod.domRefs.mapStage.children.some(c => c.className === "rainradar-marker"), false);
        mod.config.markerSymbol = "   ";
        mod.updateDom();
        assert.equal(mod.domRefs.mapStage.children.some(c => c.className === "rainradar-marker"), false);
        mod.config.markerSymbol = "fa-home";
        mod.updateDom();
        assert.equal(mod.domRefs.mapStage.children.some(c => c.className === "rainradar-marker"), true);
    });

    it("supports Mirror language, per-module override, nearby countdown, legacy overrides, and English fallback", async () => {
        const { mod, logs } = createModuleHarness("en");
        mod.config = { logLevel: "INFO", language: "de", textForecast: "Mein Text" };
        mod.start();
        assert.ok(logs.some(([lvl, msg]) => lvl === "INFO" && msg.includes("Deprecated config option(s)") && msg.includes("textForecast")));
        mod.showRadar = true;
        mod.currentPrecipType = "rain";
        mod.rainSummary = { isNearbyOnly: false, isOngoing: true, startsInMin: 0, durationMin: 35, continuesBeyondForecast: false };
        mod.rainTimeline = [{ mins: 0, rateMmH: 0.6 }];
        mod.updateDom();

        await mod.loadCustomTranslations();

        assert.equal(mod.domRefs.legendLight.textContent, "Leicht");
        assert.equal(mod.domRefs.legendHeavy.textContent, "Stark");
        assert.equal(mod.formatCountdownText(), "Regen aktuell (~35 Min)");
        assert.equal(mod.t("FORECAST", null, "textForecast"), "Mein Text");
        assert.equal(mod.t("PAST", null, "textPast"), "Vergangenheit");

        mod.config.rainSearchRadius = 5;
        mod.rainSummary = { isNearbyOnly: true, isOngoing: true, startsInMin: 0, durationMin: 0, continuesBeyondForecast: false };
        assert.equal(mod.formatCountdownText(), "Regen in der Nähe (≤5 km)");

        mod.config.language = "auto";
        await mod.loadCustomTranslations();
        assert.equal(mod.formatCountdownText(), "Rain nearby (≤5 km)");

        // Unsupported language falls back cleanly to English
        const { mod: frMod, logs: frLogs } = createModuleHarness("fr");
        frMod.config = { logLevel: "ERROR", language: "fr" };
        frMod.start();
        await frMod.loadCustomTranslations();
        assert.ok(frLogs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("Unsupported module language")));
        assert.equal(frMod.t("PAST"), "PAST");
        assert.equal(frMod.t("LOADING"), "Loading data...");
    });

    it("routes SHOW_RADAR notifications strictly to the matching instanceId (multi-instance safe)", () => {
        const { mod, sentSockets } = createModuleHarness("en", "module_home");
        mod.config = { logLevel: "NONE" };
        mod.start();

        assert.equal(sentSockets[0].p.instanceId, "module_home");

        // Notification for another instance must be ignored
        mod.socketNotificationReceived("SHOW_RADAR", { instanceId: "module_work", show: true });
        assert.equal(mod.showRadar, false);

        // Notification for this instance is applied
        mod.socketNotificationReceived("SHOW_RADAR", { instanceId: "module_home", show: true, rainTimeline: [] });
        assert.equal(mod.showRadar, true);
        mod.clearDomCheckTimer();
    });

    it("renders native OSM basemap tiles, accurate DWD projection, advection morphing, FPS-paced loop, PIR pause, and clean disposal", () => {
        const { mod, scheduledTimeouts, scheduledRafs, putImageCalls, sentSockets, stats, context } = createModuleHarness("en");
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

        const rows = 41;
        const cols = 41;
        const bbox = [284, 523, 324, 563];
        const blobAt = (cr, cc) => (r, c) => {
            const d2 = (r - cr) ** 2 + (c - cc) ** 2;
            return d2 <= 25 ? Math.round(40 * Math.exp(-d2 / 10)) : 0;
        };

        const baseMs = Date.UTC(2026, 11, 13, 10, 0, 0);
        mod.pendingRadarGrid = {
            bbox,
            rows,
            cols,
            scale: 1,
            frames: [
                { timestamp: new Date(baseMs - 5 * 60000).toISOString(), mins: -5, b64: makeByteRleBase64(rows, cols, blobAt(20, 20)) },
                { timestamp: new Date(baseMs).toISOString(), mins: 0, b64: makeByteRleBase64(rows, cols, blobAt(19, 22)) },
                { timestamp: new Date(baseMs + 5 * 60000).toISOString(), mins: 5, b64: makeByteRleBase64(rows, cols, blobAt(18, 24)) }
            ]
        };

        mod.applyRadarUpdate();

        // Native OSM basemap tiles created with custom URL, opacity, and fair-use attributes
        const tileLayer = mod.domRefs.map.children[0];
        assert.ok(tileLayer && tileLayer.className.includes("osmdark-map"));
        assert.equal(tileLayer.style.opacity, "0.55");
        assert.ok(tileLayer.children.length >= 4);
        assert.match(tileLayer.children[0].src, /^https:\/\/custom\.tiles\.example\/9\/\d+\/\d+\.png$/);
        assert.equal(tileLayer.children[0].referrerPolicy, "no-referrer-when-downgrade");

        // Projection accuracy for Hamburg center (absCol 542.765, absRow 304.388)
        const r = mod.renderer;
        const centerIdx = Math.floor(r.canvasHeight / 2) * r.canvasWidth + Math.floor(r.canvasWidth / 2);
        assert.ok(Math.abs(r.pixelToCol[centerIdx] - (542.765 - bbox[1])) < 0.5);
        assert.ok(Math.abs(r.pixelToRow[centerIdx] - (304.388 - bbox[0])) < 0.5);

        // Sub-pixel motion advection vector detected (~+2 cols, ~-1 row)
        assert.ok(Math.abs(r.motionVectors[0].dx - 2) < 0.15, `Expected dx ~2, got ${r.motionVectors[0].dx}`);
        assert.ok(Math.abs(r.motionVectors[0].dy - (-1)) < 0.15, `Expected dy ~-1, got ${r.motionVectors[0].dy}`);

        // Scale-invariant motion tracking: light rain (0.24 mm/h) moving +4 cells/frame must NOT collapse to 0
        const lightRen = new context.MMMRainRadarDWD.RadarCanvasRenderer({
            lat: 53.5511, lon: 9.9937, zoomLevel: 9, width: "350px", height: "350px",
            radarOpacity: 0.7, cloudBlur: 6, smoothAnimation: true
        });
        const lSize = 40;
        const lightFrameA = makeByteRleBase64(lSize, lSize, (rr, cc) => (Math.hypot(rr - 20, cc - 14) <= 4 ? 2 : 0));
        const lightFrameB = makeByteRleBase64(lSize, lSize, (rr, cc) => (Math.hypot(rr - 20, cc - 18) <= 4 ? 2 : 0));
        lightRen.ingestGrid({
            bbox: [284, 523, 284 + lSize - 1, 523 + lSize - 1],
            rows: lSize,
            cols: lSize,
            scale: 1,
            frames: [
                { timestamp: new Date(baseMs).toISOString(), mins: 0, b64: lightFrameA },
                { timestamp: new Date(baseMs + 5 * 60000).toISOString(), mins: 5, b64: lightFrameB }
            ]
        }, mod.domRefs.canvas, mod.domRefs.map);
        assert.ok(Math.abs(lightRen.motionVectors[0].dx - 4) < 0.25, `Light rain dx should track ~4, got ${lightRen.motionVectors[0].dx}`);
        assert.ok(Math.abs(lightRen.motionVectors[0].dy) < 0.25, `Light rain dy should track ~0, got ${lightRen.motionVectors[0].dy}`);

        // Missing DWD 5-min slot (10-min gap) normalizes velocity before temporal smoothing
        const gapRen = new context.MMMRainRadarDWD.RadarCanvasRenderer({
            lat: 53.5511, lon: 9.9937, zoomLevel: 9, width: "350px", height: "350px",
            radarOpacity: 0.72, cloudBlur: 0, smoothAnimation: true
        });
        gapRen.ingestGrid({
            bbox: [284, 523, 284 + lSize - 1, 523 + lSize - 1],
            rows: lSize,
            cols: lSize,
            scale: 1,
            frames: [
                { timestamp: new Date(baseMs).toISOString(), mins: 0, b64: makeByteRleBase64(lSize, lSize, (rr, cc) => (Math.hypot(rr - 20, cc - 10) <= 4 ? 10 : 0)) },
                { timestamp: new Date(baseMs + 5 * 60000).toISOString(), mins: 5, b64: makeByteRleBase64(lSize, lSize, (rr, cc) => (Math.hypot(rr - 20, cc - 12) <= 4 ? 10 : 0)) },
                { timestamp: new Date(baseMs + 15 * 60000).toISOString(), mins: 15, b64: makeByteRleBase64(lSize, lSize, (rr, cc) => (Math.hypot(rr - 20, cc - 16) <= 4 ? 10 : 0)) },
                { timestamp: new Date(baseMs + 20 * 60000).toISOString(), mins: 20, b64: makeByteRleBase64(lSize, lSize, (rr, cc) => (Math.hypot(rr - 20, cc - 18) <= 4 ? 10 : 0)) }
            ]
        }, mod.domRefs.canvas, mod.domRefs.map);
        assert.ok(Math.abs(gapRen.motionVectors[0].dx - 2) < 0.2, `5-min pair before gap should stay ~2, got ${gapRen.motionVectors[0].dx}`);
        assert.ok(Math.abs(gapRen.motionVectors[1].dx - 4) < 0.3, `10-min gap pair should stay ~4, got ${gapRen.motionVectors[1].dx}`);
        assert.ok(Math.abs(gapRen.motionVectors[2].dx - 2) < 0.2, `5-min pair after gap should stay ~2, got ${gapRen.motionVectors[2].dx}`);

        // Canvas rendered non-empty colored pixels inside rain blob + transparent sky outside, with dirty-rect upload
        assert.ok(putImageCalls.length >= 1);
        const firstUpload = putImageCalls[0];
        const data = firstUpload.imgData.data;
        let colored = 0;
        let transparent = 0;
        for (let i = 3; i < data.length; i += 4) {
            if (data[i] > 0) colored++;
            else transparent++;
        }
        assert.ok(colored > 50);
        assert.ok(transparent > 50);
        assert.ok(firstUpload.dw > 0 && firstUpload.dh > 0 && (firstUpload.dw < mod.domRefs.canvas.width || firstUpload.dh < mod.domRefs.canvas.height),
            "Localized rain blob should upload a tight dirty rect smaller than the full canvas");

        // Re-rendering identical progress skips redundant GPU putImageData upload completely
        const callsBeforeSame = putImageCalls.length;
        mod.renderer.renderAtProgress(0, mod.domRefs.canvas);
        assert.equal(putImageCalls.length, callsBeforeSame, "Identical frame must skip redundant putImageData");

        // Dry-frame transition clears once, then skips subsequent dry frames with 0 GPU uploads
        const dryCanvas = createFakeEl("canvas", putImageCalls);
        const dryRen = new context.MMMRainRadarDWD.RadarCanvasRenderer({
            lat: 53.5511, lon: 9.9937, zoomLevel: 9, width: "350px", height: "350px",
            radarOpacity: 0.7, cloudBlur: 0, smoothAnimation: true
        });
        const dryB64 = makeByteRleBase64(lSize, lSize, () => 0);
        dryRen.ingestGrid({
            bbox: [284, 523, 284 + lSize - 1, 523 + lSize - 1],
            rows: lSize,
            cols: lSize,
            scale: 1,
            frames: [
                { timestamp: new Date(baseMs).toISOString(), mins: 0, b64: lightFrameA },
                { timestamp: new Date(baseMs + 5 * 60000).toISOString(), mins: 5, b64: dryB64 },
                { timestamp: new Date(baseMs + 10 * 60000).toISOString(), mins: 10, b64: dryB64 }
            ]
        }, dryCanvas, mod.domRefs.map);
        const beforeDryTest = putImageCalls.length;
        dryRen.renderAtProgress(0, dryCanvas);
        assert.equal(putImageCalls.length, beforeDryTest + 1);
        dryRen.renderAtProgress(1, dryCanvas);
        assert.equal(putImageCalls.length, beforeDryTest + 2);
        assert.equal(putImageCalls[putImageCalls.length - 1].cleared, true);
        dryRen.renderAtProgress(1.5, dryCanvas);
        dryRen.renderAtProgress(2, dryCanvas);
        assert.equal(putImageCalls.length, beforeDryTest + 2, "Subsequent dry frames must perform 0 GPU uploads");

        // Smooth timer-paced loop (no 60Hz rAF spin), cancelled on suspend/PIR/screen-off, resumed on wake
        assert.equal(scheduledRafs.length, 0, "Smooth animation must not spin requestAnimationFrame at 60Hz");
        const activeTimers = scheduledTimeouts.filter(t => !t.isInterval);
        assert.ok(activeTimers.length >= 1);
        assert.equal(activeTimers[activeTimers.length - 1].delay, 67, "Default 15 FPS should schedule ~67ms ticks");
        assert.notEqual(mod.animationTimer, null);
        assert.ok(mod.domRefs.canvas.width <= 180 && mod.domRefs.canvas.height <= 180, "Internal canvas dimension should be capped at 180px");
        assert.equal(mod.domRefs.canvas.className, "rainradar-canvas", "Canvas must not apply GPU-heavy CSS filter class");

        mod.suspend();
        assert.equal(mod.animationTimer, null);
        mod.resume();
        assert.notEqual(mod.animationTimer, null);

        // PIR / monitor power notifications and document.hidden pause/resume animation cleanly
        mod.notificationReceived("USER_PRESENCE", false);
        assert.equal(mod.isScreenOff, true);
        assert.equal(mod.animationTimer, null);
        mod.notificationReceived("USER_PRESENCE", true);
        assert.equal(mod.isScreenOff, false);
        assert.notEqual(mod.animationTimer, null);

        mod.notificationReceived("SCREEN_OFF");
        assert.equal(mod.animationTimer, null);
        mod.notificationReceived("SCREEN_ON");
        assert.notEqual(mod.animationTimer, null);

        mod.notificationReceived("MONITOR_STATUS", "OFF");
        assert.equal(mod.animationTimer, null);
        mod.notificationReceived("MONITOR_STATUS", "ON");
        assert.notEqual(mod.animationTimer, null);

        context.document.hidden = true;
        context.document._listeners.visibilitychange[0]();
        assert.equal(mod.animationTimer, null);
        context.document.hidden = false;
        context.document._listeners.visibilitychange[0]();
        assert.notEqual(mod.animationTimer, null);

        // Custom animationFps scales timer interval (clamped 1..30)
        mod.config.animationFps = 10;
        mod.startAnimation(false);
        assert.equal(scheduledTimeouts[scheduledTimeouts.length - 1].delay, 100);
        mod.config.animationFps = 60;
        mod.startAnimation(false);
        assert.equal(scheduledTimeouts[scheduledTimeouts.length - 1].delay, 33);
        mod.config.animationFps = 15;

        // CLIENT_DEBUG telemetry is silent unless logLevel === "DEBUG"
        assert.equal(sentSockets.filter(s => s.n === "CLIENT_DEBUG").length, 0);
        mod.config.logLevel = "DEBUG";
        mod.renderFrameAt(0.25);
        // Repeated unchanged USER_PRESENCE:true must NOT spam DEBUG logs
        const countBeforeNoopPir = sentSockets.filter(s => s.n === "CLIENT_DEBUG").length;
        mod.notificationReceived("USER_PRESENCE", true);
        mod.notificationReceived("USER_PRESENCE", true);
        assert.equal(sentSockets.filter(s => s.n === "CLIENT_DEBUG").length, countBeforeNoopPir, "Unchanged USER_PRESENCE:true must not spam DEBUG logs");
        mod.notificationReceived("USER_PRESENCE", false);
        mod.notificationReceived("MMM_PIR_CUSTOM", { active: false });
        const debugMsgs = sentSockets.filter(s => s.n === "CLIENT_DEBUG").map(s => s.p.message);
        assert.ok(debugMsgs.some(m => m.includes("[Perf]") && m.includes("gpuUploads=")), "Pause should flush [Perf] telemetry in DEBUG mode");
        assert.ok(debugMsgs.some(m => m.includes("[PIR]") && m.includes("USER_PRESENCE")), "State-changing PIR notification should log in DEBUG mode");
        assert.ok(debugMsgs.some(m => m.includes("[PIR]") && m.includes("MMM_PIR_CUSTOM") && m.includes("handled=false")), "Unknown PIR-like notification should still be visible in DEBUG mode");
        mod.notificationReceived("USER_PRESENCE", true);
        mod.config.logLevel = "NONE";

        // Value-space Gaussian smoothing check
        const raw = new Float32Array(25);
        raw[12] = 10.0;
        assert.strictEqual(context.MMMRainRadarDWD.smoothGridInValueSpace(raw, 5, 5, 0), raw);
        const smoothed = context.MMMRainRadarDWD.smoothGridInValueSpace(raw, 5, 5, 12);
        assert.ok(smoothed[12] < 10.0 && smoothed[11] > 0);

        // Hide cleans up ResizeObserver, renderer, tiles, and timers
        mod.socketNotificationReceived("SHOW_RADAR", { instanceId: mod.identifier, show: false });
        assert.equal(stats.observerDisconnected, 1);
        assert.equal(mod.renderer, null);
        assert.equal(mod.animationTimer, null);
    });

    it("supports discrete stepping with loopEndDelay when smoothAnimation is false and hides footer when unused", () => {
        const { mod, scheduledTimeouts } = createModuleHarness("en");
        mod.config = {
            logLevel: "NONE",
            smoothAnimation: false,
            frameStep: 10,
            animationSpeed: 1000,
            loopEndDelay: 1500,
            showRainChart: false,
            showLegend: true,
            legendPosition: "right"
        };
        mod.start();
        mod.showRadar = true;
        mod.updateDom();

        assert.equal(mod.domRefs.footer.style.display, "none");
        assert.ok(mod.domRefs.legend.className.includes("legend-pos-right"));
        assert.equal(mod.domRefs.legend.children[0], mod.domRefs.legendHeavy);
        assert.equal(mod.domRefs.legend.children[1].className, "legend-bar");
        assert.equal(mod.domRefs.legend.children[2], mod.domRefs.legendLight);

        const baseMs = Date.UTC(2026, 11, 13, 10, 0, 0);
        const emptyB64 = Buffer.from([0, 9]).toString("base64");
        mod.pendingRadarGrid = {
            bbox: [303, 542, 305, 544],
            rows: 3,
            cols: 3,
            scale: 1,
            frames: [
                { timestamp: new Date(baseMs - 10 * 60000).toISOString(), mins: -10, b64: emptyB64 },
                { timestamp: new Date(baseMs - 5 * 60000).toISOString(), mins: -5, b64: emptyB64 },
                { timestamp: new Date(baseMs).toISOString(), mins: 0, b64: emptyB64 },
                { timestamp: new Date(baseMs + 5 * 60000).toISOString(), mins: 5, b64: emptyB64 },
                { timestamp: new Date(baseMs + 10 * 60000).toISOString(), mins: 10, b64: emptyB64 }
            ]
        };
        mod.applyRadarUpdate();

        assert.equal(mod.renderer.radarFrames.length, 3);
        assert.equal(scheduledTimeouts[0].delay, 1000);
        scheduledTimeouts[0].fn();
        assert.equal(scheduledTimeouts[1].delay, 1000);
        scheduledTimeouts[1].fn();
        assert.equal(scheduledTimeouts[2].delay, 2500);
    });

    it("supports darkMode true (default inverted mirror map) and darkMode false (bright full-color dashboard map)", () => {
        // Dark mode default -> .rainradar-dark, .osmdark-map, auto opacity 0.4
        const { mod: darkMod } = createModuleHarness("en");
        darkMod.config = { logLevel: "NONE" };
        darkMod.start();
        darkMod.showRadar = true;
        darkMod.updateDom();
        darkMod.initBasemapAndObserver();

        assert.ok(darkMod.domRefs.wrapper.classList.contains("rainradar-dark"));
        const darkTiles = darkMod.domRefs.map.children[0];
        assert.ok(darkTiles.className.includes("osmdark-map"));
        assert.equal(darkTiles.style.opacity, "0.4");

        // Bright / Dashboard mode -> .rainradar-light, no .osmdark-map, auto opacity 1.0
        const { mod: lightMod } = createModuleHarness("en");
        lightMod.config = { logLevel: "NONE", darkMode: false };
        lightMod.start();
        lightMod.showRadar = true;
        lightMod.updateDom();
        lightMod.initBasemapAndObserver();

        assert.ok(lightMod.domRefs.wrapper.classList.contains("rainradar-light"));
        const lightTiles = lightMod.domRefs.map.children[0];
        assert.ok(!lightTiles.className.includes("osmdark-map"));
        assert.equal(lightTiles.style.opacity, "1");
    });

    it("handles {s} tile subdomains, external getDom recovery, minute-aligned timeline, single-frame idle, and gridScale offset", () => {
        const { mod, scheduledTimeouts, scheduledRafs, stats } = createModuleHarness("en");
        mod.config = {
            logLevel: "NONE",
            lat: 53.5511,
            lon: 9.9937,
            zoomLevel: 9,
            mapTileUrl: "https://{s}.tiles.example/{z}/{x}/{y}.png",
            smoothAnimation: false,
            frameStep: 10
        };
        mod.start();
        mod.showRadar = true;
        mod.updateDom();

        const baseMs = Date.UTC(2026, 11, 13, 10, 0, 0);
        const emptyB64 = Buffer.from([0, 9]).toString("base64");

        // Single-frame grid must render once and NOT schedule any repeating timer/rAF
        mod.pendingRadarGrid = {
            bbox: [300, 540, 311, 551],
            rows: 3,
            cols: 3,
            scale: 4,
            frames: [{ timestamp: new Date(baseMs).toISOString(), mins: 0, b64: emptyB64 }]
        };
        mod.applyRadarUpdate();
        assert.equal(mod.animationTimer, null);
        assert.equal(scheduledRafs.length, 0);

        // {s} subdomain replaced, crossOrigin not forced, and broken tiles hide cleanly on error
        const tileImg = mod.domRefs.map.children[0].children[0];
        assert.match(tileImg.src, /^https:\/\/[abc]\.tiles\.example\/9\/\d+\/\d+\.png$/);
        assert.equal(tileImg.crossOrigin, "");
        assert.equal(tileImg._listeners.error.length, 1);
        tileImg._listeners.error[0]();
        assert.equal(tileImg.style.visibility, "hidden");

        // gridScale=4 applies (scale - 1) * 0.5 = 1.5 block-center offset
        const r = mod.renderer;
        const centerIdx = Math.floor(r.canvasHeight / 2) * r.canvasWidth + Math.floor(r.canvasWidth / 2);
        const expectedCol = (542.765 - 540 - 1.5) / 4;
        const expectedRow = (304.388 - 300 - 1.5) / 4;
        assert.ok(Math.abs(r.pixelToCol[centerIdx] - expectedCol) < 0.15);
        assert.ok(Math.abs(r.pixelToRow[centerIdx] - expectedRow) < 0.15);

        // Minute-aligned timeline matches NOW marker even with asymmetric frame steps [-15, -10, 0, 10, 20]
        r.radarFrames = [-15, -10, 0, 10, 20].map(m => ({
            time: new Date(baseMs + m * 60000),
            mins: m,
            grid: new Float32Array(9)
        }));
        mod.updateTimeline(2); // frame index 2 is mins === 0
        const expectedScale = (parseFloat(mod.domRefs.timelineNow.style.left) / 100).toFixed(3);
        assert.equal(mod.domRefs.timelineProgress.style.transform, `scaleX(${expectedScale})`);

        // External getDom() while radar is visible disconnects old observer, resets flag, and recovers cleanly
        const prevMapEl = mod.domRefs.map;
        const timersBefore = scheduledTimeouts.length;
        mod.updateDom();
        assert.notEqual(mod.domRefs.map, prevMapEl);
        assert.equal(stats.observerDisconnected, 1);
        assert.equal(mod.basemapInitialized, false);
        assert.ok(scheduledTimeouts.length > timersBefore);
        scheduledTimeouts[scheduledTimeouts.length - 1].fn();
        assert.equal(mod.basemapInitialized, true);
        assert.ok(mod.domRefs.map.children.length === 1);
        assert.equal(scheduledRafs.length, 0);
        mod.stopAnimation();
        mod.clearDomCheckTimer();
    });

    it("guards against backwards clock jumps, odd frameStep, unclamped zoom/radius, empty mapOpacity, and non-string logLevel", () => {
        const { mod, scheduledTimeouts, context } = createModuleHarness("en");
        // Disable rAF in sandbox to exercise setTimeout fallback & backwards clock guard
        let fakeNow = 10000;
        context.requestAnimationFrame = undefined;
        context.performance = { now: () => fakeNow };

        mod.config = {
            logLevel: 2,
            lat: 53.5511,
            lon: 9.9937,
            zoomLevel: 25,
            width: "25rem",
            height: "100%",
            mapOpacity: "",
            rainSearchRadius: 120,
            smoothAnimation: true,
            frameStep: 12
        };
        assert.doesNotThrow(() => mod.start());
        mod.showRadar = true;
        mod.currentPrecipType = "rain";
        mod.rainSummary = { isNearbyOnly: true, isOngoing: true, startsInMin: 0, durationMin: 0, continuesBeyondForecast: false };
        mod.updateDom();

        // Clamped radius in nearby countdown (max 50 km) and empty mapOpacity falls back to 0.4
        assert.equal(mod.formatCountdownText(), "Rain nearby (≤50 km)");
        assert.equal(context.MMMRainRadarDWD.clampOpacity("", 0.4), 0.4);

        const baseMs = Date.UTC(2026, 11, 13, 10, 0, 0);
        const emptyB64 = Buffer.from([0, 9]).toString("base64");
        mod.pendingRadarGrid = {
            bbox: [303, 542, 305, 544],
            rows: 3,
            cols: 3,
            scale: 1,
            frames: [0, 5, 10, 15, 20].map(m => ({
                timestamp: new Date(baseMs + m * 60000).toISOString(),
                mins: m,
                b64: emptyB64
            }))
        };
        mod.applyRadarUpdate();

        // Simulate early timer firing (+10ms < 55ms) and backwards clock jump (-5000ms) -> must stay alive and reschedule
        const firstTimer = scheduledTimeouts[scheduledTimeouts.length - 1];
        fakeNow = 10010;
        firstTimer.fn();
        assert.notEqual(mod.animationTimer, null, "Early setTimeout tick must reschedule instead of freezing");

        const secondTimer = scheduledTimeouts[scheduledTimeouts.length - 1];
        fakeNow = 5000;
        secondTimer.fn();
        assert.notEqual(mod.animationTimer, null, "Backwards clock jump must reschedule instead of freezing");
        mod.stopAnimation();

        // Discrete mode rounds odd frameStep=12 to 10-min multiples (0, 10, 20 -> 3 frames)
        const discreteRenderer = new context.MMMRainRadarDWD.RadarCanvasRenderer({
            ...mod.config,
            smoothAnimation: false,
            frameStep: 12
        });
        discreteRenderer.ingestGrid(
            {
                bbox: [303, 542, 305, 544],
                rows: 3,
                cols: 3,
                scale: 1,
                frames: [0, 5, 10, 15, 20].map(m => ({
                    timestamp: new Date(baseMs + m * 60000).toISOString(),
                    mins: m,
                    b64: emptyB64
                }))
            },
            mod.domRefs.canvas,
            mod.domRefs.map
        );
        assert.deepEqual(discreteRenderer.radarFrames.map(f => f.mins), [0, 10, 20]);
    });

    it("skips redundant updateDom when already hidden, ignores unchanged/hidden ResizeObserver callbacks, and clamps timer bounds", async () => {
        const { mod, scheduledTimeouts, stats, context } = createModuleHarness("en");
        mod.config = {
            logLevel: "NONE",
            smoothAnimation: false,
            animationSpeed: 999999999999,
            loopEndDelay: 999999999999
        };
        mod.start();

        // Repeated show:false while already hidden must NOT call updateDom()
        const domCallsBefore = stats.updateDomCalls;
        mod.socketNotificationReceived("SHOW_RADAR", { instanceId: mod.identifier, show: false });
        assert.equal(stats.updateDomCalls, domCallsBefore);

        // Show radar & initialize basemap + observer
        mod.showRadar = true;
        mod.updateDom();
        mod.initBasemapAndObserver();
        const initialTileLayer = mod.domRefs.map.children[0];
        const observerCb = stats.observerCallbacks[stats.observerCallbacks.length - 1];

        // 1) Initial W3C ResizeObserver callback with unchanged size -> ignored (keeps existing tiles)
        observerCb();
        assert.strictEqual(mod.domRefs.map.children[0], initialTileLayer);

        // 2) Hidden/0x0 size or suspended -> ignored
        mod.domRefs.map.clientWidth = 0;
        observerCb();
        assert.strictEqual(mod.domRefs.map.children[0], initialTileLayer);

        mod.domRefs.map.clientWidth = 420;
        mod.suspend();
        observerCb();
        assert.strictEqual(mod.domRefs.map.children[0], initialTileLayer);

        // 3) Real resize while visible -> re-renders tiles
        mod.resume();
        observerCb();
        assert.notStrictEqual(mod.domRefs.map.children[0], initialTileLayer);

        // 4) Extreme animationSpeed / loopEndDelay clamped to 60s max (no 32-bit timer overflow)
        const baseMs = Date.UTC(2026, 11, 13, 10, 0, 0);
        const emptyB64 = Buffer.from([0, 9]).toString("base64");
        mod.pendingRadarGrid = {
            bbox: [303, 542, 305, 544],
            rows: 3,
            cols: 3,
            scale: 1,
            frames: [
                { timestamp: new Date(baseMs).toISOString(), mins: 0, b64: emptyB64 },
                { timestamp: new Date(baseMs + 10 * 60000).toISOString(), mins: 10, b64: emptyB64 }
            ]
        };
        mod.applyRadarUpdate();
        assert.equal(scheduledTimeouts[scheduledTimeouts.length - 1].delay, 60000);
        // 5) Numeric width/height get "px" unit, animationSpeed:0 clamps to min 200ms (not 2000ms), and stale loadCustomTranslations resolves safely
        mod.config.width = 400;
        mod.config.height = 360;
        mod.updateDom();
        assert.equal(mod.domRefs.wrapper.style.width, "400px");
        assert.equal(mod.domRefs.wrapper.style.height, "360px");
        mod.config.animationSpeed = 0;
        scheduledTimeouts.length = 0;
        mod.animProgress = 0;
        mod.scheduleNextFrame();
        assert.equal(scheduledTimeouts[scheduledTimeouts.length - 1].delay, 200);
        mod.stopAnimation();

        // Stale async loadCustomTranslations must not overwrite a newer language call
        let resolveSlowLang;
        const slowLangPromise = new Promise(resolve => { resolveSlowLang = resolve; });
        const origFetch = context.fetch;
        let fetchIdx = 0;
        context.fetch = async (url) => {
            if (++fetchIdx === 1) {
                await slowLangPromise;
                return { ok: true, json: async () => ({ NOW: "STALE_DE" }) };
            }
            return origFetch(url);
        };
        mod.config.language = "de";
        const firstLoad = mod.loadCustomTranslations();
        mod.config.language = "auto";
        await mod.loadCustomTranslations();
        resolveSlowLang();
        await firstLoad;
        assert.equal(mod.customTranslations, null);
        context.fetch = origFetch;
    });

    it("enforces tile URL schemes, prototype-safe lookups, markerSymbol sanitization, and defensive ingestGrid bounds", async () => {
        const { mod, logs, context } = createModuleHarness("en");
        const lib = context.MMMRainRadarDWD;

        // 1) mapTileUrl only allows http(s), blocking file://, javascript:, data:, and non-strings
        assert.equal(lib.sanitizeTileUrlTemplate("file:///etc/passwd"), lib.DEFAULT_MAP_TILE_URL);
        assert.equal(lib.sanitizeTileUrlTemplate("javascript:alert(1)"), lib.DEFAULT_MAP_TILE_URL);
        assert.equal(lib.sanitizeTileUrlTemplate("data:image/png;base64,AA=="), lib.DEFAULT_MAP_TILE_URL);
        assert.equal(lib.sanitizeTileUrlTemplate(12345), lib.DEFAULT_MAP_TILE_URL);
        assert.equal(lib.sanitizeTileUrlTemplate("https://tiles.example/{z}/{x}/{y}.png"), "https://tiles.example/{z}/{x}/{y}.png");

        // 2) Prototype keys (toString/constructor) never match lookup tables; unsafe markerSymbol is sanitized
        mod.config = {
            logLevel: "ERROR",
            language: "toString",
            markerSymbol: 'fa-home" onclick="evil()'
        };
        mod.start();
        await mod.loadCustomTranslations();
        assert.ok(logs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("Unsupported module language")));

        mod.showRadar = true;
        mod.currentPrecipType = "constructor";
        assert.equal(mod.getPrecipNoun(), "Rain");
        mod.updateDom();
        const markerEl = mod.domRefs.mapStage.children.find(c => c.className === "rainradar-marker");
        assert.equal(markerEl.children[0].className, "fas fa-home");

        // 3) ingestGrid rejects out-of-bounds dimensions and invalid timestamps WITHOUT corrupting existing valid grid state
        const renderer = new lib.RadarCanvasRenderer(mod.config);
        renderer.ingestGrid(
            { bbox: [303, 542, 305, 544], rows: 3, cols: 3, scale: 1, frames: [{ timestamp: new Date().toISOString(), mins: 0, b64: "AAk=" }] },
            mod.domRefs.canvas,
            mod.domRefs.map
        );
        assert.equal(renderer.ingestGrid({ bbox: [0, 0, 1, 1], rows: -1, cols: 3, frames: [{ timestamp: new Date().toISOString(), mins: 0, b64: "" }] }, mod.domRefs.canvas, mod.domRefs.map), false);
        assert.equal(renderer.ingestGrid({ bbox: [0, 0, 1, 1], rows: 99999, cols: 3, frames: [{ timestamp: new Date().toISOString(), mins: 0, b64: "" }] }, mod.domRefs.canvas, mod.domRefs.map), false);
        assert.equal(renderer.ingestGrid({ bbox: [0, 0, 9, 9], rows: 10, cols: 10, frames: [{ timestamp: "not-a-date", mins: 0, b64: "" }] }, mod.domRefs.canvas, mod.domRefs.map), false);
        assert.equal(renderer.gridRows, 3, "Rejected grid must not overwrite existing valid gridRows");
        assert.equal(renderer.gridCols, 3, "Rejected grid must not overwrite existing valid gridCols");
        assert.deepEqual(renderer.radarBbox, [303, 542, 305, 544]);
        assert.doesNotThrow(() => lib.decodeByteRleToMmH("!!!invalid-base64!!!", 9));
    });

    it("survives fuzzing with NaN, Infinity, extreme dimensions, and preserves MagicMirror CSS alignment/tile guards", () => {
        const cssSource = fs.readFileSync(path.join(repoRoot, "MMM-RainRadarDWD.css"), "utf8");
        assert.match(cssSource, /\.rainradar-wrapper[\s\S]*?display:\s*flex;/);
        assert.match(cssSource, /\.region\.center\s+\.rainradar-wrapper[\s\S]*?margin-left:\s*auto;/);
        assert.match(cssSource, /\.region\.right\s+\.rainradar-wrapper[\s\S]*?margin-left:\s*auto;/);
        assert.match(cssSource, /\.rainradar-wrapper[\s\S]*?text-align:\s*left;/);
        assert.match(cssSource, /\.rainradar-tile[\s\S]*?max-width:\s*none;/);

        const { mod, context } = createModuleHarness("en");
        const lib = context.MMMRainRadarDWD;
        const extremeVals = [undefined, null, false, true, 0, -1, 999999999999, NaN, Infinity, -Infinity, "", "abc", "toString", [], {}];

        for (const v of extremeVals) {
            const tileCount = lib.renderOsmBasemap(
                { clientWidth: 0, clientHeight: 0, replaceChildren() {} },
                { lat: v, lon: v, zoomLevel: v, width: v, height: v, mapOpacity: v, darkMode: v, mapTileUrl: v }
            );
            assert.ok(tileCount <= 100, `Tile count exceeded cap for ${String(v)}: ${tileCount}`);

            mod.config = Object.assign({}, mod.defaults, {
                lat: v, lon: v, zoomLevel: v, width: v, height: v, cloudBlur: v,
                mapOpacity: v, radarOpacity: v, mapTileUrl: v, logLevel: "NONE", rainSearchRadius: v
            });
            mod.start();
            mod.showRadar = true;
            mod.updateDom();
            const ren = new lib.RadarCanvasRenderer(mod.config);
            ren.ingestGrid(
                { bbox: [303, 542, 305, 544], rows: 3, cols: 3, scale: v, frames: [{ timestamp: new Date().toISOString(), mins: 0, b64: "AAk=" }] },
                mod.domRefs.canvas,
                mod.domRefs.map
            );
            assert.ok(ren.pixelToCol && Number.isFinite(ren.pixelToCol[0]), `pixelToCol[0] must remain finite for scale=${String(v)}`);
            assert.doesNotThrow(() => ren.renderAtProgress(v, mod.domRefs.canvas));
            mod.renderer = ren;
            assert.doesNotThrow(() => mod.updateTimeline(v));
        }

        // Hostile SHOW_RADAR payloads: null entries, 500-bar DOM flood, NaN countdown, inverted bbox, NaN mins
        mod.config = Object.assign({}, mod.defaults, { logLevel: "NONE" });
        mod.start();
        mod.socketNotificationReceived("SHOW_RADAR", {
            instanceId: mod.identifier,
            show: true,
            rainSummary: { isNearbyOnly: false, startsInMin: NaN, durationMin: undefined },
            rainTimeline: [null, ...Array.from({ length: 500 }, () => ({ rateMmH: 1 }))],
            radarGrid: {
                bbox: [305, 544, 303, 542],
                rows: 3,
                cols: 3,
                frames: [
                    { timestamp: new Date().toISOString(), mins: NaN, b64: "AAk=" },
                    { timestamp: new Date().toISOString(), mins: 0, b64: "AAk=" }
                ]
            }
        });
        mod.applyRadarUpdate();
        mod.updateRainChart();
        assert.equal(mod.formatCountdownText(), "");
        assert.ok(mod.domRefs.sparkline.children[0].children.length <= 48);
        assert.equal(mod.renderer.radarBbox, null);
        assert.equal(mod.renderer.radarFrames.length, 0, "Inverted bbox payload must be rejected atomically");

        // With valid bbox, NaN-mins frames are filtered out while valid frames load cleanly
        mod.pendingRadarGrid = {
            bbox: [303, 542, 305, 544],
            rows: 3,
            cols: 3,
            frames: [
                { timestamp: new Date().toISOString(), mins: NaN, b64: "AAk=" },
                { timestamp: new Date().toISOString(), mins: 0, b64: "AAk=" }
            ]
        };
        mod.applyRadarUpdate();
        assert.equal(mod.renderer.radarFrames.length, 1);
        mod.stopAnimation();
        mod.clearDomCheckTimer();
    });

    it("renders compact outage notice when hidden, inline warning when visible, transitions stale map, and clears on recovery", () => {
        const { mod, stats } = createModuleHarness("de");
        mod.config = { logLevel: "NONE", alwaysVisible: false, showErrorStatus: true };
        mod.start();

        // 1) Hidden + RADAR_ERROR -> renders compact localized German error box without map border
        mod.config.border = "2px solid #fff";
        mod.socketNotificationReceived("RADAR_ERROR", {
            instanceId: mod.identifier,
            code: "API_HTTP",
            status: 502,
            isStale: true
        });
        assert.ok(mod.domRefs.errorBox);
        assert.equal(mod.domRefs.wrapper.style.border, "none");
        assert.equal(mod.domRefs.errorTitle.textContent, "Regenradar: Keine aktuellen Daten");
        assert.equal(mod.domRefs.errorReason.textContent, "Bright Sky API-Fehler (HTTP 502)");

        // 2) Subsequent error reason update edits text in place without full updateDom rebuild
        const domCallsBeforeUpdate = stats.updateDomCalls;
        mod.socketNotificationReceived("RADAR_ERROR", {
            instanceId: mod.identifier,
            code: "TIMEOUT",
            status: null,
            isStale: true
        });
        assert.equal(stats.updateDomCalls, domCallsBeforeUpdate);
        assert.equal(mod.domRefs.errorReason.textContent, "API-Zeitüberschreitung (Timeout)");

        // 3) API recovers & dry (SHOW_RADAR show:false) -> clears error and hides module cleanly
        mod.socketNotificationReceived("SHOW_RADAR", { instanceId: mod.identifier, show: false });
        assert.equal(mod.radarError, null);
        assert.equal(mod.domRefs.errorBox, undefined);
        assert.equal(mod.lastDom.style.display, "none");

        // 4) Visible radar + non-stale error -> keeps radar visible with inline amber warning row
        const baseMs = Date.UTC(2026, 11, 13, 10, 0, 0);
        mod.socketNotificationReceived("SHOW_RADAR", {
            instanceId: mod.identifier,
            show: true,
            radarGrid: { bbox: [303, 542, 305, 544], rows: 3, cols: 3, scale: 1, frames: [{ timestamp: new Date(baseMs).toISOString(), mins: 0, b64: "AAk=" }] }
        });
        mod.clearDomCheckTimer();
        mod.applyRadarUpdate();
        mod.socketNotificationReceived("RADAR_ERROR", {
            instanceId: mod.identifier,
            code: "NETWORK",
            status: null,
            isStale: false
        });
        assert.equal(mod.showRadar, true);
        assert.ok(mod.domRefs.wrapper.classList.contains("has-error"));
        const inlineWarn = mod.domRefs.time.children.find(c => c.className === "rainradar-error-inline");
        assert.ok(inlineWarn && inlineWarn.textContent.includes("Keine Netzwerkverbindung"));

        // 5) Once outage becomes stale (>30m) with alwaysVisible:false -> transitions cleanly to compact error box
        mod.socketNotificationReceived("RADAR_ERROR", {
            instanceId: mod.identifier,
            code: "NO_DATA",
            status: null,
            isStale: true
        });
        assert.equal(mod.showRadar, false);
        assert.ok(mod.domRefs.errorBox);
        assert.equal(mod.domRefs.errorReason.textContent, "Keine DWD-Radardaten verfügbar");

        // 6) Visible radar still in loading state (0 frames) surfaces RADAR_ERROR and survives refreshTranslatedLabels & getDom
        const { mod: loadingMod, logs: loadingLogs } = createModuleHarness("de");
        loadingMod.config = { logLevel: "ERROR", alwaysVisible: true, showErrorStatus: true };
        loadingMod.start();
        loadingMod.showRadar = true;
        loadingMod.updateDom();
        loadingMod.socketNotificationReceived("RADAR_ERROR", {
            instanceId: loadingMod.identifier,
            code: "API_HTTP",
            status: 500,
            isStale: true
        });
        loadingMod.refreshTranslatedLabels();
        assert.ok(loadingMod.domRefs.time.textContent.includes("Keine aktuellen Daten"));
        assert.ok(loadingMod.domRefs.time.textContent.includes("HTTP 500"));
        loadingMod.updateDom();
        assert.ok(loadingMod.domRefs.time.textContent.includes("Keine aktuellen Daten"));

        // Detached DOM guard: applyRadarUpdate waits for DOM attachment instead of initializing on detached element
        loadingMod.domRefs.map.isConnected = false;
        loadingMod.applyRadarUpdate();
        assert.equal(loadingMod.basemapInitialized, false);
        assert.ok(loadingMod.domCheckTimer);
        loadingMod.clearDomCheckTimer();
        loadingMod.domRefs.map.isConnected = true;

        // Invalid bbox grid is rejected atomically by ingestGrid and logs an ERROR
        loadingMod.pendingRadarGrid = {
            bbox: null,
            rows: 3,
            cols: 3,
            frames: [{ timestamp: new Date(baseMs).toISOString(), mins: 0, b64: "AAk=" }]
        };
        loadingMod.applyRadarUpdate();
        assert.equal(loadingMod.renderer.radarFrames.length, 0);
        assert.ok(loadingLogs.some(([lvl, msg]) => lvl === "ERROR" && msg.includes("Rejected invalid radar grid")));

        // Resize occurring while suspended is detected and applied on resume()
        loadingMod.pendingRadarGrid = {
            bbox: [303, 542, 305, 544],
            rows: 3,
            cols: 3,
            frames: [{ timestamp: new Date(baseMs).toISOString(), mins: 0, b64: "AAk=" }]
        };
        loadingMod.applyRadarUpdate();
        const prevCanvasH = loadingMod.renderer.canvasHeight;
        loadingMod.suspend();
        loadingMod.domRefs.map.clientHeight = 200;
        loadingMod.resume();
        assert.equal(loadingMod.lastMapHeight, 200);
        assert.notEqual(loadingMod.renderer.canvasHeight, prevCanvasH);

        // External getDom() while visible stops active animation and resets tracked size/frame state
        loadingMod.getDom();
        assert.equal(loadingMod.basemapInitialized, false);
        assert.equal(loadingMod.lastMapWidth, 0);
        assert.equal(loadingMod.lastDisplayedFrameIdx, -1);
        assert.equal(loadingMod.animationTimer, null);
        loadingMod.clearDomCheckTimer();
        loadingMod.stopAnimation();

        // 7) OUT_OF_COVERAGE error displays localized coverage notice immediately
        const { mod: nycMod } = createModuleHarness("de");
        nycMod.config = { logLevel: "NONE", locationLabel: "New York", showErrorStatus: true };
        nycMod.start();
        nycMod.socketNotificationReceived("RADAR_ERROR", {
            instanceId: nycMod.identifier,
            code: "OUT_OF_COVERAGE",
            status: null,
            isStale: true
        });
        assert.equal(nycMod.domRefs.errorTitle.textContent, "Regenradar (New York): Keine aktuellen Daten");
        assert.equal(nycMod.domRefs.errorReason.textContent, "Standort außerhalb der DWD-Radar-Abdeckung");

        // 8) showErrorStatus: false suppresses RADAR_ERROR completely
        const { mod: silentMod } = createModuleHarness("en");
        silentMod.config = { logLevel: "NONE", showErrorStatus: false };
        silentMod.start();
        silentMod.socketNotificationReceived("RADAR_ERROR", {
            instanceId: silentMod.identifier,
            code: "API_HTTP",
            status: 500,
            isStale: true
        });
        assert.equal(silentMod.radarError, null);
    });

    it("supports sparkline cursor sync, DWD alert badges, search radius ring, locationLabel, nowFrameDelay, and chartOnly mode", () => {
        // 1) Map mode with locationLabel, showSearchRadius, showAlerts, nowFrameDelay, and live sparkline cursor
        const { mod, scheduledTimeouts, context } = createModuleHarness("de");
        let fakeNow = 10000;
        context.performance = { now: () => fakeNow };
        mod.config = {
            logLevel: "NONE",
            locationLabel: "Zuhause",
            rainSearchRadius: 5,
            showSearchRadius: true,
            showAlerts: true,
            nowFrameDelay: 800,
            smoothAnimation: true,
            animationFps: 15,
            animationSpeed: 1000,
            frameStep: 10
        };
        mod.start();

        const baseMs = Date.UTC(2026, 11, 18, 12, 0, 0);
        const emptyB64 = Buffer.from([0, 9]).toString("base64");
        mod.socketNotificationReceived("SHOW_RADAR", {
            instanceId: mod.identifier,
            show: true,
            precipType: "rain",
            activeAlert: { severity: "severe", eventDe: "STARKREGEN", eventEn: "heavy rain", count: 2 },
            rainSummary: { isOngoing: false, isNearbyOnly: false, startsInMin: 10, durationMin: 20, continuesBeyondForecast: false, peakRateMmH: 4.5 },
            rainTimeline: [
                { mins: 0, rateMmH: 0 },
                { mins: 5, rateMmH: 0.5 },
                { mins: 10, rateMmH: 4.5 }
            ],
            radarGrid: {
                bbox: [303, 542, 305, 544],
                rows: 3,
                cols: 3,
                scale: 1,
                frames: [
                    { timestamp: new Date(baseMs - 5 * 60000).toISOString(), mins: -5, b64: emptyB64 },
                    { timestamp: new Date(baseMs).toISOString(), mins: 0, b64: emptyB64 },
                    { timestamp: new Date(baseMs + 5 * 60000).toISOString(), mins: 5, b64: emptyB64 },
                    { timestamp: new Date(baseMs + 10 * 60000).toISOString(), mins: 10, b64: emptyB64 }
                ]
            }
        });
        mod.applyRadarUpdate();

        // Search radius circle rendered with positive pixel diameter
        assert.ok(mod.domRefs.searchRadius, "showSearchRadius should render dashed circle element");
        assert.ok(parseInt(mod.domRefs.searchRadius.style.width, 10) >= 8);

        // Location label and localized DWD alert badge rendered in overlay
        const overlayText = JSON.stringify(mod.domRefs.time.children);
        assert.ok(overlayText.includes("Zuhause · "));
        assert.ok(overlayText.includes("⚠ STARKREGEN (+1)"));
        assert.ok(overlayText.includes("alert-severity-severe"));

        // Live sparkline underline cursor tracks forecast bars, never raises dry bars, and clears on past frames
        mod.updateTimeline(0); // -5 min (past) -> no active bar/cursor
        assert.equal(mod.activeSparklineIdx, -1);
        mod.updateTimeline(1); // 0 min (NOW, dry bar in wet timeline) -> underline cursor yellow, dry bar NOT highlighted
        assert.equal(mod.activeSparklineIdx, 0);
        assert.equal(mod.sparklineBars[0].el.classList.contains("sparkline-bar-active"), false);
        assert.equal(mod.sparklineBars[0].cursorEl.classList.contains("sparkline-cursor-active"), true);
        assert.equal(mod.sparklineBars[0].cursorEl.classList.contains("sparkline-cursor-now"), true);
        mod.updateTimeline(2); // +5 min (wet bar) -> underline cursor green, wet bar highlighted, NOW cleared
        assert.equal(mod.activeSparklineIdx, 1);
        assert.equal(mod.sparklineBars[0].cursorEl.classList.contains("sparkline-cursor-active"), false);
        assert.equal(mod.sparklineBars[0].cursorEl.classList.contains("sparkline-cursor-now"), false);
        assert.equal(mod.sparklineBars[1].el.classList.contains("sparkline-bar-active"), true);
        assert.equal(mod.sparklineBars[1].cursorEl.classList.contains("sparkline-cursor-active"), true);
        assert.equal(mod.sparklineBars[1].cursorEl.classList.contains("sparkline-cursor-now"), false);
        mod.updateTimeline(3); // +10 min -> index 2 highlighted, index 1 cleared
        assert.equal(mod.activeSparklineIdx, 2);
        assert.equal(mod.sparklineBars[1].el.classList.contains("sparkline-bar-active"), false);
        assert.equal(mod.sparklineBars[1].cursorEl.classList.contains("sparkline-cursor-active"), false);
        assert.equal(mod.sparklineBars[2].el.classList.contains("sparkline-bar-active"), true);
        assert.equal(mod.sparklineBars[2].cursorEl.classList.contains("sparkline-cursor-active"), true);

        // Dry timeline collapses sparkline into compact status row (with distinct text for nearby-only rain)
        mod.rainSummary = null;
        mod.rainTimeline = [{ mins: 0, rateMmH: 0 }, { mins: 5, rateMmH: 0 }];
        mod.updateRainChart();
        assert.equal(mod.sparklineBars.length, 0);
        assert.equal(mod.domRefs.sparkline.children[0].className, "sparkline-dry-summary");
        assert.ok(JSON.stringify(mod.domRefs.sparkline.children[0]).includes("Kein Niederschlag erwartet"));
        assert.ok(JSON.stringify(mod.domRefs.sparkline.children[0]).includes("nächste 2 h"));

        mod.rainSummary = { isNearbyOnly: true, isOngoing: true, startsInMin: 0, durationMin: 0, continuesBeyondForecast: false };
        mod.updateRainChart();
        assert.ok(JSON.stringify(mod.domRefs.sparkline.children[0]).includes("Am Standort trocken"));

        // Restore wet timeline for remaining checks
        mod.rainSummary = { isOngoing: false, isNearbyOnly: false, startsInMin: 10, durationMin: 20, continuesBeyondForecast: false, peakRateMmH: 4.5 };
        mod.rainTimeline = [
            { mins: 0, rateMmH: 0 },
            { mins: 5, rateMmH: 0.5 },
            { mins: 10, rateMmH: 4.5 }
        ];
        mod.updateRainChart();

        // Smooth nowFrameDelay pauses for 800ms when crossing NOW frame (index 1)
        mod.stopAnimation();
        scheduledTimeouts.length = 0;
        mod.animProgress = 0.85;
        mod.lastTickMs = 10000;
        mod.scheduleNextFrame();
        fakeNow = 10150;
        scheduledTimeouts[scheduledTimeouts.length - 1].fn();
        assert.equal(mod.animProgress, 1, "Crossing NOW frame should snap cleanly to nowIdx");
        assert.equal(scheduledTimeouts[scheduledTimeouts.length - 1].delay, 800, "NOW crossing must pause for nowFrameDelay");
        mod.stopAnimation();

        // Smooth nowFrameDelay also pauses when timePast=0 (NOW is frame index 0)
        mod.renderer.radarFrames = [
            mod.renderer.radarFrames[1],
            mod.renderer.radarFrames[2]
        ];
        scheduledTimeouts.length = 0;
        mod.startAnimation(true);
        assert.equal(scheduledTimeouts[scheduledTimeouts.length - 1].delay, 800, "NOW at index 0 must also pause for nowFrameDelay");
        mod.stopAnimation();

        // 2) chartOnly mode: compact card, zero map/canvas/timers, dry label + live update
        const { mod: chartMod, scheduledTimeouts: chartTimers } = createModuleHarness("de");
        chartMod.config = {
            logLevel: "NONE",
            displayMode: "chartOnly",
            locationLabel: "Büro",
            alwaysVisible: true,
            showAlerts: true
        };
        chartMod.start();
        chartMod.socketNotificationReceived("SHOW_RADAR", {
            instanceId: chartMod.identifier,
            show: true,
            precipType: null,
            activeAlert: null,
            rainSummary: null,
            rainTimeline: [{ mins: 0, rateMmH: 0 }, { mins: 5, rateMmH: 0 }],
            radarGrid: null
        });
        assert.equal(chartMod.domRefs.map, undefined, "chartOnly must not create map container");
        assert.equal(chartMod.domRefs.canvas, undefined, "chartOnly must not create canvas");
        assert.equal(chartTimers.length, 0, "chartOnly must not start animation timers");
        const dryCardText = JSON.stringify(chartMod.domRefs.chartHeader.children);
        assert.ok(dryCardText.includes("Büro · "));
        assert.ok(dryCardText.includes("Trocken"));

        // Live rain + alert update in chartOnly updates header & bars without spawning timers
        chartMod.socketNotificationReceived("SHOW_RADAR", {
            instanceId: chartMod.identifier,
            show: true,
            precipType: "rain",
            activeAlert: { severity: "moderate", eventDe: "STURMBÖEN", eventEn: "gale-force gusts", count: 1 },
            rainSummary: { isOngoing: false, isNearbyOnly: false, startsInMin: 20, durationMin: 30, continuesBeyondForecast: false, peakRateMmH: 2.0 },
            rainTimeline: [{ mins: 0, rateMmH: 0 }, { mins: 20, rateMmH: 2.0 }],
            radarGrid: null
        });
        const wetCardText = JSON.stringify(chartMod.domRefs.chartHeader.children);
        assert.ok(wetCardText.includes("Regen in ~20 Min (~30 Min)"));
        assert.ok(wetCardText.includes("⚠ STURMBÖEN"));
        assert.equal(chartTimers.length, 0);
    });
});
