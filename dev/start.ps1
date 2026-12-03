#Requires -Version 5.1
[CmdletBinding()]
param([switch]$SkipBuild, [switch]$Rollback)

$ErrorActionPreference = 'Stop'
if ($SkipBuild -and $Rollback) { throw 'Choose either -SkipBuild or -Rollback.' }
. "$PSScriptRoot/sql-env.ps1"

function Invoke-Docker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "Docker failed with exit code ${LASTEXITCODE}: docker $($args -join ' ')" }
}

function Get-ImageId([string]$Tag) {
    $ids = @(Invoke-Docker image ls --no-trunc --quiet $Tag)
    if (!$ids.Count) { return }
    if ($ids.Count -ne 1 -or $ids[0] -cnotmatch '^sha256:[0-9a-f]{64}$') {
        throw "Expected one full image ID for $Tag."
    }
    $ids[0]
}

function Get-ImageLabels([string]$ImageId) {
    Invoke-Docker image inspect --format '{{json .Config.Labels}}' $ImageId | ConvertFrom-Json
}

function Get-ImageLabel($Labels, [string]$Name) {
    $label = if ($Labels) { $Labels.PSObject.Properties[$Name] }
    if ($label) { $label.Value }
}

function Test-CompatibleImage([string]$ImageId) {
    return $ImageId -and (Get-ImageLabel (Get-ImageLabels $ImageId) 'org.vx.roman.persistence') -ceq 'sqlserver-blob'
}

function Assert-CompatibleImage([string]$ImageId) {
    if (!(Test-CompatibleImage $ImageId)) {
        throw 'The image does not match the deployment configuration for SQL Server and Blob Storage.'
    }
}

function Get-AdminContainer {
    $containers = @(Invoke-Docker compose ps --all --quiet admin)
    if (!$containers.Count) { return }
    if ($containers.Count -ne 1) { throw 'Expected one Roman admin container.' }

    $state = Invoke-Docker container inspect --format '{{.Image}} {{.State.Status}} {{.State.StartedAt}} {{json .Config.Labels}}' $containers[0]
    if ($state -cnotmatch '^(sha256:[0-9a-f]{64}) (\w+) (\S+) (\{.*\})$') {
        throw 'Could not read the Roman admin container state.'
    }
    $runtimeImage, $status, $startedAt, $labelJson = $Matches[1], $Matches[2], $Matches[3], $Matches[4]
    [pscustomobject]@{
        Id = $containers[0]
        Image = $runtimeImage
        ComposeImage = Get-ImageLabel ($labelJson | ConvertFrom-Json) 'com.docker.compose.image'
        Status = $status
        StartedAt = $startedAt
    }
}

function Find-TaggableImage($Container) {
    if (!$Container) { return }
    # Engine and Compose can report different IDs for a multi-manifest image.
    foreach ($reference in @($Container.Image, $Container.ComposeImage)) {
        if ($reference -cnotmatch '^sha256:[0-9a-f]{64}$') { continue }
        try { $id = & docker image inspect --format '{{.Id}}' $reference 2>$null }
        catch { continue }
        if ($LASTEXITCODE -eq 0 -and $id -cmatch '^sha256:[0-9a-f]{64}$') { return $id }
    }
}

function Test-AdminReady($Container, [string]$ImageId) {
    if ($null -eq $Container -or $Container.Status -ne 'running') { return $false }

    # Older local SQL/Blob images predate the dedicated readiness route.
    $readinessPath = Get-ImageLabel (Get-ImageLabels $ImageId) 'org.vx.roman.readiness'
    if ($readinessPath -ceq '/health/ready') {
        $probe = @'
fetch('http://127.0.0.1:3000/health/ready', { redirect: 'error', signal: AbortSignal.timeout(6000) })
  .then(response => { if (response.status === 200) process.stdout.write('ready'); })
  .catch(() => { process.exitCode = 1; });
'@
    } elseif (!$readinessPath) {
        $probe = @'
fetch('http://127.0.0.1:3000/', { redirect: 'error', signal: AbortSignal.timeout(2000) })
  .then(async response => {
    if (response.status === 200 && (await response.text()).includes('Roman AI Assistant')) {
      process.stdout.write('ready');
    }
  }).catch(() => { process.exitCode = 1; });
'@
    } else { throw 'Unknown Roman image readiness path.' }
    try {
        $response = Invoke-Docker container exec $Container.Id node -e $probe
    } catch {
        return $false
    }
    if ($response -ne 'ready') { return $false }

    $current = Get-AdminContainer
    return $null -ne $current -and $current.Id -eq $Container.Id -and $current.Image -eq $Container.Image -and $current.ComposeImage -eq $Container.ComposeImage -and
        $current.Status -eq 'running' -and $current.StartedAt -eq $Container.StartedAt
}

function Wait-AdminReady([string]$ImageId) {
    for ($attempt = 1; $attempt -le 30; $attempt++) {
        $admin = Get-AdminContainer
        if ($admin -and ($ImageId -in @($admin.Image, $admin.ComposeImage)) -and (Test-AdminReady $admin $ImageId)) { return }
        if ($attempt -lt 30) { Start-Sleep -Seconds 1 }
    }
    throw 'Roman admin did not become ready. See docker compose logs --tail 100 admin.'
}

