param([ValidateSet('setup','show','verify','smoke')][string]$Action='show',[string]$Origin)
$ErrorActionPreference='Stop'
$folder=Join-Path $PSScriptRoot '..\.private'
$path=Join-Path $folder 'owner.dpapi'
$program=Join-Path $PSScriptRoot 'owner.mjs'
if ($Action -eq 'setup' -and !(Test-Path -LiteralPath $path)) {
    $record = & node $program create
    if ($LASTEXITCODE -ne 0 -or !$record) {throw 'Owner generation failed'}
    $protected = ConvertFrom-SecureString (ConvertTo-SecureString $record -AsPlainText -Force)
    Set-Content -LiteralPath $path -Value $protected -Encoding ascii
}
$secret=ConvertTo-SecureString (Get-Content -LiteralPath $path -Raw).Trim()
$credential=New-Object System.Net.NetworkCredential('owner',$secret)
$credential.Password | node $program $Action $Origin
if ($LASTEXITCODE -ne 0) { throw 'Owner action failed' }
