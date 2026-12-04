# Softwari Print Agent - technician install.
#
# One command for Run (Win+R), cmd or PowerShell (3072 = TLS 1.2, which older PCs do not use by default):
#   powershell -NoExit -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=3072; irm https://github.com/MohamedMagdy90/print-agent/releases/latest/download/install.ps1 | iex"
#
# Downloads the latest stable installer listed in the release's update.json, checks its size and
# SHA-256 against that file, then runs it. Files downloaded this way are not marked as "from the
# internet", so Windows does not show "Windows protected your PC". Windows still asks for
# administrator permission (click Yes) and antivirus still scans the file as usual.
# Works in Windows PowerShell 5.1 (Windows 10/11) and PowerShell 7. Published with every release.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the progress bar makes downloads many times slower in 5.1
  $repo = 'https://github.com/MohamedMagdy90/print-agent/releases'
  $manifestUrl = if ($env:SPA_INSTALL_MANIFEST) { $env:SPA_INSTALL_MANIFEST } else { "$repo/latest/download/update.json" }
  $work = $null

  function Say([string]$text, [string]$color) {
    if ($color) { Write-Host $text -ForegroundColor $color } else { Write-Host $text }
  }

  try {
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {}
    if (-not [Environment]::Is64BitOperatingSystem) {
      throw 'This PC runs 32-bit Windows. The print agent needs 64-bit Windows 10 or 11.'
    }
    $tempRoot = if ($env:TEMP) { $env:TEMP } else { [IO.Path]::GetTempPath() }
    $work = Join-Path $tempRoot ('SoftwariPrintAgent-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $work | Out-Null

    Say 'Softwari Print Agent: finding the latest version...'
    $manifestFile = Join-Path $work 'update.json'
    try {
      Invoke-WebRequest -Uri $manifestUrl -OutFile $manifestFile -UseBasicParsing
    } catch {
      throw ('Could not reach the download server (check the internet connection, proxy or firewall for github.com). ' + $_.Exception.Message)
    }
    $manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestFile | ConvertFrom-Json
    if ($manifest.product -ne 'softwari-print-agent') {
      throw 'The release information is not for the Softwari Print Agent. Nothing was downloaded.'
    }
    $entry = $manifest.platforms.'windows-x64'
    if (-not $entry -or -not $entry.url -or -not $entry.sha256 -or -not $entry.size) {
      throw "Version $($manifest.version) has no Windows installer. Nothing was downloaded."
    }
    if (-not ([string]$entry.url).StartsWith("$repo/download/")) {
      throw 'The installer address is not on the official release page. Nothing was downloaded.'
    }

    Say ("Downloading version {0} ({1} MB)..." -f $manifest.version, [math]::Round([double]$entry.size / 1MB))
    $exe = Join-Path $work 'SoftwariPrintAgentSetup.exe'
    try {
      Invoke-WebRequest -Uri $entry.url -OutFile $exe -UseBasicParsing
    } catch {
      throw ('The download stopped before it finished (check the internet connection). Nothing was installed. ' + $_.Exception.Message)
    }
    $size = (Get-Item -LiteralPath $exe).Length
    # .NET instead of Get-FileHash: works even when a broken PSModulePath (set by other software)
    # stops PowerShell from loading its own modules.
    $stream = [IO.File]::OpenRead($exe)
    try { $hash = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) } finally { $stream.Dispose() }
    if ($size -ne [int64]$entry.size -or $hash -ne ([string]$entry.sha256).ToLowerInvariant()) {
      throw 'The download is incomplete or was changed (size or checksum does not match). Nothing was installed. Try again.'
    }
    Say 'Download verified.' 'Green'

    if ($env:SPA_INSTALL_DRYRUN -eq '1') {
      Say "Dry run: verified installer at $exe was not started."
      return
    }

    Say 'Starting the installer. Click "Yes" when Windows asks for permission.'
    try {
      # Wait for the installer itself only (-Wait would also wait for the agent it starts).
      $setup = Start-Process -FilePath $exe -Verb RunAs -PassThru
    } catch {
      throw 'Administrator permission was not given, so nothing was installed. Run the command again and click "Yes".'
    }
    $setup.WaitForExit()
    $code = $setup.ExitCode
    if ($code -eq 0) {
      $me = $null
      try { $me = Invoke-RestMethod -Uri 'http://127.0.0.1:2182/me' -TimeoutSec 3 -UseBasicParsing } catch {}
      if ($me -and $me.version) {
        Say ("Installed: Softwari Print Agent {0} is running ({1} printers found)." -f $me.version, $me.printers) 'Green'
      } else {
        Say 'Installed.' 'Green'
      }
      Say 'Status page: http://localhost:2182/ (also the "Softwari Print Agent" desktop shortcut). Use "Test print" on each printer.'
      Say 'It updates itself automatically from now on.'
    } elseif ($code -eq 2) {
      Say 'Installed, but the agent has not answered yet. It retries on its own: check http://localhost:2182/ in a minute.' 'Yellow'
    } else {
      Say "Setup did not finish (code $code). The installer window showed the reason." 'Red'
    }
  } catch {
    Say ''
    Say ('Install failed: ' + $_.Exception.Message) 'Red'
  } finally {
    if ($work -and (Test-Path -LiteralPath $work)) {
      Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
