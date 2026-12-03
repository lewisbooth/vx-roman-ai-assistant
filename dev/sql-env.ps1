#Requires -Version 5.1

$script:RomanSqlEnvFile = Join-Path $PSScriptRoot '..\.env.sql'

function Initialize-RomanSqlEnvironment {
    if (Test-Path -LiteralPath $script:RomanSqlEnvFile) { return }
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $bytes = New-Object byte[] 32
        $rng.GetBytes($bytes)
        $password = 'Roman1!' + [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
        try {
            $stream = [IO.File]::Open($script:RomanSqlEnvFile, [IO.FileMode]::CreateNew)
        } catch [IO.IOException] {
            if (Test-Path -LiteralPath $script:RomanSqlEnvFile) { return }
            throw
        }
        try {
            $entry = [Text.Encoding]::ASCII.GetBytes("MSSQL_SA_PASSWORD=$password`n")
            $stream.Write($entry, 0, $entry.Length)
        } finally { $stream.Dispose() }
    } finally { $rng.Dispose() }
}

function Get-RomanLocalSqlConnectionString([string]$Database = 'master') {
    if ($Database -cnotmatch '^[A-Za-z][A-Za-z0-9_]{0,127}$') { throw 'Invalid SQL database name.' }
    $line = Get-Content -LiteralPath $script:RomanSqlEnvFile | Where-Object { $_ -clike 'MSSQL_SA_PASSWORD=*' }
    if (@($line).Count -ne 1 -or $line -cnotmatch '^MSSQL_SA_PASSWORD=([A-Za-z0-9!_\-]{12,128})$') {
        throw 'Expected a generated local SQL password in .env.sql.'
    }
    $password = $Matches[1]
    $port = if ($env:ROMAN_SQL_PORT) { $env:ROMAN_SQL_PORT } else { '11433' }
    if ($port -notmatch '^\d{1,5}$' -or [int]$port -lt 1 -or [int]$port -gt 65535) { throw 'Invalid ROMAN_SQL_PORT.' }
    "sqlserver://127.0.0.1:${port};database=$Database;user=sa;password=$password;encrypt=true;trustServerCertificate=true;schema=dbo"
}
