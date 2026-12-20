param(
  [string]$InstallDir = "$HOME\rtlstudio\xls"
)

$ErrorActionPreference = "Stop"
Write-Host "[RTL Studio] Google XLS (DSLX) prebuilt release binaries are published primarily for Linux x86_64."
Write-Host "[RTL Studio] On Windows, install XLS inside WSL2 (under ~/rtlstudio/xls) or point rtlStudio.xlsPath to your XLS binary directory."
Write-Host "[RTL Studio] Release downloads: https://github.com/google/xls/releases"
exit 1
