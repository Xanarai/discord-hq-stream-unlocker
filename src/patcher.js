"use strict";

const EventEmitter = require("events");
const fs = require("fs");
const originalFs = require("original-fs");
const { basename, dirname, join } = require("path");
const electron = require("electron");
const { app, ipcMain, session } = electron;

const ROOT_DIR = join(__dirname, "..");
const CONFIG_PATH = join(ROOT_DIR, "config.json");
const RENDERER_PATH = join(__dirname, "renderer.js");
const PRELOAD_PATH = join(__dirname, "preload.js");

const DEFAULT_CONFIG = {
    enableStreamQualityBypass: true,
    enableHighVideoUploadQuality: true,
    enableDevTools: true,
    persistAfterUpdates: true
};

function loadConfig() {
    try {
        const raw = fs.readFileSync(CONFIG_PATH, "utf8");
        return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
    } catch {
        return { ...DEFAULT_CONFIG };
    }
}

function onceDefined(target, property, callback) {
    if (property in target) {
        callback(target[property]);
        return;
    }

    Object.defineProperty(target, property, {
        set(value) {
            delete target[property];
            target[property] = value;
            callback(value);
        },
        configurable: true,
        enumerable: false
    });
}

function addUnsafeEvalToCsp(responseHeaders) {
    if (!responseHeaders) return;

    const reportOnlyHeader = Object.keys(responseHeaders).find(
        key => key.toLowerCase() === "content-security-policy-report-only"
    );
    if (reportOnlyHeader) {
        delete responseHeaders[reportOnlyHeader];
    }

    const cspHeader = Object.keys(responseHeaders).find(
        key => key.toLowerCase() === "content-security-policy"
    );
    if (!cspHeader || !Array.isArray(responseHeaders[cspHeader]) || !responseHeaders[cspHeader][0]) {
        return;
    }

    const directives = {};
    for (const part of responseHeaders[cspHeader][0].split(";")) {
        const tokens = part.trim().split(/\s+/).filter(Boolean);
        if (tokens.length > 0 && !Object.hasOwn(directives, tokens[0])) {
            directives[tokens[0]] = tokens.slice(1);
        }
    }

    const scriptSrc = directives["script-src"] ?? [...(directives["default-src"] ?? [])];
    if (!scriptSrc.includes("'unsafe-eval'")) {
        scriptSrc.push("'unsafe-eval'");
    }
    directives["script-src"] = scriptSrc;

    responseHeaders[cspHeader] = [
        Object.entries(directives)
            .filter(([, values]) => values.length > 0)
            .map(([key, values]) => `${key} ${values.join(" ")}`)
            .join("; ")
    ];
}

const patchedSessions = new WeakSet();

/**
 * Ensures `script-src` allows `'unsafe-eval'` for patched Webpack factories while chaining
 * any downstream `onHeadersReceived` listener registered by Discord (e.g. Sentry Document-Policy).
 */
function installCspPatch(sesh) {
    if (!sesh || patchedSessions.has(sesh)) return;
    patchedSessions.add(sesh);

    const webRequest = sesh.webRequest;
    const originalOnHeadersReceived = webRequest.onHeadersReceived.bind(webRequest);
    let downstreamListener = null;

    originalOnHeadersReceived((details, callback) => {
        const finish = (result = {}) => {
            const responseHeaders = result.responseHeaders ?? details.responseHeaders;
            if (!result.cancel && details.resourceType === "mainFrame") {
                addUnsafeEvalToCsp(responseHeaders);
            }
            callback({ ...result, responseHeaders });
        };

        if (downstreamListener) {
            try {
                return downstreamListener(details, finish);
            } catch (err) {
                console.error("[StreamUnlocker] Error in chained onHeadersReceived listener:", err);
            }
        }

        finish({ cancel: false, responseHeaders: details.responseHeaders });
    });

    webRequest.onHeadersReceived = function (filterOrListener, maybeListener) {
        if (typeof filterOrListener === "function") {
            downstreamListener = filterOrListener;
        } else {
            downstreamListener = typeof maybeListener === "function" ? maybeListener : null;
        }
    };
}

