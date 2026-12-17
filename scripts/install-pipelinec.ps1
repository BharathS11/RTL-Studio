param(
  [string]$InstallDir = $env:USERPROFILE,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$RepoUrl = "https://github.com/JulianKemmerer/PipelineC.git"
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
