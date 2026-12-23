# Registers a hidden logon scheduled task ("PiRelay") that runs client.mjs and restarts it if it exits.
# Run from an elevated or normal PowerShell:  powershell -ExecutionPolicy Bypass -File .\install-task.ps1
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('//B "' + (Join-Path $here 'run-hidden.vbs') + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName 'PiRelay' -Action $action -Trigger $trigger -Settings $settings -RunLevel Limited -Force | Out-Null
Start-ScheduledTask -TaskName 'PiRelay'
Write-Output 'PiRelay task registered and started'
