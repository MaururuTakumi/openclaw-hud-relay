#!/bin/sh
set -eu

repo_root=$(git rev-parse --show-toplevel)
export_dir=/tmp/openclaw-hud-relay-public

cd "$repo_root"
rm -rf "$export_dir"
mkdir -p "$export_dir"

git ls-files | while IFS= read -r path; do
  case "$path" in
    app/out.ehpk|CLAUDE.md|refactor-instructions.md|docs/PLAN_001.md|docs/HARDWARE_TEST.md|docs/plans/*)
      continue
      ;;
  esac

  mkdir -p "$export_dir/$(dirname "$path")"
  cp -p "$path" "$export_dir/$path"
done

git -C "$export_dir" init -q
git -C "$export_dir" config user.name "OpenClaw HUD Export"
git -C "$export_dir" config user.email "openclaw-hud-export@example.invalid"
git -C "$export_dir" add .
git -C "$export_dir" commit -q -m "Initial public release"

echo "Exported public tree to $export_dir"
echo "Commit: $(git -C "$export_dir" rev-parse HEAD)"