function Remove-UnusedDeploymentImage([string]$ImageId) {
    try {
        $references = Invoke-Docker image inspect --format '{{len .RepoTags}} {{len .RepoDigests}}' $ImageId
        if ($references -ne '0 0') { return }
        if (Invoke-Docker container ls --all --quiet --filter "ancestor=$ImageId") { return }

        # Remove by our own tag so an intervening reference is never removed by ID.
        $retirementTag = 'roman-ai-admin-retire:' + [Guid]::NewGuid().ToString('N')
        Invoke-Docker image tag $ImageId $retirementTag | Out-Host
        Invoke-Docker image rm --no-prune $retirementTag | Out-Host
    } catch {
        Write-Warning "Could not retire Roman image $ImageId. $($_.Exception.Message)"
    }
}

$latestTag = 'roman-ai-admin:latest'
$rollbackTag = 'roman-ai-admin:rollback'
$previousTag = 'roman-ai-admin:previous'
$deploymentLock = [Threading.Mutex]::new($false, 'vx-roman-ai-assistant-local-deployment')
$locked = $false
Push-Location (Join-Path $PSScriptRoot '..')
try {
    try { $locked = $deploymentLock.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'Another Roman start is in progress.' }
    Initialize-RomanSqlEnvironment

    $oldLatest = Get-ImageId $latestTag
    $oldRollback = Get-ImageId $rollbackTag
    $oldPrevious = Get-ImageId $previousTag
    if ($Rollback) {
        if (!$oldRollback) { throw "No verified image is tagged $rollbackTag." }
        Assert-CompatibleImage $oldRollback
    }
    if ($SkipBuild -and !$oldLatest) { throw "No image is tagged $latestTag. Run without -SkipBuild first." }

    $oldAdmin = Get-AdminContainer
    $oldAdminImage = Find-TaggableImage $oldAdmin
    $previous = if (Test-CompatibleImage $oldPrevious) { $oldPrevious }
    if ((Test-CompatibleImage $oldAdminImage) -and (Test-AdminReady $oldAdmin $oldAdminImage)) { $previous = $oldAdminImage }
    # Pin the serving image until readiness succeeds, including across an interrupted start.
    if ($previous -and $previous -ne $oldPrevious) { Invoke-Docker image tag $previous $previousTag | Out-Host }

    $candidate = $null
    $replacing = $false
    try {
        if ($Rollback) {
            Invoke-Docker image tag $oldRollback $latestTag | Out-Host
        } elseif (!$SkipBuild) {
            Invoke-Docker compose build admin | Out-Host
        }
        $candidate = Get-ImageId $latestTag
        if (!$candidate) { throw "No candidate image is tagged $latestTag." }
        Assert-CompatibleImage $candidate
        Invoke-Docker compose up -d --wait --wait-timeout 180 sql azurite | Out-Host
        $replacing = $true
        Invoke-Docker compose up -d --no-build --pull never admin | Out-Host
        Wait-AdminReady $candidate
    } catch {
        $restore = if ($previous) { $previous } elseif (Test-CompatibleImage $oldRollback) { $oldRollback } elseif (Test-CompatibleImage $oldLatest) { $oldLatest }
        if ($restore) {
            try {
                if ((Get-ImageId $latestTag) -ne $restore) { Invoke-Docker image tag $restore $latestTag | Out-Host }
                if ($replacing -and $previous -and $restore -ne $candidate) {
                    Invoke-Docker compose up -d --no-build --pull never admin | Out-Host
                    Wait-AdminReady $restore
                    Write-Warning "Start failed. The previous image is serving again on $restore."
                } else {
                    Write-Warning "Start failed. $latestTag points to the prior image."
                }
                if ($candidate -and $candidate -ne $restore) { Remove-UnusedDeploymentImage $candidate }
            } catch {
                Write-Warning "Prior-image recovery failed. Inspect docker compose logs admin. $($_.Exception.Message)"
            }
        }
        throw
    }

    if ($previous -and $previous -ne $candidate) {
        Invoke-Docker image tag $previous $rollbackTag | Out-Host
    } elseif ($oldRollback -eq $candidate) {
        Invoke-Docker image rm --no-prune $rollbackTag | Out-Host
    }
    if ($previous -or $oldPrevious) { Invoke-Docker image rm --no-prune $previousTag | Out-Host }

    $superseded = @($oldLatest, $oldRollback, $oldPrevious, $oldAdminImage) | Where-Object {
        $_ -and $_ -ne $candidate -and $_ -ne $previous
    } | Select-Object -Unique
    foreach ($imageId in $superseded) { Remove-UnusedDeploymentImage $imageId }

    Write-Host "Roman admin is ready on $candidate."
} finally {
    if ($locked) { $deploymentLock.ReleaseMutex() }
    $deploymentLock.Dispose()
    Pop-Location
}
