#!/bin/sh
# Picks where a CI job keeps its build caches and tells the later steps as $CACHE: /tmp on GitHub's machines, where
# actions/cache saves and restores it, or a folder in the runner's home on the owner's Mac, where it simply stays.
# On the Mac it also stops the job if fewer than 5 GB are free there.
set -eu
if [ "${RUNNER_ENVIRONMENT:-}" = self-hosted ]; then
  cache=$HOME/ci-cache
  mkdir -p "$cache"
  df -h "$cache" | tail -1
  free=$(df -g "$cache" | awk 'NR==2 {print $4}')
  if [ "$free" -lt 5 ]; then
    echo "::error::Only ${free} GB free for the build caches; not building."
    exit 1
  fi
else
  cache=/tmp
fi
echo "CACHE=$cache" >> "$GITHUB_ENV"
