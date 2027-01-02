#!/usr/bin/env bash
# Takes ffmpeg and ffprobe out of the image of lemo-worker and prints the folder in which they can be started.
# A runner is another system with an older ffmpeg, and the two do not behave alike: version 7.1 in the image lost one
# of the pictures of a scene, so its check and every redraw failed there while all tests were green. CI links them in
# /usr/bin, where the image has them: the scene renderer of Parallax starts ffmpeg with that path alone.
#   scripts/ci/image-ffmpeg.sh folder
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: $0 folder" >&2; exit 2; }
file=$(dirname "$0")/../../lemo-worker/Dockerfile
mapfile -t base < <(grep -i '^ *FROM ' "$file")
# With a second stage the worker could run in another image than the one that is looked into here.
[ ${#base[@]} -eq 1 ] || { echo "$file has ${#base[@]} FROM lines. This script knows what to do with one." >&2; exit 1; }
mkdir -p "$1/bin"; to=$(cd "$1" && pwd)
image=$(printf '%s\nRUN apt-get update -q && apt-get install -yq --no-install-recommends ffmpeg\n' "${base[0]}" | docker build -q -)
container=$(docker create "$image")
docker export "$container" | tar -x -C "$to" usr/bin/ffmpeg usr/bin/ffprobe usr/lib/x86_64-linux-gnu
docker rm "$container" >/dev/null
# Both start with the loader and the libraries of the image. Nothing else on the runner sees these.
libraries=$(find "$to/usr/lib" -name '*.so*' -printf '%h\n' | sort -u | paste -sd :)
for tool in ffmpeg ffprobe; do
  printf '#!/bin/bash\nexec %q --library-path %q %q "$@"\n' "$to/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2" "$libraries" "$to/usr/bin/$tool" > "$to/bin/$tool"
  chmod +x "$to/bin/$tool"
  "$to/bin/$tool" -version | head -n 1 >&2
done
echo "$to/bin"
