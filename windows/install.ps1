# Zen (Tern) for Windows. No admin rights needed.
# Copies the Zen that is already installed. Your own Zen and its profile are not changed.
param([string]$From = "", [switch]$Uninstall)
$ErrorActionPreference = "Stop"
$Root = Join-Path $env:LOCALAPPDATA "ZenTern"
$App  = Join-Path $Root "app"
$Link = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Zen (Tern).lnk"

function Stop-Here($text) { Write-Host "Error: $text" -ForegroundColor Red; exit 1 }

$ours = Get-Process zen, zen-tern, zen-tern-cli -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith($Root + "\", [StringComparison]::OrdinalIgnoreCase) }
if ($ours | Where-Object { $_.ProcessName -eq "zen" }) { Stop-Here "close Zen (Tern) first, then run this again." }
$ours | Stop-Process -Force -ErrorAction SilentlyContinue   # only the small helper is left
Start-Sleep -Milliseconds 500

if ($Uninstall) {
    if (Test-Path $Link) { Remove-Item -LiteralPath $Link }
    if (Test-Path (Join-Path $App "tern.cfg")) { Remove-Item -LiteralPath $App -Recurse -Force }
    foreach ($f in "zen-tern.exe", "zen-tern-cli.exe") {
        $p = Join-Path $Root $f
        if (Test-Path $p) { Remove-Item -LiteralPath $p }
    }
    $prof = Join-Path $Root "profile"
    if ((Test-Path $prof) -and ((Read-Host "Also delete its profile (tabs, passwords, history)? [y/N]") -eq "y")) {
        Remove-Item -LiteralPath $prof -Recurse -Force
    }
    Write-Host "Removed."
    exit 0
}

# 1. Find the installed Zen.
$places = @($From)
foreach ($hive in "HKCU:", "HKLM:") {
    $k = "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\zen.exe"
    if (Test-Path $k) { $v = (Get-Item $k).GetValue(""); if ($v) { $places += Split-Path $v.Trim('"') } }
}
$places += (Join-Path $env:ProgramFiles "Zen Browser"), (Join-Path $env:LOCALAPPDATA "Zen Browser")
$src = $places | Where-Object { $_ -and (Test-Path (Join-Path $_ "zen.exe")) -and ($_ -ne $App) } | Select-Object -First 1
if (-not $src) { Stop-Here "Zen was not found. Run: install.cmd -From `"C:\folder\with\zen.exe`"" }

# 2. Copy it.
$ver = (Get-Item (Join-Path $src "zen.exe")).VersionInfo.ProductVersion
Write-Host "Copying Zen $ver from $src"
New-Item -ItemType Directory -Force $App | Out-Null
& robocopy $src $App /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Stop-Here "the copy failed (robocopy code $LASTEXITCODE)." }

# 3. Add Tern.
Write-Host "Adding Tern"
Copy-Item -Path (Join-Path $PSScriptRoot "..\overlay\*") -Destination $App -Recurse -Force

# 4. Build the small launcher from its source, with the compiler inside Windows.
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { Stop-Here "the .NET Framework compiler was not found: $csc" }
$code = Join-Path $PSScriptRoot "zen-tern.cs"
foreach ($t in @(@("winexe", "zen-tern.exe"), @("exe", "zen-tern-cli.exe"))) {
    & $csc /nologo /optimize+ /platform:x64 "/target:$($t[0])" "/out:$(Join-Path $Root $t[1])" /r:System.Management.dll $code
    if ($LASTEXITCODE -ne 0) { Stop-Here "building $($t[1]) failed." }
}

# 5. Start menu.
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($Link)
$s.TargetPath = Join-Path $Root "zen-tern.exe"
$s.WorkingDirectory = $Root
$s.IconLocation = (Join-Path $App "zen.exe") + ",0"
$s.Save()
Write-Host "Done. Open `"Zen (Tern)`" from the Start menu." -ForegroundColor Green

try {
    if (-not (Get-MMAgent).MemoryCompression) {
        Write-Host "Note: Windows memory compression is off, so squeezed memory goes to the page file on disk."
        Write-Host "To turn it on, run this in an admin PowerShell, then restart:  Enable-MMAgent -MemoryCompression"
    }
} catch { }
