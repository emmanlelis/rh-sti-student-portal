<#
.SYNOPSIS
    Backs up the production database AND the production upload directory, with a manifest that proves
    the pair belongs together.

.DESCRIPTION
    A dump of this system is not a backup on its own. Student photos, signatures, affidavit scans and
    the standing card-back artwork live as files under STORAGE_DIR and are named by a key column in the
    database; restore one without the other and the office gets either a roster of broken portraits or
    an orphan folder of faces nobody is attached to. database/SETUP.md says so, and this script is the
    tool that acts on it: dump, file copy, and a manifest recording both sides of the relationship.

    It writes, to C:\rh-sti\prod\backups\<timestamp>\:

        rh_sti_id_prod.dump   custom-format dump (restore with pg_restore, not psql -f)
        uploads\              mirror of STORAGE_DIR
        manifest.json         machine-readable counts, digests and sizes
        manifest.txt          the same, for a human to read at 8am when something is wrong

    Nothing here touches a running server. The database is read with ordinary SELECTs, which is a
    consistent snapshot thanks to pg_dump's own transaction - a backup is not a maintenance window.

    It never prints the password from DATABASE_URL. The child processes get it through PGPASSWORD, and
    that variable is cleared on the way out.

.EXAMPLE
    . .\deploy\prod-env.ps1
    .\database\backup-prod.ps1

    From the repository root, in PowerShell, after the production session is loaded.
#>

param(
    [string] $OutRoot = 'C:\rh-sti\prod\backups',
    [string] $UploadsDir = $env:STORAGE_DIR,
    [string] $PgBin = 'C:\Program Files\PostgreSQL\16\bin'
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($env:DATABASE_URL)) {
    throw 'DATABASE_URL is not set. Dot-source deploy/prod-env.ps1 in this window first.'
}
if ([string]::IsNullOrWhiteSpace($UploadsDir)) {
    throw 'No upload directory to copy. Dot-source deploy/prod-env.ps1 so STORAGE_DIR is set, or pass -UploadsDir.'
}

$psql = Join-Path $PgBin 'psql.exe'
$pgDump = Join-Path $PgBin 'pg_dump.exe'
foreach ($exe in @($psql, $pgDump)) {
    if (-not (Test-Path -LiteralPath $exe)) { throw "PostgreSQL client tool not found: $exe (pass -PgBin)" }
}

$uri = [System.Uri] $env:DATABASE_URL
$database = $uri.AbsolutePath.TrimStart('/')
$pgUser = $uri.UserInfo.Split(':')[0]
$pgPasswordParts = $uri.UserInfo.Split(':', 2)
if ($pgPasswordParts.Count -lt 2) {
    throw 'DATABASE_URL carries no password. Either put it in the URL or run the backup with a .pgpass.'
}
$pgPassword = [Uri]::UnescapeDataString($pgPasswordParts[1])
$pgHost = $uri.Host
$pgPort = if ($uri.Port) { $uri.Port } else { 5432 }

