# Installs or updates the pi-relay client on Windows and registers its logon task.
# The client has no dependencies (it uses Node's built-in WebSocket, Node.js 22+); run.cmd finds node itself
# (PATH, the usual install folders, or the node bundled with Pi Roam).
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -ServerUrl wss://relay.example.com/__pi_relay/connect -Token <TOKEN>
# Optional: -LocalPort 8799  -TargetDir "$env:LOCALAPPDATA\pi-relay"  -TaskName PiRelay  -NoTask
param(
    [Parameter(Mandatory = $true)][string]$ServerUrl,
    [Parameter(Mandatory = $true)][string]$Token,
    [int]$LocalPort = 8799,
    [string]$TargetDir = (Join-Path $env:LOCALAPPDATA 'pi-relay'),
    [string]$TaskName = 'PiRelay',
    [switch]$NoTask
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
foreach ($f in @('client.mjs', 'run.cmd', 'run-hidden.vbs')) {
    Copy-Item (Join-Path $here $f) (Join-Path $TargetDir $f) -Force
}
$cfg = [ordered]@{ url = $ServerUrl; token = $Token; localPort = $LocalPort }
$cfg | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $TargetDir 'config.json')
Write-Output ("installed client into " + $TargetDir)
if ($NoTask) { Write-Output 'skipped scheduled task (-NoTask)'; exit 0 }

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('//B "' + (Join-Path $TargetDir 'run-hidden.vbs') + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -RunLevel Limited -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Output ("task " + $TaskName + " registered and started; log: " + (Join-Path $TargetDir 'client.log'))
