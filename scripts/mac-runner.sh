#!/bin/sh
# Sets up this Mac as the repository's own GitHub Actions runner, labelled notes-mac, which runs Apple CI for pushes
# (.github/workflows/apple-ci.yml), or takes it down again. Run it from your own account, in your own terminal:
#
#   sh scripts/mac-runner.sh install   # lock pull requests, make the runner's user, register and start it
#   sh scripts/mac-runner.sh status    # is it running, and does GitHub see it
#   sh scripts/mac-runner.sh remove    # stop it, unregister it, and optionally delete its user
#
# Its home and build caches are on the Mac's own disk, in /Users/notes-runner. Not on an external disk: macOS keeps
# a program running in the background, with no one there to allow it, out of external disks altogether (privacy
# settings, Removable Volumes), whatever the file permissions say.
#
# The runner runs as its own macOS user, notes-runner, which has no password (it can't be logged in to), no admin
# rights, and none of your files, Keychain or Apple account. It starts with the Mac, with no one logged in. It needs
# the GitHub CLI signed in as the repository's owner, and asks for your Mac password (sudo) for the system steps.
# GitHub's registration token goes straight from the CLI to the runner and is never shown.
set -eu
cd "$(dirname "$0")/.."

RUNNER_USER=notes-runner
LABEL=notes-mac
PLIST=/Library/LaunchDaemons/dev.notesapp.runner.plist
MIN_FREE_GB=12

