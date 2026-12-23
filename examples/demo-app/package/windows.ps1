# Builds dist/shipmap-demo-<version>-x64.msi. Needs Rust and WiX 5
# (`dotnet tool install --global wix --version 5.0.2`).
#
#   ./package/windows.ps1 -Version 0.2.0 -Endpoint https://updates.example.com `
#     -AppId <application id> -PublicKey <signing public key>
param(
    [Parameter(Mandatory)] [ValidatePattern('^\d+\.\d+\.\d+$')] [string] $Version,
    [Parameter(Mandatory)] [string] $Endpoint,
    [Parameter(Mandatory)] [string] $AppId,
    [Parameter(Mandatory)] [string] $PublicKey,
    # For signed channel heads (ADR 0021); the app works without it.
    [string] $FreshnessKey = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot

$env:DEMO_VERSION = $Version
$env:SHIPMAP_ENDPOINT = $Endpoint
$env:SHIPMAP_APP_ID = $AppId
$env:SHIPMAP_PUBLIC_KEY = $PublicKey
$env:SHIPMAP_FRESHNESS_KEY = $FreshnessKey
cargo build --release --locked --manifest-path "$root/Cargo.toml" --target-dir "$root/target"
if ($LASTEXITCODE -ne 0) { throw 'cargo build failed' }

$msi = "$root/dist/shipmap-demo-$Version-x64.msi"
wix build -arch x64 -d "Version=$Version" -d "Exe=$root/target/release/shipmap-demo.exe" `
    -intermediatefolder "$root/target/wix" -pdbtype none -o $msi "$PSScriptRoot/windows.wxs"
if ($LASTEXITCODE -ne 0) { throw 'wix build failed' }
Write-Output $msi