# Stated again here although deploy/prod-env.ps1 checks it too, because this script is the one whose
# output a restore drill later trusts. Its only guard on the target is "DATABASE_URL is set" - and a
# window left dot-sourced from a development run, or an operator who exported the variable by hand,
# satisfies that. The run then dumps somebody's development data into the production backup folder and
# the manifest labels it honestly as rh_sti_id_fresh, which is discovered on the day it is needed.
if ($database -ne 'rh_sti_id_prod') {
    throw "DATABASE_URL points at database '$database'; this script backs up rh_sti_id_prod only. Dot-source deploy/prod-env.ps1 in this window."
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$destDir = Join-Path $OutRoot $stamp

# /MIR purges its destination and pg_dump --file truncates its target, so writing into a directory
# that already holds a backup does not add a copy - it replaces the one that is there. -Force is what
# made that silent: it succeeds against an existing directory.
if (Test-Path -LiteralPath $destDir) {
    throw "Backup destination $destDir already exists. Refusing to write into it: robocopy /MIR would purge the uploads mirror already stored there."
}

New-Item -ItemType Directory -Path $destDir | Out-Null

function Invoke-PsqlQuery {
    param(
        [Parameter(Mandatory = $true)][string] $Name,
        [Parameter(Mandatory = $true)][ValidateSet('one', 'one-int', 'many')][string] $Shape,
        [Parameter(Mandatory = $true)][string] $Query
    )

    # -A unaligned, -t no headers, -q quiet: one value (or one row-per-line) per line, nothing to strip.
    $rows = & $psql -h $pgHost -p $pgPort -U $pgUser -d $database -A -t -q -c $Query

    # $ErrorActionPreference = 'Stop' does not act on a native exit code, and psql that cannot connect,
    # cannot authenticate, or hits a missing table writes its complaint to stderr and leaves stdout
    # empty. Without this the manifest is built from six empty measurements, the backup directory looks
    # finished, and the console ends by announcing a completed backup.
    if ($LASTEXITCODE -ne 0) {
        throw "psql exited with code $LASTEXITCODE on a manifest query. The dump may exist but no manifest was written, so this directory is not a backup - verify-restore-prod.ps1 will refuse it, as it should."
    }

    # The exit code is silent about the other way a measurement comes back empty: psql answered
    # correctly and the database simply had nothing to say. A zero-row result and an SQL NULL both reach
    # the console as a blank line, and a pipeline whose only output is blank arrives here as $null, so
    # an aggregate over no columns would be recorded as schema_digest = "" while migration_count, whose
    # [int] cast turns $null into a plausible-looking 0, would be recorded as an unmigrated database.
    # Blank is a failed measurement; a real zero is not, and count queries return '0' as a row of text,
    # which survives this filter untouched.
    $kept = @($rows | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })

    if ($Shape -ne 'many' -and $kept.Count -ne 1) {
        throw "Manifest query '$Name' returned $($kept.Count) values where exactly one was expected. The backup stops here: no manifest.json is written, so this directory stays a dump rather than a backup verify-restore-prod.ps1 would vouch for."
    }
    if ($Shape -eq 'many' -and $kept.Count -lt 1) {
        throw "Manifest query '$Name' returned no rows at all. The backup stops here: a manifest with an empty row_counts block would certify an untouched schema as a restorable backup of this database."
    }
    # Shape-checked before the manifest's [int] and [long] casts see the value, because those casts
    # accept $null, '' and anything else by silently producing 0.
    if ($Shape -eq 'one-int' -and $kept[0] -notmatch '^-?[0-9]+$') {
        throw "Manifest query '$Name' returned '$($kept[0])', which is not an integer."
    }

    if ($Shape -eq 'many') { $kept } else { $kept[0] }
}

