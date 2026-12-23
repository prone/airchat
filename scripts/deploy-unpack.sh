#!/bin/sh
# Put a deployed copy of the source in place. Run on the server by deploy.sh.
#
#   deploy-unpack.sh <new copy> <deploy folder>
#
# Each path in scripts/deploy-paths.txt is replaced as a whole, so a file
# deleted from the repository is deleted here too. Unpacking over the old copy
# left it in place, and a removed API route went on being built and served.
# Everything not listed is left alone, above all the server's .env files.
set -eu

new=$1
dest=$2
list="$new/scripts/deploy-paths.txt"

# Check the whole copy before changing anything.
[ -s "$list" ] || { echo "deploy-unpack: $list is missing" >&2; exit 1; }
while IFS= read -r path; do
  case "$path" in
    ''|/*|*..*) echo "deploy-unpack: bad path '$path'" >&2; exit 1 ;;
  esac
  [ -e "$new/$path" ] || { echo "deploy-unpack: $path is missing from the new copy" >&2; exit 1; }
done < "$list"

while IFS= read -r path; do
  mkdir -p "$dest/$(dirname "$path")"
  rm -rf "${dest:?}/$path"
  mv "$new/$path" "$dest/$path"
done < "$list"
rm -rf "$new"
