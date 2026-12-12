param(
    [ValidateSet("Auto", "Install", "Uninstall", "Status")]
    [string]$Mode = "Auto",
    [string]$Channel = "",
    [string]$TargetDir = $(Join-Path $env:LOCALAPPDATA "StreamUnlocker"),
    [string]$SourceDir = "",
    [switch]$NoLaunch,
    [switch]$NoPause,
    [switch]$Force
)

$ErrorActionPreference = "Stop"
try {
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

# __EMBEDDED_FILES_PLACEHOLDER__

$Channels = @(
    @{ Name = "Discord";            DirName = "Discord";            ExeName = "Discord.exe";            ProcName = "Discord" },
    @{ Name = "DiscordPTB";         DirName = "DiscordPTB";         ExeName = "DiscordPTB.exe";         ProcName = "DiscordPTB" },
    @{ Name = "DiscordCanary";      DirName = "DiscordCanary";      ExeName = "DiscordCanary.exe";      ProcName = "DiscordCanary" },
    @{ Name = "DiscordDevelopment"; DirName = "DiscordDevelopment"; ExeName = "DiscordDevelopment.exe"; ProcName = "DiscordDevelopment" }
)

function Compare-AppVersion([string]$a, [string]$b) {
    $pa = @($a.Substring(4).Split(".") | ForEach-Object { [int]$_ })
    $pb = @($b.Substring(4).Split(".") | ForEach-Object { [int]$_ })
    $len = [Math]::Max($pa.Count, $pb.Count)
    for ($i = 0; $i -lt $len; $i++) {
        $va = if ($i -lt $pa.Count) { $pa[$i] } else { 0 }
        $vb = if ($i -lt $pb.Count) { $pb[$i] } else { 0 }
        if ($va -ne $vb) { return $va.CompareTo($vb) }
    }
    return 0
}

function Find-DiscordInstallations {
    $found = @()
    foreach ($ch in $Channels) {
        $root = Join-Path $env:LOCALAPPDATA $ch.DirName
        if (-not (Test-Path -LiteralPath $root)) { continue }

        $appDirs = Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^app-\d+(\.\d+)*$' }

        if (-not $appDirs) { continue }

        $latest = $appDirs[0]
        foreach ($d in $appDirs) {
            if ((Compare-AppVersion $d.Name $latest.Name) -gt 0) {
                $latest = $d
            }
        }

        $resDir = Join-Path $latest.FullName "resources"
        if (Test-Path -LiteralPath $resDir) {
            $found += [pscustomobject]@{
                Channel      = $ch.Name
                ExeName      = $ch.ExeName
                ProcName     = $ch.ProcName
                RootDir      = $root
                Version      = $latest.Name
                AppDir       = $latest.FullName
                ResourcesDir = $resDir
            }
        }
    }
    return ,$found
}

function Read-AsarFileBytes([string]$AsarPath, [string]$RelativePath) {
    $fs = [System.IO.File]::OpenRead($AsarPath)
    try {
        $prefix = New-Object byte[] 16
        if ($fs.Read($prefix, 0, 16) -lt 16) { return $null }

        $headerSize = [BitConverter]::ToUInt32($prefix, 4)
        $jsonLen = [BitConverter]::ToUInt32($prefix, 12)
        $jsonBytes = New-Object byte[] $jsonLen
        [void]$fs.Read($jsonBytes, 0, $jsonLen)

        $header = ([System.Text.Encoding]::UTF8.GetString($jsonBytes)) | ConvertFrom-Json
        $dataOffset = [int64](8 + $headerSize)

        $node = $header
        foreach ($part in ($RelativePath -split '[\\/]' | Where-Object { $_ })) {
            $node = $node.files.$part
            if (-not $node) { return $null }
        }

        if ($null -eq $node.size -or $null -eq $node.offset -or $node.unpacked) {
            return $null
        }

        $size = [int]$node.size
        $offset = [int64]$node.offset
        $out = New-Object byte[] $size
        [void]$fs.Seek($dataOffset + $offset, [System.IO.SeekOrigin]::Begin)
        $readTotal = 0
        while ($readTotal -lt $size) {
            $n = $fs.Read($out, $readTotal, $size - $readTotal)
            if ($n -le 0) { break }
            $readTotal += $n
        }
        return ,$out
    } catch {
        return $null
    } finally {
        $fs.Dispose()
    }
}

function Write-MinimalAsar([string]$OutPath, [hashtable]$Files) {
    $orderedFiles = [ordered]@{}
    $payloadChunks = New-Object System.Collections.Generic.List[byte[]]
    $offset = 0

    foreach ($name in ($Files.Keys | Sort-Object)) {
        $val = $Files[$name]
        [byte[]]$bytes = if ($val -is [byte[]]) { $val } else { [System.Text.Encoding]::UTF8.GetBytes([string]$val) }
        $orderedFiles[$name] = [ordered]@{
            size   = $bytes.Length
            offset = "$offset"
        }
        $payloadChunks.Add($bytes)
        $offset += $bytes.Length
    }

    $headerJson = (@{ files = $orderedFiles } | ConvertTo-Json -Compress -Depth 5)
    [byte[]]$jsonBytes = [System.Text.Encoding]::UTF8.GetBytes($headerJson)
    $paddedLen = ($jsonBytes.Length + 3) -band (-bnot 3)

    $headerBuf = New-Object byte[] (16 + $paddedLen)
    [BitConverter]::GetBytes([uint32]4).CopyTo($headerBuf, 0)
    [BitConverter]::GetBytes([uint32]($paddedLen + 8)).CopyTo($headerBuf, 4)
    [BitConverter]::GetBytes([uint32]($paddedLen + 4)).CopyTo($headerBuf, 8)
    [BitConverter]::GetBytes([uint32]$jsonBytes.Length).CopyTo($headerBuf, 12)
    [Array]::Copy($jsonBytes, 0, $headerBuf, 16, $jsonBytes.Length)

    $tmpPath = "$OutPath.tmp"
    $outStream = [System.IO.File]::Create($tmpPath)
    try {
        $outStream.Write($headerBuf, 0, $headerBuf.Length)
        foreach ($chunk in $payloadChunks) {
            $outStream.Write($chunk, 0, $chunk.Length)
        }
    } finally {
        $outStream.Dispose()
    }

    if (Test-Path -LiteralPath $OutPath) {
        Remove-Item -LiteralPath $OutPath -Force
    }
    Move-Item -LiteralPath $tmpPath -Destination $OutPath -Force
}

function Get-DiscordStatus($Install) {
    $appAsar = Join-Path $Install.ResourcesDir "app.asar"
    $backupAsar = Join-Path $Install.ResourcesDir "_app.asar"
    $unpackedApp = Join-Path $Install.ResourcesDir "app"

    $hasApp = Test-Path -LiteralPath $appAsar
    $hasBackup = Test-Path -LiteralPath $backupAsar
    $hasUnpacked = Test-Path -LiteralPath $unpackedApp

    $shimPkg = $null
    if ($hasApp) {
        $pkgBytes = Read-AsarFileBytes $appAsar "package.json"
        if ($pkgBytes) {
            try {
                $shimPkg = ([System.Text.Encoding]::UTF8.GetString($pkgBytes)) | ConvertFrom-Json
            } catch {}
        }
    }

    $state = "unknown"
    if ($hasBackup -and $shimPkg -and $shimPkg.streamUnlocker -eq $true) {
        $state = "installed"
    } elseif ($hasBackup -or $hasUnpacked) {
        $state = "other-mod"
    } elseif ($hasApp) {
        $state = "vanilla"
    }

    $running = $null -ne (Get-Process -Name $Install.ProcName -ErrorAction SilentlyContinue)

    return [pscustomobject]@{
        State      = $state
        AppAsar    = $appAsar
        BackupAsar = $backupAsar
        Running    = $running
    }
}

function Get-DiscordProcesses($Install) {
    return @(
        Get-Process -Name $Install.ProcName -ErrorAction SilentlyContinue | Where-Object {
            try {
                $_.Path -and $_.Path.StartsWith($Install.RootDir, [System.StringComparison]::OrdinalIgnoreCase)
            } catch {
                $false
            }
        }
    )
}

function Stop-DiscordProcess($Install) {
    $procs = Get-DiscordProcesses $Install
    if (-not $procs -or $procs.Count -eq 0) { return $false }

    Write-Host "Закриваємо $($Install.ExeName)..." -ForegroundColor Yellow
    $procs | Stop-Process -Force -ErrorAction SilentlyContinue

    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 200
        $remaining = Get-DiscordProcesses $Install
        if (-not $remaining -or $remaining.Count -eq 0) {
            Start-Sleep -Milliseconds 300
            return $true
        }
    }
    return $true
}

