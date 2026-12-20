param(
  [string]$InstallDir = "$env:USERPROFILE",
  [switch]$WithVaporView,
  [switch]$SkipVerible,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
# On PowerShell 5.1, Invoke-WebRequest renders a progress bar and buffers output,
# which slows multi-hundred-MB downloads and floods the log. Keep transfers silent.
$ProgressPreference = "SilentlyContinue"

# Older .NET/PowerShell runtimes do not negotiate TLS 1.2+ by default.
try {
  $protocols = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  try { $protocols = $protocols -bor [Net.SecurityProtocolType]::Tls13 } catch {}
  [Net.ServicePointManager]::SecurityProtocol = $protocols
} catch {}

# Normalize all tools under a common rtlstudio\ root folder (without double-nesting).
$trimmedDir = $InstallDir.TrimEnd('\', '/')
if (-not $trimmedDir) { $trimmedDir = $env:USERPROFILE }
if ((Split-Path -Leaf $trimmedDir).ToLowerInvariant() -ne "rtlstudio") {
  $InstallDir = Join-Path $trimmedDir "rtlstudio"
} else {
  $InstallDir = $trimmedDir
}

function Assert-DirWritable {
  param([string]$Target)
  $probeDir = $Target
  while ($probeDir -and -not (Test-Path $probeDir)) {
    $parent = Split-Path -Parent $probeDir
    if (-not $parent -or $parent -eq $probeDir) { break }
    $probeDir = $parent
  }
  if (-not $probeDir -or -not (Test-Path $probeDir -PathType Container)) {
    [Console]::Error.WriteLine("[RTL Studio] WARNING: No write permission to installation folder '$Target' (checked '$probeDir'). Please choose a writable folder or fix directory permissions.")
    exit 1
  }
  $probeFile = Join-Path $probeDir (".rtl_studio_write_probe_" + $PID)
  try {
    [IO.File]::WriteAllText($probeFile, "")
    Remove-Item -Force $probeFile -ErrorAction SilentlyContinue
  } catch {
    [Console]::Error.WriteLine("[RTL Studio] WARNING: No write permission to installation folder '$Target' (cannot write to '$probeDir': $($_.Exception.Message)). Please choose a writable folder or fix directory permissions.")
    exit 1
  }
}

Assert-DirWritable -Target $InstallDir

$SuiteDir = Join-Path $InstallDir "oss-cad-suite"
$YosysBin = Join-Path $SuiteDir "bin\yosys.exe"
$GhdlBin = Join-Path $SuiteDir "bin\ghdl.exe"
$GhdlPrefix = Join-Path $SuiteDir "lib\ghdl"

# Activate the OSS CAD Suite environment in this shell, mirroring the bundled
# environment.ps1: the suite binaries resolve their DLLs from <root>\lib, so
# without this every yosys/slang/ghdl invocation fails with a DLL-not-found
# error even though the installation itself is intact.
function Set-SuiteEnv {
  param([string]$Root)
  if (-not (Test-Path $Root)) { return }
  $env:YOSYSHQ_ROOT = $Root
  $env:SSL_CERT_FILE = Join-Path $Root "etc\cacert.pem"
  $env:PATH = @((Join-Path $Root "bin"), (Join-Path $Root "lib"), $env:PATH) -join ";"
  $env:PYTHON_EXECUTABLE = Join-Path $Root "lib\python3.exe"
  $qtPlugins = Join-Path $Root "lib\qt6\plugins"
  if (Test-Path $qtPlugins) { $env:QT_PLUGIN_PATH = $qtPlugins }
  $env:QT_LOGGING_RULES = "*=false"
  $env:GTK_EXE_PREFIX = $Root
  $env:GTK_DATA_PREFIX = $Root
  $gdkRoot = Join-Path $Root "lib\gdk-pixbuf-2.0"
  if (Test-Path $gdkRoot) {
    $gdkVersion = Get-ChildItem $gdkRoot -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($gdkVersion) {
      $loaders = Join-Path $gdkVersion.FullName "loaders"
      $loadersCache = Join-Path $gdkVersion.FullName "loaders.cache"
      if (Test-Path $loaders) { $env:GDK_PIXBUF_MODULEDIR = $loaders }
      if (Test-Path $loadersCache) { $env:GDK_PIXBUF_MODULE_FILE = $loadersCache }
    }
  }
  $env:OPENFPGALOADER_SOJ_DIR = Join-Path $Root "share\openFPGALoader"
}

# True when the given binary runs successfully in the current environment.
function Test-ToolRuns {
  param([string]$Bin)
  if (-not (Test-Path $Bin)) { return $false }
  try {
    & $Bin -V 2>$null | Out-Null
    return $LASTEXITCODE -eq 0
  } catch {
    return $false
  }
}

Set-SuiteEnv $SuiteDir

function Verify-Ghdl {
  if (Test-Path $GhdlBin) {
    $ghdlVer = (& $GhdlBin --version | Select-Object -First 1)
    Write-Host "[RTL Studio] GHDL (VHDL lint & schematics): $ghdlVer"
    if (Test-Path $GhdlPrefix) {
      $env:GHDL_PREFIX = $GhdlPrefix
      try {
        & $YosysBin -m ghdl -p "help ghdl" | Out-Null
        Write-Host "[RTL Studio] Verified Yosys GHDL plugin (yosys -m ghdl) for VHDL schematics."
      } catch {}
    }
    Write-Host "RTL_STUDIO_GHDL_PATH=$GhdlBin"
  } else {
    Write-Warning "[RTL Studio] GHDL not found at $GhdlBin. Install GHDL for VHDL linting and schematics."
  }
}

function Install-VeribleIfEnabled {
  if ($SkipVerible) { return }
  $veribleScript = Join-Path $PSScriptRoot "install-verible.ps1"
  if (-not (Test-Path $veribleScript)) {
    Write-Warning "[RTL Studio] Verible installer script not found at $veribleScript."
    return
  }
  Write-Host "[RTL Studio] Installing Verible (SystemVerilog formatter & style linter) into $(Join-Path $InstallDir 'verible')..."
  $vParams = @{ InstallDir = $InstallDir }
  if ($Force) { $vParams.Force = $true }
  & $veribleScript @vParams
}

if (-not $Force -and (Test-Path $YosysBin) -and (Test-ToolRuns $YosysBin)) {
  Write-Host "[RTL Studio] OSS CAD Suite is already installed at $SuiteDir"
  & $YosysBin -V
  Verify-Ghdl
  Install-VeribleIfEnabled
  Write-Host "RTL_STUDIO_YOSYS_PATH=$YosysBin"
  exit 0
}

# Resolve the latest OSS CAD Suite release for windows-x64.
#
# Preferred path avoids the GitHub REST API entirely: the public
# /releases/latest page redirects to the latest release tag, and the asset name
# follows the stable `oss-cad-suite-<os>-<arch>-<YYYYMMDD>.tgz` convention. This
# sidesteps the 60-request/hour unauthenticated API rate limit that otherwise
# breaks the download on shared machines. The API is only used as a fallback,
# and a clear error is reported when the limit is hit.
$ReleasesLatestUrl = "https://github.com/YosysHQ/oss-cad-suite-build/releases/latest"
$ApiUrl = "https://api.github.com/repos/YosysHQ/oss-cad-suite-build/releases/latest"

function Get-LatestTagFromRedirect {
  try {
    $req = [Net.HttpWebRequest]::Create($ReleasesLatestUrl)
    $req.AllowAutoRedirect = $false
    $req.UserAgent = "RTL-Studio-Installer"
    $req.Timeout = 30000
    $resp = $req.GetResponse()
    try {
      $location = $resp.Headers["Location"]
      if ($location) { return ($location.TrimEnd('/') -split '/')[-1] }
    } finally { $resp.Close() }
  } catch {}
  return $null
}

function Get-AssetFromApi {
  try {
    $resp = Invoke-WebRequest -Uri $ApiUrl -Headers @{ "User-Agent" = "RTL-Studio-Installer" } -UseBasicParsing -ErrorAction Stop
    if ($resp.StatusCode -eq 304) { return $null }
    $json = $resp.Content | ConvertFrom-Json
    return $json.assets | Where-Object { $_.name -like "oss-cad-suite-windows-x64-*.tgz" } | Select-Object -First 1
  } catch {
    $msg = ""
    if ($_.Exception.Response) {
      try { $msg = ([int]$_.Exception.Response.StatusCode).ToString() } catch {}
    }
    if ($msg -eq "403" -or ($_.Exception.Message -match "api rate limit")) {
      throw "GitHub API rate limit reached (60 requests/hour unauthenticated). Please retry in about an hour, download the suite manually from $ReleasesLatestUrl, or run the 'Locate Existing...' action to point RTLStudio at an existing oss-cad-suite folder."
    }
    throw "Could not query the latest OSS CAD Suite release: $($_.Exception.Message)"
  }
}

Write-Host "[RTL Studio] Querying latest OSS CAD Suite release for windows-x64..."

$DownloadUrl = $null
$TagName = Get-LatestTagFromRedirect
if ($TagName -match '^\d{4}-\d{2}-\d{2}$') {
  $CompactDate = $TagName.Replace('-', '')
  $DownloadUrl = "https://github.com/YosysHQ/oss-cad-suite-build/releases/download/$TagName/oss-cad-suite-windows-x64-$CompactDate.tgz"
  Write-Host "[RTL Studio] Latest release tag: $TagName (resolved without the GitHub API)"
} else {
  Write-Host "[RTL Studio] Redirect lookup unavailable; falling back to the GitHub Releases API..."
  $Asset = Get-AssetFromApi
  if (-not $Asset) {
    throw "Could not find a windows-x64 OSS CAD Suite asset in the latest release."
  }
  $DownloadUrl = $Asset.browser_download_url
}

$TempArchive = Join-Path $env:TEMP "oss-cad-suite-windows-x64.tgz"

# Download the archive with resumable transfers and progress logging.
#
# curl.exe (shipped with Windows 10 1803+ and available on macOS/Linux) supports
# `--continue-at -`, so an interrupted multi-hundred-MB download resumes from the
# stored offset instead of restarting. PowerShell's Invoke-WebRequest cannot send
# Range requests and restarts from zero on every failure, which is why long
# transfers on flaky links appear to hang. Invoke-WebRequest remains as a
# last-resort fallback (download-from-scratch, no resume).
function Get-FileSize {
  param([string]$Path)
  if (Test-Path $Path) { return (Get-Item $Path).Length }
  return 0
}

function Invoke-CurlDownload {
  param([string]$Url, [string]$Dest)

  $curlArgs = @(
    '--location', '--silent', '--show-error',
    '--retry', '5', '--retry-delay', '3',
    '--connect-timeout', '30',
    '--max-time', '7200',
    '--continue-at', '-',
    '--user-agent', 'RTL-Studio-Installer',
    '--output', $Dest,
    $Url
  )

  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = 'curl.exe'
  # ProcessStartInfo.ArgumentList is not available on .NET Framework (PS 5.1) and
  # Start-Process -PassThru does not expose ExitCode reliably, so build a quoted
  # command line and drive the process through the .NET Process class instead.
  $psi.Arguments = (($curlArgs | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardOutput = $true
  $psi.CreateNoWindow = $true

  $proc = [Diagnostics.Process]::Start($psi)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $lastReport = 0
  $errTask = $proc.StandardError.ReadToEndAsync()
  $outTask = $proc.StandardOutput.ReadToEndAsync()
  while (-not $proc.HasExited) {
    Start-Sleep -Seconds 2
    if ($proc.HasExited) { break }
    $size = Get-FileSize $Dest
    if (($sw.Elapsed.TotalSeconds - $lastReport) -ge 60) {
      $lastReport = $sw.Elapsed.TotalSeconds
      Write-Host "[RTL Studio] Downloaded $([math]::Round($size / 1MB, 1)) MB so far..."
    }
  }
  $proc.WaitForExit()
  $exitCode = $proc.ExitCode
  $sw.Stop()
  $errText = $errTask.Result

  if ($exitCode -ne 0) {
    throw "curl exited with code $exitCode after $([math]::Round($sw.Elapsed.TotalMinutes, 1)) min. $($errText.Trim())"
  }
  if ((Get-FileSize $Dest) -eq 0) {
    throw "The downloaded archive is empty."
  }
  Write-Host ("[RTL Studio] Download complete: {0:N0} MB in {1:n1} min" -f ((Get-FileSize $Dest) / 1MB), $sw.Elapsed.TotalMinutes)
}

function Invoke-InbuiltDownload {
  param([string]$Url, [string]$Dest)

  $sw = [Diagnostics.Stopwatch]::StartNew()
  try {
    Invoke-WebRequest -Uri $Url -Headers @{ 'User-Agent' = 'RTL-Studio-Installer' } -OutFile $Dest -UseBasicParsing -ErrorAction Stop
  } catch {
    throw "Download failed: $($_.Exception.Message)"
  }
  $sw.Stop()
  if ((Get-FileSize $Dest) -eq 0) {
    throw "The downloaded archive is empty."
  }
  Write-Host ("[RTL Studio] Download complete: {0:N0} MB in {1:n1} min" -f ((Get-FileSize $Dest) / 1MB), $sw.Elapsed.TotalMinutes)
}

Write-Host "[RTL Studio] Downloading $DownloadUrl ..."
if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
  Invoke-CurlDownload -Url $DownloadUrl -Dest $TempArchive
} else {
  Write-Host "[RTL Studio] curl.exe not found; falling back to Invoke-WebRequest (no resume support)..."
  Invoke-InbuiltDownload -Url $DownloadUrl -Dest $TempArchive
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
if (Test-Path $SuiteDir) {
  Remove-Item -Recurse -Force $SuiteDir
}

Write-Host "[RTL Studio] Extracting to $SuiteDir..."
# Windows 10 1803+ ships bsdtar as tar.exe, which handles .tgz directly. Fall
# back to 7-Zip when tar.exe is unavailable.
if (Get-Command tar -ErrorAction SilentlyContinue) {
  tar -xzf $TempArchive -C $InstallDir
  if ($LASTEXITCODE -ne 0) { throw "Failed to extract $TempArchive (tar exited with code $LASTEXITCODE)." }
} elseif (Get-Command 7z -ErrorAction SilentlyContinue) {
  & 7z x $TempArchive "-o$InstallDir" -y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to extract $TempArchive (7-Zip exited with code $LASTEXITCODE)." }
} else {
  throw "Neither tar nor 7-Zip is available to extract the OSS CAD Suite archive."
}
Remove-Item -Force $TempArchive -ErrorAction SilentlyContinue

if (-not (Test-Path $YosysBin)) {
  throw "Extraction succeeded but $YosysBin was not found."
}

if ($WithVaporView -and (Get-Command code -ErrorAction SilentlyContinue)) {
  Write-Host "[RTL Studio] Installing VaporView VS Code extension (lramseyer.vaporview)..."
  code --install-extension lramseyer.vaporview
}

Write-Host "[RTL Studio] Verifying installed toolchain (yosys, slang, dot, ghdl):"
# Re-activate the suite environment now that the archive has been extracted:
# Set-SuiteEnv at the top of the script was a no-op for a fresh install because
# the directory did not exist yet.
Set-SuiteEnv $SuiteDir
if (-not (Test-ToolRuns $YosysBin)) {
  throw "yosys at $YosysBin did not run. The installation may be incomplete or incompatible with this Windows version."
}
& $YosysBin -V
Verify-Ghdl
Install-VeribleIfEnabled
Write-Host "RTL_STUDIO_YOSYS_PATH=$YosysBin"
