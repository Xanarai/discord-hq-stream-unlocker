"use strict";

const { ipcRenderer, webFrame } = require("electron/renderer");

function getOriginalPreload() {
    const arg = process.argv.find(entry => entry.startsWith("--su-preload="));
    if (arg) {
        return arg.slice("--su-preload=".length);
    }
    return process.env.DISCORD_PRELOAD;
}

try {
    const rendererJs = ipcRenderer.sendSync("STREAM_UNLOCKER_GET_RENDERER_JS");
    if (rendererJs) {
        webFrame.executeJavaScript(rendererJs);
    }
} catch (err) {
    console.error("[StreamUnlocker] Failed to execute renderer patcher:", err);
}

const originalPreload = getOriginalPreload();
if (originalPreload) {
    require(originalPreload);
}
