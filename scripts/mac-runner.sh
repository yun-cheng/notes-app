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
# The runner runs as its own macOS user, notes-runner, with no admin rights and none of your files, Keychain or Apple
# account. It starts when that user logs in, and runs in its login session while you switch back to yours (fast user
# switching): the iOS Simulator runs tests only for a user who is logged in. You give it a password of its own,
# typed here and not shown; log in to it again after each restart. The script needs the GitHub CLI signed in as the
# repository's owner, and asks for your Mac password (sudo) for the system steps. GitHub's registration token goes
# straight from the CLI to the runner and is never shown.
set -eu
cd "$(dirname "$0")/.."

RUNNER_USER=notes-runner
LABEL=notes-mac
AGENT=dev.notesapp.runner
OLD_DAEMON=/Library/LaunchDaemons/$AGENT.plist   # where the first version ran it, with no one logged in
MIN_FREE_GB=12

say() { printf '\n== %s\n' "$1"; }
fail() { printf 'Stopped: %s\n' "$1" >&2; exit 1; }
yes_no() { # yes_no "question" default(y|n)
  printf '%s ' "$1"
  read -r reply
  case "${reply:-$2}" in [yY]*) return 0 ;; *) return 1 ;; esac
}
user_home() { dscl . -read "/Users/$RUNNER_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}'; }
user_id() { id -u "$RUNNER_USER" 2>/dev/null; }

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
  say "Making the user $RUNNER_USER in $home"
  uid=$(dscl . -list /Users UniqueID | awk '$2 >= 501 && $2 < 1000 {print $2}' | sort -n | tail -1)
  uid=$((uid + 1))
  sudo dscl . -create "/Users/$RUNNER_USER"
  sudo dscl . -create "/Users/$RUNNER_USER" RealName "Notes runner"
  sudo dscl . -create "/Users/$RUNNER_USER" UniqueID "$uid"
  sudo dscl . -create "/Users/$RUNNER_USER" PrimaryGroupID 20
  sudo dscl . -create "/Users/$RUNNER_USER" UserShell /bin/zsh
  sudo dscl . -create "/Users/$RUNNER_USER" NFSHomeDirectory "$home"
  sudo dscl . -create "/Users/$RUNNER_USER" Password '*'
  sudo mkdir -p "$home"
  sudo chown "$RUNNER_USER:staff" "$home"
  sudo chmod 700 "$home"
}

give_password() {
  # A user made by the first version had none, so it couldn't be logged in to; it was also hidden from the menus.
  sudo dscl . -delete "/Users/$RUNNER_USER" IsHidden 2>/dev/null || true
  # dscl says "No such key" yet succeeds, so look for the key in what it prints.
  dscl . -read "/Users/$RUNNER_USER" AuthenticationAuthority 2>/dev/null | grep -q ShadowHash && return
  say "A password for $RUNNER_USER, to log in to it (choose a new one; it isn't shown as you type)"
  until sudo passwd "$RUNNER_USER"; do echo "Try again."; done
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
  if sudo test -f "$dir/.runner"; then
    echo "The runner is already registered."
  else
    download_and_register "$home"
  fi
  start_in_session "$home"
}

download_and_register() {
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

}

start_in_session() {
  home=$1
  dir=$home/actions-runner
  say "Starting it whenever $RUNNER_USER is logged in"
  sudo launchctl bootout system "$OLD_DAEMON" 2>/dev/null || true
  sudo rm -f "$OLD_DAEMON"
  plist=$home/Library/LaunchAgents/$AGENT.plist
  sudo -u "$RUNNER_USER" mkdir -p "$home/Library/LaunchAgents"
  sudo -u "$RUNNER_USER" tee "$plist" >/dev/null <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$AGENT</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>WorkingDirectory</key><string>$dir</string>
  <key>ProgramArguments</key><array><string>$dir/run.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict>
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
  if sudo launchctl print "gui/$(user_id)" >/dev/null 2>&1; then
    sudo launchctl bootout "gui/$(user_id)/$AGENT" 2>/dev/null || true
    sudo launchctl bootstrap "gui/$(user_id)" "$plist"
    echo "Started in its login session. Its log is $home/runner.log (sudo to read it)."
  else
    echo "It starts when $RUNNER_USER logs in:"
    echo "  1. Control Center (or the Apple menu), your name, then Notes runner; give its password."
    echo "  2. Skip the setup screens (no Apple Account). Turn off its screen lock and sleep if asked."
    echo "  3. Switch back to your own account the same way. Don't log it out: it keeps running."
    echo "  After a restart, log it in again the same way."
  fi
}

status() {
  if [ -z "$(user_id)" ]; then
    echo "On this Mac: not set up."
  elif sudo launchctl print "gui/$(user_id)/$AGENT" >/dev/null 2>&1; then
    echo "On this Mac: $(sudo launchctl print "gui/$(user_id)/$AGENT" | awk -F'= ' '/^\tstate/ {print $2; exit}'), in $(user_home)"
  else
    echo "On this Mac: waiting for $RUNNER_USER to log in (Control Center, your name, Notes runner)."
  fi
  echo "GitHub sees:"
  gh api "repos/$REPO/actions/runners" --jq '.runners[] | "  \(.name): \(.status)\(if .busy then ", busy" else "" end)"'
}

remove() {
  home=$(user_home)
  say "Stopping it"
  sudo launchctl bootout system "$OLD_DAEMON" 2>/dev/null || true
  sudo rm -f "$OLD_DAEMON"
  [ -z "$(user_id)" ] || sudo launchctl bootout "gui/$(user_id)/$AGENT" 2>/dev/null || true
  [ -z "$home" ] || sudo rm -f "$home/Library/LaunchAgents/$AGENT.plist"
  if [ -n "$home" ] && sudo test -x "$home/actions-runner/config.sh"; then
    say "Unregistering it from $REPO"
    token=$(gh api -X POST "repos/$REPO/actions/runners/remove-token" --jq .token)
    sudo -u "$RUNNER_USER" -H sh -c "cd '$home/actions-runner' && ./config.sh remove --token \"\$0\"" "$token" >/dev/null || true
    token=
  fi
  if [ -n "$home" ] && yes_no "Delete the user $RUNNER_USER and $home, build caches included? [y/N]" n; then
    echo "Log $RUNNER_USER out first if it's logged in."
    sudo dscl . -delete "/Users/$RUNNER_USER"
    sudo rm -rf "$home"
    echo "Deleted."
  fi
  echo "Pull request and workflow approval settings are left as they are."
}

case "${1:-}" in
  install)
    free=$(df -g /System/Volumes/Data | awk 'NR==2 {print $4}')
    [ -n "$(user_id)" ] || [ "$free" -ge "$MIN_FREE_GB" ] ||
      fail "only $free GB free; the runner's builds need at least $MIN_FREE_GB. Free some space first."
    lock_pull_requests
    make_user "/Users/$RUNNER_USER"
    give_password
    guard_home
    install_runner "/Users/$RUNNER_USER"
    say "Ready"
    status
    ;;
  status) status ;;
  remove) remove ;;
  *) echo "Usage: sh scripts/mac-runner.sh install | status | remove" >&2; exit 1 ;;
esac
