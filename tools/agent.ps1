$ErrorActionPreference = 'SilentlyContinue'
$base = "http://192.168.1.32:3001/api/agent"
$machine = "reception"
$cfg = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "agent_machine.txt"
if (Test-Path $cfg) {
  $configured = (Get-Content $cfg -First 1).Trim()
  if ($configured) { $machine = $configured }
}
$wc = New-Object Net.WebClient
# Reception has a proxy configured that blackholes LAN addresses.
[Net.WebRequest]::DefaultWebProxy = $null
$wc.Proxy = $null
$wc.Headers.Add("Content-Type", "text/plain; charset=utf-8")
$hello = "AGENT READY machine=$machine user=$env:USERNAME os=" + [Environment]::OSVersion.VersionString
try { $null = $wc.UploadString("$base/$machine/result", "POST", $hello) } catch { }

while ($true) {
  try {
    $json = $wc.DownloadString("$base/$machine/cmd")
    $match = [regex]::Match($json, '"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"')
    if ($match.Success) {
      $cmd = $match.Groups[1].Value.Replace('\"', '"').Replace('\\', '\')
      if ($cmd.Length -gt 0) {
        $out = & cmd.exe /c $cmd 2>&1 | Out-String
        if ($out.Length -gt 180000) { $out = $out.Substring(0, 180000) }
        $null = $wc.UploadString("$base/$machine/result", "POST", $out)
      }
    }
  } catch {
  }
  Start-Sleep -Seconds 4
}
