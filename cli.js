"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { buildAsar, readAsarFile } = require("./src/asar");

const PATCHER_PATH = path.join(__dirname, "src", "patcher.js");

const CHANNELS = [
    { name: "Discord", dirName: "Discord", exeName: "Discord.exe" },
    { name: "DiscordPTB", dirName: "DiscordPTB", exeName: "DiscordPTB.exe" },
    { name: "DiscordCanary", dirName: "DiscordCanary", exeName: "DiscordCanary.exe" },
    { name: "DiscordDevelopment", dirName: "DiscordDevelopment", exeName: "DiscordDevelopment.exe" }
];

function parseArgs(argv) {
    const args = argv.slice(2);
    const command = args[0] && !args[0].startsWith("-") ? args[0] : "help";
    const flags = {};

    for (let i = command === "help" && args[0]?.startsWith("-") ? 0 : 1; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith("--")) continue;
        const eqIdx = arg.indexOf("=");
        if (eqIdx !== -1) {
            flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
        } else if (args[i + 1] && !args[i + 1].startsWith("--")) {
            flags[arg.slice(2)] = args[++i];
        } else {
            flags[arg.slice(2)] = true;
        }
    }

    return { command, flags };
}

function compareAppVersions(a, b) {
    const pa = a.slice(4).split(".").map(Number);
    const pb = b.slice(4).split(".").map(Number);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

function findDiscordInstallations() {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData) return [];

    const results = [];
    for (const channel of CHANNELS) {
        const rootDir = path.join(localAppData, channel.dirName);
        if (!fs.existsSync(rootDir)) continue;

        const appDirs = fs.readdirSync(rootDir, { withFileTypes: true })
            .filter(d => d.isDirectory() && /^app-\d+(?:\.\d+)*$/.test(d.name))
            .map(d => d.name)
            .sort(compareAppVersions);

        if (appDirs.length === 0) continue;

        const latest = appDirs[appDirs.length - 1];
        const appDir = path.join(rootDir, latest);
        const resourcesDir = path.join(appDir, "resources");

        if (fs.existsSync(resourcesDir)) {
            results.push({
                channel: channel.name,
                exeName: channel.exeName,
                version: latest,
                appDir,
                resourcesDir
            });
        }
    }
    return results;
}

function inspectResources(resourcesDir) {
    const appAsar = path.join(resourcesDir, "app.asar");
    const backupAsar = path.join(resourcesDir, "_app.asar");
    const unpackedAppDir = path.join(resourcesDir, "app");

    const hasAppAsar = fs.existsSync(appAsar);
    const hasBackupAsar = fs.existsSync(backupAsar);
    const hasUnpackedApp = fs.existsSync(unpackedAppDir);

    let shimPkg = null;
    let shimTarget = null;
    if (hasAppAsar) {
        try {
            const pkgBuf = readAsarFile(appAsar, "package.json");
            if (pkgBuf) shimPkg = JSON.parse(pkgBuf.toString("utf8"));
            const idxBuf = readAsarFile(appAsar, "index.js");
            if (idxBuf) shimTarget = idxBuf.toString("utf8").trim();
        } catch {
            // Original or non-standard ASAR
        }
    }

    let state = "unknown";
    if (hasBackupAsar && shimPkg?.streamUnlocker) {
        state = "installed";
    } else if (hasBackupAsar || hasUnpackedApp) {
        state = "other-mod";
    } else if (hasAppAsar) {
        state = "vanilla";
    }

    return {
        state,
        appAsar,
        backupAsar,
        unpackedAppDir,
        shimPkg,
        shimTarget
    };
}

