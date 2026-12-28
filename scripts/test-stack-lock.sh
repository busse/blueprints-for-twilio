#!/usr/bin/env bash
# The test stack's run lock. scripts/run-stack-tests.sh sources this file
# and calls take_test_stack_lock before it touches the test stack, so only
# one `npm run test:stack` resets, seeds, and tests it at a time. Without
# it, a second run's reset wipes the first run's data mid-suite.
#
# The test stack's containers are shared by every checkout and worktree on
# the machine, so the lock is too. It's a directory in /tmp named after the
# test stack's project id, made with mkdir, which succeeds for exactly one
# caller. The directory holds an owner file with the run's process id, its
# start time, and its checkout. The lock is removed when the run exits,
# including on Ctrl-C or a failed suite.
#
# When another run holds the lock, this one waits for it, up to
# TEST_STACK_LOCK_WAIT seconds (30 minutes by default). Set it to 0 to stop
# at once instead. A lock is stale when its owner process is gone, or when
# a process with the same id started at a different time. A stale lock is
# removed and taken, with a message that names it. To clear one by hand,
# remove the directory the message prints.
#
#   TEST_STACK_LOCK   the lock directory (default /tmp/<project id>.stack-tests.lock)
#   TEST_STACK_LOCK_WAIT   seconds to wait for another run (default 1800)

# Prints the start time of a process, or nothing when it's gone.
test_stack_lock_process_start() {
  { ps -o lstart= -p "$1" 2>/dev/null || true; } | sed 's/^ *//;s/ *$//'
}

# Prints one field (pid, started, or checkout) of a lock's owner file.
test_stack_lock_owner_field() {
  { sed -n "s/^$2=//p" "$1/owner" 2>/dev/null || true; } | head -1
}

# Succeeds when the lock at $1 is stale: its owner is gone, or its owner
# file never appeared within a minute of the lock being made.
test_stack_lock_is_stale() {
  local lock="$1" pid started
  if [ ! -f "$lock/owner" ]; then
    [ -n "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]
    return
  fi
  pid="$(test_stack_lock_owner_field "$lock" pid)"
  started="$(test_stack_lock_owner_field "$lock" started)"
  [ -z "$pid" ] && return 0
  [ "$(test_stack_lock_process_start "$pid")" != "$started" ]
}

release_test_stack_lock() {
  local lock="$test_stack_lock_directory"
  [ -n "$lock" ] || return 0
  if [ "$(test_stack_lock_owner_field "$lock" pid)" = "$$" ]; then
    rm -rf "$lock"
  fi
  test_stack_lock_directory=""
}

# Takes the lock for this shell, or exits 75 when another run still holds
# it after the wait. $1 is the test stack's project id.
take_test_stack_lock() {
  local lock="${TEST_STACK_LOCK:-/tmp/$1.stack-tests.lock}"
  local wait_seconds="${TEST_STACK_LOCK_WAIT:-1800}"
  local waited=0 announced="" pid started checkout
  if ! [[ "$wait_seconds" =~ ^[0-9]+$ ]]; then
    echo "error: TEST_STACK_LOCK_WAIT must be a whole number of seconds" >&2
    exit 1
  fi
  while true; do
    if mkdir "$lock" 2>/dev/null; then
      printf 'pid=%s\nstarted=%s\ncheckout=%s\n' "$$" "$(test_stack_lock_process_start $$)" "$PWD" >"$lock/owner"
      test_stack_lock_directory="$lock"
      trap release_test_stack_lock EXIT
      trap 'exit 130' INT
      trap 'exit 143' TERM
      return 0
    fi
    if test_stack_lock_is_stale "$lock"; then
      pid="$(test_stack_lock_owner_field "$lock" pid)"
      # Move it aside before removing it. When two waiters find the same
      # stale lock and the other one has already taken a fresh lock, the
      # moved directory has a live owner, so it goes back untouched.
      if mv "$lock" "$lock.stale.$$" 2>/dev/null; then
        if test_stack_lock_is_stale "$lock.stale.$$"; then
          echo "Removed a stale test stack lock left by process ${pid:-unknown}, which is no longer running ($lock)."
          rm -rf "$lock.stale.$$"
        else
          # mv into an existing directory would nest it, so check first.
          if [ ! -e "$lock" ]; then mv "$lock.stale.$$" "$lock"; else rm -rf "$lock.stale.$$"; fi
        fi
      fi
      continue
    fi
    pid="$(test_stack_lock_owner_field "$lock" pid)"
    started="$(test_stack_lock_owner_field "$lock" started)"
    checkout="$(test_stack_lock_owner_field "$lock" checkout)"
    if [ "$waited" -ge "$wait_seconds" ]; then
      echo "error: another test stack run holds the lock (process ${pid:-unknown}, started ${started:-at an unknown time}, in ${checkout:-an unknown checkout})." >&2
      echo "Run one test:stack at a time. If no run is going, remove $lock and try again." >&2
      exit 75
    fi
    if [ -z "$announced" ]; then
      echo "Another test stack run holds the lock (process ${pid:-unknown}, in ${checkout:-an unknown checkout}). Waiting up to $wait_seconds seconds for it to finish. Set TEST_STACK_LOCK_WAIT=0 to stop instead."
      announced=yes
    fi
    sleep 2
    waited=$((waited + 2))
  done
}
