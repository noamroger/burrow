#!/usr/bin/env bash
# Bump the pinned Caddy version and its SHA-512 checksums in the Dockerfile.
#
# Usage: docker/update-caddy.sh [version]
#   version  a Caddy release, with or without the leading "v", e.g. 2.11.9
#            (default: the version currently in the Dockerfile, which is what
#            you want on a Renovate PR that already bumped it)
#
# The archives are downloaded from the official GitHub release, hashed, and
# compared with the caddy_<version>_checksums.txt file of the same release.
set -euo pipefail

cd "$(dirname "$0")/.."
DOCKERFILE=Dockerfile

current=$(sed -n 's/^ARG CADDY_VERSION=//p' "$DOCKERFILE")
version="${1:-$current}"
version="${version#v}"
if [[ -z "$version" ]]; then
  echo "Could not read CADDY_VERSION from $DOCKERFILE" >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

base="https://github.com/caddyserver/caddy/releases/download/v${version}"
echo "Downloading ${base}/caddy_${version}_checksums.txt"
curl -fsSL -o "$tmp/checksums.txt" "${base}/caddy_${version}_checksums.txt"

declare -A sums
for arch in amd64 arm64; do
  file="caddy_${version}_linux_${arch}.tar.gz"
  echo "Downloading ${base}/${file}"
  curl -fsSL -o "$tmp/$file" "${base}/${file}"
  sum=$(sha512sum "$tmp/$file" | cut -d' ' -f1)
  if ! grep -q "^${sum}  ${file}$" "$tmp/checksums.txt"; then
    echo "Checksum of ${file} does not match the published checksums file" >&2
    exit 1
  fi
  sums[$arch]=$sum
  echo "  sha512 ${arch}: ${sum:0:16}… matches the published checksums file"
done

sed -i \
  -e "s/^ARG CADDY_VERSION=.*/ARG CADDY_VERSION=${version}/" \
  -e "s/^ARG CADDY_SHA512_AMD64=.*/ARG CADDY_SHA512_AMD64=${sums[amd64]}/" \
  -e "s/^ARG CADDY_SHA512_ARM64=.*/ARG CADDY_SHA512_ARM64=${sums[arm64]}/" \
  "$DOCKERFILE"

echo "Updated $DOCKERFILE to Caddy ${version}."
