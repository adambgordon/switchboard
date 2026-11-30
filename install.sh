#!/bin/sh
# Installs Switchboard from scratch:
#
#   curl -fsSL https://raw.githubusercontent.com/adambgordon/switchboard/main/install.sh | sh
#
# Checks for the Xcode Command Line Tools, clones the repository into $SWITCHBOARD_DIR (default
# ~/.switchboard) or updates an existing clone there, makes sure a new enough Node is installed, then
# runs `npm run setup`, which builds, installs and opens the app. Run it again to update.
#
# Everything happens inside main, called on the last line, so a download cut short runs nothing.

say() {
  printf '%s\n' "$*"
}

fail() {
  printf '\n✗ %s\n' "$*" >&2
  exit 1
}

# Whether `node` is on PATH and its major version is at least $1.
node_at_least() {
  have=$(node --version 2>/dev/null) || return 1
  have=${have#v}
  have=${have%%.*}
  [ "$have" -ge "$1" ] 2>/dev/null
}

main() {
  repo=https://github.com/adambgordon/switchboard.git
  dir=${SWITCHBOARD_DIR:-$HOME/.switchboard}

  [ "$(uname -s)" = Darwin ] || fail 'Switchboard is macOS-only.'

  if ! xcode-select -p >/dev/null 2>&1; then
    say '▸ Installing the Xcode Command Line Tools, which the build needs.'
    say '  Follow the dialog that opens; this continues once they are installed. Press Ctrl-C to stop.'
    xcode-select --install >/dev/null 2>&1
    until xcode-select -p >/dev/null 2>&1; do
      sleep 5
    done
  fi

  if [ ! -e "$dir" ]; then
    say "▸ Cloning Switchboard into $dir…"
    git clone -q "$repo" "$dir" || fail "Could not clone $repo."
  elif [ -e "$dir/.git" ]; then
    say "▸ Updating the clone in $dir…"
    git -C "$dir" pull -q --ff-only || fail "Could not update $dir. Resolve it there with git, then run this again."
  else
    fail "$dir exists but is not a clone of Switchboard. Move it aside, or set SWITCHBOARD_DIR to another folder."
  fi
  cd "$dir" || fail "Could not open $dir."

  need=$(cat .nvmrc)
  need=${need#v}
  need=${need%%.*}
  if ! node_at_least "$need"; then
    NVM_DIR=${NVM_DIR:-$HOME/.nvm}
    if [ -s "$NVM_DIR/nvm.sh" ]; then
      say "▸ Installing Node $need with nvm…"
      export NVM_DIR
      . "$NVM_DIR/nvm.sh"
      nvm install || fail 'nvm could not install Node.'
    elif command -v brew >/dev/null 2>&1; then
      say '▸ Installing Node with Homebrew…'
      brew install node || fail 'Homebrew could not install Node.'
    else
      fail "Switchboard needs Node $need or newer. Install Homebrew and then Node:

      /bin/bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\"
      brew install node

  or install Node from https://nodejs.org. Then run this installer again in a new terminal."
    fi
    node_at_least "$need" || fail "Node $need or newer is still not on PATH. Open a new terminal and run this installer again."
  fi

  say '▸ Building and installing Switchboard. This takes a few minutes.'
  npm run setup
}

# No command reads the piped script as its input.
main "$@" </dev/null
