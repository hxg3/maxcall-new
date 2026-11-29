$ErrorActionPreference = 'Stop'
$ini = 'C:\maxcall\MaxCall.ini'
$lines = Get-Content -Path $ini -Encoding Unicode
$map = @{
  'audioRingDevice'   = 'Speakers (2- High Definition Au'
  'audioOutputDevice' = 'Speakers (USB ENC Audio Device)'
  'audioInputDevice'  = 'Microphone (USB ENC Audio Devic'
}
for ($i = 0; $i -lt $lines.Count; $i++) {
  foreach ($key in $map.Keys) {
    if ($lines[$i] -like ($key + '=*')) {
      $lines[$i] = $key + '="' + $map[$key] + '"'
    }
  }
}
Set-Content -Path $ini -Value $lines -Encoding Unicode
Write-Output 'INI UPDATED'
Get-Process -Name MaxCall -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2
Start-Process -FilePath 'C:\maxcall\MaxCall.exe' -WorkingDirectory 'C:\maxcall'
Write-Output 'MAXCALL RESTARTED'
