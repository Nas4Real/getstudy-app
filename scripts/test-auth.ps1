# Runs against a verified local Supabase stack and removes its test accounts.
$ErrorActionPreference = 'Stop'
$root = if ($env:GETSTUDY_TEST_WORKDIR) { $env:GETSTUDY_TEST_WORKDIR } else { Split-Path -Parent $PSScriptRoot }
$projectId = if (Test-Path Env:GETSTUDY_TEST_PROJECT_ID) { $env:GETSTUDY_TEST_PROJECT_ID.Trim() } else { 'GetStudy' }
if ($projectId -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$') { throw "Invalid GETSTUDY_TEST_PROJECT_ID: '$projectId'" }
$dbContainer = if (Test-Path Env:GETSTUDY_TEST_DB_CONTAINER) { $env:GETSTUDY_TEST_DB_CONTAINER.Trim() } else { "supabase_db_$projectId" }
if ($dbContainer -ne "supabase_db_$projectId") { throw "Container $dbContainer does not match project $projectId" }
$configTomlPath = Join-Path (Join-Path $root 'supabase') 'config.toml'
if (!(Test-Path -LiteralPath $configTomlPath)) { throw "Missing Supabase config.toml at $configTomlPath" }
$configMatch = [regex]::Match((Get-Content -Raw -LiteralPath $configTomlPath), '(?m)^\s*project_id\s*=\s*"([^"]+)"')
if (!$configMatch.Success -or $configMatch.Groups[1].Value.Trim() -ne $projectId) {
    throw "Refusing to run against Supabase workdir project '$($configMatch.Groups[1].Value)' (expected '$projectId')"
}
$api = if (Test-Path Env:GETSTUDY_TEST_API_URL) { $env:GETSTUDY_TEST_API_URL.Trim().TrimEnd('/') } else { 'http://127.0.0.1:55421' }
$mail = if (Test-Path Env:GETSTUDY_TEST_MAILPIT_URL) { $env:GETSTUDY_TEST_MAILPIT_URL.Trim().TrimEnd('/') } else { 'http://127.0.0.1:55424' }
$appBase = if (Test-Path Env:GETSTUDY_TEST_APP_URL) { $env:GETSTUDY_TEST_APP_URL.Trim().TrimEnd('/') } else { 'http://127.0.0.1:3000' }
foreach ($u in @($api, $mail, $appBase)) {
    if ($u -notmatch '^http://(127\.0\.0\.1|localhost):\d{4,5}$') { throw "Refusing non-loopback target URL: $u" }
}
$localEngine = if ($IsWindows) { 'npipe:////./pipe/dockerDesktopLinuxEngine' } else { 'unix:///var/run/docker.sock' }
$prevDockerHost = $env:DOCKER_HOST
$prevDockerContext = $env:DOCKER_CONTEXT
$env:DOCKER_HOST = $localEngine
$env:DOCKER_CONTEXT = ''
Push-Location -LiteralPath $root
try {
    if ($env:SUPABASE_CLI) {
        $statusJson = & $env:SUPABASE_CLI status -o json
    } else {
        $npm = if ($IsWindows) { 'npm.cmd' } else { 'npm' }
        $statusJson = & $npm exec --yes --package=supabase@2.119.0 -- supabase status -o json
    }
    if ($LASTEXITCODE -ne 0) { throw 'Could not read local Supabase status' }
    $status = ($statusJson -join "`n") | ConvertFrom-Json
} finally {
    Pop-Location
    $env:DOCKER_HOST = $prevDockerHost
    $env:DOCKER_CONTEXT = $prevDockerContext
}

if ($status.API_URL -ne $api -or $status.MAILPIT_URL -ne $mail -or !$status.PUBLISHABLE_KEY) {
    throw "Expected local Supabase stack $api and Mailpit $mail (got $($status.API_URL) / $($status.MAILPIT_URL))"
}
if ($status.PROJECT_ID -and $status.PROJECT_ID -ne $projectId) {
    throw "Refusing to run against Supabase project '$($status.PROJECT_ID)' (expected '$projectId')"
}
if ($status.DB_URL) {
    $dbUri = [System.Uri]$status.DB_URL
    if ($dbUri.Host -notin @('127.0.0.1', 'localhost')) {
        throw "Refusing non-loopback DB_URL host '$($dbUri.Host)'"
    }
}
$publicHeaders = @{ apikey = $status.PUBLISHABLE_KEY }
$email = "auth-$([guid]::NewGuid().ToString('N'))@example.com"
$otherEmail = "other-$email"
$password = [guid]::NewGuid().ToString('N')
$newPassword = [guid]::NewGuid().ToString('N')

function Invoke-AuthPost($path, $payload, $headers = $publicHeaders) {
    Invoke-WebRequest -Uri ($api + $path) -Method Post -Headers $headers -ContentType 'application/json' `
        -Body ($payload | ConvertTo-Json -Compress) -SkipHttpErrorCheck
}

function Assert-Success($response, $step) {
    if ([int]$response.StatusCode -notin 200..299) {
        throw "$step failed with HTTP $($response.StatusCode)"
    }
    $response.Content | ConvertFrom-Json
}

function Assert-ClientError($response, $step, $errorCode = $null) {
    if ([int]$response.StatusCode -notin 400..499) {
        throw "$step should have been denied, got HTTP $($response.StatusCode)"
    }
    if ($errorCode -and ($response.Content | ConvertFrom-Json).error_code -ne $errorCode) {
        throw "$step was denied for a different reason than $errorCode"
    }
}

function New-PkcePair {
    $verifier = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
    $digest = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::ASCII.GetBytes($verifier))
    $challenge = [Convert]::ToBase64String($digest).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    @{ verifier = $verifier; challenge = $challenge }
}

function Read-EmailCode($type, $callback, $recipient = $email) {
    $query = [uri]::EscapeDataString("to:$recipient")
    $verifyUrl = $null
    for ($attempt = 0; $attempt -lt 20 -and !$verifyUrl; $attempt++) {
        $inbox = Invoke-RestMethod "$mail/api/v1/search?query=$query"
        foreach ($summary in $inbox.messages) {
            $message = Invoke-RestMethod "$mail/api/v1/message/$($summary.ID)"
            foreach ($match in [regex]::Matches($message.HTML, 'href="([^"]+)"')) {
                $link = [Net.WebUtility]::HtmlDecode($match.Groups[1].Value)
                if ($link.StartsWith("$api/auth/v1/verify?") -and $link -match "[?&]type=$type(?:&|$)") {
                    $verifyUrl = $link
                    break
                }
            }
            if ($verifyUrl) { break }
        }
        if (!$verifyUrl) { Start-Sleep -Milliseconds 250 }
    }
    if (!$verifyUrl) { throw "No $type email arrived in Mailpit" }

    $http = [Net.Http.HttpClient]::new([Net.Http.HttpClientHandler]@{ AllowAutoRedirect = $false })
    try {
        $verified = $http.GetAsync($verifyUrl).GetAwaiter().GetResult()
        try {
            $location = $verified.Headers.Location
            if (!$location -or $location.GetLeftPart([UriPartial]::Path) -ne $callback) {
                throw "$type email returned an unexpected callback"
            }
            if ($location.Query -notmatch '[?&]code=([^&]+)') { throw "$type did not issue a PKCE code" }
            [uri]::UnescapeDataString($Matches[1])
        } finally {
            $verified.Dispose()
        }
    } finally {
        $http.Dispose()
    }
}

try {
    $confirmCallback = "$appBase/auth/callback"
    $recoverCallback = "$appBase/auth/recovery"
    $confirmPath = '/auth/v1/signup?redirect_to=' + [uri]::EscapeDataString($confirmCallback)
    $recoverPath = '/auth/v1/recover?redirect_to=' + [uri]::EscapeDataString($recoverCallback)

    $pkce = New-PkcePair
    $signedUp = Assert-Success (Invoke-AuthPost $confirmPath @{
        email = $email; password = $password; code_challenge = $pkce.challenge; code_challenge_method = 's256'
    }) 'Sign-up'
    if ($signedUp.access_token) { throw 'Unconfirmed sign-up issued an access token' }
    Assert-ClientError (Invoke-AuthPost '/auth/v1/token?grant_type=password' @{
        email = $email; password = $password
    }) 'Sign-in before email confirmation' 'email_not_confirmed'

    Assert-ClientError (Invoke-AuthPost $confirmPath @{
        email = "weak-$email"; password = 'shortpass11'
    }) 'An 11-character password' 'weak_password'

    $code = Read-EmailCode 'signup' $confirmCallback
    $session = Assert-Success (Invoke-AuthPost '/auth/v1/token?grant_type=pkce' @{
        auth_code = $code; code_verifier = $pkce.verifier
    }) 'Email confirmation exchange'
    if (!$session.access_token) { throw 'Confirmation did not issue a session' }
    Assert-ClientError (Invoke-AuthPost '/auth/v1/token?grant_type=pkce' @{
        auth_code = $code; code_verifier = $pkce.verifier
    }) 'A reused confirmation code'

    $student = @{ apikey = $status.PUBLISHABLE_KEY; Authorization = "Bearer $($session.access_token)" }
    $writeHeaders = $student.Clone()
    $writeHeaders.Prefer = 'return=representation'
    $subject = Assert-Success (Invoke-AuthPost '/rest/v1/subjects' @{
        name = 'Private test subject'; color = '#06b6d4'
    } $writeHeaders) 'Authenticated subject creation'
    if (!$subject.id) { throw 'Subject creation did not return an ID' }

    $otherPkce = New-PkcePair
    $null = Assert-Success (Invoke-AuthPost $confirmPath @{
        email = $otherEmail; password = $password; code_challenge = $otherPkce.challenge; code_challenge_method = 's256'
    }) 'Second account sign-up'
    $otherCode = Read-EmailCode 'signup' $confirmCallback $otherEmail
    $otherSession = Assert-Success (Invoke-AuthPost '/auth/v1/token?grant_type=pkce' @{
        auth_code = $otherCode; code_verifier = $otherPkce.verifier
    }) 'Second account confirmation exchange'
    if (!$otherSession.access_token) { throw 'Second account confirmation did not issue a session' }
    $otherStudent = @{ apikey = $status.PUBLISHABLE_KEY; Authorization = "Bearer $($otherSession.access_token)" }
    $subjectPath = "$api/rest/v1/subjects?id=eq.$($subject.id)&select=id"
    $visible = Assert-Success (Invoke-WebRequest -Uri $subjectPath -Headers $student -SkipHttpErrorCheck) 'Owner subject read'
    if ($visible.id -ne $subject.id) { throw 'Owner could not read subject' }
    $invisible = Assert-Success (Invoke-WebRequest -Uri $subjectPath -Headers $otherStudent -SkipHttpErrorCheck) 'Second account subject read'
    if ($invisible) { throw 'A verified account can read another student''s subject' }

    Assert-ClientError (Invoke-WebRequest -Uri "$api/rest/v1/subjects?select=id" -Headers $publicHeaders -SkipHttpErrorCheck) 'Anonymous subjects read'
    $forged = $student.Clone()
    $parts = $session.access_token.Split('.')
    $first = if ($parts[2].StartsWith('A')) { 'B' } else { 'A' }
    $parts[2] = $first + $parts[2].Substring(1)
    $forged.Authorization = 'Bearer ' + ($parts -join '.')
    Assert-ClientError (Invoke-WebRequest -Uri "$api/rest/v1/subjects?select=id" -Headers $forged -SkipHttpErrorCheck) 'Tampered access token'

    $pkce = New-PkcePair
    $null = Assert-Success (Invoke-AuthPost $recoverPath @{
        email = $email; code_challenge = $pkce.challenge; code_challenge_method = 's256'
    }) 'Password recovery request'
    $code = Read-EmailCode 'recovery' $recoverCallback
    $recovery = Assert-Success (Invoke-AuthPost '/auth/v1/token?grant_type=pkce' @{
        auth_code = $code; code_verifier = $pkce.verifier
    }) 'Password recovery exchange'
    $student.Authorization = "Bearer $($recovery.access_token)"
    $null = Assert-Success (Invoke-WebRequest -Uri "$api/auth/v1/user" -Method Put -Headers $student `
        -ContentType 'application/json' -Body (@{ password = $newPassword } | ConvertTo-Json -Compress) `
        -SkipHttpErrorCheck) 'Password update'
    Assert-ClientError (Invoke-AuthPost '/auth/v1/token?grant_type=password' @{
        email = $email; password = $password
    }) 'Sign-in with the old password'
    $session = Assert-Success (Invoke-AuthPost '/auth/v1/token?grant_type=password' @{
        email = $email; password = $newPassword
    }) 'Sign-in with the new password'
    $student.Authorization = "Bearer $($session.access_token)"
    $logout = Invoke-WebRequest -Uri "$api/auth/v1/logout?scope=local" -Method Post -Headers $student -SkipHttpErrorCheck
    if ($logout.StatusCode -ne 204) { throw "Local session sign-out failed with HTTP $($logout.StatusCode)" }
    Assert-ClientError (Invoke-AuthPost '/auth/v1/token?grant_type=refresh_token' @{
        refresh_token = $session.refresh_token
    }) 'Refreshing a signed-out session'

    'Passed local Auth and API smoke checks for verified sign-up, recovery, sign-out and student isolation.'
} finally {
    $cleanup = "delete from auth.users where email in ('$email','$otherEmail','weak-$email');"
    $savedDockerHost = $env:DOCKER_HOST
    $savedDockerContext = $env:DOCKER_CONTEXT
    $env:DOCKER_HOST = $localEngine
    $env:DOCKER_CONTEXT = ''
    try {
        docker --host $localEngine exec $dbContainer psql -X -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c $cleanup
        if ($LASTEXITCODE -ne 0) { throw 'Could not remove local smoke test accounts' }
    } finally {
        $env:DOCKER_HOST = $savedDockerHost
        $env:DOCKER_CONTEXT = $savedDockerContext
    }
}