function Start-DiscordProcess($Install) {
    $updateExe = Join-Path $Install.RootDir "Update.exe"
    if (Test-Path -LiteralPath $updateExe) {
        Write-Host "Запускаємо $($Install.Channel)..." -ForegroundColor Cyan
        Start-Process -FilePath $updateExe -ArgumentList "--processStart $($Install.ExeName)" | Out-Null
        return
    }

    $directExe = Join-Path $Install.AppDir $Install.ExeName
    if (Test-Path -LiteralPath $directExe) {
        Write-Host "Запускаємо $($Install.Channel)..." -ForegroundColor Cyan
        Start-Process -FilePath $directExe | Out-Null
    }
}

function Get-RuntimeFiles {
    $relativeFiles = @("config.json", "src/patcher.js", "src/preload.js", "src/renderer.js")
    $result = @{}

    if ($script:EmbeddedFiles -and $script:EmbeddedFiles.Count -gt 0) {
        foreach ($rel in $relativeFiles) {
            if (-not $script:EmbeddedFiles.ContainsKey($rel)) {
                throw "Embedded payload missing: $rel"
            }
            $result[$rel] = [Convert]::FromBase64String($script:EmbeddedFiles[$rel])
        }
        return $result
    }

    $baseDir = if ($SourceDir) { $SourceDir } else { Split-Path -Parent $PSScriptRoot }
    foreach ($rel in $relativeFiles) {
        $fullPath = Join-Path $baseDir ($rel -replace '/', '\')
        if (-not (Test-Path -LiteralPath $fullPath)) {
            throw "Не знайдено файл: $fullPath"
        }
        $result[$rel] = [System.IO.File]::ReadAllBytes($fullPath)
    }
    return $result
}

function Write-TargetFiles([string]$InstallDir) {
    $files = Get-RuntimeFiles
    $srcDir = Join-Path $InstallDir "src"
    New-Item -ItemType Directory -Path $srcDir -Force | Out-Null

    foreach ($rel in $files.Keys) {
        $dest = Join-Path $InstallDir ($rel -replace '/', '\')
        if ($rel -eq "config.json" -and (Test-Path -LiteralPath $dest)) {
            continue
        }
        [System.IO.File]::WriteAllBytes($dest, $files[$rel])
    }

    # Write a standalone Uninstall.bat inside TargetDir so the user can always uninstall later
    $uninstallBat = @'
@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop';" ^
  "$channels = @('Discord','DiscordPTB','DiscordCanary','DiscordDevelopment');" ^
  "$restarted = @();" ^
  "foreach ($ch in $channels) {" ^
  "  $root = Join-Path $env:LOCALAPPDATA $ch;" ^
  "  if (!(Test-Path -LiteralPath $root)) { continue };" ^
  "  $apps = Get-ChildItem -LiteralPath $root -Directory | Where-Object { $_.Name -match '^app-\d+(\.\d+)*$' };" ^
  "  foreach ($app in $apps) {" ^
  "    $res = Join-Path $app.FullName 'resources';" ^
  "    $appAsar = Join-Path $res 'app.asar';" ^
  "    $bakAsar = Join-Path $res '_app.asar';" ^
  "    if (Test-Path -LiteralPath $bakAsar) {" ^
  "      $wasRunning = $null -ne (Get-Process -Name $ch -ErrorAction SilentlyContinue);" ^
  "      if ($wasRunning) { Get-Process -Name $ch -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Milliseconds 600 };" ^
  "      if (Test-Path -LiteralPath $appAsar) { Remove-Item -LiteralPath $appAsar -Force };" ^
  "      Move-Item -LiteralPath $bakAsar -Destination $appAsar -Force;" ^
  "      Write-Host ('Restored original Discord in ' + $app.FullName) -ForegroundColor Green;" ^
  "      if ($wasRunning) { $upd = Join-Path $root 'Update.exe'; if (Test-Path -LiteralPath $upd) { Start-Process $upd ('--processStart ' + $ch + '.exe') } }" ^
  "    }" ^
  "  }" ^
  "};" ^
  "Write-Host 'StreamUnlocker uninstalled!' -ForegroundColor Green"
pause
'@
    [System.IO.File]::WriteAllText((Join-Path $InstallDir "Uninstall.bat"), $uninstallBat, [System.Text.Encoding]::ASCII)
}

function Select-TargetInstall($Installs) {
    if ($Installs.Count -eq 0) {
        throw "Discord не знайдено в %LOCALAPPDATA%."
    }
    if ($Channel) {
        $match = $Installs | Where-Object { $_.Channel -ieq $Channel } | Select-Object -First 1
        if (-not $match) {
            throw "Канал '$Channel' не знайдено."
        }
        return $match
    }
    $stable = $Installs | Where-Object { $_.Channel -eq "Discord" } | Select-Object -First 1
    if ($stable) { return $stable }
    return $Installs[0]
}

function Invoke-Install($Install) {
    $status = Get-DiscordStatus $Install
    if ($status.State -eq "other-mod") {
        throw "У Discord вже встановлено інший мод (_app.asar або папка app/ без маркера StreamUnlocker). Спочатку видаліть його."
    }

    $wasRunning = Stop-DiscordProcess $Install
    Write-TargetFiles $TargetDir

    $patcherPath = Join-Path $TargetDir "src\patcher.js"
    $indexContent = "require($($patcherPath | ConvertTo-Json));`n"
    $pkgContent = (@{
        name           = "discord"
        main           = "index.js"
        streamUnlocker = $true
    } | ConvertTo-Json -Depth 3)

    if ($status.State -eq "vanilla") {
        Move-Item -LiteralPath $status.AppAsar -Destination $status.BackupAsar -Force
    }

    Write-MinimalAsar -OutPath $status.AppAsar -Files @{
        "package.json" = $pkgContent
        "index.js"     = $indexContent
    }

    $verifyBytes = Read-AsarFileBytes $status.AppAsar "package.json"
    $verifyPkg = if ($verifyBytes) { ([System.Text.Encoding]::UTF8.GetString($verifyBytes)) | ConvertFrom-Json } else { $null }
    if (-not $verifyPkg -or $verifyPkg.streamUnlocker -ne $true) {
        throw "Помилка перевірки створеного app.asar."
    }

    Write-Host ""
    Write-Host "Готово! StreamUnlocker встановлено для $($Install.Channel) ($($Install.Version))." -ForegroundColor Green
    Write-Host "Файли розміщено в: $TargetDir" -ForegroundColor Gray

    if (-not $NoLaunch -and ($wasRunning -or $Mode -eq "Auto" -or $Mode -eq "Install")) {
        Start-DiscordProcess $Install
    }
}

function Invoke-Uninstall($Install) {
    $status = Get-DiscordStatus $Install
    if ($status.State -eq "vanilla") {
        Write-Host "$($Install.Channel) ($($Install.Version)) вже чистий (оригінальний)." -ForegroundColor Yellow
        return
    }
    if ($status.State -eq "other-mod" -and -not $Force) {
        throw "Знайдено _app.asar, але app.asar не належить StreamUnlocker. Не чіпаю без -Force."
    }

    $wasRunning = Stop-DiscordProcess $Install

    if (Test-Path -LiteralPath $status.AppAsar) {
        Remove-Item -LiteralPath $status.AppAsar -Force
    }
    if (Test-Path -LiteralPath $status.BackupAsar) {
        Move-Item -LiteralPath $status.BackupAsar -Destination $status.AppAsar -Force
    }

    if (Test-Path -LiteralPath $TargetDir) {
        Remove-Item -LiteralPath $TargetDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    Write-Host ""
    Write-Host "Готово! StreamUnlocker видалено, оригінальний $($Install.Channel) відновлено." -ForegroundColor Green

    if (-not $NoLaunch -and $wasRunning) {
        Start-DiscordProcess $Install
    }
}

function Show-Status($Installs) {
    if ($Installs.Count -eq 0) {
        Write-Host "Discord не знайдено в %LOCALAPPDATA%." -ForegroundColor Yellow
        return
    }

    foreach ($inst in $Installs) {
        $st = Get-DiscordStatus $inst
        Write-Host ""
        Write-Host "[$($inst.Channel)] $($inst.Version)" -ForegroundColor Cyan
        Write-Host "  Шлях:     $($inst.AppDir)"
        Write-Host "  Запущено: $(if ($st.Running) { 'так' } else { 'ні' })"
        Write-Host "  Статус:   $($st.State)"
    }
    Write-Host ""
}

try {
    $installs = Find-DiscordInstallations

    switch ($Mode) {
        "Status" {
            Show-Status $installs
        }
        "Install" {
            $target = Select-TargetInstall $installs
            Invoke-Install $target
        }
        "Uninstall" {
            $target = Select-TargetInstall $installs
            Invoke-Uninstall $target
        }
        "Auto" {
            $target = Select-TargetInstall $installs
            $st = Get-DiscordStatus $target
            Write-Host "=== StreamUnlocker ===" -ForegroundColor Cyan
            Write-Host "Знайдено: $($target.Channel) ($($target.Version)) | Статус: $($st.State)"

            if ($st.State -eq "installed") {
                Write-Host ""
                Write-Host "[1] Оновити / перевстановити"
                Write-Host "[2] Видалити (повернути стандартний Discord)"
                Write-Host "[0] Вийти"
                $choice = Read-Host "Виберіть дію"
                switch ($choice) {
                    "1" { Invoke-Install $target }
                    "2" { Invoke-Uninstall $target }
                    default { Write-Host "Вихід." }
                }
            } else {
                Invoke-Install $target
            }
        }
    }

    if (-not $NoPause -and $Mode -ne "Status") {
        Write-Host ""
        Read-Host "Натисніть Enter щоб закрити"
    }
} catch {
    Write-Host ""
    Write-Host "Помилка: $($_.Exception.Message)" -ForegroundColor Red
    if (-not $NoPause) {
        Write-Host ""
        Read-Host "Натисніть Enter щоб закрити"
    }
    exit 1
}
