[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$InstallerPath
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) {
    throw "NSIS installer was not found: $InstallerPath"
}

$processNames = @('Corral', 'corral-desktop')
$knownResiduePaths = @(
    (Join-Path $env:LOCALAPPDATA 'Corral'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Corral'),
    (Join-Path $env:APPDATA 'Corral'),
    (Join-Path $env:ProgramData 'Corral'),
    (Join-Path $env:ProgramFiles 'Corral'),
    (Join-Path ${env:ProgramFiles(x86)} 'Corral')
) | Where-Object { $_ } | Select-Object -Unique

function Stop-CorralProcesses {
    Get-Process -Name $processNames -ErrorAction SilentlyContinue |
        Sort-Object -Property Id -Unique |
        ForEach-Object {
            Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        }
}

function Remove-CorralResidue {
    Stop-CorralProcesses
    foreach ($path in $knownResiduePaths) {
        if (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Recurse -Force
        }
    }
}

Remove-CorralResidue
$installDir = Join-Path $env:RUNNER_TEMP 'Corral-e2e-install'
if (Test-Path -LiteralPath $installDir) {
    Remove-Item -LiteralPath $installDir -Recurse -Force
}
New-Item -ItemType Directory -Path $installDir -Force | Out-Null

$appProcess = $null
try {
    $installResult = Start-Process -FilePath $InstallerPath `
        -ArgumentList @('/S', "/D=$installDir") `
        -Wait -PassThru
    if ($installResult.ExitCode -ne 0) {
        throw "NSIS installer failed with exit code $($installResult.ExitCode)"
    }

    $exe = @('Corral.exe', 'corral-desktop.exe') |
        ForEach-Object {
            Get-ChildItem -LiteralPath $installDir -Filter $_ -File -Recurse -ErrorAction SilentlyContinue
        } |
        Select-Object -First 1
    if (-not $exe) {
        throw "Installed Corral executable was not found under $installDir"
    }

    $appProcess = Start-Process -FilePath $exe.FullName `
        -WorkingDirectory $installDir -PassThru
    Start-Sleep -Seconds 10
    if ($appProcess.HasExited) {
        throw "Installed Corral exited during the smoke test (code $($appProcess.ExitCode))"
    }

    Write-Host "Windows install and launch smoke test passed: $($exe.FullName)"
}
finally {
    if ($appProcess -and -not $appProcess.HasExited) {
        Stop-Process -Id $appProcess.Id -Force -ErrorAction SilentlyContinue
    }
    Stop-CorralProcesses
    if (Test-Path -LiteralPath $installDir) {
        Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
