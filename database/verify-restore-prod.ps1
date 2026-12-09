<#
.SYNOPSIS
    Proves a production backup actually restores, by loading it into a throwaway rh_sti_verify_*
    database and comparing every number in the manifest.

.DESCRIPTION
    database/SETUP.md has been saying for months that a dump is not a backup, and until now nothing
    checked the other half of that claim either: nobody had restored one. A file that cannot be
    restored is a file with a name on it.

    This script restores into a scratch database, re-runs the same measurements the backup recorded,
    and prints a PASS/FAIL line per measurement. It will not touch any of the four databases this
    deployment preserves, and the target name is checked against a pattern before a connection is
    even attempted:

        allowed   :  rh_sti_verify_<digits>-<digits>
        refused   :  anything else, including a name you typed quickly

    It creates a database and leaves it there. Dropping is a deliberate act, so the script prints the
    exact command instead of running it.

    A scratch restore needs a role with CREATE DATABASE. The production role deliberately has none, so
    pass a maintenance URL (env var preferred, so the password never reaches the command line):

        $env:RH_STI_MAINT_DATABASE_URL = 'postgresql://len:****@127.0.0.1:5432/postgres'

.EXAMPLE
    .\database\verify-restore-prod.ps1 -BackupDir C:\rh-sti\prod\backups\20261215-083000
#>

param(
    [Parameter(Mandatory = $true)] [string] $BackupDir,
    [string] $ScratchDb,
    [string] $UploadsDir = '',
    [string] $MaintUrl = $env:RH_STI_MAINT_DATABASE_URL,
    [string] $PgBin = 'C:\Program Files\PostgreSQL\16\bin'
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($MaintUrl)) {
    throw 'No maintenance connection. Set RH_STI_MAINT_DATABASE_URL (a role that can CREATE DATABASE) or pass -MaintUrl.'
}

$manifestPath = Join-Path $BackupDir 'manifest.json'
$dumpName = $null
if (-not (Test-Path -LiteralPath $manifestPath)) { throw "Manifest not found: $manifestPath" }
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$dumpName = $manifest.dump_file

$dumpFile = Join-Path $BackupDir $dumpName
if (-not (Test-Path -LiteralPath $dumpFile)) { throw "Dump not found: $dumpFile" }

# ---------------------------------------------------------------------
# Refuse everything that is not a scratch database. Pattern first, then the explicit deny list,
# because the list is the one that catches a confident typo like rh_sti_id_prod2.
# ---------------------------------------------------------------------

if ([string]::IsNullOrWhiteSpace($ScratchDb)) {
    $ScratchDb = 'rh_sti_verify_' + (Get-Date -Format 'yyyyMMdd-HHmmss')
}

if ($ScratchDb -notmatch '^rh_sti_verify_[0-9]{8}-[0-9]{6}$') {
    throw "Refusing: '$ScratchDb' is not shaped like a scratch database (rh_sti_verify_YYYYMMDD-HHMMSS)."
}

$protected = @('rh_sti_id', 'rh_sti_id_fresh', 'rh_sti_id_test', 'rh_sti_id_rfid_test', 'rh_sti_id_prod', 'postgres', 'template0', 'template1')
if ($protected -contains $ScratchDb) {
    throw "Refusing: '$ScratchDb' is a real database on this laptop."
}

$psql = Join-Path $PgBin 'psql.exe'
$pgRestore = Join-Path $PgBin 'pg_restore.exe'
$createdb = Join-Path $PgBin 'createdb.exe'
foreach ($exe in @($psql, $pgRestore, $createdb)) {
    if (-not (Test-Path -LiteralPath $exe)) { throw "PostgreSQL client tool not found: $exe (pass -PgBin)" }
}

$uri = [System.Uri] $MaintUrl
$pgUser = $uri.UserInfo.Split(':')[0]
$pgPasswordParts = $uri.UserInfo.Split(':', 2)
if ($pgPasswordParts.Count -lt 2) { throw 'The maintenance URL carries no password.' }
$pgPassword = [Uri]::UnescapeDataString($pgPasswordParts[1])
$pgHost = $uri.Host
$pgPort = if ($uri.Port) { $uri.Port } else { 5432 }

function Invoke-ScratchQuery {
    param([string] $Query)

    & $psql -h $pgHost -p $pgPort -U $pgUser -d $ScratchDb -A -t -q -c $Query
}

$results = [System.Collections.Generic.List[object]]::new()

function Add-Check {
    param([string] $Name, $Expected, $Actual)

    $pass = ($null -ne $Expected) -and ("$Expected" -eq "$Actual")
    $results.Add([pscustomobject]@{ check = $Name; expected = "$Expected"; restored = "$Actual"; result = $(if ($pass) { 'PASS' } else { 'FAIL' }) })
}

