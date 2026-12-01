#!/bin/sh
# Installs Switchboard from scratch:
#
#   curl -fsSL https://raw.githubusercontent.com/adambgordon/switchboard/main/install.sh | sh
#
# Checks for the Xcode Command Line Tools, clones the repository into $SWITCHBOARD_DIR (default
# ~/.switchboard) or updates an existing clone there, makes sure the Node major named in .nvmrc is
# installed, then runs `npm run setup`, which builds, installs and opens the app. Run it again to update.
#
# Everything happens inside main, called on the last line, so a download cut short runs nothing.

say() {
  printf '%s\n' "$*"
}

fail() {
  printf '\n✗ %s\n' "$*" >&2
  exit 1
}

# Whether `node` is on PATH and its major version is exactly $1. The build is verified on that one
# major, so a newer one doesn't count.
node_is() {
  have=$(node --version 2>/dev/null) || return 1
  have=${have#v}
  have=${have%%.*}
  [ "$have" = "$1" ]
}

main() {
  repo=https://github.com/adambgordon/switchboard.git
  dir=${SWITCHBOARD_DIR:-$HOME/.switchboard}

  [ "$(uname -s)" = Darwin ] || fail 'Switchboard is macOS-only.'

  if ! xcode-select -p >/dev/null 2>&1; then
    say '▸ Installing the Xcode Command Line Tools, which the build needs.'
    say '  Follow the dialog that opens; this continues once they are installed. Press Ctrl-C to stop.'
    xcode-select --install >/dev/null ||
      fail 'Could not start installing the Command Line Tools (see above). Install them, then run this again.'
    until xcode-select -p >/dev/null 2>&1; do
      sleep 5
    done
  fi

  if [ ! -e "$dir" ]; then
    say "▸ Cloning Switchboard into $dir…"
    git clone -q "$repo" "$dir" || fail "Could not clone $repo."
  elif [ -e "$dir/.git" ] && grep -q '"name": "switchboard"' "$dir/package.json" 2>/dev/null; then
    say "▸ Updating the clone in $dir…"
    # Like the app's own updates, a fast-forward that would overwrite an ignored file stops instead.
    { git -C "$dir" fetch -q && git -C "$dir" merge -q --ff-only --no-overwrite-ignore '@{upstream}'; } ||
      fail "Could not update $dir. Resolve it there with git, then run this again."
  else
    fail "$dir exists but is not a clone of Switchboard. Move it aside, or set SWITCHBOARD_DIR to another folder."
  fi
  cd "$dir" || fail "Could not open $dir."

  need=$(cat .nvmrc)
  need=${need#v}
  need=${need%%.*}
  case $need in
    '' | *[!0-9]*) fail ".nvmrc in $dir should name a Node major version." ;;
  esac
  if ! node_is "$need"; then
    NVM_DIR=${NVM_DIR:-$HOME/.nvm}
    if [ -s "$NVM_DIR/nvm.sh" ]; then
      say "▸ Installing Node $need with nvm…"
      export NVM_DIR
      . "$NVM_DIR/nvm.sh"
      nvm install || fail 'nvm could not install Node.'
    elif command -v brew >/dev/null 2>&1; then
      say "▸ Installing Node $need with Homebrew…"
      brew install "node@$need" || fail "Homebrew could not install node@$need."
      # A versioned formula may be keg-only, outside brew's bin, so this run puts it first on PATH. If
      # brew can't name its prefix, the check below stops the run.
      PATH="$(brew --prefix "node@$need")/bin:$PATH"
      export PATH
    else
      fail "Switchboard needs Node $need. Install Homebrew:

      /bin/bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\"

  then run this installer again in a new terminal, and it installs Node with Homebrew.
  Or install Node $need from https://nodejs.org."
    fi
    node_is "$need" || fail "Node $need is still not the node on PATH. Open a new terminal and run this installer again."
  fi

  say '▸ Building and installing Switchboard. This takes a few minutes.'
  npm run setup
}

main "$@"
