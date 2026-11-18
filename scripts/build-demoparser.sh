#!/usr/bin/env bash
# Builds demoparser2 (the demo parser) from its source on GitHub and puts it in
# vendor/demoparser2, where server/demo/parse.ts uses it over the npm package.
#
# Why: a CS2 update can change the demo format before a fixed demoparser2 is
# on npm (11 Nov 2026, patch 14197: "EntityNotFound" on every new demo; fixed
# in LaihoE/demoparser#375). Once npm has a version that reads new demos, run
# `npm update @laihoe/demoparser2` and delete vendor/demoparser2 to go back.
#
# Needs: git, and Rust's GNU toolchain (rustup-init.exe from win.rustup.rs with
# --default-host x86_64-pc-windows-gnu; it brings its own linker, so no Visual
# Studio). Windows x64 only.
#
# Usage: scripts/build-demoparser.sh [git ref]   (default: main)
set -euo pipefail

REF="${1:-main}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${DEMOPARSER_SRC:-$HOME/build-tools/demoparser}"
OUT="$ROOT/vendor/demoparser2"
export PATH="$HOME/.cargo/bin:$PATH"

command -v cargo >/dev/null || { echo "cargo not found: install Rust (GNU toolchain) first, see the top of this script" >&2; exit 1; }

if [ -d "$WORK/.git" ]; then
  git -C "$WORK" fetch --depth 1 origin "$REF"
  git -C "$WORK" checkout -f FETCH_HEAD
else
  git clone --depth 1 --branch "$REF" https://github.com/LaihoE/demoparser.git "$WORK"
fi
COMMIT="$(git -C "$WORK" rev-parse HEAD)"

# The protobuf bindings (src/csgoproto/src/protobuf.rs) are already generated in
# the repo; its build script would regenerate them, which needs protoc and a
# clone of SteamDatabase/GameTracking-CS2. Skip that: an empty build script.
printf 'fn main() {}\n' > "$WORK/src/csgoproto/build.rs"

(cd "$WORK/src/node" && cargo build --release)

mkdir -p "$OUT"
cp "$WORK/src/node/target/release/laihoe_demoparser2.dll" "$OUT/demoparser2.win32-x64.node"
printf '{\n  "commit": "%s",\n  "ref": "%s",\n  "builtAt": "%s"\n}\n' "$COMMIT" "$REF" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$OUT/build.json"
git -C "$WORK" checkout -- src/csgoproto/build.rs
echo "Built demoparser2 from $COMMIT into $OUT"