try {
    $env:PGPASSWORD = $pgPassword

    # -----------------------------------------------------------------
    # 0. The dump file itself: the recorded hash must still match the bytes on disk.
    # -----------------------------------------------------------------
    $actualHash = (Get-FileHash -LiteralPath $dumpFile -Algorithm SHA256).Hash
    Add-Check 'dump sha256' $manifest.dump_sha256 $actualHash

    $backupUploads = Join-Path $BackupDir 'uploads'
    if (Test-Path -LiteralPath $backupUploads) {
        $copied = @(Get-ChildItem -LiteralPath $backupUploads -File -Recurse -ErrorAction SilentlyContinue)
        Add-Check 'uploads files' $manifest.uploads.file_count $copied.Count
        Add-Check 'uploads bytes' $manifest.uploads.total_bytes ([long](($copied | Measure-Object -Property Length -Sum).Sum))
    } elseif ($manifest.uploads.exists) {
        Add-Check 'uploads folder' 'present' 'missing'
    } else {
        Add-Check 'uploads folder' 'not backed up' 'not backed up'
    }

    # -----------------------------------------------------------------
    # 1. Create the scratch database and load into it.
    # -----------------------------------------------------------------
    Write-Host "Creating scratch database $ScratchDb"
    & $createdb -h $pgHost -p $pgPort -U $pgUser -T template0 $ScratchDb
    if ($LASTEXITCODE -ne 0) { throw "createdb failed with exit code $LASTEXITCODE" }

    Write-Host "pg_restore -> $ScratchDb"
    & $pgRestore -h $pgHost -p $pgPort -U $pgUser -d $ScratchDb --no-owner --no-privileges --jobs=1 $dumpFile
    if ($LASTEXITCODE -ne 0) { throw "pg_restore failed with exit code $LASTEXITCODE" }

    # -----------------------------------------------------------------
    # 2. The same measurements the backup took, taken again off the restored database.
    #    Digests rather than \d output: a column list and its defaults are what the application reads.
    # -----------------------------------------------------------------
    Add-Check 'schema digest' $manifest.schema_digest (
        Invoke-ScratchQuery "SELECT md5(string_agg(table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, ''), ',' ORDER BY table_name, column_name)) FROM information_schema.columns WHERE table_schema = 'public';"
    )

    Add-Check 'index digest' $manifest.index_digest (
        Invoke-ScratchQuery "SELECT md5(string_agg(indexname || ':' || indexdef, ',' ORDER BY indexname)) FROM pg_indexes WHERE schemaname = 'public';"
    )

    Add-Check 'knex_migrations' $manifest.knex_migrations (Invoke-ScratchQuery 'SELECT count(*) FROM knex_migrations;')

    $countStatements = Invoke-ScratchQuery "SELECT format('SELECT %L::text AS table_name, count(*)::bigint AS row_count FROM public.%I', table_name, table_name) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name;"
    $restoredCounts = [ordered]@{}
    if ($countStatements) {
        foreach ($row in (Invoke-ScratchQuery (($countStatements -join ' UNION ALL ')))) {
            $parts = $row -split '\|', 2
            if ($parts.Count -eq 2) { $restoredCounts[$parts[0]] = [long] $parts[1] }
        }
    }

    $checkedTables = 0
    foreach ($property in $manifest.row_counts.PSObject.Properties) {
        Add-Check ("rows: " + $property.Name) $property.Value $restoredCounts[$property.Name]
        $checkedTables++
    }
    foreach ($name in $restoredCounts.Keys) {
        if (-not $manifest.row_counts.PSObject.Properties[$name]) {
            Add-Check ("rows: $name") 'absent in backup' $restoredCounts[$name]
        }
    }

    # -----------------------------------------------------------------
    # 3. Optional: how far the live tree has moved since the backup. Not a failure - a day of
    #    legitimate uploads looks exactly like this.
    # -----------------------------------------------------------------
    if (-not [string]::IsNullOrWhiteSpace($UploadsDir) -and (Test-Path -LiteralPath $UploadsDir)) {
        $live = @(Get-ChildItem -LiteralPath $UploadsDir -File -Recurse -ErrorAction SilentlyContinue)
        Write-Host ''
        Write-Host "Live uploads now hold $($live.Count) file(s) against the backup's $($manifest.uploads.file_count)."
        Write-Host 'Difference is expected after the backup ran; it is only a concern if the live count is LOWER.'
    }
} finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------
# Report.
# ---------------------------------------------------------------------
Write-Host ''
$results | Format-Table -AutoSize | Out-String -Width 200 | Write-Host

$failed = @($results | Where-Object { $_.result -eq 'FAIL' })
if ($failed.Count -gt 0) {
    Write-Host "RESTORE VERIFICATION FAILED: $($failed.Count) of $($results.Count) checks did not match ($ScratchDb holds the attempt for inspection)."
    Write-Host "Inspect it, then drop it with:"
} else {
    Write-Host "RESTORE VERIFIED: all $($results.Count) checks match the backup of $($manifest.database)."
    Write-Host 'Next, drop the scratch database so the name is free for the next drill:'
}
Write-Host "  & `"$psql`" -h $pgHost -p $pgPort -U $pgUser -d postgres -c `"DROP DATABASE $ScratchDb`""
