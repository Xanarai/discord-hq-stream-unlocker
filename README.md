# discord-hq-stream-unlocker

Minimal standalone tool based on Vencord's injector and `FakeNitro` stream-quality patches — **only for unlocking Go Live stream quality** in Discord Desktop (1080p / Source / 60fps without Nitro or server boosts).

Zero external npm dependencies and no build step required.

## Usage (Node.js CLI)

Check detected Discord installations and current status:
```powershell
node cli.js status
```

Install (close Discord first or pass `--kill`):
```powershell
node cli.js install --kill
```

Uninstall and restore original Discord `app.asar`:
```powershell
node cli.js uninstall --kill
```

Run local unit tests:
```powershell
node cli.js test
```

## Usage (PowerShell without Node.js)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File src/installer.ps1 -Mode Install
```

## Structure

- `cli.js` — Node.js CLI (`status`, `install`, `uninstall`, `pack`, `zip`, `test`).
- `config.json` — Settings (`enableStreamQualityBypass`, `enableHighVideoUploadQuality`, `enableDevTools`, `persistAfterUpdates`).
- `src/asar.js` — Minimal Electron ASAR reader/writer.
- `src/installer.ps1` — PowerShell installer/uninstaller with ASAR backup.
- `src/patcher.js` — Electron main-process hook (injects `preload.js`, adds `'unsafe-eval'` to CSP, repatches after Discord host updates).
- `src/preload.js` — Preload shim executing `src/renderer.js` in the page's MAIN world via `webFrame.executeJavaScript`.
- `src/renderer.js` — Minimal lazy Webpack patcher (`Function.prototype.m` + `Proxy` + `xxHash64`) and 2 patches from `FakeNitro`.

## Verification in Discord

If `enableDevTools` is `true` in `config.json`, press `Ctrl + Shift + I` in Discord, open **Console**, and run:
```js
__StreamUnlocker.getStatus()
```
`appliedPatches` should list `FakeNitro:StreamPermissions` and `FakeNitro:StreamBoostTiers` (once the stream quality selector is opened).
