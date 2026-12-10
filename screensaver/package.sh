#!/bin/bash
# Builds the Mango Display SCREENSAVER package from the CHANNEL's code.
#
#   screensaver/package.sh          # TEST build (the default - safe)
#   screensaver/package.sh prod     # PRODUCTION build
#
# The screensaver is not a second code base. This script:
#   1. builds the channel exactly as ../package.sh does (in a private
#      copy, so the working tree and MangoDisplayRoku.zip are untouched);
#   2. swaps in the three things a screensaver must have different:
#      the manifest (with the channel's version number), the entry
#      point, no video, and no remote-key handler;
#   3. refuses to produce a package that breaks Roku's screensaver rules.
#
# So a change to components/, source/, images/ or fonts/ is picked up by
# the next screensaver build with no work here - and a channel change a
# screensaver is not allowed to carry fails HERE, by name, instead of at
# Roku certification.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
ENV="${1:-test}"
case "$ENV" in
  test|prod) ;;
  *) echo "usage: screensaver/package.sh [test|prod]" >&2; exit 1 ;;
esac
OUT_ZIP="$HERE/MangoDisplayScreensaver.zip"

fail() { echo "screensaver build REFUSED: $*" >&2; exit 1; }

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# ---- 1. the channel build, in a private copy -----------------------------
mkdir "$STAGE/channel" "$STAGE/pkg"
(cd "$ROOT" && tar cf - --exclude '.DS_Store' --exclude 'fonts/gf' \
    manifest package.sh source components images fonts media) | (cd "$STAGE/channel" && tar xf -)
(cd "$STAGE/channel" && ./package.sh "$ENV" > /dev/null)
(cd "$STAGE/pkg" && unzip -q "$STAGE/channel/MangoDisplayRoku.zip")
P="$STAGE/pkg"

# ---- 2. what a screensaver has different ---------------------------------
# entry point: RunScreenSaver() instead of Main()
rm "$P/source/main.brs"
cp "$HERE/source/main.brs" "$P/source/main.brs"

# manifest: screensaver_title, no title. The version is the CHANNEL's,
# copied here at build time, so a screensaver package always says which
# channel build its code is (Dave, 2026-12-04). screensaver/manifest
# must not carry a version of its own.
cp "$HERE/manifest" "$P/manifest"
grep -qE '^(major|minor|build)_version=' "$P/manifest" && fail "screensaver/manifest has a version line - the version comes from the channel's manifest"
for key in major_version minor_version build_version; do
  line=$(grep "^$key=." "$ROOT/manifest" || true)
  [ "$(printf '%s\n' "$line" | grep -c .)" = "1" ] || fail "the channel's manifest must have exactly one $key line"
  printf '%s\n' "$line" >> "$P/manifest"
done

# icons: the screensaver's own, on a WHITE background, so it can be told
# from the channel's dark tile at a glance (Dave, 2026-12-09). Same file
# names and sizes as the channel's, so the manifest lines stay shared.
# The store poster is screensaver/images/icon_fhd.png too.
for icon in icon_fhd.png icon_hd.png icon_sd.png; do
  [ -f "$HERE/images/$icon" ] || fail "screensaver/images/$icon is missing"
  [ -f "$P/images/$icon" ] || fail "the channel package has no images/$icon to replace"
  cp "$HERE/images/$icon" "$P/images/$icon"
done

# no video: the keep-alive player is one self-closing line in the scene.
# Exactly one line may match - anything else means the channel changed
# and this step needs a person to look at it.
SCENE="$P/components/MainScene.xml"
n=$(grep -c '<Video ' "$SCENE" || true)
[ "$n" = "1" ] || fail "expected exactly 1 <Video> node in components/MainScene.xml, found $n"
grep '<Video ' "$SCENE" | grep -q 'id="idleKeepAlive"' || fail "the <Video> node in MainScene.xml is not idleKeepAlive"
grep '<Video ' "$SCENE" | grep -q '/>[[:space:]]*$' || fail "the idleKeepAlive <Video> node is no longer a single self-closing line"
grep -v '<Video ' "$SCENE" > "$SCENE.tmp" && mv "$SCENE.tmp" "$SCENE"
rm -rf "$P/media"

