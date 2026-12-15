# yu: tell Yu (YuPe Company) something, and she tells you out loud.
#
#   yu notify "Build finished" [--from "Claude Code"] [--status done|failed|info]
#   yu run <command ...>        runs the command, then Yu says whether it worked and how long it took
#   yu status                   is Yu listening?
#
# Talks only to the app on this PC (127.0.0.1), using the token in %LOCALAPPDATA%\YuPe Company\notify.json.
# Exit codes: 0 sent, 2 Yu isn't running, 3 refused; `yu run` returns the command's own exit code.

$ErrorActionPreference = "Stop"
$info = Join-Path $env:LOCALAPPDATA "YuPe Company\notify.json"

function Get-YuEndpoint {
    if (-not (Test-Path $info)) { return $null }
    try { return Get-Content $info -Raw | ConvertFrom-Json } catch { return $null }
}

function Send-YuNote([string]$Message, [string]$From, [string]$Status) {
    $ep = Get-YuEndpoint
    if (-not $ep) { [Console]::Error.WriteLine("yu: YuPe Company hasn't been started yet."); return 2 }
    $body = @{ message = $Message; from = $From; status = $Status } | ConvertTo-Json -Compress
    try {
        Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$($ep.port)/notify" -TimeoutSec 5 `
            -Headers @{ Authorization = "Bearer $($ep.token)" } -ContentType "application/json; charset=utf-8" `
            -Body ([Text.Encoding]::UTF8.GetBytes($body)) | Out-Null
        return 0
    } catch {
        $code = $_.Exception.Response.StatusCode.value__
        if ($code) { [Console]::Error.WriteLine("yu: refused ($code): $($_.ErrorDetails.Message)"); return 3 }
        [Console]::Error.WriteLine("yu: YuPe Company isn't running."); return 2
    }
}

$cmd = if ($args.Count) { [string]$args[0] } else { "help" }
$rest = @(if ($args.Count -gt 1) { $args[1..($args.Count - 1)] })
$from = if ($env:YU_FROM) { $env:YU_FROM } else { "a script" }
$status = "info"

switch ($cmd.ToLower()) {
    "notify" {
        $words = New-Object System.Collections.Generic.List[string]
        for ($i = 0; $i -lt $rest.Count; $i++) {
            $a = [string]$rest[$i]
            if ($a -in "--from", "-from", "-f") { $from = [string]$rest[++$i] }
            elseif ($a -in "--status", "-status", "-s") { $status = ([string]$rest[++$i]).ToLower() }
            else { $words.Add($a) }
        }
        $msg = ($words -join " ").Trim()
        if (-not $msg -and [Console]::IsInputRedirected) { $msg = ([Console]::In.ReadToEnd()).Trim() }
        if (-not $msg) { [Console]::Error.WriteLine('usage: yu notify "message" [--from NAME] [--status done|failed|info]'); exit 1 }
        exit (Send-YuNote $msg $from $status)
    }
    "run" {
        if (-not $rest.Count) { [Console]::Error.WriteLine("usage: yu run <command ...>"); exit 1 }
        $line = ($rest | ForEach-Object { $s = [string]$_; if ($s -match '\s') { "`"$s`"" } else { $s } }) -join " "
        $t = [Diagnostics.Stopwatch]::StartNew()
        & cmd.exe /d /c $line
        $code = $LASTEXITCODE
        $secs = [int]$t.Elapsed.TotalSeconds
        $took = if ($secs -ge 120) { "$([math]::Round($secs / 60)) min" } else { "$secs s" }
        $short = if ($line.Length -gt 120) { $line.Substring(0, 117) + "..." } else { $line }
        if ($code -eq 0) { $null = Send-YuNote "``$short`` finished OK after $took." $(if ($env:YU_FROM) { $from } else { "a command" }) "done" }
        else { $null = Send-YuNote "``$short`` FAILED (exit code $code) after $took." $(if ($env:YU_FROM) { $from } else { "a command" }) "failed" }
        exit $code
    }
    "status" {
        $ep = Get-YuEndpoint
        if (-not $ep) { "Yu: not started yet"; exit 2 }
        try { Invoke-RestMethod "http://127.0.0.1:$($ep.port)/health" -TimeoutSec 3 | Out-Null; "Yu: listening on 127.0.0.1:$($ep.port)"; exit 0 }
        catch { "Yu: not running"; exit 2 }
    }
    default {
        @"
yu: tell Yu (YuPe Company) something, and she tells you out loud.

  yu notify "Build finished" [--from "Claude Code"] [--status done|failed|info]
  yu run <command ...>     run a command; Yu says when it's done and whether it worked
  yu status                check that Yu is listening

Set YU_FROM to name the sender by default (e.g. in an agent's environment).
"@
        exit $(if ($cmd -in "help", "-h", "--help", "/?") { 0 } else { 1 })
    }
}
