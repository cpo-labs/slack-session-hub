#!/bin/sh
# Installs the skills slack and slack-live for Claude Code and fills in the path of this repository.
#
#   ./skills/install.sh                 into ~/.claude/skills (or $CLAUDE_CONFIG_DIR/skills)
#   ./skills/install.sh --dir <folder>  into another skills folder, for example <project>/.claude/skills
#   ./skills/install.sh --force         replace skills of the same name (the old file is kept as SKILL.md.bak, .bak.1, ...)
set -eu

here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
target="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
force=no

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || { echo "install: --dir needs a folder" >&2; exit 1; }; target=$2; shift 2 ;;
    --force) force=yes; shift ;;
    *) echo "install: unknown option $1 (--dir <folder>, --force)" >&2; exit 1 ;;
  esac
done

# Characters with a meaning in the replacement part of sed.
path=$(printf '%s' "$repo" | sed 's/[&|\\]/\\&/g')
render() { sed "s|__SLACK_HUB_DIR__|$path|g" "$here/$1/SKILL.md"; }

# A name for the copy that is still free: an earlier copy is never overwritten.
free_name() {
  copy="$1.bak"; n=0
  while [ -e "$copy" ] || [ -L "$copy" ]; do n=$((n + 1)); copy="$1.bak.$n"; done
  printf '%s' "$copy"
}

# Check everything first, so that a conflict leaves nothing half installed.
for skill in slack slack-live; do
  file="$target/$skill/SKILL.md"
  if [ -f "$file" ] && [ "$force" = no ] && [ "$(render "$skill")" != "$(cat "$file")" ]; then
    echo "install: $file exists and differs. Nothing was changed. Use --force to replace it." >&2
    exit 1
  fi
done

for skill in slack slack-live; do
  file="$target/$skill/SKILL.md"
  mkdir -p "$target/$skill"
  if [ -f "$file" ] && [ "$(render "$skill")" != "$(cat "$file")" ]; then
    copy=$(free_name "$file")
    cp "$file" "$copy"
    echo "kept the old file as $copy"
  fi
  render "$skill" > "$file.tmp" && mv "$file.tmp" "$file"
  echo "installed $file"
done
