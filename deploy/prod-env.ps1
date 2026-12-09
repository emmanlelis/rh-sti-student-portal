<#
.SYNOPSIS
    Points the current PowerShell session at the PRODUCTION configuration.

.DESCRIPTION
    The backend reads its settings from process.env, and config/env.ts deliberately refuses to read
    backend/.env when NODE_ENV=production. That leaves operator commands - npm run db:migrate,
    db:status, db:rollback, db:provision-admin, storage:sweep - with nothing to read unless something
    puts the production values into the session first. This script is that something.

    Dot-source it (the leading dot and space is the syntax, not a typo) in the SAME window you will
    run the command from:

        . .\deploy\prod-env.ps1
        npm run db:migrate -w @rh-sti/backend

    Dot-sourcing matters. Running it as .\deploy\prod-env.ps1 sets the variables in a child process
    that exits immediately, and the next command still sees the development database.

    Values are never echoed. The summary prints key NAMES, and for DATABASE_URL the host, port,
    database and user - never the password.

.NOTES
    Written for the production deployment only. Stage 4 is where it first has a file to read.
#>

param(
    [string] $EnvFile = 'C:\rh-sti\prod\production.env'
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $EnvFile)) {
    throw "Production env file not found: $EnvFile`nCopy deploy/production.env.example there and fill it in."
}

# The fourteen keys config/env.ts knows about. Anything else in the file is ignored by the backend,
# and anything missing here is filled by a development-shaped default - which is the accident this list
# exists to prevent.
$required = @(
    'NODE_ENV', 'HOST', 'PORT', 'LOG_LEVEL',
    'DATABASE_URL', 'CORS_ORIGIN', 'JWT_SECRET',
    'ACCESS_TOKEN_TTL_SECONDS', 'REFRESH_TOKEN_TTL_DAYS', 'COOKIE_SECURE',
    'LOGIN_ATTEMPTS_PER_WINDOW', 'TOTP_VERIFY_ATTEMPTS_PER_WINDOW', 'CAMPUS_SCAN_ATTEMPTS_PER_WINDOW',
    'STORAGE_DIR'
)

# A production session must not be able to aim a migration at somebody's development data. These four
# databases exist on this laptop and are all off limits to a command run through this helper; the
# deployment creates a fifth, and that is the only name that should ever appear here.
$forbiddenDatabases = @('rh_sti_id', 'rh_sti_id_fresh', 'rh_sti_id_test', 'rh_sti_id_rfid_test')

# What "the fifth" actually is called, approved 2026-12-09.
#
# Hard-coded rather than a parameter, which is the opposite of how the -EnvFile path above is handled
# and deliberately so. The mistake this guards against is a wrong value sitting in
# C:\rh-sti\prod\production.env, and an operator who mistypes the name at the call site would defeat
# exactly the check that exists to catch a mistyped name. Two literals in two files, both refusing
# loudly, is a stronger shape than one shared default nobody has to look at: the matching exact-string
# test is database/transfer-campus-devices.sql, and a rename has to change both.
$expectedDatabase = 'rh_sti_id_prod'
$expectedRole = 'rh_sti_prod'

$values = [ordered]@{}

foreach ($rawLine in Get-Content -LiteralPath $EnvFile -Encoding UTF8) {
    $line = $rawLine.Trim([char]0xFEFF).Trim()

    if ($line -eq '' -or $line.StartsWith('#')) { continue }

    $split = $line.IndexOf('=')
    if ($split -lt 1) { continue }

    $key = $line.Substring(0, $split).Trim()
    $value = $line.Substring($split + 1).Trim()

    if (($value.StartsWith('"') -and $value.EndsWith('"')) -or
        ($value.StartsWith("'") -and $value.EndsWith("'"))) {
        $value = $value.Substring(1, $value.Length - 2)
    }

    $values[$key] = $value
}

$missing = @($required | Where-Object { -not $values.Contains($_) -or [string]::IsNullOrWhiteSpace($values[$_]) })
if ($missing.Count -gt 0) {
    throw "Production env is missing or blank: $($missing -join ', ')`nEvery key config/env.ts reads must be stated - an unstated one takes a development default."
}

if ($values['NODE_ENV'] -ne 'production') {
    throw "NODE_ENV is '$($values['NODE_ENV'])', not production. This helper is only for production."
}

