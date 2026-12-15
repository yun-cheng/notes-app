#!/bin/sh
# Picks where a CI job keeps its build caches and tells the later steps as $CACHE: /tmp on GitHub's machines, where
# actions/cache saves and restores it, or a folder in the runner's home on the owner's Mac, where it simply stays.
# On the Mac, under 10 GB free it first wipes the runner's simulators (clean-simulators.sh), and it stops the job if
# fewer than 5 GB are left.
set -eu
if [ "${RUNNER_ENVIRONMENT:-}" = self-hosted ]; then
  cache=$HOME/ci-cache
  mkdir -p "$cache"
  free=$(df -g "$cache" | awk 'NR==2 {print $4}')
  if [ "$free" -lt 10 ]; then
    echo "Only ${free} GB free; wiping the simulators first."
    "$(dirname "$0")/clean-simulators.sh"
    free=$(df -g "$cache" | awk 'NR==2 {print $4}')
  fi
  df -h "$cache" | tail -1
  if [ "$free" -lt 5 ]; then
    echo "::error::Only ${free} GB free for the build caches; not building."
    exit 1
  fi
else
  cache=/tmp
fi
echo "CACHE=$cache" >> "$GITHUB_ENV"
