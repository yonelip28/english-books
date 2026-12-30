#!/bin/sh
# Builds ../shortcut-helper.apk. Needs (Debian/Ubuntu): aapt apksigner zipalign dalvik-exchange android-sdk-platform-23 + a JDK.
# usage: ./build.sh <keystore> <keystore-password>   (a new keystore: the installed helper must be removed first)
set -e
cd "$(dirname "$0")"
JAR=/usr/lib/android-sdk/platforms/android-23/android.jar
OUT=$(mktemp -d)
mkdir -p "$OUT/stubs" "$OUT/classes"
javac -nowarn -source 8 -target 8 -encoding utf-8 -bootclasspath "$JAR" -d "$OUT/stubs" $(find stubs -name '*.java')
javac -nowarn -source 8 -target 8 -encoding utf-8 -bootclasspath "$JAR" -classpath "$OUT/stubs" -d "$OUT/classes" $(find src -name '*.java')
dalvik-exchange --dex --min-sdk-version=26 --output="$OUT/classes.dex" "$OUT/classes"
aapt2 compile --dir res -o "$OUT/res.zip"
aapt2 link -I "$JAR" --manifest AndroidManifest.xml --min-sdk-version 26 --target-sdk-version 34 --version-code 1 --version-name 1.0 -o "$OUT/unsigned.apk" "$OUT/res.zip"
(cd "$OUT" && zip -q unsigned.apk classes.dex)
zipalign -f -p 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"
apksigner sign --ks "$1" --ks-pass "pass:$2" --v4-signing-enabled false --out ../shortcut-helper.apk "$OUT/aligned.apk"
rm -rf "$OUT"
apksigner verify --print-certs ../shortcut-helper.apk | head -3
