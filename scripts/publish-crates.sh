#!/usr/bin/env bash
# Publishes the Rust SDK of a release tag to crates.io (ADR 0023):
#
#   CARGO_REGISTRY_TOKEN=... bash scripts/publish-crates.sh v1.2.3
#
# A version on crates.io can never be replaced or deleted, so the tag must name
# the version the crates have. A crate that has this version already is left
# alone: a run that failed half way can be started again.
set -euo pipefail

tag=${1:?usage: publish-crates.sh <tag>}
version=${tag#v}
: "${CARGO_REGISTRY_TOKEN:?set CARGO_REGISTRY_TOKEN to a crates.io token that may publish shipmap-*}"
cd "$(dirname "$0")/.."

# In this order: the SDK depends on the updater.
crates=(shipmap-updater shipmap-sdk)

for crate in "${crates[@]}"; do
  actual=$(cargo pkgid -p "$crate" | sed 's/.*[#@]//')
  if [ "$actual" != "$version" ]; then
    echo "$crate is $actual, but the tag is $tag" >&2
    exit 1
  fi
done

for crate in "${crates[@]}"; do
  status=$(curl -sS --retry 3 -o /dev/null -w '%{http_code}' \
    -A 'shipmap-release (https://github.com/ivanzaida/shipmap)' \
    "https://crates.io/api/v1/crates/$crate/$version")
  case $status in
    200) echo "$crate $version is on crates.io already" ;;
    # Waits until the version can be used, so the next crate finds it.
    404) cargo publish --locked -p "$crate" ;;
    *)
      echo "crates.io answered $status for $crate $version" >&2
      exit 1
      ;;
  esac
done
