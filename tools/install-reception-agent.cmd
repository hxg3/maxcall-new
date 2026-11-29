@echo off
setlocal
set "BASE=http://192.168.1.32:3001/updates"
set "DIR=%LOCALAPPDATA%\maxcall-agent"

if not exist "%DIR%" mkdir "%DIR%"
REM The reception PC has a proxy that blackholes LAN hosts; bypass it.
where curl >nul 2>&1
if not errorlevel 1 (
  curl --noproxy "*" -o "%DIR%\agent.ps1" "%BASE%/agent.ps1" >nul
)
if not exist "%DIR%\agent.ps1" (
  powershell -NoProfile -Command "$w = New-Object Net.WebClient; $w.Proxy = $null; $w.DownloadFile('%BASE%/agent.ps1','%DIR%\agent.ps1')"
)
if not exist "%DIR%\agent.ps1" (
  echo FAILED: could not download agent.ps1
  exit /b 1
)

echo reception> "%DIR%\agent_machine.txt"
schtasks /Create /TN "MaxCall Remote Agent" /TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File %DIR%\agent.ps1" /SC ONLOGON /F >nul
start "" /B powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%DIR%\agent.ps1"

echo Installed: machine=reception, agent=%DIR%\agent.ps1
echo It starts automatically at every logon.
