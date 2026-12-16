#!/bin/bash
set -euo pipefail

output=${1:?Specify the media tools output directory}
cache=${2:?Specify the source archive cache directory}
ffmpeg_version=9.0.3
x264_commit=b35605ace3ddf7c1a5d67a2eb553f034aef41d55
pkgconf_version=2.5.1
ffmpeg_archive="ffmpeg-$ffmpeg_version.tar.xz"
x264_archive="x264-$x264_commit.tar.gz"
pkgconf_archive="pkgconf-$pkgconf_version.tar.xz"
script=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
jobs=$(/usr/sbin/sysctl -n hw.logicalcpu 2>/dev/null || printf 6)

stage=$(mktemp -d /private/tmp/lumina-media-build.XXXXXX)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$cache" "$output/bin" "$output/licenses" "$output/sources"

fetch() {
  local filename=$1 digest=$2 url=$3
  if [ -f "$cache/$filename" ] && printf '%s  %s\n' "$digest" "$cache/$filename" | shasum -a 256 -c >/dev/null; then
    return
  fi
  /usr/bin/curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' \
    --max-time 120 --retry 2 --output "$stage/$filename" "$url"
  printf '%s  %s\n' "$digest" "$stage/$filename" | shasum -a 256 -c
  cp "$stage/$filename" "$cache/$filename"
}

fetch "$ffmpeg_archive" ca9648b3add91f598ae8fecdddc18d8e58adc210efff22fd14a3ed39664aa7da \
  "https://ffmpeg.org/releases/$ffmpeg_archive"
fetch "$x264_archive" cd71a7515b0e9a012e1ac9b1f8415bebcaf6fc97d4db32286642ac4c0fbe24f9 \
  "https://code.videolan.org/videolan/x264/-/archive/$x264_commit/$x264_archive"
fetch "$pkgconf_archive" cd05c9589b9f86ecf044c10a2269822bc9eb001eced2582cfffd658b0a50c243 \
  "https://distfiles.ariadne.space/pkgconf/$pkgconf_archive"

for archive in "$ffmpeg_archive" "$x264_archive" "$pkgconf_archive"; do
  tar -xf "$cache/$archive" -C "$stage"
  cp "$cache/$archive" "$output/sources/"
done
cp "$script" "$output/sources/build-macos-media.sh"

export MACOSX_DEPLOYMENT_TARGET=14.0
export CC=/usr/bin/clang
(
  cd "$stage/pkgconf-$pkgconf_version"
  ./configure --prefix="$stage/pkgconf" --disable-shared
  make -j"$jobs"
  make install
)
(
  cd "$stage/x264-$x264_commit"
  ./configure --prefix="$stage/x264" --enable-static --disable-cli --disable-opencl
  make -j"$jobs"
  make install
)
(
  cd "$stage/ffmpeg-$ffmpeg_version"
  export PATH="$stage/pkgconf/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  export PKG_CONFIG_LIBDIR="$stage/x264/lib/pkgconfig"
  unset PKG_CONFIG_PATH
  ./configure --prefix=/usr/local --arch=arm64 --cc=/usr/bin/clang \
    --disable-autodetect --disable-nonfree --disable-ffplay --disable-doc \
    --disable-debug --disable-shared --enable-static --enable-gpl \
    --enable-libx264 --enable-videotoolbox --enable-audiotoolbox \
    --pkg-config=pkgconf --pkg-config-flags=--static
  make -j"$jobs" ffmpeg ffprobe
  install -m 755 ffmpeg ffprobe "$output/bin/"
  cp COPYING.GPLv2 "$output/licenses/FFmpeg-COPYING.GPLv2"
  cp LICENSE.md "$output/licenses/FFmpeg-LICENSE.md"
)
cp "$stage/x264-$x264_commit/COPYING" "$output/licenses/x264-COPYING"
cat > "$output/sources/README.txt" <<EOF
These are the corresponding sources and build script for FFmpeg $ffmpeg_version
and x264 $x264_commit in the Lumina Photo macOS disk image.
Both media tools are built under the GNU General Public License with libx264.
The license texts are in the App at Contents/Resources/Licenses.

To rebuild on Apple Silicon using Xcode's command-line tools, run:

  /bin/bash build-macos-media.sh /absolute/output/path "\$PWD"
EOF
