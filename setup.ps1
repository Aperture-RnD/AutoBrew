<#
.SYNOPSIS
  Gets a Windows computer ready to work on AutoBrew.

.DESCRIPTION
  Checks each tool the project needs, installs what it can with winget, and tells you
  exactly what to do for anything it can't install itself. Safe to run again: tools that
  are already installed are skipped.

  Always:   Git, Node.js 24+, Docker Desktop (check only), OpenSSL, npm packages,
            git hooks, shared builds, local dev certificates.
  -Cloud    AWS CLI v2 (for deploying to AWS).
  -Firmware nRF Connect SDK v3.4.2 (node) and ESP-IDF v5.5.6 (gateway), about 10 GB,
            plus a gcc for the firmware host tests.
  -Browsers Playwright browsers for the web end-to-end tests.
  -CheckOnly  Report what's missing without installing anything.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\setup.ps1
  powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Cloud -Firmware -Browsers

.NOTES
  Works in Windows PowerShell 5.1 and PowerShell 7. Never asks for or stores any password,
  key or certificate. Local credentials are generated into the git-ignored secrets\ folder.
#>
[CmdletBinding()]
param(
    [switch]$Cloud,
    [switch]$Firmware,
    [switch]$Browsers,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
$RepoRoot = $PSScriptRoot
$NodeMajor = 24
$NcsVersion = 'v3.4.2'
$IdfVersion = 'v5.5.6'
$IdfPath = 'C:\Espressif'

# Things the user still has to do by hand, printed at the end.
$Todo = New-Object System.Collections.Generic.List[string]

function Write-Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Write-Ok($text) { Write-Host "  [ok]   $text" -ForegroundColor Green }
function Write-Miss($text) { Write-Host "  [miss] $text" -ForegroundColor Yellow }
function Write-Info($text) { Write-Host "         $text" }

# Reloads PATH from the registry so tools installed by winget are found right away.
function Update-Path {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
                [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Test-Command($name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }

# Installs a winget package by exact ID, unless -CheckOnly or winget is missing.
# Returns $true when the package was installed (or already present).
function Install-WingetPackage($id, $label) {
    if ($CheckOnly) { $Todo.Add("Install $label (winget install --id $id -e)"); return $false }
    if (-not (Test-Command 'winget')) {
        $Todo.Add("Install $label. winget isn't available: get 'App Installer' from the Microsoft Store, then run this script again.")
        return $false
    }
    Write-Info "Installing $label with winget (a Windows prompt may ask for permission)..."
    & winget install --id $id -e --silent --accept-package-agreements --accept-source-agreements --disable-interactivity
    Update-Path
    return ($LASTEXITCODE -eq 0)
}

# Runs a command and stops the script with a clear message if it fails.
function Invoke-Checked($description, [scriptblock]$block) {
    Write-Info $description
    & $block
    if ($LASTEXITCODE -ne 0) { throw "$description failed (exit code $LASTEXITCODE)." }
}

Write-Host "AutoBrew setup ($RepoRoot)" -ForegroundColor White
if ($CheckOnly) { Write-Host "Check only: nothing will be installed." -ForegroundColor White }
Update-Path

# ---------------------------------------------------------------------------------------
Write-Step 'Git'
if (Test-Command 'git') {
    Write-Ok (& git --version)
} elseif (Install-WingetPackage 'Git.Git' 'Git for Windows') {
    Write-Ok 'Git installed'
} else {
    Write-Miss 'Git not found'
}

# ---------------------------------------------------------------------------------------
Write-Step "Node.js $NodeMajor or newer"
$nodeOk = $false
if (Test-Command 'node') {
    $v = (& node --version).TrimStart('v')
    if ([int]($v.Split('.')[0]) -ge $NodeMajor) { Write-Ok "Node $v"; $nodeOk = $true }
    else { Write-Miss "Node $v is too old (need $NodeMajor+)" }
}
if (-not $nodeOk) {
    if (Install-WingetPackage 'OpenJS.NodeJS.LTS' 'Node.js LTS') {
        if (Test-Command 'node') { Write-Ok ("Node " + (& node --version)); $nodeOk = $true }
    }
    if (-not $nodeOk) { $Todo.Add("Install Node.js $NodeMajor or newer from https://nodejs.org, then open a new terminal and run this script again.") }
}

# ---------------------------------------------------------------------------------------
Write-Step 'OpenSSL (used to make local dev certificates)'
$openssl = $null
if (Test-Command 'openssl') { $openssl = (Get-Command openssl).Source }
foreach ($p in @('C:\Program Files\Git\usr\bin\openssl.exe', 'C:\msys64\ucrt64\bin\openssl.exe',
                 'C:\msys64\mingw64\bin\openssl.exe', 'C:\Program Files\OpenSSL-Win64\bin\openssl.exe')) {
    if (-not $openssl -and (Test-Path $p)) { $openssl = $p }
}
if ($openssl) { Write-Ok "OpenSSL at $openssl" }
else {
    Write-Miss 'OpenSSL not found'
    $Todo.Add('Install Git for Windows (it includes OpenSSL), or set AUTOBREW_OPENSSL to an openssl.exe.')
}

# ---------------------------------------------------------------------------------------
Write-Step 'Docker Desktop (runs the local backend)'
if (Test-Command 'docker') {
    # Through cmd: redirecting a native command's stderr can throw in PowerShell 5.1.
    & cmd /c "docker info >nul 2>&1"
    if ($LASTEXITCODE -eq 0) { Write-Ok 'Docker is installed and running' }
    else {
        Write-Miss 'Docker is installed but not running'
        $Todo.Add('Start Docker Desktop and wait until it says "Engine running".')
    }
} else {
    Write-Miss 'Docker Desktop not found'
    # Docker needs WSL2 and usually a reboot, so we don't install it silently.
    $Todo.Add('Install Docker Desktop (WSL2 backend) from https://www.docker.com/products/docker-desktop/, or run: winget install --id Docker.DockerDesktop -e. Reboot if asked, start it once, then run this script again.')
}

# ---------------------------------------------------------------------------------------
if ($Cloud) {
    Write-Step 'AWS CLI v2'
    if (Test-Command 'aws') { Write-Ok (& aws --version) }
    elseif (Install-WingetPackage 'Amazon.AWSCLI' 'AWS CLI v2') { Write-Ok 'AWS CLI installed' }
    else { Write-Miss 'AWS CLI not found' }
    $Todo.Add('AWS access: ask Will for access to the AWS project, then run: aws configure set region us-east-2 --profile autobrew-dev ; aws login --profile autobrew-dev')
}

# ---------------------------------------------------------------------------------------
if ($Firmware) {
    Write-Step "nRF Connect SDK $NcsVersion (sensor node firmware)"
    if (-not (Test-Command 'nrfutil')) { [void](Install-WingetPackage 'NordicSemiconductor.nrfutil' 'Nordic nrfutil') }
    if (Test-Command 'nrfutil') {
        $have = (& cmd /c "nrfutil sdk-manager list 2>nul" | Out-String)
        if ($have -match [regex]::Escape($NcsVersion)) { Write-Ok "NCS $NcsVersion installed" }
        elseif (-not $CheckOnly) {
            Invoke-Checked 'Adding the nrfutil sdk-manager command' { & nrfutil install sdk-manager device }
            Invoke-Checked "Downloading NCS $NcsVersion and its toolchain (several GB)" { & nrfutil sdk-manager install $NcsVersion }
            Write-Ok "NCS $NcsVersion installed"
        } else { $Todo.Add("Install NCS: nrfutil sdk-manager install $NcsVersion") }
    }

    Write-Step "ESP-IDF $IdfVersion (gateway firmware)"
    if (Test-Path (Join-Path $IdfPath "$IdfVersion\esp-idf")) { Write-Ok "ESP-IDF $IdfVersion in $IdfPath" }
    else {
        if (-not (Test-Command 'eim')) { [void](Install-WingetPackage 'Espressif.EIM-CLI' 'Espressif installation manager (eim)') }
        if ((Test-Command 'eim') -and -not $CheckOnly) {
            Invoke-Checked "Downloading ESP-IDF $IdfVersion and tools (several GB)" { & eim install -i $IdfVersion -n true -p $IdfPath }
            Write-Ok "ESP-IDF $IdfVersion installed"
        } elseif ($CheckOnly) { $Todo.Add("Install ESP-IDF: eim install -i $IdfVersion -n true -p $IdfPath") }
    }

    Write-Step 'gcc (firmware host tests)'
    if (Test-Command 'gcc') { Write-Ok ((& gcc --version | Select-Object -First 1)) }
    elseif (Test-Path 'C:\msys64\ucrt64\bin\gcc.exe') {
        Write-Ok 'gcc found in C:\msys64\ucrt64\bin'
        $Todo.Add('Add C:\msys64\ucrt64\bin to your PATH so the firmware host tests find gcc.')
    } else {
        if (-not (Test-Path 'C:\msys64')) { [void](Install-WingetPackage 'MSYS2.MSYS2' 'MSYS2') }
        $Todo.Add('Open "MSYS2 UCRT64" from the Start menu and run: pacman -S --needed mingw-w64-ucrt-x86_64-gcc . Then add C:\msys64\ucrt64\bin to your PATH.')
    }
    $Todo.Add('Firmware builds and flashing: see firmware\node-nrf52840\README.md and firmware\gateway-esp32s3\README.md.')
}

# ---------------------------------------------------------------------------------------
Write-Step 'Project packages and local setup'
if (-not $nodeOk) {
    Write-Miss 'Skipped: needs Node.js first'
} elseif ($CheckOnly) {
    if (Test-Path (Join-Path $RepoRoot 'node_modules')) { Write-Ok 'npm packages installed' }
    else { Write-Miss 'npm packages not installed'; $Todo.Add('Run: npm ci') }
} else {
    Push-Location $RepoRoot
    try {
        Invoke-Checked 'npm ci (exact versions from the lockfile)' { & npm ci --no-audit --no-fund }
        Invoke-Checked 'Installing git hooks (secret scan, commit message checks)' { & npm run hooks:install }
        Invoke-Checked 'Building shared schemas and the simulator' { & npm run build:shared; if ($LASTEXITCODE -eq 0) { & npm run build:simulator } }
        if ($openssl) {
            $env:AUTOBREW_OPENSSL = $openssl
            Invoke-Checked 'Creating local dev certificates in secrets\devca (git-ignored)' { & npm run devca }
            $ca = Join-Path $RepoRoot 'secrets\devca\https-ca\ca.crt'
            $Todo.Add("Trust the local HTTPS certificate once (only valid for localhost): certutil -user -addstore Root `"$ca`"")
        }
        if ($Browsers) {
            Invoke-Checked 'Installing Playwright browsers for the web tests' { & npm exec -w web -- playwright install chromium }
        }
        Write-Ok 'Project ready'
    } finally { Pop-Location }
}

# ---------------------------------------------------------------------------------------
Write-Step 'Summary'
if ($Todo.Count -eq 0) {
    Write-Host 'Everything is set up. Next: docs\quickstart.md' -ForegroundColor Green
} else {
    Write-Host 'Still to do by hand:' -ForegroundColor Yellow
    $i = 1
    foreach ($t in $Todo) { Write-Host "  $i. $t"; $i++ }
    Write-Host "`nThen see docs\quickstart.md for what to run next."
}