function isProcessRunning(exeName) {
    if (process.platform !== "win32" || !exeName) return false;
    try {
        const output = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${exeName}`, "/NH"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"]
        });
        return output.toLowerCase().includes(exeName.toLowerCase());
    } catch {
        return false;
    }
}

function killProcess(exeName) {
    if (process.platform !== "win32" || !exeName) return;
    try {
        execFileSync("taskkill", ["/F", "/IM", exeName], { stdio: "ignore" });
        // Give Windows a short moment to release file handles on app.asar
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
    } catch {
        // Process may already be closed
    }
}

function resolveTarget(flags) {
    if (flags.path) {
        const resolved = path.resolve(String(flags.path));
        const resourcesDir = fs.existsSync(path.join(resolved, "resources"))
            ? path.join(resolved, "resources")
            : resolved;

        if (!fs.existsSync(path.join(resourcesDir, "app.asar")) && !fs.existsSync(path.join(resourcesDir, "_app.asar"))) {
            throw new Error(`Could not find app.asar in ${resourcesDir}`);
        }

        return {
            channel: "Custom",
            exeName: "Discord.exe",
            version: path.basename(path.dirname(resourcesDir)),
            appDir: path.dirname(resourcesDir),
            resourcesDir
        };
    }

    const installs = findDiscordInstallations();
    if (installs.length === 0) {
        throw new Error("Discord installation not found in %LOCALAPPDATA%. Pass --path <discord-app-dir> manually.");
    }

    if (flags.channel) {
        const wanted = String(flags.channel).toLowerCase();
        const match = installs.find(item => item.channel.toLowerCase() === wanted);
        if (!match) {
            throw new Error(`Channel '${flags.channel}' not found. Found: ${installs.map(i => i.channel).join(", ")}`);
        }
        return match;
    }

    return installs.find(i => i.channel === "Discord") ?? installs[0];
}

function cmdStatus() {
    const installs = findDiscordInstallations();
    if (installs.length === 0) {
        console.log("Discord installations not found in %LOCALAPPDATA%.");
        return;
    }

    for (const item of installs) {
        const info = inspectResources(item.resourcesDir);
        const running = isProcessRunning(item.exeName);
        console.log(`\n[${item.channel}] ${item.version}`);
        console.log(`  Path:    ${item.appDir}`);
        console.log(`  Running: ${running ? "yes" : "no"}`);
        console.log(`  Status:  ${info.state}`);
        if (info.state === "installed" && info.shimTarget) {
            console.log(`  Entry:   ${info.shimTarget}`);
        }
    }
    console.log("");
}

function cmdInstall(flags) {
    const target = resolveTarget(flags);
    const info = inspectResources(target.resourcesDir);

    if (info.state === "other-mod") {
        throw new Error(
            `Another Discord mod appears to be installed in ${target.resourcesDir} ` +
            `(found _app.asar or unpacked app/ without streamUnlocker marker). Uninstall it first.`
        );
    }

    if (isProcessRunning(target.exeName)) {
        if (flags.kill) {
            console.log(`Closing ${target.exeName}...`);
            killProcess(target.exeName);
        } else {
            throw new Error(
                `${target.exeName} is currently running and locks app.asar. ` +
                `Close Discord first or re-run with --kill.`
            );
        }
    }

    if (info.state === "vanilla") {
        fs.renameSync(info.appAsar, info.backupAsar);
    }

    const shimAsar = buildAsar({
        "package.json": JSON.stringify({
            name: "discord",
            main: "index.js",
            streamUnlocker: true
        }, null, 2),
        "index.js": `require(${JSON.stringify(PATCHER_PATH)});\n`
    });

    const tmpAsar = `${info.appAsar}.tmp`;
    fs.writeFileSync(tmpAsar, shimAsar);
    fs.renameSync(tmpAsar, info.appAsar);

    const verifiedPkg = JSON.parse(readAsarFile(info.appAsar, "package.json").toString("utf8"));
    if (!verifiedPkg.streamUnlocker) {
        throw new Error("ASAR verification failed after write.");
    }

    console.log(`Installed StreamUnlocker into ${target.channel} (${target.version})!`);
    console.log(`  Shim:   ${info.appAsar}`);
    console.log(`  Backup: ${info.backupAsar}`);
    console.log(`  Target: ${PATCHER_PATH}`);
    console.log("\nStart Discord to activate. To undo, run: node stream-unlocker/cli.js uninstall");
}

function cmdUninstall(flags) {
    const target = resolveTarget(flags);
    const info = inspectResources(target.resourcesDir);

    if (info.state === "vanilla") {
        console.log(`${target.channel} (${target.version}) is already clean (vanilla).`);
        return;
    }

    if (info.state === "other-mod" && !flags.force) {
        throw new Error(
            `Found _app.asar in ${target.resourcesDir}, but app.asar does not belong to StreamUnlocker. ` +
            `Refusing to touch it without --force.`
        );
    }

    if (isProcessRunning(target.exeName)) {
        if (flags.kill) {
            console.log(`Closing ${target.exeName}...`);
            killProcess(target.exeName);
        } else {
            throw new Error(
                `${target.exeName} is currently running and locks app.asar. ` +
                `Close Discord first or re-run with --kill.`
            );
        }
    }

    if (fs.existsSync(info.appAsar)) {
        fs.unlinkSync(info.appAsar);
    }
    if (fs.existsSync(info.backupAsar)) {
        fs.renameSync(info.backupAsar, info.appAsar);
    }

    console.log(`Uninstalled StreamUnlocker from ${target.channel} (${target.version}). Original app.asar restored.`);
}

function buildPortableBat(outPath) {
    const installerPath = path.join(__dirname, "src", "installer.ps1");
    const runtimeFiles = ["config.json", "src/patcher.js", "src/preload.js", "src/renderer.js"];

    const embeddedLines = ["$script:EmbeddedFiles = @{"];
    for (const rel of runtimeFiles) {
        const abs = path.join(__dirname, ...rel.split("/"));
        const b64 = fs.readFileSync(abs).toString("base64");
        embeddedLines.push(`    ${JSON.stringify(rel)} = ${JSON.stringify(b64)}`);
    }
    embeddedLines.push("}");

    const psTemplate = fs.readFileSync(installerPath, "utf8").replace(/^\uFEFF/, "");
    const placeholder = "# __EMBEDDED_FILES_PLACEHOLDER__";
    if (!psTemplate.includes(placeholder)) {
        throw new Error("Placeholder not found in src/installer.ps1");
    }

    const psBody = psTemplate.replace(placeholder, embeddedLines.join("\r\n"));
    const batHeader = [
        "@echo off",
        "chcp 65001 >nul",
        'set "SU_SELF=%~f0"',
        'powershell -NoProfile -ExecutionPolicy Bypass -Command "$raw = [System.IO.File]::ReadAllText($env:SU_SELF, [System.Text.Encoding]::UTF8); $m = \'###PS_\' + \'START###\'; $ps = $raw.Substring($raw.IndexOf($m) + $m.Length); & ([scriptblock]::Create($ps)) %*"',
        "if %errorlevel% neq 0 pause",
        "exit /b",
        "###PS_START###"
    ].join("\r\n");

    const finalBat = `${batHeader}\r\n${psBody.replace(/\r?\n/g, "\r\n")}`;
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, finalBat, "utf8");
    return outPath;
}

function cmdPack(flags) {
    const outPath = flags.out
        ? path.resolve(String(flags.out))
        : path.join(__dirname, "dist", "StreamUnlocker-Setup.bat");

    const written = buildPortableBat(outPath);
    const sizeKb = (fs.statSync(written).size / 1024).toFixed(1);
    console.log(`Built standalone portable installer: ${written} (${sizeKb} KB)`);
    console.log("You can send this single .bat file directly to a friend — no Node.js required.");
}

const ENGLISH_README = `# StreamUnlocker

Minimal standalone project based on Vencord's injector and \`FakeNitro\` stream-quality patches — **only for unlocking Go Live stream quality** in Discord Desktop (1080p / Source / 60fps without Nitro or server boosts).

Zero external npm dependencies and no build step required.

## Usage (Node.js CLI)

Check detected Discord installations and current status:
\`\`\`powershell
node cli.js status
\`\`\`

Install (close Discord first or pass \`--kill\`):
\`\`\`powershell
node cli.js install --kill
\`\`\`

Uninstall and restore original Discord \`app.asar\`:
\`\`\`powershell
node cli.js uninstall --kill
\`\`\`

Run local unit tests:
\`\`\`powershell
node cli.js test
\`\`\`

## Usage (PowerShell without Node.js)

\`\`\`powershell
powershell -NoProfile -ExecutionPolicy Bypass -File src/installer.ps1 -Mode Install
\`\`\`

## Structure

- \`cli.js\` — Node.js CLI (\`status\`, \`install\`, \`uninstall\`, \`pack\`, \`zip\`, \`test\`).
- \`config.json\` — Settings (\`enableStreamQualityBypass\`, \`enableHighVideoUploadQuality\`, \`enableDevTools\`, \`persistAfterUpdates\`).
- \`src/asar.js\` — Minimal Electron ASAR reader/writer.
- \`src/installer.ps1\` — PowerShell installer/uninstaller with ASAR backup.
- \`src/patcher.js\` — Electron main-process hook (injects \`preload.js\`, adds \`'unsafe-eval'\` to CSP, repatches after Discord host updates).
- \`src/preload.js\` — Preload shim executing \`src/renderer.js\` in the page's MAIN world via \`webFrame.executeJavaScript\`.
- \`src/renderer.js\` — Minimal lazy Webpack patcher (\`Function.prototype.m\` + \`Proxy\` + \`xxHash64\`) and 2 patches from \`FakeNitro\`.

## Verification in Discord

If \`enableDevTools\` is \`true\` in \`config.json\`, press \`Ctrl + Shift + I\` in Discord, open **Console**, and run:
\`\`\`js
__StreamUnlocker.getStatus()
\`\`\`
\`appliedPatches\` should list \`FakeNitro:StreamPermissions\` and \`FakeNitro:StreamBoostTiers\` (once the stream quality selector is opened).
`;

function cmdZip(flags) {
    if (process.platform !== "win32") {
        throw new Error("'zip' currently relies on Windows PowerShell .NET ZipFile.");
    }

    const noBat = Boolean(flags["no-bat"]);
    const distDir = path.join(__dirname, "dist");
    const batPath = noBat ? "" : buildPortableBat(path.join(distDir, "StreamUnlocker-Setup.bat"));
    const defaultZipName = noBat ? "StreamUnlocker-Source.zip" : "StreamUnlocker.zip";
    const zipPath = flags.out
        ? path.resolve(String(flags.out))
        : path.join(distDir, defaultZipName);

    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    if (fs.existsSync(zipPath)) {
        fs.unlinkSync(zipPath);
    }

    const filesToInclude = [
        ...(noBat ? [] : ["README.md"]),
        "config.json",
        "cli.js",
        "test.js",
        "src/asar.js",
        "src/installer.ps1",
        "src/patcher.js",
        "src/preload.js",
        "src/renderer.js"
    ];

    const psScript = [
        "Add-Type -AssemblyName System.IO.Compression",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem",
        "$zip = [System.IO.Compression.ZipFile]::Open($env:SU_ZIP_OUT, [System.IO.Compression.ZipArchiveMode]::Create)",
        "try {",
        "  if ($env:SU_ZIP_BAT) { [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $env:SU_ZIP_BAT, 'StreamUnlocker-Setup.bat', [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null }",
        "  if ($env:SU_ZIP_README) {",
        "    $entry = $zip.CreateEntry('README.md', [System.IO.Compression.CompressionLevel]::Optimal)",
        "    $writer = New-Object System.IO.StreamWriter($entry.Open(), (New-Object System.Text.UTF8Encoding($false)))",
        "    $writer.Write($env:SU_ZIP_README)",
        "    $writer.Dispose()",
        "  }",
        "  foreach ($rel in ($env:SU_ZIP_FILES -split '\\|')) {",
        "    $src = Join-Path $env:SU_ZIP_BASE ($rel -replace '/', '\\')",
        "    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $src, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null",
        "  }",
        "} finally {",
        "  $zip.Dispose()",
        "}"
    ].join("; ");

    execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript], {
        env: {
            ...process.env,
            SU_ZIP_OUT: zipPath,
            SU_ZIP_BAT: batPath,
            SU_ZIP_README: noBat ? ENGLISH_README : "",
            SU_ZIP_BASE: __dirname,
            SU_ZIP_FILES: filesToInclude.join("|")
        },
        stdio: "inherit"
    });

    const sizeKb = (fs.statSync(zipPath).size / 1024).toFixed(1);
    console.log(`Built ready-to-share archive: ${zipPath} (${sizeKb} KB)`);
}

