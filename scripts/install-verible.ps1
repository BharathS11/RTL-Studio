param(
  [string]$InstallDir = "$env:USERPROFILE",
  # Pinned Verible release from chipsalliance/verible. Override with -VeribleVersion <ver>
  # to test a candidate build before changing the default that all users download.
  # Keep this version in sync with scripts/install-verible.sh.
  [string]$VeribleVersion = "v0.0-4318-g18044dc8",
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

try {
  $protocols = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  try { $protocols = $protocols -bor [Net.SecurityProtocolType]::Tls13 } catch {}
  [Net.ServicePointManager]::SecurityProtocol = $protocols
} catch {}

$ToolName = "verible"
$FormatExe = "verible-verilog-format.exe"
$LintExe = "verible-verilog-lint.exe"
$ArchiveName = "verible-$VeribleVersion-win64.zip"
$ReleaseBase = "https://github.com/chipsalliance/verible/releases"
$DownloadUrl = "$ReleaseBase/download/$VeribleVersion/$ArchiveName"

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

$TargetDir = Join-Path $InstallDir $ToolName
$FormatBin = Join-Path $TargetDir "bin\$FormatExe"
$LintBin = Join-Path $TargetDir "bin\$LintExe"

function Write-Step { param([string]$Message) Write-Host "[RTL Studio] $Message" }

function Get-FileSize {
  param([string]$Path)
  if (Test-Path $Path) { return (Get-Item $Path).Length }
  return 0
}

function Test-ToolRuns {
  param([string]$Bin)
  if (-not (Test-Path $Bin)) { return $false }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Bin --version 2>&1 | Out-Null
    return $LASTEXITCODE -eq 0
  } catch {
    return $false
  } finally {
    $ErrorActionPreference = $prev
  }
}

function Show-ToolVersion {
  param([string]$Bin, [string[]]$ArgList)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $Bin @ArgList 2>&1
    $first = $output | Where-Object { $_ -and $_.ToString().Trim() } | Select-Object -First 1
    if ($first) { Write-Host $first.ToString() }
  } catch {
  } finally {
    $ErrorActionPreference = $prev
  }
}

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

if (-not $Force -and (Test-ToolRuns $FormatBin)) {
  Write-Step "Verible $VeribleVersion is already installed at $TargetDir"
  Show-ToolVersion -Bin $FormatBin -ArgList @('--version')
  Write-Host "RTL_STUDIO_VERIBLE_FORMAT_PATH=$FormatBin"
  if (Test-Path $LintBin) { Write-Host "RTL_STUDIO_VERIBLE_LINT_PATH=$LintBin" }
  exit 0
}

Write-Step "Installing Verible $VeribleVersion (windows-x64)..."

$TempDir = Join-Path $env:TEMP "rtl_verible_install_$PID"
if (Test-Path $TempDir) { Remove-Item -Recurse -Force $TempDir }
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null
$Archive = Join-Path $TempDir $ArchiveName

try {
  Write-Step "Downloading $DownloadUrl ..."
  Invoke-Download -Url $DownloadUrl -Dest $Archive

  Write-Step "Extracting Verible..."
  $Staging = Join-Path $TempDir "extract"
  New-Item -ItemType Directory -Force -Path $Staging | Out-Null
  Expand-Archive -Path $Archive -DestinationPath $Staging -Force

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  if (Test-Path $TargetDir) { Remove-Item -Recurse -Force $TargetDir }

  # Handle archives with either <root>\bin\verible-verilog-format.exe or <root>\verible-verilog-format.exe
  $ExtractedRoot = $null
  $FlatDir = $null
  if (Test-Path (Join-Path $Staging "bin\$FormatExe")) {
    $ExtractedRoot = $Staging
  } elseif (Test-Path (Join-Path $Staging $FormatExe)) {
    $FlatDir = $Staging
  } else {
    foreach ($child in Get-ChildItem $Staging -Directory) {
      if (Test-Path (Join-Path $child.FullName "bin\$FormatExe")) {
        $ExtractedRoot = $child.FullName
        break
      } elseif (Test-Path (Join-Path $child.FullName $FormatExe)) {
        $FlatDir = $child.FullName
        break
      }
    }
  }

  if ($ExtractedRoot) {
    Move-Item -Path $ExtractedRoot -Destination $TargetDir
  } elseif ($FlatDir) {
    $TargetBinDir = Join-Path $TargetDir "bin"
    New-Item -ItemType Directory -Force -Path $TargetBinDir | Out-Null
    Move-Item -Path (Join-Path $FlatDir "*") -Destination $TargetBinDir
  } else {
    throw "Could not locate $FormatExe inside the extracted archive."
  }

  if (-not (Test-ToolRuns $FormatBin)) {
    throw "Verible was installed but $FormatBin does not run on this machine."
  }

  Write-Step "Verible installed and verified:"
  Show-ToolVersion -Bin $FormatBin -ArgList @('--version')
  Write-Host "RTL_STUDIO_VERIBLE_FORMAT_PATH=$FormatBin"
  if (Test-Path $LintBin) { Write-Host "RTL_STUDIO_VERIBLE_LINT_PATH=$LintBin" }
} finally {
  if (Test-Path $TempDir) { Remove-Item -Recurse -Force $TempDir -ErrorAction SilentlyContinue }
}
