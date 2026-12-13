# Installs Smart Display on Windows as an app: Start menu + desktop icon, optional start with Windows.
# Run with "Install on Windows.bat" from the unzipped folder. Settings stay in %USERPROFILE%\.smartdisplay.
$ErrorActionPreference = "Stop"
$src = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $env:LOCALAPPDATA "SmartDisplay"
Write-Host "Installing Smart Display to $dest"

# Python
$py = (Get-Command py -ErrorAction SilentlyContinue)
if (-not $py) {
  Write-Host "Python isn't installed. Installing it with winget..."
  winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}

# Stop a running copy, then copy the app (keep an existing .venv)
Get-CimInstance Win32_Process -Filter "Name like 'python%'" | Where-Object { $_.CommandLine -like "*SmartDisplay*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
New-Item -ItemType Directory -Force -Path $dest | Out-Null
if ((Resolve-Path $src).Path -ne (Resolve-Path $dest).Path) {
  robocopy $src $dest /E /XD .venv .git __pycache__ /NFL /NDL /NJH /NJS /NP | Out-Null
}

# Python environment
$venvPy = Join-Path $dest ".venv\Scripts\python.exe"
if (-not (Test-Path $venvPy)) { py -3 -m venv (Join-Path $dest ".venv") }
& $venvPy -m pip install --upgrade --quiet pip
& $venvPy -m pip install --quiet -r (Join-Path $dest "requirements.txt")
Write-Host "Downloading offline speech models (about 100 MB)..."
Push-Location $dest; try { & $venvPy -m server.voice } catch { Write-Host "Skipped; you can download them later in Setup -> Voice." }; Pop-Location

# Shortcuts
$pyw = Join-Path $dest ".venv\Scripts\pythonw.exe"
$launcher = Join-Path $dest "install\launcher.pyw"
$shell = New-Object -ComObject WScript.Shell
function New-Shortcut($path, $arguments) {
  $s = $shell.CreateShortcut($path)
  $s.TargetPath = $pyw; $s.Arguments = "`"$launcher`" $arguments"; $s.WorkingDirectory = $dest
  $s.IconLocation = (Join-Path $dest "web\icon.ico"); $s.Description = "Smart Display"; $s.Save()
}
New-Shortcut (Join-Path ([Environment]::GetFolderPath("Programs")) "Smart Display.lnk") ""
New-Shortcut (Join-Path ([Environment]::GetFolderPath("Desktop")) "Smart Display.lnk") ""
$answer = Read-Host "Start Smart Display in the background when Windows starts? (y/n)"
if ($answer -match "^[yY]") { New-Shortcut (Join-Path ([Environment]::GetFolderPath("Startup")) "Smart Display.lnk") "--background" }

Write-Host ""
Write-Host "Done. Opening Smart Display... (from now on use the 'Smart Display' icon; it updates itself)"
Start-Process $pyw -ArgumentList "`"$launcher`"" -WorkingDirectory $dest
