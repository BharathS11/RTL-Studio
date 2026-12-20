param(
  [string]$InstallDir = "$env:USERPROFILE",
  # Pinned Graphviz release. Override with -GraphvizVersion <ver> to test a
  # pre-release build before changing the default that all users download.
  [string]$GraphvizVersion = "16.1.2",
  [switch]$Force
)

$ErrorActionPreference = "Stop"
# Keep multi-MB downloads quiet and fast on PowerShell 5.1.
$ProgressPreference = "SilentlyContinue"

# Older .NET/PowerShell runtimes do not negotiate TLS 1.2+ by default.
try {
  $protocols = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  try { $protocols = $protocols -bor [Net.SecurityProtocolType]::Tls13 } catch {}
  [Net.ServicePointManager]::SecurityProtocol = $protocols
} catch {}

# Graphviz ships a self-contained win64 ZIP (bin + lib with all DLLs) on its
# GitLab generic-package registry. 32-bit is not supported by this installer.
$Is64Bit = [Environment]::Is64BitOperatingSystem
if (-not $Is64Bit) {
  throw "A 64-bit Windows installation is required for the automated Graphviz installer."
}

$ToolName = "dot"
$ToolExe = "dot.exe"
$ArchiveName = "windows_10_cmake_Release_Graphviz-$GraphvizVersion-win64.zip"
$DownloadUrl = "https://gitlab.com/api/v4/projects/4207231/packages/generic/graphviz-releases/$GraphvizVersion/$ArchiveName"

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

$TargetDir = Join-Path $InstallDir "graphviz"
$ToolBin = Join-Path $TargetDir "bin\$ToolExe"

function Write-Step { param([string]$Message) Write-Host "[RTL Studio] $Message" }

function Get-FileSize {
  param([string]$Path)
  if (Test-Path $Path) { return (Get-Item $Path).Length }
  return 0
}

function Test-ToolRuns {
  param([string]$Bin)
  if (-not (Test-Path $Bin)) { return $false }
  # Some tools (e.g. Graphviz `dot -V`) write to stderr; under
  # $ErrorActionPreference='Stop' a redirected native stderr write would throw,
  # so run the probe with Continue and inspect the exit code instead.
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Bin -V 2>&1 | Out-Null
    return $LASTEXITCODE -eq 0
  } catch {
    return $false
  } finally {
    $ErrorActionPreference = $prev
  }
}

# Print the first non-empty line of a tool's version output. Like Test-ToolRuns,
# native stderr under $ErrorActionPreference='Stop' must not abort the script.
function Show-ToolVersion {
  param([string]$Bin, [string[]]$ArgList)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $Bin @ArgList 2>&1
    $first = $output | Where-Object { $_ -and $_.ToString().Trim() } | Select-Object -First 1
    if ($first) { Write-Host $first.ToString() }
  } catch {
    # Version banner is informational; never fail the install over it.
  } finally {
    $ErrorActionPreference = $prev
  }
}

# Download an archive, resuming a partial file when curl.exe is available.
function Invoke-Download {
  param([string]$Url, [string]$Dest)

  if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = "curl.exe"
    $psi.Arguments = (@(
      "--location", "--silent", "--show-error",
      "--retry", "5", "--retry-delay", "3",
      "--connect-timeout", "30",
      "--continue-at", "-",
      "--user-agent", "RTL-Studio-Installer",
      "--output", $Dest,
      $Url
    ) | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join " "
    $psi.UseShellExecute = $false
    $psi.RedirectStandardError = $true
    $psi.RedirectStandardOutput = $true
    $psi.CreateNoWindow = $true

    $proc = [Diagnostics.Process]::Start($psi)
    $proc.WaitForExit()
    if ($proc.ExitCode -ne 0) {
      $err = ""
      try { $err = $proc.StandardError.ReadToEnd().Trim() } catch {}
      throw "curl exited with code $($proc.ExitCode). $err"
    }
  } else {
    Invoke-WebRequest -Uri $Url -Headers @{ "User-Agent" = "RTL-Studio-Installer" } -OutFile $Dest -UseBasicParsing -ErrorAction Stop
  }

  if ((Get-FileSize $Dest) -eq 0) { throw "The downloaded archive is empty." }
}

# Extract the archive to a staging directory and return the folder that holds
# bin/<exe> (the ZIP has a Graphviz-<version>-win64 top-level directory).
function Expand-ToolArchive {
  param([string]$Archive, [string]$Staging)

  New-Item -ItemType Directory -Force -Path $Staging | Out-Null
  Expand-Archive -Path $Archive -DestinationPath $Staging -Force

  if (Test-Path (Join-Path $Staging "bin\$ToolExe")) { return $Staging }
  foreach ($child in Get-ChildItem $Staging -Directory) {
    if (Test-Path (Join-Path $child.FullName "bin\$ToolExe")) { return $child.FullName }
  }
  throw "Could not locate bin\$ToolExe inside the extracted archive."
}

# Already installed and runnable => nothing to do (unless -Force).
if (-not $Force -and (Test-ToolRuns $ToolBin)) {
  Write-Step "Graphviz $GraphvizVersion is already installed at $TargetDir"
  Show-ToolVersion -Bin $ToolBin -ArgList @('-V')
  Write-Host "RTL_STUDIO_DOT_PATH=$ToolBin"
  exit 0
}

Write-Step "Installing Graphviz $GraphvizVersion (win64)..."

$TempDir = Join-Path $env:TEMP "rtl_graphviz_install_$PID"
if (Test-Path $TempDir) { Remove-Item -Recurse -Force $TempDir }
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null
$Archive = Join-Path $TempDir $ArchiveName

try {
  Write-Step "Downloading $DownloadUrl ..."
  Invoke-Download -Url $DownloadUrl -Dest $Archive

  Write-Step "Extracting Graphviz..."
  $ExtractedRoot = Expand-ToolArchive -Archive $Archive -Staging (Join-Path $TempDir "extract")

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  if (Test-Path $TargetDir) { Remove-Item -Recurse -Force $TargetDir }
  Move-Item -Path $ExtractedRoot -Destination $TargetDir

  if (-not (Test-ToolRuns $ToolBin)) {
    throw "Graphviz was installed but $ToolBin does not run on this machine."
  }

  Write-Step "Graphviz installed and verified:"
  Show-ToolVersion -Bin $ToolBin -ArgList @('-V')
  Write-Host "RTL_STUDIO_DOT_PATH=$ToolBin"
} finally {
  if (Test-Path $TempDir) { Remove-Item -Recurse -Force $TempDir -ErrorAction SilentlyContinue }
}