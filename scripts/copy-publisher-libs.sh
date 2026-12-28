#!/bin/sh
# Copy from the publisher rootfs each shared library the binaries need and this image lacks,
# so a new library in ffmpeg-publisher does not stop the agent image build (BLO-68473).
set -eu
publisher=$1
dest=$2
dest_local=$3
shift 3

# Sets src to the file that $1, a path inside the publisher, ends at. Walks it a component at a
# time so links and ".." stay inside the publisher, as its loader sees them; the shell would
# follow them into this image. Fails if there is no such file.
resolve() {
  src=$publisher
  rest=$1
  hops=0
  while [ -n "$rest" ]; do
    # As the loader does, refuse to step through a file: "x/.." or "file/" is an error.
    [ -d "$src" ] || return 1
    part=${rest%%/*}
    case $rest in */*) rest=${rest#*/} ;; *) rest= ;; esac
    case $part in
      '' | .) ;;
      ..) [ "$src" = "$publisher" ] || src=${src%/*} ;;
      *)
        if [ -L "$src/$part" ]; then
          hops=$((hops + 1))
          [ "$hops" -le 40 ] || return 1
          target=$(readlink "$src/$part")
          case $target in /*) src=$publisher ;; esac
          rest=$target/$rest
        else
          src=$src/$part
        fi ;;
    esac
  done
  [ -f "$src" ]
}

# Loops because ldd cannot list a missing library's own dependencies until it is copied.
while :; do
  # Captured so a failed ldd stops the build instead of reading as nothing missing; it reports errors on stdout.
  linked=$(ldd "$@") || { printf '%s\n' "$linked" >&2; exit 1; }
  missing=$(printf '%s\n' "$linked" | awk '$2 == "=>" && $3 == "not" { print $1 }' | sort -u)
  [ -n "$missing" ] || break
  for lib in $missing; do
    # The publisher's loader order, then private subdirectories of /usr/lib. Private /usr/local ones
    # are not searched: every place for such a copy either shadows Debian's or loses to it.
    for dir in usr/local/lib usr/local/lib/x86_64-linux-gnu usr/lib/x86_64-linux-gnu usr/lib; do
      resolve "$dir/$lib" && break
      src=
    done
    if [ -z "$src" ]; then
      # Split on newlines only, without globbing, so a directory name with a space survives.
      IFS='
'
      set -f
      for found in $(find "$publisher/usr/lib" -name "$lib"); do
        resolve "${found#"$publisher"}" && break
        src=
      done
      unset IFS
      set +f
    fi
    # apt may replace only what really is a distro file; the publisher's own builds stay under /usr/local.
    case $src in "$publisher"/usr/lib/* | "$publisher"/lib/*) to=$dest ;; *) to=$dest_local ;; esac
    if [ -z "$src" ] || [ -e "$to/$lib" ]; then
      echo "ERROR: cannot satisfy $lib: no copy in the publisher's loader directories or /usr/lib, or this image cannot load it" >&2
      exit 1
    fi
    cp "$src" "$to/$lib"
    echo "copied $lib from the publisher image"
  done
  ldconfig
done