function printHelp() {
    console.log(`StreamUnlocker CLI (based on Vencord's FakeNitro stream bypass)

Usage:
  node stream-unlocker/cli.js <command> [options]

Commands:
  status      Show detected Discord installations and injection status
  install     Inject StreamUnlocker into Discord (backs up app.asar -> _app.asar)
  uninstall   Restore original Discord _app.asar -> app.asar
  pack        Build a single standalone StreamUnlocker-Setup.bat (no Node.js needed)
  zip         Build dist/StreamUnlocker.zip with StreamUnlocker-Setup.bat and all source files
  test        Run local unit tests for ASAR, intlHash, and Webpack patcher

Options:
  --channel <name>   Discord | DiscordPTB | DiscordCanary | DiscordDevelopment
  --path <dir>       Custom Discord app-* or resources directory
  --out <file>       Output path for 'pack' (default: dist/StreamUnlocker-Setup.bat)
  --kill             Force-close Discord before modifying app.asar
  --force            Allow uninstall even if streamUnlocker marker is missing
`);
}

function main() {
    const { command, flags } = parseArgs(process.argv);

    switch (command) {
        case "status":
            cmdStatus();
            break;
        case "install":
            cmdInstall(flags);
            break;
        case "uninstall":
            cmdUninstall(flags);
            break;
        case "pack":
            cmdPack(flags);
            break;
        case "zip":
            cmdZip(flags);
            break;
        case "test":
            require("./test");
            break;
        case "help":
        default:
            printHelp();
            break;
    }
}

try {
    main();
} catch (err) {
    console.error("Error:", err.message);
    process.exitCode = 1;
}