# no remote handling: Roku prohibits onKeyEvent() in a screensaver (its
# Static Analysis fails the package: "Your screensaver is using a
# prohibited OnKeyEvent() method"). Any key press ends a screensaver
# before the scene could see it, so the channel's one handler is renamed
# out of Roku's way here; nothing calls it under the new name. Exactly
# one definition may match - anything else needs a person to look at it.
n=$(find "$P" -type f -name '*.brs' -print0 | xargs -0 grep -ihE '^[[:space:]]*function[[:space:]]+onKeyEvent[[:space:]]*\(' | wc -l | tr -d ' ')
[ "$n" = "1" ] || fail "expected exactly 1 onKeyEvent() in the channel code, found $n"
KEYS="$P/components/MainScene.brs"
grep -qiE '^[[:space:]]*function[[:space:]]+onKeyEvent[[:space:]]*\(' "$KEYS" || fail "the channel's onKeyEvent() is no longer in components/MainScene.brs"
perl -pi -e 's/^(\s*function\s+)onKeyEvent(\s*\()/${1}channelOnlyKeyEvent$2/i' "$KEYS"

# a screensaver has no splash screen
rm -f "$P"/images/splash_*.png

# ---- 3. Roku's screensaver rules, checked on the finished package --------
MAN="$P/manifest"
grep -q '^screensaver_title=.' "$MAN" || fail "manifest has no screensaver_title"
grep -q '^title=' "$MAN" && fail "manifest has a title entry (Roku then treats the package as a channel - requirement 4.5)"
grep -q '^splash_' "$MAN" && fail "manifest names a splash screen"

# these two must stay in step with the channel or the layout changes
for key in ui_resolutions rsg_version; do
  a=$(grep "^$key=" "$ROOT/manifest" || true)
  b=$(grep "^$key=" "$MAN" || true)
  [ "$a" = "$b" ] || fail "manifest '$key' differs from the channel's ('$b' vs '$a') - update screensaver/manifest"
done

# every image the manifest names is in the package
for f in $(grep -o 'pkg:/[^[:space:]]*' "$MAN" | sed 's#^pkg:/##'); do
  [ -f "$P/$f" ] || fail "manifest names $f, which is not in the package"
done

code() { find "$P" -type f \( -name '*.brs' -o -name '*.xml' \) -print0; }

# entry points: RunScreenSaver only
[ "$(code | xargs -0 grep -il 'sub[[:space:]]\{1,\}RunScreenSaver[[:space:]]*(' | wc -l | tr -d ' ')" = "1" ] || fail "expected exactly one RunScreenSaver()"
if code | xargs -0 grep -inE '^[[:space:]]*(sub|function)[[:space:]]+(Main|RunUserInterface)[[:space:]]*\(' ; then
  fail "the package defines Main() or RunUserInterface() (prohibited in a screensaver)"
fi

# no remote handling
if code | xargs -0 grep -inE 'onKeyEvent[[:space:]]*\(' ; then
  fail "onKeyEvent() is defined or called (prohibited in a screensaver)"
fi

# no video, audio, purchases, deep links or component libraries
if code | xargs -0 grep -nE '<(Video|Audio|SoundEffect|ComponentLibrary|ChannelStore)[[:space:]/>]' ; then
  fail "a node a screensaver may not use is declared (see above)"
fi
if code | xargs -0 grep -inE 'roSGNode"[[:space:]]*,[[:space:]]*"(Video|Audio|SoundEffect|ComponentLibrary|ChannelStore)"' ; then
  fail "a node a screensaver may not use is created in code (see above)"
fi
if code | xargs -0 grep -inE 'CreateObject\("(roVideoPlayer|roAudioPlayer|roChannelStore|roInput)"' ; then
  fail "an object a screensaver may not use is created (see above)"
fi

# ---- package --------------------------------------------------------------
rm -f "$OUT_ZIP"
(cd "$P" && zip -qr "$OUT_ZIP" . -x '*.DS_Store')
size=$(wc -c < "$OUT_ZIP" | tr -d ' ')
[ "$size" -lt 4000000 ] || fail "package is $size bytes; Roku's limit is 4 MB"

echo "Created screensaver/MangoDisplayScreensaver.zip  (environment: $ENV, $size bytes)"
echo "  version: $(grep '^major_version=' "$MAN" | cut -d= -f2).$(grep '^minor_version=' "$MAN" | cut -d= -f2) build $(grep '^build_version=' "$MAN" | cut -d= -f2)"
echo "Sideload it like the channel (it takes the device's single dev slot),"
echo "then pick it under Settings > Theme > Screensavers."