function isNewerAppVersion(candidate, current) {
    if (!candidate.startsWith("app-") || !current.startsWith("app-")) return false;

    const newParts = candidate.slice(4).split(".").map(Number);
    const oldParts = current.slice(4).split(".").map(Number);
    if (newParts.some(Number.isNaN) || oldParts.some(Number.isNaN)) return false;

    const len = Math.max(newParts.length, oldParts.length);
    for (let i = 0; i < len; i++) {
        const a = newParts[i] ?? 0;
        const b = oldParts[i] ?? 0;
        if (a > b) return true;
        if (a < b) return false;
    }
    return false;
}

function installUpdatePersistence() {
    if (process.platform !== "win32" && process.platform !== "linux") return;

    const repatchLatest = () => {
        try {
            const currentAppDir = dirname(process.execPath);
            const currentVersion = basename(currentAppDir);
            const discordRoot = join(currentAppDir, "..");

            const latestVersion = originalFs.readdirSync(discordRoot).reduce(
                (prev, curr) => (isNewerAppVersion(curr, prev) ? curr : prev),
                currentVersion
            );
            if (latestVersion === currentVersion) return;

            const oldShimAsar = join(discordRoot, currentVersion, "resources", "app.asar");
            const newResources = join(discordRoot, latestVersion, "resources");
            const newAppAsar = join(newResources, "app.asar");
            const newBackupAsar = join(newResources, "_app.asar");

            if (!originalFs.existsSync(oldShimAsar) || !originalFs.existsSync(newAppAsar) || originalFs.existsSync(newBackupAsar)) {
                return;
            }

            console.info(`[StreamUnlocker] Repatching host update (${currentVersion} -> ${latestVersion})...`);
            originalFs.renameSync(newAppAsar, newBackupAsar);
            originalFs.copyFileSync(oldShimAsar, newAppAsar);
        } catch (err) {
            console.error("[StreamUnlocker] Failed to repatch latest host update:", err);
        }
    };

    EventEmitter.prototype.emit = new Proxy(EventEmitter.prototype.emit, {
        apply(target, thisArg, argArray) {
            if (argArray[0] === "host-updated") {
                repatchLatest();
            }
            return Reflect.apply(target, thisArg, argArray);
        }
    });

    app.on("before-quit", repatchLatest);
}

console.log("[StreamUnlocker] Starting main patcher...");

const config = loadConfig();

const injectorPath = require.main.filename;
const asarName = require.main.path.endsWith("app.asar") ? "_app.asar" : "app.asar";
const asarPath = join(dirname(injectorPath), "..", asarName);

const discordPkg = require(join(asarPath, "package.json"));
require.main.filename = join(asarPath, discordPkg.main);
app.setAppPath(asarPath);

if (config.persistAfterUpdates) {
    installUpdatePersistence();
}

app.once("ready", () => {
    installCspPatch(session.defaultSession);
});

ipcMain.on("STREAM_UNLOCKER_GET_RENDERER_JS", event => {
    const runtimeConfig = JSON.stringify(loadConfig());
    const rendererSource = fs.readFileSync(RENDERER_PATH, "utf8");
    event.returnValue = `window.__STREAM_UNLOCKER_CONFIG__ = ${runtimeConfig};\n${rendererSource}`;
});

class BrowserWindow extends electron.BrowserWindow {
    constructor(options) {
        if (!options?.webPreferences?.preload || !options.title) {
            super(options);
            return;
        }

        const originalPreload = options.webPreferences.preload;
        options.webPreferences.preload = PRELOAD_PATH;
        options.webPreferences.sandbox = false;
        options.webPreferences.additionalArguments = [
            ...(options.webPreferences.additionalArguments ?? []),
            `--su-preload=${originalPreload}`
        ];

        process.env.DISCORD_PRELOAD = originalPreload;

        super(options);
        installCspPatch(this.webContents.session);
    }
}

Object.assign(BrowserWindow, electron.BrowserWindow);
Object.defineProperty(BrowserWindow, "name", { value: "BrowserWindow", configurable: true });

const electronModulePath = require.resolve("electron");
delete require.cache[electronModulePath].exports;
require.cache[electronModulePath].exports = {
    ...electron,
    BrowserWindow
};

if (config.enableDevTools) {
    onceDefined(global, "appSettings", appSettings => {
        appSettings.set("DANGEROUS_ENABLE_DEVTOOLS_ONLY_ENABLE_IF_YOU_KNOW_WHAT_YOURE_DOING", true);
    });
}

console.log("[StreamUnlocker] Loading original Discord:", asarPath);
require(require.main.filename);
