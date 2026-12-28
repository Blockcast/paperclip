#!/bin/sh
# Copy from the publisher rootfs each shared library the binaries need and this image lacks,
# so a new library in ffmpeg-publisher does not stop the agent image build (BLO-68473).
set -eu
publisher=$1
dest=$2
dest_local=$3
dest_private=$4
shift 4

# Loops because ldd cannot list a missing library's own dependencies until it is copied.
while :; do
  # Captured so a failed ldd stops the build instead of reading as nothing missing; it reports errors on stdout.
  linked=$(ldd "$@") || { printf '%s\n' "$linked" >&2; exit 1; }
  missing=$(printf '%s\n' "$linked" | awk '$2 == "=>" && $3 == "not" { print $1 }' | sort -u)
  [ -n "$missing" ] || break
  for lib in $missing; do
    # The publisher's loader order, then private subdirectories.
    src=
    for dir in usr/local/lib usr/local/lib/x86_64-linux-gnu usr/lib/x86_64-linux-gnu usr/lib; do
      # -L: an absolute link can dangle in this image and still resolve inside the publisher.
      { [ -e "$publisher/$dir/$lib" ] || [ -L "$publisher/$dir/$lib" ]; } && { src=$publisher/$dir/$lib; break; }
    done
    # The publisher's own builds stay under /usr/local, where apt cannot overwrite them.
    case $src in "$publisher"/usr/local/*) to=$dest_local ;; *) to=$dest ;; esac
    if [ -z "$src" ]; then
      src=$(find "$publisher/usr/local/lib" "$publisher/usr/lib" -name "$lib" -print -quit)
      # A private one goes where the loader looks last, so it cannot shadow a Debian library.
      case $src in "$publisher"/usr/local/*) to=$dest_private ;; esac
    fi
    # Follow links inside the publisher; cp would follow an absolute one into this image.
    hops=0
    while [ -L "$src" ] && [ "$hops" -lt 40 ]; do
      target=$(readlink "$src")
      case $target in /*) src=$publisher$target ;; *) src=${src%/*}/$target ;; esac
      hops=$((hops + 1))
    done
    if [ ! -f "$src" ] || [ -L "$src" ] || [ -e "$to/$lib" ]; then
      echo "ERROR: cannot satisfy $lib: absent from the publisher image, or unloadable from $to" >&2
      exit 1
    fi
    cp -L "$src" "$to/$lib"
    echo "copied $lib from the publisher image"
  done
  ldconfig
done
