"use strict";

const fs = require("fs");

/**
 * Builds a minimal Electron ASAR archive buffer from a flat map of `{ filename: string | Buffer }`.
 * Follows Chromium Pickle framing used by `@electron/asar`.
 * @param {Record<string, string | Buffer>} files
 * @returns {Buffer}
 */
function buildAsar(files) {
    const entries = Object.entries(files).map(([name, data]) => [
        name,
        Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8")
    ]);

    const headerObj = { files: {} };
    let offset = 0;

    for (const [name, buf] of entries) {
        headerObj.files[name] = {
            size: buf.length,
            offset: String(offset)
        };
        offset += buf.length;
    }

    const jsonBuf = Buffer.from(JSON.stringify(headerObj), "utf8");
    const paddedJsonLen = (jsonBuf.length + 3) & ~3;

    const headerPickle = Buffer.alloc(16 + paddedJsonLen, 0);
    headerPickle.writeUInt32LE(4, 0);
    headerPickle.writeUInt32LE(paddedJsonLen + 8, 4);
    headerPickle.writeUInt32LE(paddedJsonLen + 4, 8);
    headerPickle.writeUInt32LE(jsonBuf.length, 12);
    jsonBuf.copy(headerPickle, 16);

    return Buffer.concat([headerPickle, ...entries.map(([, buf]) => buf)]);
}

/**
 * Parses the JSON directory header from an ASAR file and returns `{ header, dataOffset }`.
 * @param {string} asarPath
 */
function readAsarHeader(asarPath) {
    const fd = fs.openSync(asarPath, "r");
    try {
        const prefix = Buffer.alloc(16);
        const bytesRead = fs.readSync(fd, prefix, 0, 16, 0);
        if (bytesRead < 16) {
            throw new Error(`Invalid ASAR file (too small): ${asarPath}`);
        }

        const headerSize = prefix.readUInt32LE(4);
        const jsonLen = prefix.readUInt32LE(12);
        const jsonBuf = Buffer.alloc(jsonLen);
        fs.readSync(fd, jsonBuf, 0, jsonLen, 16);

        return {
            header: JSON.parse(jsonBuf.toString("utf8")),
            dataOffset: 8 + headerSize
        };
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Reads a single file from an ASAR archive, returning null if missing or unpacked.
 * @param {string} asarPath
 * @param {string} filePath
 * @returns {Buffer | null}
 */
function readAsarFile(asarPath, filePath) {
    const { header, dataOffset } = readAsarHeader(asarPath);
    const parts = filePath.replaceAll("\\", "/").split("/").filter(Boolean);

    let node = header;
    for (const part of parts) {
        node = node?.files?.[part];
        if (!node) return null;
    }

    if (typeof node.size !== "number" || node.offset == null || node.unpacked) {
        return null;
    }

    const fd = fs.openSync(asarPath, "r");
    try {
        const out = Buffer.alloc(node.size);
        fs.readSync(fd, out, 0, node.size, dataOffset + Number(node.offset));
        return out;
    } finally {
        fs.closeSync(fd);
    }
}

module.exports = {
    buildAsar,
    readAsarHeader,
    readAsarFile
};
