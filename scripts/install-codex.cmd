@echo off
setlocal
set "agentHubInstaller=%~dp0scripts\install-codex.ps1"
if not exist "%agentHubInstaller%" set "agentHubInstaller=%~dp0install-codex.ps1"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%agentHubInstaller%" %*
set "agentHubExit=%errorlevel%"
if not "%agentHubExit%"=="0" pause
exit /b %agentHubExit%
