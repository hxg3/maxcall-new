$ErrorActionPreference = 'Continue'
$version = '2'
$base = "http://192.168.1.32:3001/api/agent"
$scriptPath = $MyInvocation.MyCommand.Path
$dir = Split-Path -Parent $scriptPath
$machine = "reception"
$cfg = Join-Path $dir "agent_machine.txt"
if (Test-Path $cfg) {
  $configured = (Get-Content $cfg -First 1).Trim()
  if ($configured) { $machine = $configured }
}
$wc = New-Object Net.WebClient
# Reception has a proxy configured that blackholes LAN addresses.
[Net.WebRequest]::DefaultWebProxy = $null
$wc.Proxy = $null
$wc.Headers.Add("Content-Type", "text/plain; charset=utf-8")

function Post($text) {
  try {
    if ($text.Length -gt 180000) { $text = $text.Substring(0, 180000) }
    $null = $wc.UploadString("$base/$machine/result", "POST", $text)
  } catch {
  }
}

Post "AGENT READY v$version machine=$machine user=$env:USERNAME os=" + [Environment]::OSVersion.VersionString

while ($true) {
  try {
    $json = $wc.DownloadString("$base/$machine/cmd")
    $match = [regex]::Match($json, '"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"')
    if ($match.Success) {
      $cmd = $match.Groups[1].Value.Replace('\"', '"').Replace('\\', '\')
      if ($cmd.Length -gt 0) {
        if ($cmd -eq 'PING') {
          Post "AGENT PONG v$version"
          Start-Sleep -Seconds 4
          continue
        }
        if ($cmd -eq 'UPDATE_AGENT') {
          try {
            $dl = New-Object Net.WebClient
            [Net.WebRequest]::DefaultWebProxy = $null
            $dl.Proxy = $null
            $dl.DownloadFile("http://192.168.1.32:3001/updates/agent.ps1", $scriptPath)
            Post "AGENT UPDATED to v$version"
            Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scriptPath`"" | Out-Null
            break
          } catch {
            Post "AGENT UPDATE FAILED: $_"
            Start-Sleep -Seconds 4
            continue
          }
        }
        $psi = New-Object Diagnostics.ProcessStartInfo
        $psi.FileName = Join-Path $env:WINDIR "System32\cmd.exe"
        $psi.Arguments = "/c " + $cmd
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $proc = [Diagnostics.Process]::Start($psi)
        $stdout = $proc.StandardOutput.ReadToEnd()
        $stderr = $proc.StandardError.ReadToEnd()
        $proc.WaitForExit()
        Post ($stdout + $stderr)
      }
    }
  } catch {
    Post "AGENT ERROR: $_"
  }
  Start-Sleep -Seconds 4
}