say() { printf '\n== %s\n' "$1"; }
fail() { printf 'Stopped: %s\n' "$1" >&2; exit 1; }
yes_no() { # yes_no "question" default(y|n)
  printf '%s ' "$1"
  read -r reply
  case "${reply:-$2}" in [yY]*) return 0 ;; *) return 1 ;; esac
}
user_home() { dscl . -read "/Users/$RUNNER_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}'; }

[ "$(id -u)" -ne 0 ] || fail "run it as yourself, not with sudo; it asks for your password when it needs it."
command -v gh >/dev/null || fail "the GitHub CLI isn't installed (brew install gh)."
gh auth status >/dev/null 2>&1 || fail "the GitHub CLI isn't signed in (gh auth login)."
REPO=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
[ "$(gh repo view --json viewerPermission --jq .viewerPermission)" = ADMIN ] || fail "you need admin rights on $REPO."

lock_pull_requests() {
  say "Pull requests from collaborators only"
  # A repository setting from February 2026: everyone can still read and comment, only people with write access open
  # pull requests. If the API doesn't take it, the settings page is opened instead.
  if gh api -X PATCH "repos/$REPO" -f pull_request_creation_policy=collaborators_only >/dev/null 2>&1 &&
    [ "$(gh api "repos/$REPO" --jq .pull_request_creation_policy)" = collaborators_only ]; then
    echo "Done: only collaborators can open pull requests."
  else
    echo "Couldn't set it from here. In the page that opens: General, Features, Pull requests, choose Collaborators only."
    gh browse --settings >/dev/null 2>&1 || true
    printf 'Press Return once it is set. '
    read -r _
  fi

  say "Workflows for anyone outside the collaborators wait for your approval"
  gh api -X PUT "repos/$REPO/actions/permissions/fork-pr-contributor-approval" \
    -f approval_policy=all_external_contributors >/dev/null
  echo "Done: $(gh api "repos/$REPO/actions/permissions/fork-pr-contributor-approval" --jq .approval_policy)."
}

make_user() {
  home=$1
  if id "$RUNNER_USER" >/dev/null 2>&1; then
    [ "$(user_home)" = "$home" ] ||
      fail "$RUNNER_USER already lives in $(user_home). Remove it first (sh scripts/mac-runner.sh remove)."
    echo "The user $RUNNER_USER is already there."
    return
  fi
  say "Making the user $RUNNER_USER in $home (no password, hidden from the login window)"
  uid=$(dscl . -list /Users UniqueID | awk '$2 >= 501 && $2 < 1000 {print $2}' | sort -n | tail -1)
  uid=$((uid + 1))
  sudo dscl . -create "/Users/$RUNNER_USER"
  sudo dscl . -create "/Users/$RUNNER_USER" RealName "Notes runner"
  sudo dscl . -create "/Users/$RUNNER_USER" UniqueID "$uid"
  sudo dscl . -create "/Users/$RUNNER_USER" PrimaryGroupID 20
  sudo dscl . -create "/Users/$RUNNER_USER" UserShell /bin/zsh
  sudo dscl . -create "/Users/$RUNNER_USER" NFSHomeDirectory "$home"
  sudo dscl . -create "/Users/$RUNNER_USER" Password '*'
  sudo dscl . -create "/Users/$RUNNER_USER" IsHidden 1
  sudo mkdir -p "$home"
  sudo chown "$RUNNER_USER:staff" "$home"
  sudo chmod 700 "$home"
}

guard_home() {
  # macOS lets every account on the Mac read into the others' home folders through the staff group (yours is
  # drwxr-x---). Closing yours to others keeps the runner out of your projects.
  if sudo -u "$RUNNER_USER" test -r "$HOME"; then
    say "The runner's user can read your home folder ($HOME)"
    if yes_no "Close it to other users on this Mac (chmod 700)? [Y/n]" y; then
      chmod 700 "$HOME"
      echo "Done."
    else
      echo "Left as it is."
    fi
  fi
}

install_runner() {
  home=$1
  dir=$home/actions-runner
  say "Downloading GitHub's runner"
  release=$(gh api repos/actions/runner/releases/latest)
  version=$(printf '%s' "$release" | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"].lstrip("v"))')
  sha=$(printf '%s' "$release" | /usr/bin/python3 -c '
import json, re, sys
m = re.search(r"<!-- BEGIN SHA osx-arm64 -->([0-9a-f]{64})<!-- END SHA osx-arm64 -->", json.load(sys.stdin)["body"])
print(m.group(1) if m else "")')
  [ -n "$sha" ] || fail "couldn't find the runner's checksum in its release notes."
  url="https://github.com/actions/runner/releases/download/v$version/actions-runner-osx-arm64-$version.tar.gz"
  sudo -u "$RUNNER_USER" -H sh -c "
    set -e
    mkdir -p '$dir' && cd '$dir'
    curl -fsSL -o runner.tar.gz '$url'
    echo '$sha  runner.tar.gz' | shasum -a 256 -c - >/dev/null
    tar xzf runner.tar.gz && rm runner.tar.gz"
  echo "Runner $version, checksum matches."

  say "Registering it with $REPO"
  token=$(gh api -X POST "repos/$REPO/actions/runners/registration-token" --jq .token)
  sudo -u "$RUNNER_USER" -H sh -c "cd '$dir' && ./config.sh --unattended --replace \
    --url 'https://github.com/$REPO' --token \"\$0\" --name '$LABEL' --labels '$LABEL' --work _work" "$token" \
    >/dev/null
  token=
  echo "Registered as $LABEL."

  say "Starting it with the Mac"
  sudo tee "$PLIST" >/dev/null <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.notesapp.runner</string>
  <key>UserName</key><string>$RUNNER_USER</string>
  <key>GroupName</key><string>staff</string>
  <key>WorkingDirectory</key><string>$dir</string>
  <key>ProgramArguments</key><array><string>$dir/run.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>$home</string>
    <key>USER</key><string>$RUNNER_USER</string>
    <key>LANG</key><string>en_US.UTF-8</string>
    <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$home/runner.log</string>
  <key>StandardErrorPath</key><string>$home/runner.log</string>
</dict>
</plist>
PLIST
  sudo chown root:wheel "$PLIST"
  sudo chmod 644 "$PLIST"
  sudo launchctl bootout system "$PLIST" 2>/dev/null || true
  sudo launchctl bootstrap system "$PLIST"
  echo "Started. Its log is $home/runner.log (sudo to read it)."
}

status() {
  if sudo launchctl print system/dev.notesapp.runner >/dev/null 2>&1; then
    echo "On this Mac: $(sudo launchctl print system/dev.notesapp.runner | awk -F'= ' '/^\tstate/ {print $2; exit}'), in $(user_home)"
  else
    echo "On this Mac: not set up."
  fi
  echo "GitHub sees:"
  gh api "repos/$REPO/actions/runners" --jq '.runners[] | "  \(.name): \(.status)\(if .busy then ", busy" else "" end)"'
}

remove() {
  home=$(user_home)
  say "Stopping it"
  sudo launchctl bootout system "$PLIST" 2>/dev/null || true
  sudo rm -f "$PLIST"
  if [ -n "$home" ] && sudo test -x "$home/actions-runner/config.sh"; then
    say "Unregistering it from $REPO"
    token=$(gh api -X POST "repos/$REPO/actions/runners/remove-token" --jq .token)
    sudo -u "$RUNNER_USER" -H sh -c "cd '$home/actions-runner' && ./config.sh remove --token \"\$0\"" "$token" >/dev/null || true
    token=
  fi
  if [ -n "$home" ] && yes_no "Delete the user $RUNNER_USER and $home, build caches included? [y/N]" n; then
    sudo dscl . -delete "/Users/$RUNNER_USER"
    sudo rm -rf "$home"
    echo "Deleted."
  fi
  echo "Pull request and workflow approval settings are left as they are."
}

case "${1:-}" in
  install)
    free=$(df -g /System/Volumes/Data | awk 'NR==2 {print $4}')
    [ "$free" -ge "$MIN_FREE_GB" ] ||
      fail "only $free GB free; the runner's builds need at least $MIN_FREE_GB. Free some space first."
    lock_pull_requests
    make_user "/Users/$RUNNER_USER"
    guard_home
    install_runner "/Users/$RUNNER_USER"
    say "Ready"
    status
    ;;
  status) status ;;
  remove) remove ;;
  *) echo "Usage: sh scripts/mac-runner.sh install | status | remove" >&2; exit 1 ;;
esac
