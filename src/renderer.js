(function (globalScope) {
    "use strict";

    // --- 1. Minimal xxHash64 + Discord intl key hashing (for #{intl::...}) ---

    const PRIME64_1 = 11400714785074694791n;
    const PRIME64_2 = 14029467366897019727n;
    const PRIME64_3 = 1609587929392839161n;
    const PRIME64_4 = 9650029242287828579n;
    const PRIME64_5 = 2870177450012600261n;
    const BITMASK64 = (1n << 64n) - 1n;

    const BASE64_TABLE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".split("");
    const textEncoder = new TextEncoder();

    const IS_BIG_ENDIAN = (() => {
        const array = new Uint8Array(4);
        const view = new Uint32Array(array.buffer);
        return !((view[0] = 1) & array[0]);
    })();

    function trunc64(value) {
        return BigInt.asUintN(64, value);
    }

    function rotl64(value, rotation) {
        return ((value << rotation) & BITMASK64) | (value >> (64n - rotation));
    }

    function readU64LE(bytes, offset) {
        return (
            BigInt(bytes[offset]) |
            (BigInt(bytes[offset + 1]) << 8n) |
            (BigInt(bytes[offset + 2]) << 16n) |
            (BigInt(bytes[offset + 3]) << 24n) |
            (BigInt(bytes[offset + 4]) << 32n) |
            (BigInt(bytes[offset + 5]) << 40n) |
            (BigInt(bytes[offset + 6]) << 48n) |
            (BigInt(bytes[offset + 7]) << 56n)
        );
    }

    function xxhash64(input, seed = 0) {
        const bytes = typeof input === "string" ? textEncoder.encode(input) : input;
        const len = bytes.length;
        const seed64 = BigInt.asUintN(32, BigInt(seed));
        let p = 0;
        let h64;

        if (len >= 32) {
            let v1 = trunc64(seed64 + PRIME64_1 + PRIME64_2);
            let v2 = trunc64(seed64 + PRIME64_2);
            let v3 = seed64;
            let v4 = trunc64(seed64 - PRIME64_1);
            const limit = len - 32;

            while (p <= limit) {
                v1 = trunc64(rotl64(trunc64(v1 + readU64LE(bytes, p) * PRIME64_2), 31n) * PRIME64_1);
                v2 = trunc64(rotl64(trunc64(v2 + readU64LE(bytes, p + 8) * PRIME64_2), 31n) * PRIME64_1);
                v3 = trunc64(rotl64(trunc64(v3 + readU64LE(bytes, p + 16) * PRIME64_2), 31n) * PRIME64_1);
                v4 = trunc64(rotl64(trunc64(v4 + readU64LE(bytes, p + 24) * PRIME64_2), 31n) * PRIME64_1);
                p += 32;
            }

            h64 = trunc64(rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n));
            for (const v of [v1, v2, v3, v4]) {
                h64 = trunc64(h64 ^ (rotl64(trunc64(v * PRIME64_2), 31n) * PRIME64_1));
                h64 = trunc64(h64 * PRIME64_1 + PRIME64_4);
            }
        } else {
            h64 = trunc64(seed64 + PRIME64_5);
        }

        h64 = trunc64(h64 + BigInt(len));

        while (p <= len - 8) {
            const k1 = trunc64(rotl64(trunc64(readU64LE(bytes, p) * PRIME64_2), 31n) * PRIME64_1);
            h64 = trunc64(rotl64(h64 ^ k1, 27n) * PRIME64_1 + PRIME64_4);
            p += 8;
        }

        if (p + 4 <= len) {
            const u =
                BigInt(bytes[p]) |
                (BigInt(bytes[p + 1]) << 8n) |
                (BigInt(bytes[p + 2]) << 16n) |
                (BigInt(bytes[p + 3]) << 24n);
            h64 = trunc64(rotl64(h64 ^ trunc64(u * PRIME64_1), 23n) * PRIME64_2 + PRIME64_3);
            p += 4;
        }

        while (p < len) {
            const u = BigInt(bytes[p++]);
            h64 = trunc64(rotl64(h64 ^ trunc64(u * PRIME64_5), 11n) * PRIME64_1);
        }

        h64 = trunc64((h64 ^ (h64 >> 33n)) * PRIME64_2);
        h64 = trunc64((h64 ^ (h64 >> 29n)) * PRIME64_3);
        h64 = trunc64(h64 ^ (h64 >> 32n));

        return h64;
    }

    function numberToBytes(number) {
        let value = BigInt(number);
        const array = [];
        const byteCount = Math.ceil(Math.floor(Math.log2(Number(value)) + 1) / 8);
        for (let i = 0; i < byteCount; i++) {
            array.unshift(Number((value >> BigInt(8 * i)) & 255n));
        }
        const bytes = new Uint8Array(array);
        return IS_BIG_ENDIAN ? bytes : bytes.reverse();
    }

    function runtimeHashMessageKey(key) {
        const bytes = numberToBytes(xxhash64(key, 0));
        return [
            BASE64_TABLE[bytes[0] >> 2],
            BASE64_TABLE[((bytes[0] & 0x03) << 4) | (bytes[1] >> 4)],
            BASE64_TABLE[((bytes[1] & 0x0f) << 2) | (bytes[2] >> 6)],
            BASE64_TABLE[bytes[2] & 0x3f],
            BASE64_TABLE[bytes[3] >> 2],
            BASE64_TABLE[((bytes[3] & 0x03) << 4) | (bytes[4] >> 4)]
        ].join("");
    }

    // --- 2. Vencord-compatible patch DSL helpers ---

    function wrapFactorySource(source) {
        const isArrowFunction = source.startsWith("(");
        const functionKeyword = isArrowFunction ? "" : "function";
        return "0," + functionKeyword + source.slice(source.indexOf("("));
    }

    function canonicalizeMatch(match) {
        const isString = typeof match === "string";
        let partial = isString ? match : match.source;

        partial = partial.replaceAll(/#{intl::([\w$+/]*)(?:::(\w+))?}/g, (_, key, modifier) => {
            const hashed = modifier === "raw" ? key : runtimeHashMessageKey(key);
            const hasSpecialChars = !Number.isNaN(Number(hashed[0])) || hashed.includes("+") || hashed.includes("/");

            if (hasSpecialChars) {
                return isString
                    ? `["${hashed}"]`
                    : String.raw`(?:\["${hashed}"\])`.replaceAll("+", "\\+");
            }
            return isString ? `.${hashed}` : String.raw`(?:\.${hashed})`;
        });

        if (isString) {
            return partial;
        }

        const canonSource = partial.replaceAll(/(\\*)\\i/g, (full, leadingEscapes) =>
            leadingEscapes.length % 2 === 0
                ? `${leadingEscapes}(?:[A-Za-z_$][\\w$]*)`
                : full.slice(1)
        );
        const canonRegex = new RegExp(canonSource, match.flags);
        canonRegex.toString = match.toString.bind(match);
        return canonRegex;
    }

    // --- 3. Stream quality unlock patches (extracted from FakeNitro) ---

    function buildStreamPatches(config = {}) {
        if (config.enableStreamQualityBypass === false) {
            return [];
        }

        const permissionReplacements = [
            {
                match: /canStreamQuality:/,
                replace: "$&()=>true,_$&"
            }
        ];

        if (config.enableHighVideoUploadQuality !== false) {
            permissionReplacements.push({
                match: /canUseHighVideoUploadQuality:/,
                replace: "$&()=>true,_$&"
            });
        }

        return [
            {
                name: "FakeNitro:StreamPermissions",
                find: "canUseCustomStickersEverywhere:",
                replacements: permissionReplacements
            },
            {
                name: "FakeNitro:StreamBoostTiers",
                find: "#{intl::STREAM_FPS_OPTION}",
                replacements: [
                    {
                        match: /guildPremiumTier:\i\.\i\.TIER_\d,?/g,
                        replace: ""
                    }
                ]
            }
        ];
    }

    // --- 4. Minimal lazy Webpack patcher ---

    const SYM_ORIGINAL_MODULE_FACTORIES = Symbol("StreamUnlocker.originalModuleFactories");
    const SYM_IS_PROXIED_FACTORY = Symbol("StreamUnlocker.isProxiedFactory");
    const SYM_ORIGINAL_FACTORY = Symbol("StreamUnlocker.originalFactory");

    function define(target, prop, attributes) {
        if (Object.hasOwn(attributes, "value")) {
            attributes.writable = true;
        }
        return Reflect.defineProperty(target, prop, {
            configurable: true,
            enumerable: true,
            ...attributes
        });
    }

    function createPatcher(rawPatches, options = {}) {
        const prototypeTarget = options.prototype ?? Function.prototype;
        const skipEnvCheck = options.skipEnvironmentCheck === true;

        const patches = rawPatches.map(patch => ({
            ...patch,
            find: canonicalizeMatch(patch.find),
            replacements: patch.replacements.map(rep => ({
                ...rep,
                match: canonicalizeMatch(rep.match)
            }))
        }));

        const allWebpackInstances = new Set();
        const factoryModuleIds = new WeakMap();
        const appliedPatches = [];

        function defineInWebpackInstances(moduleId, factory) {
            for (const wreq of allWebpackInstances) {
                define(wreq.m, moduleId, { value: factory });
            }
        }

        function patchFactory(moduleId, originalFactory) {
            const originalCode = String(originalFactory);
            let patchedCode = wrapFactorySource(originalCode);
            let patchedFactory = originalFactory;

            for (let i = 0; i < patches.length; i++) {
                const patch = patches[i];
                const matchesModule = typeof patch.find === "string"
                    ? originalCode.includes(patch.find)
                    : (patch.find.global && (patch.find.lastIndex = 0), patch.find.test(originalCode));

                if (!matchesModule) continue;

                let replacementsApplied = 0;

                for (const replacement of patch.replacements) {
                    if (typeof replacement.match !== "string" && replacement.match.global) {
                        replacement.match.lastIndex = 0;
                    }

                    let candidateCode = "";
                    try {
                        candidateCode = patchedCode.replace(replacement.match, replacement.replace);
                        if (candidateCode === patchedCode) {
                            console.warn(`[StreamUnlocker] Patch ${patch.name} matched module ${String(moduleId)}, but replacement had no effect:`, replacement.match);
                            continue;
                        }

                        const source = `// Webpack Module ${String(moduleId)} - Patched by ${patch.name}\n${candidateCode}\n//# sourceURL=file:///StreamUnlockerModule${String(moduleId)}`;
                        const evaluatedFactory = (0, eval)(source);

                        patchedCode = candidateCode;
                        patchedFactory = evaluatedFactory;
                        replacementsApplied++;
                    } catch (err) {
                        console.error(`[StreamUnlocker] Patch ${patch.name} errored on module ${String(moduleId)}:`, err);
                    }
                }

                if (replacementsApplied > 0) {
                    appliedPatches.push({
                        name: patch.name,
                        moduleId: String(moduleId),
                        replacementsApplied
                    });
                    console.info(`[StreamUnlocker] Applied ${patch.name} to module ${String(moduleId)}`);
                }

                if (!patch.all) {
                    patches.splice(i--, 1);
                }
            }

            if (patchedFactory !== originalFactory) {
                patchedFactory[SYM_ORIGINAL_FACTORY] = originalFactory;
            }

            return patchedFactory;
        }

        function runFactoryWithWrap(patchedFactory, originalFactory, moduleId, thisArg, argArray) {
            defineInWebpackInstances(moduleId, originalFactory);

            try {
                return patchedFactory.apply(thisArg, argArray);
            } catch (err) {
                if (patchedFactory === originalFactory) {
                    throw err;
                }
                console.error(`[StreamUnlocker] Patched factory ${String(moduleId)} threw; falling back to original:`, err);
                return originalFactory.apply(thisArg, argArray);
            }
        }

        const moduleFactoryHandler = {
            apply(target, thisArg, argArray) {
                const moduleId = target.name || factoryModuleIds.get(target) || "";
                const originalFactory = target[SYM_ORIGINAL_FACTORY] ?? target;

                if (target[SYM_ORIGINAL_FACTORY] != null) {
                    return runFactoryWithWrap(target, originalFactory, moduleId, thisArg, argArray);
                }

                const patchedFactory = patchFactory(moduleId, target);
                return runFactoryWithWrap(patchedFactory, target, moduleId, thisArg, argArray);
            },

            get(target, prop, receiver) {
                if (prop === SYM_IS_PROXIED_FACTORY) {
                    return true;
                }

                const originalFactory = target[SYM_ORIGINAL_FACTORY] ?? target;
                if (prop === "toString") {
                    const toStringFn = Reflect.get(originalFactory, prop, originalFactory);
                    return toStringFn.bind(originalFactory);
                }

                return Reflect.get(target, prop, receiver);
            }
        };

        function updateExistingFactory(moduleFactories, moduleId, newFactory, newProxiedFactory, ignoreExistingInTarget) {
            let existingFactory;
            for (const wreq of allWebpackInstances) {
                const rawFactories = wreq.m[SYM_ORIGINAL_MODULE_FACTORIES] ?? wreq.m;
                if (ignoreExistingInTarget && rawFactories === moduleFactories) {
                    continue;
                }
                if (Object.hasOwn(wreq.m, moduleId)) {
                    existingFactory = wreq.m[moduleId];
                    break;
                }
            }

            if (!existingFactory) return false;

            if (existingFactory[SYM_ORIGINAL_FACTORY] != null) {
                existingFactory[SYM_ORIGINAL_FACTORY] = newFactory;
            } else {
                defineInWebpackInstances(moduleId, newProxiedFactory);
            }

            return true;
        }

        function proxyFactoryAndUpdateExisting(moduleFactories, moduleId, newFactory, receiver, ignoreExistingInTarget = false) {
            if (typeof newFactory !== "function") {
                return Reflect.set(moduleFactories, moduleId, newFactory, receiver);
            }

            factoryModuleIds.set(newFactory, moduleId);
            const proxiedFactory = new Proxy(newFactory, moduleFactoryHandler);

            if (updateExistingFactory(moduleFactories, moduleId, newFactory, proxiedFactory, ignoreExistingInTarget)) {
                return true;
            }

            return Reflect.set(moduleFactories, moduleId, proxiedFactory, receiver);
        }

        const moduleFactoriesHandler = {
            get(target, prop, receiver) {
                if (prop === SYM_ORIGINAL_MODULE_FACTORIES) {
                    return target;
                }
                return Reflect.get(target, prop, receiver);
            },
            set: proxyFactoryAndUpdateExisting
        };

        define(prototypeTarget, "m", {
            enumerable: false,

            set(originalModules) {
                define(this, "m", { value: originalModules });

                let fileName;
                if (!skipEnvCheck) {
                    const { stack } = new Error();
                    if (!stack?.includes("http") || stack.match(/at \d+? \(/) || !String(this).includes("exports:{}")) {
                        return;
                    }

                    fileName = stack.match(/\/assets\/(.+?\.js)/)?.[1];
                    if (["sentry", "libdiscore", "fast-connect"].some(name => fileName?.toLowerCase()?.includes(name))) {
                        return;
                    }
                }

                let bundlePathTimeout;
                let onChunksLoadedTimeout;

                const patchThisInstance = () => {
                    allWebpackInstances.add(this);

                    for (const moduleId in originalModules) {
                        proxyFactoryAndUpdateExisting(originalModules, moduleId, originalModules[moduleId], originalModules, true);
                    }

                    define(originalModules, Symbol.toStringTag, {
                        value: "ModuleFactories",
                        enumerable: false
                    });

                    define(this, "m", { value: new Proxy(originalModules, moduleFactoriesHandler) });
                    console.info("[StreamUnlocker] Hooked Webpack instance" + (fileName ? ` (${fileName})` : ""));
                };

                if (skipEnvCheck) {
                    patchThisInstance();
                    return;
                }

                define(this, "p", {
                    enumerable: false,
                    set(bundlePath) {
                        define(this, "p", { value: bundlePath });
                        clearTimeout(bundlePathTimeout);

                        if (bundlePath !== "/assets/" || /(?:=>|{return)"[^"]+?"[^=]/.exec(String(this.u))) {
                            return;
                        }

                        patchThisInstance();
                    }
                });

                define(this, "O", {
                    enumerable: false,
                    set(onChunksLoaded) {
                        define(this, "O", { value: onChunksLoaded });
                        clearTimeout(onChunksLoadedTimeout);

                        const wreq = this;
                        define(onChunksLoaded, "j", {
                            enumerable: false,
                            set(j) {
                                define(this, "j", { value: j });
                                if (wreq.p == null) {
                                    patchThisInstance();
                                }
                            }
                        });
                    }
                });

                bundlePathTimeout = setTimeout(() => Reflect.deleteProperty(this, "p"), 0);
                onChunksLoadedTimeout = setTimeout(() => Reflect.deleteProperty(this, "O"), 0);
            }
        });

        return {
            getStatus() {
                return {
                    pendingPatches: patches.map(p => p.name),
                    appliedPatches: [...appliedPatches]
                };
            }
        };
    }

    function initStreamUnlocker(scope) {
        const config = scope.__STREAM_UNLOCKER_CONFIG__ || {};
        const patches = buildStreamPatches(config);

        if (patches.length === 0) {
            console.info("[StreamUnlocker] Disabled via config.json");
            return;
        }

        const controller = createPatcher(patches);
        scope.__StreamUnlocker = {
            config,
            getStatus: controller.getStatus
        };

        console.info("[StreamUnlocker] Initialized with", patches.length, "stream patches");
    }

    if (typeof module !== "undefined" && module.exports) {
        module.exports = {
            xxhash64,
            runtimeHashMessageKey,
            wrapFactorySource,
            canonicalizeMatch,
            buildStreamPatches,
            createPatcher
        };
    } else {
        initStreamUnlocker(globalScope);
    }
})(typeof window !== "undefined" ? window : globalThis);
