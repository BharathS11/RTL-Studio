param(
  [string]$InstallDir = $env:USERPROFILE,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$RepoUrl = "https://github.com/JulianKemmerer/PipelineC.git"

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

$TargetDir = Join-Path $InstallDir "PipelineC"

function Step($msg) { Write-Output "[RTL Studio] $msg" }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Write-Error "git is required to install PipelineC / Pypeline."
  exit 1
}

if (-not (Test-Path $InstallDir)) {
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

if (Test-Path (Join-Path $TargetDir ".git")) {
  if ($Force) {
    Step "Updating existing PipelineC / Pypeline clone at $TargetDir..."
    git -C $TargetDir pull --ff-only
  } else {
    Step "PipelineC / Pypeline is already cloned at $TargetDir"
  }
} else {
  Step "Cloning JulianKemmerer/PipelineC into $TargetDir..."
  if (Test-Path $TargetDir) { Remove-Item -Recurse -Force $TargetDir }
  git clone --depth 1 $RepoUrl $TargetDir
}

$BinPath = ""
if (Test-Path (Join-Path $TargetDir "src\pypelinec")) {
  $BinPath = Join-Path $TargetDir "src\pypelinec"
} elseif (Test-Path (Join-Path $TargetDir "src\pipelinec")) {
  $BinPath = Join-Path $TargetDir "src\pipelinec"
}

if (-not $BinPath) {
  Write-Error "Could not find src\pipelinec or src\pypelinec inside $TargetDir."
  exit 1
}

Step "PipelineC / Pypeline installed at $TargetDir"
Write-Output "RTL_STUDIO_PIPELINEC_PATH=$BinPath"
