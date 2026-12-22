# Zero-dependency Windows PowerShell Offline Static HTTP Server (127.0.0.1:8080)
# Used automatically by LAUNCH_OFFLINE_APP.bat if Python is not installed on the PC.

param(
  [int]$Port = 8080,
  [string]$Root = (Join-Path $PSScriptRoot "app")
)

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
$listener.Start()
Write-Host "[OK] Offline PowerShell Server running at http://127.0.0.1:$Port" -ForegroundColor Green
Write-Host "Serving folder: $Root"
Write-Host "Keep this window open while using MAG-SENTINEL RM3100. Press Ctrl+C to stop."

$mimeMap = @{
  ".html" = "text/html; charset=utf-8"
  ".css"  = "text/css; charset=utf-8"
  ".js"   = "application/javascript; charset=utf-8"
  ".json" = "application/json; charset=utf-8"
  ".png"  = "image/png"
  ".svg"  = "image/svg+xml"
  ".ico"  = "image/x-icon"
}

try {
  while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
      $stream = $client.GetStream()
      $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::ASCII, $false, 1024, $true)
      $reqLine = $reader.ReadLine()
      while ($true) {
        $hdr = $reader.ReadLine()
        if ([string]::IsNullOrEmpty($hdr)) { break }
      }

      if ($reqLine -match "^GET\s+([^\s]+)") {
        $urlPath = ($Matches[1] -split "\?")[0]
        if ($urlPath -eq "/") { $urlPath = "/index.html" }
        $safeRel = $urlPath.TrimStart("/").Replace("/", [System.IO.Path]::DirectorySeparatorChar)
        $filePath = [System.IO.Path]::GetFullPath((Join-Path $Root $safeRel))

        if ($filePath.StartsWith([System.IO.Path]::GetFullPath($Root)) -and (Test-Path $filePath -PathType Leaf)) {
          $bytes = [System.IO.File]::ReadAllBytes($filePath)
          $ext = [System.IO.Path]::GetExtension($filePath).ToLower()
          $mime = if ($mimeMap.ContainsKey($ext)) { $mimeMap[$ext] } else { "application/octet-stream" }
          $header = "HTTP/1.1 200 OK`r`nContent-Type: $mime`r`nContent-Length: $($bytes.Length)`r`nCache-Control: no-cache`r`nConnection: close`r`n`r`n"
          $hBytes = [System.Text.Encoding]::ASCII.GetBytes($header)
          $stream.Write($hBytes, 0, $hBytes.Length)
          $stream.Write($bytes, 0, $bytes.Length)
        } else {
          $msg = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found")
          $header = "HTTP/1.1 404 Not Found`r`nContent-Type: text/plain`r`nContent-Length: $($msg.Length)`r`nConnection: close`r`n`r`n"
          $hBytes = [System.Text.Encoding]::ASCII.GetBytes($header)
          $stream.Write($hBytes, 0, $hBytes.Length)
          $stream.Write($msg, 0, $msg.Length)
        }
      }
      $stream.Flush()
    } catch {
    } finally {
      $client.Close()
    }
  }
} finally {
  $listener.Stop()
}
