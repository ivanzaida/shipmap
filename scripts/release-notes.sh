#!/usr/bin/env bash
# Prints the GitHub release notes of a release tag:
#
#   bash scripts/release-notes.sh v1.2.3
#
# The text of the annotated tag below its first line, the Docker images, and
# the commits since the previous release. A final release is compared with the
# previous final release, a pre-release (v1.2.3-rc.1) with whatever came last.
# Needs the full history and the tags.
set -euo pipefail

tag=${1:?usage: release-notes.sh <tag>}
repository=${GITHUB_REPOSITORY:-ivanzaida/shipmap}
url=${GITHUB_SERVER_URL:-https://github.com}/$repository
version=${tag#v}

kind=$(git cat-file -t "refs/tags/$tag") # fails here when there is no such tag
if [ "$kind" = tag ]; then
  text=$(git for-each-ref --format='%(contents:body)' "refs/tags/$tag")
  if [ -n "$text" ]; then
    printf '%s\n\n' "$text"
  fi
fi

cat <<NOTES
## Docker images

- \`ghcr.io/$repository-server:$version\`: API, worker and migrations
- \`ghcr.io/$repository-web:$version\`: dashboard and Caddy

Both are for \`linux/amd64\`. Set \`SHIPMAP_IMAGE_TAG=$version\` in \`deploy/.env\` and follow the [deployment guide]($url/blob/$tag/docs/deployment.md).
NOTES

finals=(--exclude '*-*')
case $version in *-*) finals=() ;; esac
if previous=$(git describe --tags --abbrev=0 --match 'v[0-9]*' "${finals[@]}" "$tag^" 2> /dev/null); then
  printf '\n## Changes since %s\n\n' "$previous"
  git log --no-merges --reverse --format='- %s (%h)' "$previous..$tag"
  printf '\n[Full comparison](%s/compare/%s...%s)\n' "$url" "$previous" "$tag"
fi