try {
    $env:PGPASSWORD = $pgPassword

    $dumpFile = Join-Path $destDir "$database.dump"
    Write-Host "pg_dump -> $dumpFile"
    & $pgDump -h $pgHost -p $pgPort -U $pgUser -d $database --format=custom --compress=6 --file=$dumpFile
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $dumpFile)) {
        throw "pg_dump failed with exit code $LASTEXITCODE; no usable dump was written."
    }

    # ---------------------------------------------------------------------
    # The manifest. Every number here is re-computed by verify-restore-prod.ps1 against the restored
    # scratch database, which is what turns "the file exists" into "the file restores".
    # ---------------------------------------------------------------------

    $schemaDigest = Invoke-PsqlQuery -Name 'schema_digest' -Shape 'one' -Query "SELECT md5(string_agg(table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, ''), ',' ORDER BY table_name, column_name)) FROM information_schema.columns WHERE table_schema = 'public';"

    $indexDigest = Invoke-PsqlQuery -Name 'index_digest' -Shape 'one' -Query "SELECT md5(string_agg(indexname || ':' || indexdef, ',' ORDER BY indexname)) FROM pg_indexes WHERE schemaname = 'public';"

    $migrationCount = Invoke-PsqlQuery -Name 'migration_count' -Shape 'one-int' -Query "SELECT count(*) FROM knex_migrations;"

    $databaseSize = Invoke-PsqlQuery -Name 'database_size_bytes' -Shape 'one-int' -Query "SELECT pg_database_size(current_database())::text;"

    $serverVersion = Invoke-PsqlQuery -Name 'postgres_version' -Shape 'one' -Query "SELECT version();"

    # Row counts are generated as one UNION ALL so the whole table arrives in a single round trip and
    # from one snapshot, rather than per-table counts that could disagree with each other.
    $countStatements = Invoke-PsqlQuery -Name 'row_count_statements' -Shape 'many' -Query "SELECT format('SELECT %L::text AS table_name, count(*)::bigint AS row_count FROM public.%I', table_name, table_name) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name;"

    $rowCounts = [ordered]@{}
    if ($countStatements) {
        $union = ($countStatements -join ' UNION ALL ')
        foreach ($row in (Invoke-PsqlQuery -Name 'row_counts' -Shape 'many' -Query $union)) {
            $parts = $row -split '\|', 2
            if ($parts.Count -eq 2) { $rowCounts[$parts[0]] = [long] $parts[1] }
        }
    }

    # ---------------------------------------------------------------------
    # The files. robocopy /MIR makes the backup a true mirror of the live tree; the exit-code rule is
    # robocopy's own and is not a PowerShell habit - 0-7 all mean "it worked".
    # ---------------------------------------------------------------------

    $uploadsSource = (Resolve-Path -LiteralPath $UploadsDir -ErrorAction SilentlyContinue).Path
    $uploadsReport = [ordered]@{ dir = $UploadsDir; exists = ($null -ne $uploadsSource); file_count = 0; total_bytes = 0 }

    if ($uploadsSource) {
        $uploadsDest = Join-Path $destDir 'uploads'

        # /MIR deletes whatever the destination holds that the source does not. A destination sitting
        # inside the source - an -OutRoot passed somewhere under the live uploads tree - points that purge
        # at a parent of its own input, and each run quietly removes part of the files being backed up.
        # Both sides go through GetFullPath first, because -OutRoot may be relative and either value may
        # arrive with forward slashes: 'C:/rh-sti/prod/uploads' and 'C:\rh-sti\prod\uploads' are one
        # directory, and a raw string compare would let it through.
        $uploadsSourceFull = [System.IO.Path]::GetFullPath($uploadsSource).TrimEnd('\', '/')
        $uploadsDestFull = [System.IO.Path]::GetFullPath($uploadsDest).TrimEnd('\', '/')
        $separator = [System.IO.Path]::DirectorySeparatorChar

        if ($uploadsDestFull.Equals($uploadsSourceFull, [System.StringComparison]::OrdinalIgnoreCase) -or
            $uploadsDestFull.StartsWith($uploadsSourceFull + $separator, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Refusing to mirror uploads: the backup destination $uploadsDestFull sits inside the live upload directory $uploadsSourceFull, where robocopy /MIR would delete the files it is copying. Pass -OutRoot outside that tree."
        }

        $logPath = Join-Path $destDir 'robocopy.log'
        Write-Host "robocopy $uploadsSource -> $uploadsDest"

        & robocopy $uploadsSource $uploadsDest /MIR /R:2 /W:2 /NP /NJH /NDL /COPY:DAT /LOG:$logPath | Out-Null
        $robocopyCode = $LASTEXITCODE
        if ($robocopyCode -ge 8) {
            throw "robocopy reported failure (exit code $robocopyCode). See $logPath"
        }

        $files = @(Get-ChildItem -LiteralPath $uploadsDest -File -Recurse -ErrorAction SilentlyContinue)
        $uploadsReport.file_count = $files.Count
        $uploadsReport.total_bytes = [long](($files | Measure-Object -Property Length -Sum).Sum)
    } else {
        Write-Warning "Upload directory not found: $UploadsDir - the backup holds a database only."
    }

    $dumpHash = (Get-FileHash -LiteralPath $dumpFile -Algorithm SHA256).Hash

    $manifest = [ordered]@{
        generated_at        = (Get-Date).ToString('s')
        database            = $database
        server              = "$pgHost`:$pgPort"
        postgres_version    = ($serverVersion | Select-Object -First 1)
        knex_migrations     = [int] $migrationCount
        schema_digest       = $schemaDigest
        index_digest        = $indexDigest
        database_size_bytes = [long] $databaseSize
        dump_file           = (Split-Path -Leaf $dumpFile)
        dump_bytes          = (Get-Item -LiteralPath $dumpFile).Length
        dump_sha256         = $dumpHash
        uploads             = $uploadsReport
        row_counts          = $rowCounts
    }

    $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $destDir 'manifest.json') -Encoding UTF8

    $lines = @(
        "RH-STI production backup - $stamp",
        "database            : $($manifest.database) on $($manifest.server)",
        "postgres            : $($manifest.postgres_version)",
        "migrations recorded : $($manifest.knex_migrations)",
        "schema digest       : $($manifest.schema_digest)",
        "index digest        : $($manifest.index_digest)",
        "database size       : $([math]::Round($manifest.database_size_bytes / 1MB, 2)) MB",
        "dump                : $($manifest.dump_file) ($([math]::Round($manifest.dump_bytes / 1MB, 2)) MB, SHA256 $($manifest.dump_sha256))",
        "uploads             : $($manifest.uploads.file_count) file(s), $([math]::Round($manifest.uploads.total_bytes / 1MB, 2)) MB from $($manifest.uploads.dir)",
        '',
        'row counts (restore must reproduce every one of these):'
    ) + ($rowCounts.Keys | ForEach-Object { ('  {0,-32} {1,10}' -f $_, $rowCounts[$_]) })

    Set-Content -LiteralPath (Join-Path $destDir 'manifest.txt') -Value $lines -Encoding UTF8

    Write-Host ''
    Write-Host "Backup complete: $destDir"
    Write-Host "  dump     : $($manifest.dump_bytes) bytes"
    Write-Host "  uploads  : $($manifest.uploads.file_count) files, $($manifest.uploads.total_bytes) bytes"
    Write-Host "  manifest : $destDir\manifest.txt"
    Write-Host ''
    Write-Host "Next, prove it restores:  .\database\verify-restore-prod.ps1 -BackupDir $destDir"
    Write-Host 'Keep the newest backup off this laptop too. Both files contain student data.'
} finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}
