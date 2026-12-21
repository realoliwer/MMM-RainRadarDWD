(() => {
    "use strict";

    const DEFAULT_MAP_TILE_URL = "https://tile.openstreetmap.de/{z}/{x}/{y}.png";
    const MAX_CANVAS_DIM = 180;
    const MAX_CSS_DIM = 4096;
    const MAX_TILES = 100;
    const DWD_GRID_MAX_ROW = 1199;
    const DWD_GRID_MAX_COL = 1099;
    const MAX_GRID_ROWS = DWD_GRID_MAX_ROW + 1;
    const MAX_GRID_COLS = DWD_GRID_MAX_COL + 1;
    const MAX_GRID_FRAMES = 120;
    const LUT_SIZE = 1024;
    const LUT_MAX_MMH = 35;
    const QUANT_MAX_MMH = 35;
    const TILE_SIZE = 256;

    // Exact DWD RADOLAN / RV Polar-Stereographic ellipsoid constants (0.000-pixel accuracy vs Bright Sky)
    const DWD_A = 6378137.0;
    const DWD_B = 6356752.3142451802;
    const DWD_E = Math.sqrt(1 - (DWD_B * DWD_B) / (DWD_A * DWD_A));
    const DWD_LON0 = (10 * Math.PI) / 180;
    const DWD_LAT_TS = (60 * Math.PI) / 180;
    const DWD_X0 = 543196.83521776402;
    const DWD_Y0 = 3622588.8619310018;
    const DWD_MC = Math.cos(DWD_LAT_TS) / Math.sqrt(1 - DWD_E * DWD_E * (Math.sin(DWD_LAT_TS) ** 2));
    const DWD_TC = calcStereoT(DWD_LAT_TS);
    const MERCATOR_HALF_WORLD = 20037508.342789244;
    const MERCATOR_RES_Z0 = 156543.03392804097;

    function calcStereoT(phi) {
        const eSin = DWD_E * Math.sin(phi);
        return Math.tan(Math.PI / 4 - phi / 2) / Math.pow((1 - eSin) / (1 + eSin), DWD_E / 2);
    }

    function lonLatToDwdPixel(lonDeg, latDeg) {
        const phi = (latDeg * Math.PI) / 180;
        const lam = (lonDeg * Math.PI) / 180;
        const rho = (DWD_A * DWD_MC * calcStereoT(phi)) / DWD_TC;
        const col = (rho * Math.sin(lam - DWD_LON0) + DWD_X0) / 1000;
        const row = (rho * Math.cos(lam - DWD_LON0) - DWD_Y0) / 1000;
        return { col, row };
    }

    function smoothstep(edge0, edge1, x) {
        const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
        return t * t * (3 - 2 * t);
    }

    function lerp(a, b, t) {
        return a + (b - a) * t;
    }

    function clampOpacity(value, fallback) {
        if (value === null || value === undefined || typeof value === "boolean") {
            return fallback;
        }
        if (typeof value === "string" && value.trim() === "") {
            return fallback;
        }
        const num = Number(value);
        if (!Number.isFinite(num)) return fallback;
        return Math.max(0, Math.min(1, num));
    }

    function parsePixelDimension(value, fallback = 350) {
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
            return Math.min(value, MAX_CSS_DIM);
        }
        if (typeof value === "string") {
            const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*px$/i);
            if (match) {
                const parsed = Number(match[1]);
                if (Number.isFinite(parsed) && parsed > 0) return Math.min(parsed, MAX_CSS_DIM);
            }
        }
        return fallback;
    }

    function parseFiniteNumber(value, fallback, min, max) {
        if (value === null || value === undefined || typeof value === "boolean") {
            return fallback;
        }
        if (typeof value === "string" && value.trim() === "") {
            return fallback;
        }
        const num = Number(value);
        if (!Number.isFinite(num)) {
            return fallback;
        }
        return Math.max(min, Math.min(max, num));
    }

    function isValidDwdBbox(bbox) {
        if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) {
            return false;
        }
        const [top, left, bottom, right] = bbox;
        return top >= 0 && left >= 0 && bottom >= top && right >= left
            && bottom < MAX_GRID_ROWS && right < MAX_GRID_COLS;
    }

    function sanitizeTileUrlTemplate(url) {
        if (typeof url === "string") {
            const trimmed = url.trim();
            if (/^https?:\/\//i.test(trimmed)) {
                return trimmed;
            }
        }
        return DEFAULT_MAP_TILE_URL;
    }

    // Color stops matching the DWD intensity legend & 2h sparkline (dark mirror vs. high-contrast bright dashboard)
    const COLOR_STOPS_DARK = [
        { mmh: 0.06, r: 0, g: 229, b: 255, a: 0.0 },
        { mmh: 0.25, r: 0, g: 229, b: 255, a: 0.58 },
        { mmh: 1.20, r: 0, g: 255, b: 85, a: 0.80 },
        { mmh: 4.00, r: 255, g: 238, b: 0, a: 0.90 },
        { mmh: 10.0, r: 255, g: 136, b: 0, a: 0.95 },
        { mmh: 22.0, r: 255, g: 23, b: 68, a: 0.98 },
        { mmh: 35.0, r: 255, g: 0, b: 255, a: 1.0 }
    ];

    const COLOR_STOPS_LIGHT = [
        { mmh: 0.06, r: 0, g: 119, b: 255, a: 0.0 },
        { mmh: 0.25, r: 0, g: 119, b: 255, a: 0.68 },
        { mmh: 1.20, r: 0, g: 184, b: 68, a: 0.84 },
        { mmh: 4.00, r: 230, g: 184, b: 0, a: 0.92 },
        { mmh: 10.0, r: 240, g: 100, b: 0, a: 0.96 },
        { mmh: 22.0, r: 213, g: 0, b: 50, a: 0.98 },
        { mmh: 35.0, r: 163, g: 0, b: 196, a: 1.0 }
    ];

    function sampleColorStop(mmh, darkMode = true) {
        const stops = darkMode === false ? COLOR_STOPS_LIGHT : COLOR_STOPS_DARK;
        const clamped = Math.max(stops[0].mmh, Math.min(stops[stops.length - 1].mmh, Number(mmh) || 0));
        let s0 = stops[0];
        let s1 = stops[stops.length - 1];
        for (let s = 0; s < stops.length - 1; s++) {
            if (clamped >= stops[s].mmh && clamped <= stops[s + 1].mmh) {
                s0 = stops[s];
                s1 = stops[s + 1];
                break;
            }
        }

        const span = Math.max(1e-6, s1.mmh - s0.mmh);
        const t = s0 === stops[0]
            ? smoothstep(s0.mmh, s1.mmh, clamped)
            : Math.max(0, Math.min(1, (clamped - s0.mmh) / span));

        return {
            r: Math.round(lerp(s0.r, s1.r, t)),
            g: Math.round(lerp(s0.g, s1.g, t)),
            b: Math.round(lerp(s0.b, s1.b, t)),
            a: lerp(s0.a, s1.a, t)
        };
    }

    function getIntensityColor(rateMmH, darkMode = true) {
        const { r, g, b } = sampleColorStop(rateMmH, darkMode);
        return `rgb(${r}, ${g}, ${b})`;
    }

    function buildColorLut(radarOpacity, darkMode = true) {
        const lut = new Uint8ClampedArray(LUT_SIZE * 4);
        const opacity = clampOpacity(radarOpacity, 0.7);
        const minMmh = COLOR_STOPS_DARK[0].mmh;

        for (let i = 0; i < LUT_SIZE; i++) {
            const norm = i / (LUT_SIZE - 1);
            const mmh = norm * norm * LUT_MAX_MMH;
            const offset = i * 4;

            if (mmh <= minMmh) {
                lut[offset] = 0;
                lut[offset + 1] = 0;
                lut[offset + 2] = 0;
                lut[offset + 3] = 0;
                continue;
            }

            const c = sampleColorStop(mmh, darkMode);
            lut[offset] = c.r;
            lut[offset + 1] = c.g;
            lut[offset + 2] = c.b;
            lut[offset + 3] = Math.round(c.a * opacity * 255);
        }
        return lut;
    }

    function base64ToBytes(base64Str) {
        try {
            if (typeof atob === "function") {
                const binary = atob(base64Str);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++) {
                    bytes[i] = binary.charCodeAt(i);
                }
                return bytes;
            }
            if (typeof Buffer !== "undefined") {
                return new Uint8Array(Buffer.from(base64Str, "base64"));
            }
        } catch {
            return new Uint8Array(0);
        }
        return new Uint8Array(0);
    }

    /**
     * Decodes compact Base64 byte-RLE quantized frames (0 + runLen for zeros, 1..255 quadratic mm/h)
     * into a Float32Array in mm/h.
     */
    function decodeByteRleToMmH(base64Str, expectedLen) {
        const out = new Float32Array(expectedLen);
        if (typeof base64Str !== "string" || base64Str.length === 0) {
            return out;
        }

        const bytes = base64ToBytes(base64Str);
        let outIdx = 0;
        let i = 0;

        while (i < bytes.length && outIdx < expectedLen) {
            const b = bytes[i++];
            if (b === 0) {
                const runLen = i < bytes.length ? bytes[i++] : 0;
                outIdx += runLen;
            } else {
                const norm = b / 255;
                out[outIdx++] = norm * norm * QUANT_MAX_MMH;
            }
        }
        return out;
    }

    /**
     * Separable Gaussian smoothing applied directly on the raw numeric mm/h grid
     * BEFORE coloring so cloud contours stay crisp and organic without muddy RGB blur.
     */
    function smoothGridInValueSpace(grid, rows, cols, cloudBlur) {
        const blurVal = Math.max(0, Number(cloudBlur) || 0);
        if (blurVal === 0 || rows < 3 || cols < 3) {
            return grid;
        }

        const sigma = Math.min(2.2, Math.sqrt(blurVal) * 0.42);
        const radius = Math.max(1, Math.ceil(sigma * 2));
        const kernelSize = radius * 2 + 1;
        const kernel = new Float32Array(kernelSize);
        let sum = 0;
        for (let k = -radius; k <= radius; k++) {
            const w = Math.exp(-(k * k) / (2 * sigma * sigma));
            kernel[k + radius] = w;
            sum += w;
        }
        for (let k = 0; k < kernelSize; k++) {
            kernel[k] /= sum;
        }

        const temp = new Float32Array(rows * cols);
        const out = new Float32Array(rows * cols);

        for (let r = 0; r < rows; r++) {
            const rowOff = r * cols;
            for (let c = 0; c < cols; c++) {
                let acc = 0;
                for (let k = -radius; k <= radius; k++) {
                    const cc = c + k;
                    const clampedC = cc < 0 ? 0 : (cc >= cols ? cols - 1 : cc);
                    acc += grid[rowOff + clampedC] * kernel[k + radius];
                }
                temp[rowOff + c] = acc;
            }
        }

        for (let r = 0; r < rows; r++) {
            const rowOff = r * cols;
            for (let c = 0; c < cols; c++) {
                let acc = 0;
                for (let k = -radius; k <= radius; k++) {
                    const rr = r + k;
                    const clampedR = rr < 0 ? 0 : (rr >= rows ? rows - 1 : rr);
                    acc += temp[clampedR * cols + c] * kernel[k + radius];
                }
                out[rowOff + c] = acc;
            }
        }

        return out;
    }

    /**
     * Estimates dominant cloud advection shift (dx, dy in grid cells) between two consecutive
     * 5-minute frames via scale-invariant normalized block matching + 2D parabolic sub-pixel refinement.
     * Normalizing by signal energy ensures light drizzle (0.15 mm/h) and heavy storms (30 mm/h) track equally well.
     */
    function estimateMotionVector(gridA, gridB, rows, cols) {
        const maxShift = Math.min(8, Math.floor(Math.min(rows, cols) / 3) - 1);
        if (maxShift < 1) {
            return { dx: 0, dy: 0, confidence: 0 };
        }

        const stride = Math.max(2, Math.floor(Math.max(rows, cols) / 40));
        let hasSignal = false;
        for (let i = 0; i < gridA.length; i += stride) {
            if (gridA[i] > 0.04) {
                hasSignal = true;
                break;
            }
        }
        if (!hasSignal) {
            return { dx: 0, dy: 0, confidence: 0 };
        }

        const span = maxShift * 2 + 1;
        const scores = new Float64Array(span * span).fill(Infinity);
        let bestDx = 0;
        let bestDy = 0;
        let bestScore = Infinity;

        for (let dy = -maxShift; dy <= maxShift; dy++) {
            for (let dx = -maxShift; dx <= maxShift; dx++) {
                let ssd = 0;
                let energy = 0;

                for (let r = maxShift; r < rows - maxShift; r += stride) {
                    const rowA = r * cols;
                    const rowB = (r + dy) * cols;
                    for (let c = maxShift; c < cols - maxShift; c += stride) {
                        const va = gridA[rowA + c];
                        const vb = gridB[rowB + c + dx];
                        if (va > 0.04 || vb > 0.04) {
                            const diff = va - vb;
                            ssd += diff * diff;
                            energy += va * va + vb * vb;
                        }
                    }
                }

                if (energy < 1e-4) continue;
                const score = (ssd / energy) + 0.0005 * (dx * dx + dy * dy);
                scores[(dy + maxShift) * span + (dx + maxShift)] = score;
                if (score < bestScore) {
                    bestScore = score;
                    bestDx = dx;
                    bestDy = dy;
                }
            }
        }

        if (!Number.isFinite(bestScore) || bestScore > 0.85) {
            return { dx: 0, dy: 0, confidence: 0 };
        }

        // 2D parabolic sub-pixel refinement eliminates integer velocity steps between keyframes
        let subDx = bestDx;
        let subDy = bestDy;
        const ix = bestDx + maxShift;
        const iy = bestDy + maxShift;
        if (ix > 0 && ix < span - 1) {
            const sL = scores[iy * span + (ix - 1)];
            const sC = scores[iy * span + ix];
            const sR = scores[iy * span + (ix + 1)];
            const denom = sL - 2 * sC + sR;
            if (Number.isFinite(sL) && Number.isFinite(sR) && denom > 1e-6) {
                subDx += Math.max(-0.5, Math.min(0.5, 0.5 * (sL - sR) / denom));
            }
        }
        if (iy > 0 && iy < span - 1) {
            const sU = scores[(iy - 1) * span + ix];
            const sC = scores[iy * span + ix];
            const sD = scores[(iy + 1) * span + ix];
            const denom = sU - 2 * sC + sD;
            if (Number.isFinite(sU) && Number.isFinite(sD) && denom > 1e-6) {
                subDy += Math.max(-0.5, Math.min(0.5, 0.5 * (sU - sD) / denom));
            }
        }

        return { dx: subDx, dy: subDy, confidence: Math.max(0.05, 1 - bestScore) };
    }

    /**
     * Confidence-weighted 5-tap temporal smoothing across consecutive frame-pair motion vectors
     * so cloud velocity glides continuously across keyframe boundaries without wobbling.
     * Normalizes each vector by its frame-pair time span (relative to a 5-min slot) before
     * smoothing so an occasional missing DWD slot does not distort neighboring pairs.
     */
    function smoothMotionVectors(rawVectors) {
        if (rawVectors.length <= 1) {
            return rawVectors.map(v => ({ dx: v.dx, dy: v.dy }));
        }
        const smoothed = [];
        for (let i = 0; i < rawVectors.length; i++) {
            const selfScale = rawVectors[i].dtScale > 0 ? rawVectors[i].dtScale : 1;
            let sumVx = 0;
            let sumVy = 0;
            let sumW = 0;
            for (let k = -2; k <= 2; k++) {
                const j = i + k;
                if (j < 0 || j >= rawVectors.length || rawVectors[j].confidence <= 0) continue;
                const kernelW = k === 0 ? 0.40 : (Math.abs(k) === 1 ? 0.22 : 0.08);
                const w = kernelW * rawVectors[j].confidence;
                const jScale = rawVectors[j].dtScale > 0 ? rawVectors[j].dtScale : 1;
                sumVx += (rawVectors[j].dx / jScale) * w;
                sumVy += (rawVectors[j].dy / jScale) * w;
                sumW += w;
            }
            smoothed.push(
                sumW > 0
                    ? { dx: (sumVx / sumW) * selfScale, dy: (sumVy / sumW) * selfScale }
                    : { dx: 0, dy: 0 }
            );
        }
        return smoothed;
    }

    /**
     * Native lightweight OSM XYZ Slippy-Tile renderer (~45 lines, zero OpenLayers/CDN dependencies).
     * Respects standard browser HTTP caching and FOSSGIS fair-use headers.
     */
    function renderOsmBasemap(container, config) {
        if (!container) return 0;

        const cssW = Math.min(MAX_CSS_DIM, container.clientWidth || parsePixelDimension(config.width, 350));
        const cssH = Math.min(MAX_CSS_DIM, container.clientHeight || parsePixelDimension(config.height, 350));
        if (cssW <= 0 || cssH <= 0) return 0;

        const lat = parseFiniteNumber(config.lat, 53.5511, -85.0511, 85.0511);
        const lon = parseFiniteNumber(config.lon, 9.9937, -180, 180);
        const zoom = parseFiniteNumber(config.zoomLevel, 9, 1, 18);
        const tileZoom = Math.max(1, Math.min(18, Math.round(zoom)));
        const scale = 2 ** (zoom - tileZoom);
        const scaledTileSize = TILE_SIZE * scale;
        const numTiles = 2 ** tileZoom;

        const latRad = (lat * Math.PI) / 180;
        const centerTileX = ((lon + 180) / 360) * numTiles;
        const centerTileY = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * numTiles;

        const halfTilesX = (cssW / 2) / scaledTileSize;
        const halfTilesY = (cssH / 2) / scaledTileSize;
        const minX = Math.floor(centerTileX - halfTilesX);
        const maxX = Math.floor(centerTileX + halfTilesX);
        const minY = Math.max(0, Math.floor(centerTileY - halfTilesY));
        const maxY = Math.min(numTiles - 1, Math.floor(centerTileY + halfTilesY));
        if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
            return 0;
        }

        const tileUrlTemplate = sanitizeTileUrlTemplate(config.mapTileUrl);
        const isDark = config.darkMode !== false;
        const defaultOpacity = isDark ? 0.4 : 1.0;
        const mapOpacity = config.mapOpacity === null || config.mapOpacity === undefined
            ? defaultOpacity
            : clampOpacity(config.mapOpacity, defaultOpacity);

        const layer = document.createElement("div");
        layer.className = isDark ? "rainradar-tile-layer osmdark-map" : "rainradar-tile-layer";
        layer.style.opacity = String(mapOpacity);

        const subdomains = ["a", "b", "c"];
        let tileCount = 0;
        for (let ty = minY; ty <= maxY && tileCount < MAX_TILES; ty++) {
            for (let tx = minX; tx <= maxX && tileCount < MAX_TILES; tx++) {
                const wrappedX = ((tx % numTiles) + numTiles) % numTiles;
                const sub = subdomains[Math.abs(tx + ty) % subdomains.length];
                const url = tileUrlTemplate
                    .replaceAll("{s}", sub)
                    .replaceAll("{z}", String(tileZoom))
                    .replaceAll("{x}", String(wrappedX))
                    .replaceAll("{y}", String(ty));

                const img = document.createElement("img");
                img.className = "rainradar-tile";
                img.alt = "";
                img.decoding = "async";
                img.referrerPolicy = "no-referrer-when-downgrade";
                if (typeof img.addEventListener === "function") {
                    img.addEventListener("error", () => {
                        img.style.visibility = "hidden";
                    }, { once: true });
                }
                img.src = url;

                const left = (cssW / 2) + (tx - centerTileX) * scaledTileSize;
                const top = (cssH / 2) + (ty - centerTileY) * scaledTileSize;
                img.style.left = `${Math.round(left)}px`;
                img.style.top = `${Math.round(top)}px`;
                // +1px overlap eliminates sub-pixel seam lines at fractional zoom levels
                img.style.width = `${Math.ceil(scaledTileSize) + 1}px`;
                img.style.height = `${Math.ceil(scaledTileSize) + 1}px`;

                layer.appendChild(img);
                tileCount++;
            }
        }

        container.replaceChildren(layer);
        return tileCount;
    }

    /**
     * Finds the tight grid-space bounding box containing any cell above the visible
     * threshold (> 0.06 mm/h), or returns null if the entire frame is dry.
     */
    function computeGridBounds(grid, rows, cols) {
        let minRow = rows;
        let maxRow = -1;
        let minCol = cols;
        let maxCol = -1;
        for (let r = 0; r < rows; r++) {
            const rowOff = r * cols;
            for (let c = 0; c < cols; c++) {
                if (grid[rowOff + c] > 0.06) {
                    if (r < minRow) minRow = r;
                    if (r > maxRow) maxRow = r;
                    if (c < minCol) minCol = c;
                    if (c > maxCol) maxCol = c;
                }
            }
        }
        return maxRow >= minRow ? { minRow, maxRow, minCol, maxCol } : null;
    }

    /**
     * Per-instance Canvas renderer holding isolated projection LUTs, frame buffers, and motion vectors.
     */
    class RadarCanvasRenderer {
        constructor(config) {
            this.config = config;
            this.radarBbox = null;
            this.gridRows = 0;
            this.gridCols = 0;
            this.gridScale = 1;
            this.radarFrames = [];
            this.motionVectors = [];
            this.colorLut = buildColorLut(config.radarOpacity, config.darkMode !== false);
            this.colorLut32 = new Uint32Array(this.colorLut.buffer, this.colorLut.byteOffset, LUT_SIZE);
            this.canvasWidth = 0;
            this.canvasHeight = 0;
            this.pixelToCol = null;
            this.pixelToRow = null;
            this.imageData = null;
            this.imageData32 = null;
            this.hasRenderedPixels = false;
            this.lastRenderStats = { uploaded: false, cleared: false, dirtyRatio: 0 };
        }

        buildProjectionLut(canvasEl, mapContainer) {
            if (!canvasEl || !this.radarBbox || this.gridRows <= 0 || this.gridCols <= 0) {
                return false;
            }

            const cssW = Math.min(MAX_CSS_DIM, (mapContainer && mapContainer.clientWidth) || parsePixelDimension(this.config.width, 350));
            const cssH = Math.min(MAX_CSS_DIM, (mapContainer && mapContainer.clientHeight) || parsePixelDimension(this.config.height, 350));
            if (cssW <= 0 || cssH <= 0) return false;

            const scale = Math.min(1, MAX_CANVAS_DIM / Math.max(cssW, cssH));
            const canvasW = Math.max(1, Math.round(cssW * scale));
            const canvasH = Math.max(1, Math.round(cssH * scale));

            canvasEl.width = canvasW;
            canvasEl.height = canvasH;
            this.canvasWidth = canvasW;
            this.canvasHeight = canvasH;

            const totalPixels = canvasW * canvasH;
            this.pixelToCol = new Float32Array(totalPixels);
            this.pixelToRow = new Float32Array(totalPixels);

            const ctx = typeof canvasEl.getContext === "function" ? canvasEl.getContext("2d") : null;
            this.imageData = ctx && typeof ctx.createImageData === "function"
                ? ctx.createImageData(canvasW, canvasH)
                : { width: canvasW, height: canvasH, data: new Uint8ClampedArray(totalPixels * 4) };
            this.imageData32 = this.imageData && this.imageData.data && this.imageData.data.buffer
                && (this.imageData.data.byteOffset % 4 === 0)
                ? new Uint32Array(this.imageData.data.buffer, this.imageData.data.byteOffset, totalPixels)
                : null;
            this.hasRenderedPixels = false;

            const centerLon = parseFiniteNumber(this.config.lon, 9.9937, -180, 180);
            const centerLat = parseFiniteNumber(this.config.lat, 53.5511, -85.0511, 85.0511);
            const zoom = parseFiniteNumber(this.config.zoomLevel, 9, 1, 18);

            const cx = (centerLon / 180) * MERCATOR_HALF_WORLD;
            const cy = Math.log(Math.tan(((90 + centerLat) * Math.PI) / 360)) * DWD_A;
            const resCss = MERCATOR_RES_Z0 / (2 ** zoom);
            const bboxTop = this.radarBbox[0];
            const bboxLeft = this.radarBbox[1];
            const safeScale = Math.max(1, this.gridScale);
            const invGridScale = 1 / safeScale;
            const scaleOffset = (safeScale - 1) * 0.5;

            let idx = 0;
            for (let py = 0; py < canvasH; py++) {
                const dyCss = ((py + 0.5) / canvasH - 0.5) * cssH;
                const my = cy - dyCss * resCss;
                const latDeg = (2 * Math.atan(Math.exp(my / DWD_A)) - Math.PI / 2) * (180 / Math.PI);

                for (let px = 0; px < canvasW; px++) {
                    const dxCss = ((px + 0.5) / canvasW - 0.5) * cssW;
                    const mx = cx + dxCss * resCss;
                    const lonDeg = (mx / MERCATOR_HALF_WORLD) * 180;

                    const dwd = lonLatToDwdPixel(lonDeg, latDeg);
                    this.pixelToCol[idx] = (dwd.col - bboxLeft - scaleOffset) * invGridScale;
                    this.pixelToRow[idx] = (dwd.row - bboxTop - scaleOffset) * invGridScale;
                    idx++;
                }
            }

            return true;
        }

        ingestGrid(radarGrid, canvasEl, mapContainer) {
            if (!radarGrid || !Array.isArray(radarGrid.frames) || radarGrid.frames.length === 0) {
                return false;
            }

            const { bbox, rows, cols, scale = 1, frames } = radarGrid;
            if (!isValidDwdBbox(bbox)
                || !Number.isInteger(rows) || rows <= 0 || rows > MAX_GRID_ROWS
                || !Number.isInteger(cols) || cols <= 0 || cols > MAX_GRID_COLS) {
                return false;
            }
            const validFrames = frames
                .slice(0, MAX_GRID_FRAMES)
                .filter(f => f && Number.isFinite(new Date(f.timestamp).getTime()) && Number.isFinite(Number(f.mins)));
            if (validFrames.length === 0) {
                return false;
            }

            const expectedLen = rows * cols;
            const prevBbox = this.radarBbox;
            const rawScale = Number(scale);
            const safeScale = Number.isFinite(rawScale)
                ? Math.max(1, Math.min(Math.floor(rawScale), MAX_GRID_ROWS))
                : 1;
            const bboxChanged = !prevBbox
                || prevBbox[0] !== bbox[0] || prevBbox[1] !== bbox[1]
                || prevBbox[2] !== bbox[2] || prevBbox[3] !== bbox[3]
                || this.gridScale !== safeScale;

            this.radarBbox = bbox;
            this.gridRows = rows;
            this.gridCols = cols;
            this.gridScale = safeScale;
            this.colorLut = buildColorLut(this.config.radarOpacity, this.config.darkMode !== false);
            this.colorLut32 = new Uint32Array(this.colorLut.buffer, this.colorLut.byteOffset, LUT_SIZE);

            const useDiscreteStep = !this.config.smoothAnimation;
            const rawStep = parseFiniteNumber(this.config.frameStep, 10, 5, 60);
            const stepMins = Math.min(60, Math.max(5, Math.round(rawStep / 5) * 5));
            const selectedFrames = useDiscreteStep
                ? validFrames.filter((f, idx) => idx === 0 || idx === validFrames.length - 1 || Number(f.mins) % stepMins === 0)
                : validFrames;

            // Scale spatial blur down proportionally when grid is downsampled (country zoom).
            const effectiveBlur = this.gridScale > 1
                ? Math.max(0, (Number(this.config.cloudBlur) || 0) / (this.gridScale * this.gridScale))
                : this.config.cloudBlur;

            this.radarFrames = selectedFrames.map(frame => {
                const decoded = decodeByteRleToMmH(frame.b64, expectedLen);
                const smoothed = smoothGridInValueSpace(decoded, rows, cols, effectiveBlur);
                return {
                    time: new Date(frame.timestamp),
                    mins: Number(frame.mins),
                    grid: smoothed,
                    bounds: computeGridBounds(smoothed, rows, cols)
                };
            });

            this.motionVectors = [];
            if (this.config.smoothAnimation && this.radarFrames.length > 1) {
                const rawVectors = [];
                for (let i = 0; i < this.radarFrames.length - 1; i++) {
                    const mv = estimateMotionVector(
                        this.radarFrames[i].grid,
                        this.radarFrames[i + 1].grid,
                        rows,
                        cols
                    );
                    const dtMs = this.radarFrames[i + 1].time.getTime() - this.radarFrames[i].time.getTime();
                    mv.dtScale = Number.isFinite(dtMs) && dtMs > 0
                        ? Math.max(0.2, Math.min(12, dtMs / 300000))
                        : 1;
                    rawVectors.push(mv);
                }
                this.motionVectors = smoothMotionVectors(rawVectors);
            }

            const canvasDimMismatch = canvasEl && (canvasEl.width !== this.canvasWidth || canvasEl.height !== this.canvasHeight);
            if (canvasEl && (bboxChanged || !this.pixelToCol || canvasDimMismatch)) {
                this.buildProjectionLut(canvasEl, mapContainer);
            }

            return this.radarFrames.length > 0;
        }

        renderAtProgress(progressFloat, canvasEl) {
            if (this.radarFrames.length === 0) return null;

            const total = this.radarFrames.length;
            const safeProgress = Number.isFinite(progressFloat) ? progressFloat : 0;
            const clamped = Math.max(0, Math.min(safeProgress, total - 1));
            const idxA = Math.floor(clamped);
            const idxB = Math.min(idxA + 1, total - 1);
            const frac = clamped - idxA;

            const ctx = canvasEl && typeof canvasEl.getContext === "function" ? canvasEl.getContext("2d") : null;
            if (ctx && this.pixelToCol && this.pixelToRow && this.imageData) {
                const w = this.canvasWidth;
                const h = this.canvasHeight;
                const canvasResized = w > 0 && h > 0 && (canvasEl.width !== w || canvasEl.height !== h);
                if (canvasResized) {
                    canvasEl.width = w;
                    canvasEl.height = h;
                }

                const frameA = this.radarFrames[idxA];
                const frameB = this.radarFrames[idxB];
                const isMorphed = frac > 0.001 && idxA !== idxB;
                const bA = frameA.bounds;
                const bB = isMorphed ? frameB.bounds : null;

                // Fast path: both frames are completely dry -> skip pixel loop and GPU upload
                if (!bA && !bB) {
                    this.lastRenderStats.uploaded = false;
                    this.lastRenderStats.cleared = false;
                    this.lastRenderStats.dirtyRatio = 0;
                    if (this.hasRenderedPixels) {
                        if (this.imageData32) {
                            this.imageData32.fill(0);
                        } else {
                            this.imageData.data.fill(0);
                        }
                        if (!canvasResized) {
                            if (typeof ctx.clearRect === "function") {
                                ctx.clearRect(0, 0, w, h);
                                this.lastRenderStats.cleared = true;
                            } else if (typeof ctx.putImageData === "function") {
                                ctx.putImageData(this.imageData, 0, 0);
                                this.lastRenderStats.uploaded = true;
                                this.lastRenderStats.dirtyRatio = 1;
                            }
                        }
                        this.hasRenderedPixels = false;
                    }
                    return Math.min(Math.round(clamped), total - 1);
                }

                const gridA = frameA.grid;
                const gridB = frameB.grid;
                const rows = this.gridRows;
                const cols = this.gridCols;
                const data = this.imageData.data;
                const data32 = this.imageData32;
                const lut = this.colorLut;
                const lut32 = this.colorLut32;
                const invMax = 1 / LUT_MAX_MMH;
                const lutMaxIdx = LUT_SIZE - 1;

                const mv = isMorphed && this.motionVectors[idxA] ? this.motionVectors[idxA] : { dx: 0, dy: 0 };
                const shiftAx = -frac * mv.dx;
                const shiftAy = -frac * mv.dy;
                const shiftBx = (1 - frac) * mv.dx;
                const shiftBy = (1 - frac) * mv.dy;
                const invFrac = 1 - frac;
                const maxCol = cols - 1;
                const maxRow = rows - 1;
                const pCol = this.pixelToCol;
                const pRow = this.pixelToRow;

                // Union of active rain grid bounds (expanded for bilinear 2x2 stencil and motion shift)
                let activeMinCol = Infinity;
                let activeMaxCol = -Infinity;
                let activeMinRow = Infinity;
                let activeMaxRow = -Infinity;
                if (bA) {
                    const sX = isMorphed ? shiftAx : 0;
                    const sY = isMorphed ? shiftAy : 0;
                    activeMinCol = Math.min(activeMinCol, bA.minCol - 1 - sX);
                    activeMaxCol = Math.max(activeMaxCol, bA.maxCol + 1 - sX);
                    activeMinRow = Math.min(activeMinRow, bA.minRow - 1 - sY);
                    activeMaxRow = Math.max(activeMaxRow, bA.maxRow + 1 - sY);
                }
                if (bB) {
                    activeMinCol = Math.min(activeMinCol, bB.minCol - 1 - shiftBx);
                    activeMaxCol = Math.max(activeMaxCol, bB.maxCol + 1 - shiftBx);
                    activeMinRow = Math.min(activeMinRow, bB.minRow - 1 - shiftBy);
                    activeMaxRow = Math.max(activeMaxRow, bB.maxRow + 1 - shiftBy);
                }

                let dirtyMinX = w;
                let dirtyMinY = h;
                let dirtyMaxX = -1;
                let dirtyMaxY = -1;
                let anyNonZero = false;

                for (let py = 0; py < h; py++) {
                    const rowBase = py * w;
                    for (let px = 0; px < w; px++) {
                        const i = rowBase + px;
                        const col = pCol[i];
                        const row = pRow[i];
                        let rate = 0;

                        if (col >= activeMinCol && col <= activeMaxCol && row >= activeMinRow && row <= activeMaxRow) {
                            if (isMorphed) {
                                let va = 0;
                                if (bA) {
                                    const ca = col + shiftAx;
                                    const ra = row + shiftAy;
                                    if (ca >= 0 && ra >= 0 && ca <= maxCol && ra <= maxRow) {
                                        const c0 = ca | 0;
                                        const r0 = ra | 0;
                                        const c1 = c0 < maxCol ? c0 + 1 : c0;
                                        const r1 = r0 < maxRow ? r0 + 1 : r0;
                                        const fc = ca - c0;
                                        const fr = ra - r0;
                                        const row0 = r0 * cols;
                                        const row1 = r1 * cols;
                                        const v00 = gridA[row0 + c0];
                                        const v10 = gridA[row0 + c1];
                                        const v01 = gridA[row1 + c0];
                                        const v11 = gridA[row1 + c1];
                                        if (v00 > 0 || v10 > 0 || v01 > 0 || v11 > 0) {
                                            const top = v00 + (v10 - v00) * fc;
                                            const bot = v01 + (v11 - v01) * fc;
                                            va = top + (bot - top) * fr;
                                        }
                                    }
                                }

                                let vb = 0;
                                if (bB) {
                                    const cb = col + shiftBx;
                                    const rb = row + shiftBy;
                                    if (cb >= 0 && rb >= 0 && cb <= maxCol && rb <= maxRow) {
                                        const c0 = cb | 0;
                                        const r0 = rb | 0;
                                        const c1 = c0 < maxCol ? c0 + 1 : c0;
                                        const r1 = r0 < maxRow ? r0 + 1 : r0;
                                        const fc = cb - c0;
                                        const fr = rb - r0;
                                        const row0 = r0 * cols;
                                        const row1 = r1 * cols;
                                        const v00 = gridB[row0 + c0];
                                        const v10 = gridB[row0 + c1];
                                        const v01 = gridB[row1 + c0];
                                        const v11 = gridB[row1 + c1];
                                        if (v00 > 0 || v10 > 0 || v01 > 0 || v11 > 0) {
                                            const top = v00 + (v10 - v00) * fc;
                                            const bot = v01 + (v11 - v01) * fc;
                                            vb = top + (bot - top) * fr;
                                        }
                                    }
                                }

                                rate = invFrac * va + frac * vb;
                            } else if (col >= 0 && row >= 0 && col <= maxCol && row <= maxRow) {
                                const c0 = col | 0;
                                const r0 = row | 0;
                                const c1 = c0 < maxCol ? c0 + 1 : c0;
                                const r1 = r0 < maxRow ? r0 + 1 : r0;
                                const fc = col - c0;
                                const fr = row - r0;
                                const row0 = r0 * cols;
                                const row1 = r1 * cols;
                                const v00 = gridA[row0 + c0];
                                const v10 = gridA[row0 + c1];
                                const v01 = gridA[row1 + c0];
                                const v11 = gridA[row1 + c1];
                                if (v00 > 0 || v10 > 0 || v01 > 0 || v11 > 0) {
                                    const top = v00 + (v10 - v00) * fc;
                                    const bot = v01 + (v11 - v01) * fc;
                                    rate = top + (bot - top) * fr;
                                }
                            }
                        }

                        if (data32) {
                            let nextPx = 0;
                            if (rate > 0.06) {
                                const norm = rate >= LUT_MAX_MMH ? 1 : Math.sqrt(rate * invMax);
                                nextPx = lut32[Math.round(norm * lutMaxIdx)];
                                anyNonZero = true;
                            }
                            if (data32[i] !== nextPx) {
                                data32[i] = nextPx;
                                if (px < dirtyMinX) dirtyMinX = px;
                                if (px > dirtyMaxX) dirtyMaxX = px;
                                if (py < dirtyMinY) dirtyMinY = py;
                                if (py > dirtyMaxY) dirtyMaxY = py;
                            }
                        } else {
                            const outOff = i * 4;
                            if (rate <= 0.06) {
                                if (data[outOff + 3] !== 0) {
                                    data[outOff] = 0;
                                    data[outOff + 1] = 0;
                                    data[outOff + 2] = 0;
                                    data[outOff + 3] = 0;
                                    if (px < dirtyMinX) dirtyMinX = px;
                                    if (px > dirtyMaxX) dirtyMaxX = px;
                                    if (py < dirtyMinY) dirtyMinY = py;
                                    if (py > dirtyMaxY) dirtyMaxY = py;
                                }
                            } else {
                                const norm = rate >= LUT_MAX_MMH ? 1 : Math.sqrt(rate * invMax);
                                const lutOff = Math.round(norm * lutMaxIdx) * 4;
                                anyNonZero = true;
                                if (data[outOff] !== lut[lutOff] || data[outOff + 1] !== lut[lutOff + 1]
                                    || data[outOff + 2] !== lut[lutOff + 2] || data[outOff + 3] !== lut[lutOff + 3]) {
                                    data[outOff] = lut[lutOff];
                                    data[outOff + 1] = lut[lutOff + 1];
                                    data[outOff + 2] = lut[lutOff + 2];
                                    data[outOff + 3] = lut[lutOff + 3];
                                    if (px < dirtyMinX) dirtyMinX = px;
                                    if (px > dirtyMaxX) dirtyMaxX = px;
                                    if (py < dirtyMinY) dirtyMinY = py;
                                    if (py > dirtyMaxY) dirtyMaxY = py;
                                }
                            }
                        }
                    }
                }

                this.hasRenderedPixels = anyNonZero;
                this.lastRenderStats.uploaded = false;
                this.lastRenderStats.cleared = false;
                this.lastRenderStats.dirtyRatio = 0;
                if (typeof ctx.putImageData === "function") {
                    if (canvasResized && anyNonZero) {
                        ctx.putImageData(this.imageData, 0, 0);
                        this.lastRenderStats.uploaded = true;
                        this.lastRenderStats.dirtyRatio = 1;
                    } else if (dirtyMaxX >= dirtyMinX) {
                        const dw = dirtyMaxX - dirtyMinX + 1;
                        const dh = dirtyMaxY - dirtyMinY + 1;
                        ctx.putImageData(this.imageData, 0, 0, dirtyMinX, dirtyMinY, dw, dh);
                        this.lastRenderStats.uploaded = true;
                        this.lastRenderStats.dirtyRatio = (w > 0 && h > 0) ? (dw * dh) / (w * h) : 1;
                    }
                }
            }

            return Math.min(Math.round(clamped), total - 1);
        }

        dispose() {
            this.radarBbox = null;
            this.gridRows = 0;
            this.gridCols = 0;
            this.gridScale = 1;
            this.radarFrames = [];
            this.motionVectors = [];
            this.pixelToCol = null;
            this.pixelToRow = null;
            this.imageData = null;
            this.imageData32 = null;
            this.hasRenderedPixels = false;
            this.lastRenderStats = { uploaded: false, cleared: false, dirtyRatio: 0 };
        }
    }

    const api = {
        DEFAULT_MAP_TILE_URL,
        DWD_GRID_MAX_ROW,
        DWD_GRID_MAX_COL,
        MAX_GRID_ROWS,
        MAX_GRID_COLS,
        QUANT_MAX_MMH,
        clampOpacity,
        parsePixelDimension,
        parseFiniteNumber,
        isValidDwdBbox,
        sanitizeTileUrlTemplate,
        lonLatToDwdPixel,
        getIntensityColor,
        decodeByteRleToMmH,
        smoothGridInValueSpace,
        renderOsmBasemap,
        RadarCanvasRenderer
    };

    if (typeof module === "object" && module.exports) {
        module.exports = api;
    }
    if (typeof window !== "undefined" || typeof module !== "object" || !module.exports) {
        globalThis.MMMRainRadarDWD = api;
    }
})();
