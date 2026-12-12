"use strict";

const assert = require("assert");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { buildAsar, readAsarHeader, readAsarFile } = require("./src/asar");
const {
    runtimeHashMessageKey,
    canonicalizeMatch,
    wrapFactorySource,
    buildStreamPatches,
    createPatcher
} = require("./src/renderer");

function testAsarRoundTrip() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stream-unlocker-test-"));
    const asarPath = path.join(tmpDir, "app.asar");

    try {
        const pkgContent = JSON.stringify({ name: "discord", main: "index.js", streamUnlocker: true });
        const idxContent = 'require("D:\\\\Діскорд\\\\stream-unlocker\\\\src\\\\patcher.js");\n';

        const buf = buildAsar({
            "package.json": pkgContent,
            "index.js": idxContent
        });
        fs.writeFileSync(asarPath, buf);

        const { header, dataOffset } = readAsarHeader(asarPath);
        assert.strictEqual(dataOffset % 4, 0, "ASAR dataOffset must be 4-byte aligned");
        assert.strictEqual(header.files["package.json"].offset, "0");

        const readPkg = readAsarFile(asarPath, "package.json").toString("utf8");
        const readIdx = readAsarFile(asarPath, "index.js").toString("utf8");

        assert.strictEqual(readPkg, pkgContent);
        assert.strictEqual(readIdx, idxContent);
        assert.strictEqual(readAsarFile(asarPath, "missing.js"), null);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

function testIntlHashAndCanonicalize() {
    assert.strictEqual(runtimeHashMessageKey("STREAM_FPS_OPTION"), "bW+JCW");
    assert.strictEqual(canonicalizeMatch("#{intl::STREAM_FPS_OPTION}"), '["bW+JCW"]');

    const longHash = runtimeHashMessageKey("EMOJI_POPOUT_UNJOINED_DISCOVERABLE_GUILD_DESCRIPTION");
    assert.strictEqual(longHash.length, 6);

    const canonRe = canonicalizeMatch(/guildPremiumTier:\i\.\i\.TIER_\d,?/g);
    assert.strictEqual(canonRe.test("guildPremiumTier:a.b.TIER_2,"), true);
    canonRe.lastIndex = 0;
    assert.strictEqual(canonRe.test("guildPremiumTier:foo.bar.TIER_1"), true);
}

function testWrapFactorySource() {
    const arrow = wrapFactorySource("(e,t,n)=>{e.exports=42}");
    assert.strictEqual(typeof (0, eval)(arrow), "function");

    const anonFn = wrapFactorySource("function(e,t,n){e.exports=42}");
    assert.strictEqual(typeof (0, eval)(anonFn), "function");

    const methodFn = wrapFactorySource("12345(e,t,n){e.exports=42}");
    assert.strictEqual(typeof (0, eval)(methodFn), "function");
}

function testWebpackPatcher() {
    function DummyWreq() {}
    const patches = buildStreamPatches({
        enableStreamQualityBypass: true,
        enableHighVideoUploadQuality: true
    });

    const controller = createPatcher(patches, {
        prototype: DummyWreq.prototype,
        skipEnvironmentCheck: true
    });

    const wreq = Object.assign(function req(id) {
        const mod = { exports: {} };
        wreq.m[id](mod, mod.exports, wreq);
        return mod.exports;
    }, { exports: {} });
    Object.setPrototypeOf(wreq, DummyWreq.prototype);

    // Pre-populated modules + dynamically pushed modules
    wreq.m = {
        "101": function (e) {
            e.exports = {
                canUseCustomStickersEverywhere: user => Boolean(user?.premium),
                canStreamQuality: user => Boolean(user?.premium),
                canUseHighVideoUploadQuality: user => Boolean(user?.premium)
            };
        },
        "102": (e) => {
            e.exports = { untouched: true };
        }
    };

    // Simulate webpackChunk push after initial setup
    wreq.m["205"] = function (e) {
        const Strings = { "bW+JCW": "FPS" };
        const Boost = { Tier: { TIER_1: 1, TIER_2: 2, TIER_3: 3 } };
        e.exports = {
            label: Strings["bW+JCW"],
            options: [
                { value: 30, label: "30 FPS" },
                { value: 60, guildPremiumTier:Boost.Tier.TIER_1, label: "60 FPS" }
            ]
        };
    };

    const perms = wreq("101");
    assert.strictEqual(perms.canStreamQuality({ premium: false }), true, "canStreamQuality should be unlocked");
    assert.strictEqual(perms._canStreamQuality({ premium: false }), false, "original _canStreamQuality preserved");
    assert.strictEqual(perms.canUseHighVideoUploadQuality({ premium: false }), true, "canUseHighVideoUploadQuality should be unlocked");

    const untouched = wreq("102");
    assert.strictEqual(untouched.untouched, true);

    const streamOpts = wreq("205");
    assert.strictEqual(streamOpts.options[1].value, 60);
    assert.strictEqual("guildPremiumTier" in streamOpts.options[1], false, "guildPremiumTier should be stripped");

    const status = controller.getStatus();
    assert.deepStrictEqual(status.pendingPatches, []);
    assert.strictEqual(status.appliedPatches.length, 2);
}

function testErrorFallbackInPatchedFactory() {
    function DummyWreq() {}
    const controller = createPatcher(
        [
            {
                name: "Test:RuntimeErrorFallback",
                find: "brokenHookTarget",
                replacements: [
                    {
                        match: /value:1/,
                        replace: "value:(() => { throw new Error('boom'); })()"
                    }
                ]
            }
        ],
        { prototype: DummyWreq.prototype, skipEnvironmentCheck: true }
    );

    const wreq = Object.assign(function req(id) {
        const mod = { exports: {} };
        wreq.m[id](mod, mod.exports, wreq);
        return mod.exports;
    }, {});
    Object.setPrototypeOf(wreq, DummyWreq.prototype);

    wreq.m = {
        "999": function (e) {
            const marker = "brokenHookTarget";
            e.exports = { marker, value:1 };
        }
    };

    const origError = console.error;
    console.error = () => {};
    try {
        const result = wreq("999");
        assert.strictEqual(controller.getStatus().appliedPatches.length, 1, "Test patch must have been applied");
        assert.strictEqual(result.value, 1, "Should fall back to original factory when patched factory throws");
    } finally {
        console.error = origError;
    }
}

function testPortableBatEndToEnd() {
    if (process.platform !== "win32") return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "su-bat-e2e-"));
    const batDir = path.join(tmpDir, "Тест Пробіл");
    const batPath = path.join(batDir, "StreamUnlocker-Setup.bat");
    const fakeLocalAppData = path.join(tmpDir, "LocalAppData");
    const fakeResources = path.join(fakeLocalAppData, "Discord", "app-1.0.9999", "resources");
    const fakeAppAsar = path.join(fakeResources, "app.asar");
    const fakeBackupAsar = path.join(fakeResources, "_app.asar");
    const fakeInstallDir = path.join(fakeLocalAppData, "StreamUnlocker");

    try {
        fs.mkdirSync(fakeResources, { recursive: true });
        const originalAsar = buildAsar({
            "package.json": JSON.stringify({ name: "discord", main: "bundle.js" }),
            "bundle.js": "console.log('vanilla');\n"
        });
        fs.writeFileSync(fakeAppAsar, originalAsar);

        // Pack single-file .bat into a directory with Cyrillic + spaces
        execFileSync(process.execPath, [path.join(__dirname, "cli.js"), "pack", "--out", batPath], {
            stdio: "pipe"
        });
        assert.strictEqual(fs.existsSync(batPath), true, "Packed .bat should exist");

        const env = { ...process.env, LOCALAPPDATA: fakeLocalAppData };

        // Run automatic install via .bat (no Node.js used by the installer!)
        execFileSync("cmd.exe", ["/c", batPath, "-Mode", "Auto", "-NoLaunch", "-NoPause"], {
            env,
            stdio: "pipe"
        });

        assert.strictEqual(fs.existsSync(fakeBackupAsar), true, "_app.asar backup should exist");
        assert.strictEqual(Buffer.compare(fs.readFileSync(fakeBackupAsar), originalAsar), 0, "Backup should match original ASAR");

        const shimPkg = JSON.parse(readAsarFile(fakeAppAsar, "package.json").toString("utf8"));
        assert.strictEqual(shimPkg.streamUnlocker, true, "Shim ASAR package.json should contain streamUnlocker marker");

        const shimIdx = readAsarFile(fakeAppAsar, "index.js").toString("utf8");
        assert.strictEqual(shimIdx.includes("StreamUnlocker"), true, "Shim index.js should point to StreamUnlocker");

        for (const rel of ["config.json", "Uninstall.bat", "src/patcher.js", "src/preload.js", "src/renderer.js"]) {
            assert.strictEqual(fs.existsSync(path.join(fakeInstallDir, rel)), true, `Installed file missing: ${rel}`);
        }

        // Run uninstall via the same .bat
        execFileSync("cmd.exe", ["/c", batPath, "-Mode", "Uninstall", "-NoLaunch", "-NoPause"], {
            env,
            stdio: "pipe"
        });

        assert.strictEqual(fs.existsSync(fakeBackupAsar), false, "_app.asar should be restored and removed");
        assert.strictEqual(Buffer.compare(fs.readFileSync(fakeAppAsar), originalAsar), 0, "Original app.asar should be restored");
        assert.strictEqual(fs.existsSync(fakeInstallDir), false, "StreamUnlocker install dir should be cleaned up");
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

function runAll() {
    const tests = [
        ["ASAR build & read round-trip", testAsarRoundTrip],
        ["xxHash64 intl key & canonicalizeMatch", testIntlHashAndCanonicalize],
        ["wrapFactorySource across function styles", testWrapFactorySource],
        ["Webpack lazy patcher & FakeNitro stream patches", testWebpackPatcher],
        ["Fallback to original factory on runtime error", testErrorFallbackInPatchedFactory],
        ["Portable .bat pack + PowerShell install/uninstall E2E", testPortableBatEndToEnd]
    ];

    for (const [name, fn] of tests) {
        fn();
        console.log(`PASS: ${name}`);
    }
}

runAll();
