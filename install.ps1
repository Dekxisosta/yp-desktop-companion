# Installs YuPe Company for the current user (no admin needed):
#   %LOCALAPPDATA%\Programs\YuPe Company   app + llm + stt + tts + companion.json
#   Start menu + desktop shortcuts, and an entry in Settings > Apps (uninstall from there).
# Run from the project folder:  powershell -ExecutionPolicy Bypass -File .\install.ps1
$ErrorActionPreference = "Stop"
$src  = $PSScriptRoot
$name = "YuPe Company"
$dest = Join-Path $env:LOCALAPPDATA "Programs\$name"
$exe  = Join-Path $dest "$name.exe"

# close a running copy (old or new name) so files can be replaced; it stops its own background engines on exit
foreach ($p in Get-Process -Name "MikuCompanion", $name -ErrorAction SilentlyContinue) {
    $p.CloseMainWindow() | Out-Null
    if (-not $p.WaitForExit(15000)) { Stop-Process -Id $p.Id -Force }
}

Write-Host "Installing to $dest"
New-Item -ItemType Directory -Force $dest | Out-Null
Copy-Item (Join-Path $src "$name.exe") $exe -Force
foreach ($f in "companion.json", "README.md", "logo.png") { Copy-Item (Join-Path $src $f) $dest -Force }
# mirror an engine folder only if it's complete here; a partial one would delete the model that's already installed
foreach ($e in @(@("llm", "*.gguf"), @("stt", "*.bin"))) {
    $from = Join-Path $src $e[0]; $to = Join-Path $dest $e[0]
    if (Get-ChildItem $from -Filter $e[1] -ErrorAction SilentlyContinue) {
        Write-Host "Copying $($e[0]) (the big one, llm, is about 2.2 GB)..."
        robocopy $from $to /MIR /NFL /NDL /NJH /NJS /NP /XF "*.zip" | Out-Null
    } elseif (Get-ChildItem $to -Filter $e[1] -ErrorAction SilentlyContinue) {
        Write-Host "Keeping the $($e[0]) files that are already installed."
    } else {
        Write-Warning "No $($e[1]) in $from : that offline feature won't work until it's added (see README)."
    }
}
robocopy (Join-Path $src "tts") (Join-Path $dest "tts") /MIR /NFL /NDL /NJH /NJS /NP | Out-Null

# the `yu` command (yu notify / yu run / yu status) for scripts and agents, on the user PATH
$bin = Join-Path $dest "bin"
New-Item -ItemType Directory -Force $bin | Out-Null
Copy-Item (Join-Path $src "cli\yu.ps1"), (Join-Path $src "cli\yu.cmd") $bin -Force
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not (($userPath -split ";") -contains $bin)) {
    [Environment]::SetEnvironmentVariable("Path", (($userPath.TrimEnd(";"), $bin) -join ";").TrimStart(";"), "User")
    Write-Host "Added the yu command to your PATH (open a new terminal to use it)."
}

# shortcuts
$shell = New-Object -ComObject WScript.Shell
$links = @(
    (Join-Path ([Environment]::GetFolderPath("Programs")) "$name.lnk"),
    (Join-Path ([Environment]::GetFolderPath("Desktop")) "$name.lnk")
)
foreach ($l in $links) {
    $s = $shell.CreateShortcut($l)
    $s.TargetPath = $exe
    $s.WorkingDirectory = $dest
    $s.IconLocation = "$exe,0"
    $s.Description = "Yu, your desktop companion"
    $s.Save()
}

# uninstaller + Settings > Apps entry
$un = Join-Path $dest "uninstall.ps1"
@"
`$name = "$name"
foreach (`$p in Get-Process -Name `$name -ErrorAction SilentlyContinue) { `$p.CloseMainWindow() | Out-Null; if (-not `$p.WaitForExit(15000)) { Stop-Process -Id `$p.Id -Force } }
Remove-Item (Join-Path ([Environment]::GetFolderPath("Programs")) "`$name.lnk"), (Join-Path ([Environment]::GetFolderPath("Desktop")) "`$name.lnk") -ErrorAction SilentlyContinue
Remove-Item "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\YuPeCompany" -Recurse -ErrorAction SilentlyContinue
`$up = [Environment]::GetEnvironmentVariable("Path", "User")
[Environment]::SetEnvironmentVariable("Path", ((`$up -split ";") | Where-Object { `$_ -and `$_ -ne "$dest\bin" }) -join ";", "User")
Remove-Item (Join-Path `$env:LOCALAPPDATA "YuPe Company") -Recurse -ErrorAction SilentlyContinue
Start-Process cmd.exe -ArgumentList '/c timeout /t 2 >nul & rmdir /s /q "$dest"' -WindowStyle Hidden
"@ | Set-Content $un -Encoding utf8

$key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\YuPeCompany"
New-Item $key -Force | Out-Null
$size = [int]((Get-ChildItem $dest -Recurse -File | Measure-Object Length -Sum).Sum / 1KB)
$vals = @{
    DisplayName = $name; DisplayVersion = "0.1.0"; Publisher = $name; DisplayIcon = "$exe,0"
    InstallLocation = $dest; UninstallString = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$un`""
}
foreach ($k in $vals.Keys) { Set-ItemProperty $key $k $vals[$k] }
Set-ItemProperty $key EstimatedSize $size -Type DWord
Set-ItemProperty $key NoModify 1 -Type DWord
Set-ItemProperty $key NoRepair 1 -Type DWord

Write-Host "Installed. Starting $name..."
Start-Process $exe -WorkingDirectory $dest
