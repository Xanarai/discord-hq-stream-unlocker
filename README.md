# discord-hq-stream-unlocker

Discord keeps 1080p, 60 fps and the "Source" option in Go Live behind Nitro or a boosted server. This is a small injector for the Windows desktop client that removes those checks on your side, so the quality selector lets you pick anything.

It's a stripped-down take on Vencord's injector plus two patches from its FakeNitro plugin. No npm dependencies, no build step. Windows only.

## How it works

The installer renames Discord's `app.asar` to `_app.asar` and puts a tiny shim in its place. The shim loads `src/patcher.js` in the Electron main process, which then starts the real Discord. From there:

- `patcher.js` swaps in its own `preload.js`, relaxes the CSP (`'unsafe-eval'`) and, after a Discord update, copies the shim into the new `app-*` folder.
- `preload.js` runs `renderer.js` inside the page.
- `renderer.js` hooks Discord's Webpack modules and rewrites two of them in memory: `canStreamQuality` and `canUseHighVideoUploadQuality` start returning `true`, and the `guildPremiumTier` checks on the stream options are dropped.

Nothing on disk is touched except `app.asar` (and the backup next to it).

## Install

You need either Node.js or just PowerShell.

With Node:

```powershell
node cli.js status
node cli.js install --kill
```

`status` shows which Discord builds were found (Stable, PTB, Canary, Development) and whether they're patched. `--kill` closes Discord first, because it locks `app.asar`. If you have several builds, pick one with `--channel DiscordPTB`, or point at a folder with `--path`.

One thing to know about the Node route: the shim points at `src/patcher.js` in this folder. Move or delete the folder and Discord won't start until you uninstall or reinstall.

With PowerShell only:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File src/installer.ps1 -Mode Install
```

This one copies the files to `%LOCALAPPDATA%\StreamUnlocker`, so the repo folder doesn't matter afterwards. It also drops an `Uninstall.bat` there.

If you want a single file to send to someone, `node cli.js pack` builds `dist/StreamUnlocker-Setup.bat` with everything embedded. `node cli.js zip` makes an archive with the sources too.

## Uninstall

```powershell
node cli.js uninstall --kill
```

or run `-Mode Uninstall` in the PowerShell script, or `Uninstall.bat` from the install folder. All of them put the original `app.asar` back.

## Config

`config.json` has four switches, all on by default:

- `enableStreamQualityBypass`: the main patch. Turn it off and nothing is applied.
- `enableHighVideoUploadQuality`: also patches `canUseHighVideoUploadQuality`.
- `enableDevTools`: unlocks DevTools in Discord (Ctrl+Shift+I). You can switch this off once you've checked that everything works.
- `persistAfterUpdates`: tries to re-apply the shim after Discord updates itself.

## Checking that it works

With `enableDevTools` on, open the console in Discord and run:

```js
__StreamUnlocker.getStatus()
```

`appliedPatches` should list `FakeNitro:StreamPermissions` and `FakeNitro:StreamBoostTiers`. The second one only shows up after you open the stream quality selector, since the module loads lazily.

## What can go wrong

- The patches match strings in Discord's minified code (`canUseCustomStickersEverywhere:`, `STREAM_FPS_OPTION`). When Discord changes those, a patch silently stops applying. `getStatus()` will show it as pending.
- If `_app.asar` already exists and wasn't made by this tool, you probably have another mod installed. The installer refuses to touch it; uninstall the other mod first.
- Windows only. The update-persistence code has a Linux branch, but there's no Linux installer.
- The tests (`node cli.js test`) run against fake modules and a fake `%LOCALAPPDATA%`, not a real Discord. They don't prove the patches work on the current build.

## Files

```
cli.js              CLI: status, install, uninstall, pack, zip, test
config.json         settings
src/asar.js         minimal ASAR reader/writer
src/installer.ps1   PowerShell install/uninstall
src/patcher.js      main-process hook
src/preload.js      loads renderer.js into the page
src/renderer.js     Webpack patcher and the two patches
test.js             unit and end-to-end tests
```

## Disclaimer

Modifying the Discord client is against Terms of Service, so there is low possibility that your account could be actioned for it. The code is provided as is, use it at your own risk.
