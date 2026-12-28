#!/bin/sh
# Copy from the publisher rootfs each shared library the binaries need and this image lacks,
# so a new library in ffmpeg-publisher does not stop the agent image build (BLO-68473).
set -eu
publisher=$1
dest=$2
shift 2

# Loops because ldd cannot list a missing library's own dependencies until it is copied.
while :; do
  linked=$(ldd "$@") # captured so set -e sees a failed ldd, which would otherwise read as nothing missing
  missing=$(printf '%s\n' "$linked" | awk '$2 == "=>" && $3 == "not" { print $1 }' | sort -u)
  [ -n "$missing" ] || break
  for lib in $missing; do
    # /usr/local/lib first, matching the publisher's loader order.
    src=$(find "$publisher/usr/local/lib" "$publisher/usr/lib" -name "$lib" -print -quit)
    if [ -z "$src" ] || [ -e "$dest/$lib" ]; then
      echo "ERROR: cannot satisfy $lib: absent from the publisher image, or unloadable from $dest" >&2
      exit 1
    fi
    cp -L "$src" "$dest/$lib"
    echo "copied $lib from the publisher image"
  done
  ldconfig
done
