#!/bin/sh
# Double-click on macOS to start Superagent. A double-click often gets a PATH without Node, so look for it.
cd "$(dirname "$0")" || exit 1

node_is_new_enough() {
  version=$("$1" --version 2>/dev/null) || return 1
  version=${version#v}
  major=${version%%.*}
  rest=${version#*.}
  minor=${rest%%.*}
  [ "$major" -gt 22 ] 2>/dev/null || { [ "$major" -eq 22 ] 2>/dev/null && [ "$minor" -ge 12 ] 2>/dev/null; }
}

# Prints the newest good node in a folder of version folders. $2 is the path inside each version folder.
newest_node_in() {
  [ -d "$1" ] || return 1
  for version in $(ls "$1" | sed -n 's/^v//p' | sort -t. -k1,1nr -k2,2nr -k3,3nr); do
    if node_is_new_enough "$1/v$version$2"; then
      printf '%s\n' "$1/v$version$2"
      return 0
    fi
  done
  return 1
}

# Prints the first good node in a colon-separated list of folders.
first_node_in() {
  saved_ifs=$IFS
  IFS=:
  for dir in $1; do
    if node_is_new_enough "$dir/node"; then
      IFS=$saved_ifs
      printf '%s\n' "$dir/node"
      return 0
    fi
  done
  IFS=$saved_ifs
  return 1
}

HOME_DIRS=$HOME/.volta/bin:$HOME/.asdf/shims:$HOME/.local/share/mise/shims:$HOME/.n/bin:$HOME/.local/bin
SYSTEM_DIRS=/opt/homebrew/bin:/usr/local/bin

find_node() {
  on_path=$(command -v node 2>/dev/null)
  if [ -n "$on_path" ] && node_is_new_enough "$on_path"; then
    printf '%s\n' "$on_path"
    return 0
  fi
  newest_node_in "$HOME/.nvm/versions/node" /bin/node && return 0
  newest_node_in "$HOME/.local/share/fnm/node-versions" /installation/bin/node && return 0
  first_node_in "$HOME_DIRS" && return 0
  # SUPERAGENT_NODE_DIRS exists so tests do not depend on what this machine has installed.
  first_node_in "${SUPERAGENT_NODE_DIRS-$SYSTEM_DIRS}"
}

if ! node_path=$(find_node); then
  printf '%s' 'Superagent needs Node.js 22.12 or newer. Get it from https://nodejs.org, then double-click this again. Press Enter to close.'
  read -r _
  printf '\n'
  exit 1
fi

if [ "${1:-}" = --print-node ]; then
  printf '%s\n' "$node_path"
  exit 0
fi

# Agent tools are often installed in these same folders, so the app must be able to find them too.
PATH="$(dirname "$node_path"):$PATH:$HOME_DIRS:$SYSTEM_DIRS"
export PATH
exec "$node_path" bin/superagent.js "$@"
