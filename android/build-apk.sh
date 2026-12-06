#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_DIR="$ROOT_DIR/android"
SDK_DIR="${ANDROID_HOME:-$HOME/.local/share/android-sdk}"
BUILD_TOOLS="$SDK_DIR/build-tools/35.0.0"
ANDROID_JAR="$SDK_DIR/platforms/android-35/android.jar"
KEYSTORE="${DERP_ANDROID_KEYSTORE:-$HOME/.local/share/derpmessenger/android-release.keystore}"
OUT_APK="${1:-$ROOT_DIR/public/derpmessenger.apk}"

if [ ! -x "$BUILD_TOOLS/aapt2" ] || [ ! -f "$ANDROID_JAR" ]; then
  echo "Android SDK build-tools 35.0.0 / android-35 not found at $SDK_DIR" >&2
  exit 1
fi

run_java() {
  if command -v mise >/dev/null 2>&1; then
    mise x java@temurin-21.0.12+101.0.LTS -- "$@"
  else
    "$@"
  fi
}

mkdir -p "$ANDROID_DIR/res/mipmap-xxxhdpi"
cp "$ROOT_DIR/public/icons/icon-192.png" "$ANDROID_DIR/res/mipmap-xxxhdpi/ic_launcher.png"
cp "$ROOT_DIR/public/icons/icon-192.png" "$ANDROID_DIR/res/mipmap-xxxhdpi/ic_launcher_round.png"

mkdir -p "$(dirname "$KEYSTORE")"
if [ ! -f "$KEYSTORE" ]; then
  run_java keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -storepass derpmessenger \
    -keypass derpmessenger \
    -alias derpmessenger \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -dname "CN=DerpMessenger, OU=Local, O=DerpMessenger, L=Local, ST=Local, C=RU" >/dev/null 2>&1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
mkdir -p "$WORK_DIR/res_compiled" "$WORK_DIR/gen" "$WORK_DIR/obj" "$WORK_DIR/dex"

# 1. Compile resources
"$BUILD_TOOLS/aapt2" compile --dir "$ANDROID_DIR/res" -o "$WORK_DIR/res_compiled/res.zip"

# 2. Link resources + AndroidManifest into base APK & generate R.java
"$BUILD_TOOLS/aapt2" link \
  -I "$ANDROID_JAR" \
  --manifest "$ANDROID_DIR/AndroidManifest.xml" \
  --java "$WORK_DIR/gen" \
  -o "$WORK_DIR/unaligned.apk" \
  "$WORK_DIR/res_compiled/res.zip"

# 3. Compile Java sources
run_java javac \
  -source 11 -target 11 \
  -classpath "$ANDROID_JAR" \
  -d "$WORK_DIR/obj" \
  "$ANDROID_DIR/src/app/derpmessenger/MainActivity.java" \
  "$WORK_DIR/gen/app/derpmessenger/R.java"

# 4. Convert bytecode to Dalvik DEX
CLASS_FILES=()
while IFS= read -r -d '' f; do
  CLASS_FILES+=("$f")
done < <(find "$WORK_DIR/obj" -name '*.class' -print0)

run_java "$BUILD_TOOLS/d8" \
  --min-api 26 \
  --lib "$ANDROID_JAR" \
  --output "$WORK_DIR/dex" \
  "${CLASS_FILES[@]}"

# 5. Add classes.dex to APK
(cd "$WORK_DIR/dex" && zip -q -u "$WORK_DIR/unaligned.apk" classes.dex)

# 6. Align APK (required for Android 11+ / targetSdk 35)
"$BUILD_TOOLS/zipalign" -f -p 4 "$WORK_DIR/unaligned.apk" "$WORK_DIR/aligned.apk"

# 7. Sign with APK Signature Scheme v2/v3
mkdir -p "$(dirname "$OUT_APK")"
run_java "$BUILD_TOOLS/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-key-alias derpmessenger \
  --ks-pass pass:derpmessenger \
  --key-pass pass:derpmessenger \
  --out "$OUT_APK" \
  "$WORK_DIR/aligned.apk"

# 8. Verify signature
run_java "$BUILD_TOOLS/apksigner" verify --verbose "$OUT_APK" >/dev/null
echo "Built and signed APK: $OUT_APK ($(du -h "$OUT_APK" | cut -f1))"