if ($values['JWT_SECRET'].Length -lt 32) {
    throw 'JWT_SECRET is shorter than 32 characters (length not printed).'
}

# Not defaults - requirements of this topology, and config/env.ts would boot either mistake without a
# word. deploy/Caddyfile reverse-proxies to 127.0.0.1:4000 and the flashed ESP32 readers post to
# <LAN address>:4000, so HOST=127.0.0.1 gives a healthy-looking API that no gate and no other office can
# reach, and any port but 4000 silences both readers and the browser in the same instant.
if ($values['HOST'] -ne '0.0.0.0') {
    throw "HOST is '$($values['HOST'])'; this deployment binds 0.0.0.0 because the campus readers reach the API through the laptop's LAN address."
}

if ($values['PORT'] -ne '4000') {
    throw "PORT is '$($values['PORT'])'; both firmware builds and deploy/Caddyfile are fixed on 4000."
}

try {
    $uri = [System.Uri] $values['DATABASE_URL']
} catch {
    throw 'DATABASE_URL is not a postgresql:// URL that can be parsed.'
}

$database = $uri.AbsolutePath.TrimStart('/')

# Kept although the exact match below makes it unreachable in practice: this is the message that names
# the four databases the deployment promised to leave alone, which is the answer an operator needs when
# the real cause is a window left dot-sourced from yesterday.
if ($forbiddenDatabases -contains $database) {
    throw "DATABASE_URL points at $database, which this deployment preserves untouched."
}

# Exact, not a prefix. A prefix test passes rh_sti_id_prod2, rh_sti_backup and rh_sti_scratch, and the
# whole value of this helper is that a wrong name should be impossible to load by accident.
if ($database -ne $expectedDatabase) {
    throw "DATABASE_URL points at database '$database'; this deployment uses $expectedDatabase only."
}

# The role, up to the first colon. A password is free to contain a colon of its own, but a PostgreSQL
# role name is a plain identifier and cannot, so the first field is always the user. Nothing here
# printed, and nothing here needs to be: this comparison answers to the parsed URL, not to the text.
$role = $uri.UserInfo.Split(':')[0]
if ($role -ne $expectedRole) {
    throw "DATABASE_URL connects as role '$role'; the production role is $expectedRole."
}

# The password field, which every other check in this file steps past. deploy/production.env.example
# ships CHANGE_ME there, and the name, the role and the parseability of the URL all accept it: the
# session loads, the summary prints a reassuring target, and the mistake surfaces as an authentication
# error on the first migration - several commands after the cause. Split on the first colon only, the
# same way the role above is taken from it, because a real password may contain one. A URL with no
# colon at all is not a placeholder but the .pgpass route, so an absent field is left alone.
$userInfo = $uri.UserInfo.Split(':', 2)
if ($userInfo.Count -eq 2) {
    $placeholders = @('CHANGE_ME', 'CHANGEME', 'REPLACE_ME', 'REPLACEME', 'YOUR_PASSWORD_HERE')
    $givenPassword = $userInfo[1].Trim()

    if ([string]::IsNullOrWhiteSpace($givenPassword) -or ($placeholders -contains $givenPassword)) {
        throw "DATABASE_URL carries a template placeholder or an empty password. Put a real password for $expectedRole in $EnvFile (the value is not printed here, and this check does not print it)."
    }
}

if (-not [System.IO.Path]::IsPathRooted($values['STORAGE_DIR'])) {
    throw "STORAGE_DIR must be an absolute path in production, got '$($values['STORAGE_DIR'])'."
}

foreach ($key in $values.Keys) {
    Set-Item -LiteralPath "Env:$key" -Value $values[$key]
}

Write-Host "Loaded $($values.Count) variables from $EnvFile"
Write-Host "  target:  $($uri.Host):$($uri.Port)/$database as $role"
Write-Host "  listens: $($values['HOST']):$($values['PORT'])"
Write-Host "  uploads: $($values['STORAGE_DIR'])"
Write-Host "  cookies: Secure=$($values['COOKIE_SECURE'])  origins=$($values['CORS_ORIGIN'])"
Write-Host 'This session is now aimed at production. Open a plain window for anything developmental.'
