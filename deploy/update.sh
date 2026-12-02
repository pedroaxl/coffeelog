#!/usr/bin/env bash
# Deploy CoffeeLog on its container, per the home-lab deploy contract v1
# (ai-context: projetos/home-lab/conhecimento/padrao-deploy-apps.md).
#
#   deploy/update.sh [--force] [<sha>]   update to <sha> (default: tip of origin/main)
#   deploy/update.sh --check             health check only, against the running build
#
# Runs as root from the root-owned checkout; the app itself runs as `coffeelog`.
# Only moves forward along origin/main. It never rolls back: going back is the
# orchestrator's job (CT snapshot); on failure this prints manual steps instead.
#
# Exit: 0 ok (or nothing to do, health ok) · 1 failed after changing something,
#       or health failed · 2 usage / not root · 3 refused before changing anything
# Last line, always:
#   DEPLOY_RESULT status=<ok|noop|failed|refused> from=<sha40> to=<sha40> backup=<path|->
#
# Everything lives in functions and the entry point is one line at the end, so a
# `git merge` that rewrites this file mid-run cannot change what bash executes.

set -Eeuo pipefail

APP=coffeelog
# Packages with an install script in package-lock.json that are neither dev nor
# optional. npm ci runs with --ignore-scripts, so only these get built.
NATIVE_PKGS=(better-sqlite3 sharp)
HEALTH_TIMEOUT=90
KEEP_BACKUPS=5
ENV_FILE="/etc/$APP.env"
LOCK_FILE="${DEPLOY_LOCK_FILE:-/run/$APP-deploy.lock}"   # override only for tests

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

STATUS=failed
FROM=-
TO=-
BACKUP=-
CHANGED=0

export GIT_TERMINAL_PROMPT=0
if [ ! -t 1 ]; then
  export NO_COLOR=1 npm_config_color=false npm_config_progress=false
fi

log() { printf '==> %s\n' "$*"; }
err() { printf '!! %s\n' "$*" >&2; }

usage() {
  sed -n '5,6p' "$0" | sed 's/^# *//' >&2
}

# Refusal: nothing has been touched yet.
refuse() {
  err "refused: $*"
  STATUS=refused
  exit 3
}

# Usage error / not root.
bad_usage() {
  err "$*"
  usage
  STATUS=refused
  exit 2
}

# shellcheck disable=SC2329  # invoked by `trap finish EXIT`
finish() {
  local rc=$?
  trap - EXIT
  # Map unexpected failures onto the contract's exit codes.
  case "$rc" in
    0 | 1 | 2 | 3) ;;
    *)
      if [ "$CHANGED" -eq 1 ]; then rc=1; STATUS=failed; else rc=3; STATUS=refused; fi
      ;;
  esac
  if [ "$rc" -ne 0 ] && [ "$STATUS" = ok ]; then STATUS=failed; fi
  echo "DEPLOY_RESULT status=$STATUS from=$FROM to=$TO backup=$BACKUP"
  exit "$rc"
}

# Read KEY from the systemd EnvironmentFile (last assignment wins, quotes stripped).
env_get() {
  local key=$1 line val=""
  [ -r "$ENV_FILE" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in
      "$key="*)
        val="${line#"$key="}"
        val="${val%\"}"; val="${val#\"}"; val="${val%\'}"; val="${val#\'}"
        ;;
    esac
  done <"$ENV_FILE"
  printf '%s' "$val"
}

built_commit() {
  local f="$REPO/build-info.json"
  [ -r "$f" ] || return 0
  sed -n 's/.*"commit"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{40\}\)".*/\1/p' "$f" | head -n 1
}

# Poll /ops/health until HTTP 200 with the expected commit, or time out.
wait_healthy() {
  local expect=$1 deadline=$((SECONDS + HEALTH_TIMEOUT)) body got
  log "Waiting for $HEALTH_URL to report commit ${expect:0:7} (up to ${HEALTH_TIMEOUT}s)"
  while :; do
    if body="$(curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null)"; then
      got="$(printf '%s' "$body" | sed -n 's/.*"commit"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{40\}\)".*/\1/p')"
      if [ "$got" = "$expect" ]; then
        printf '%s\n' "$body"
        return 0
      fi
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      err "health check failed after ${HEALTH_TIMEOUT}s (expected 200 with commit $expect)"
      curl -sS --max-time 5 -w '\nHTTP %{http_code}\n' "$HEALTH_URL" >&2 || true
      return 1
    fi
    sleep 2
  done
}

report_failure() {
  err "--- last 40 lines of journalctl -u $APP"
  journalctl -u "$APP" -n 40 --no-pager >&2 || true
  if [ "$CHANGED" -eq 0 ]; then
    err "Nothing was changed by this run (commit $FROM). Check the service: systemctl status $APP"
    return 0
  fi
  cat >&2 <<EOF
!! Deploy of ${TO} failed. Previous commit: ${FROM}. Database backup: ${BACKUP}.
!! This script does not roll back. Preferred: restore the CT snapshot taken before
!! the deploy. By hand, on the CT as root:
!!   systemctl stop $APP
!!   git -C $REPO reset --hard $FROM
!!   (cd $REPO && npm ci --ignore-scripts --no-audit --no-fund && npm rebuild ${NATIVE_PKGS[*]} && npm run build)
!!   printf '{"commit":"%s","builtAt":"%s"}\n' $FROM "\$(date -u +%Y-%m-%dT%H:%M:%SZ)" > $REPO/build-info.json
EOF
  if [ "$BACKUP" != - ]; then
    echo "!!   install -o $APP -g $APP -m 0640 $BACKUP $DB   # only if the new release migrated the DB" >&2
    echo "!!   rm -f $DB-wal $DB-shm $DB-journal" >&2
  fi
  echo "!!   systemctl start $APP && $0 --check" >&2
}

backup_db() {
  if [ ! -f "$DB" ]; then
    log "No database at $DB yet; skipping backup"
    return 0
  fi
  local dir="$DATA_DIR/backups" stamp old
  stamp="$(date +%Y%m%d-%H%M%S)"
  install -d -o "$APP" -g "$APP" -m 0750 "$dir"
  BACKUP="$dir/$APP-$stamp-${FROM:0:7}.db"
  log "Backing up $DB -> $BACKUP"
  # .backup takes a consistent snapshot while the service runs. No cp fallback:
  # a file copy of a live SQLite database can come out inconsistent.
  sqlite3 "$DB" ".backup '$BACKUP'"
  chown "$APP:$APP" "$BACKUP"
  chmod 0640 "$BACKUP"
  # Keep the newest KEEP_BACKUPS (names sort by timestamp).
  while IFS= read -r old; do
    rm -f -- "$old"
  done < <(find "$dir" -maxdepth 1 -type f -name "$APP-*.db" | sort -r | tail -n +"$((KEEP_BACKUPS + 1))")
}

main() {
  local force=0 check=0 want=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --force) force=1 ;;
      --check) check=1 ;;
      -h | --help) usage; STATUS=refused; exit 2 ;;
      -*) bad_usage "unknown option: $1" ;;
      *)
        [ -z "$want" ] || bad_usage "only one <sha> allowed"
        want=$1
        ;;
    esac
    shift
  done
  if [ "$check" -eq 1 ] && { [ "$force" -eq 1 ] || [ -n "$want" ]; }; then
    bad_usage "--check takes no other arguments"
  fi
  if [ -n "$want" ] && ! [[ "$want" =~ ^[0-9a-f]{7,40}$ ]]; then
    bad_usage "<sha> must be 7-40 lowercase hex characters: $want"
  fi
  [ "$(id -u)" -eq 0 ] || bad_usage "must run as root"

  cd "$REPO"
  PORT="$(env_get PORT)"; PORT="${PORT:-8080}"
  DATA_DIR="$(env_get DATA_DIR)"; DATA_DIR="${DATA_DIR:-$REPO/data}"
  DB="$DATA_DIR/$APP.db"
  HEALTH_URL="http://127.0.0.1:$PORT/ops/health"

  FROM="$(git rev-parse --verify HEAD)" || refuse "not a git checkout: $REPO"

  if [ "$check" -eq 1 ]; then
    local expect
    expect="$(built_commit)"; expect="${expect:-$FROM}"
    TO=$expect
    # Contract §5: a check changes nothing, so success is `noop`.
    if wait_healthy "$expect"; then STATUS=noop; exit 0; fi
    report_failure
    STATUS=failed
    exit 1
  fi

  exec 9>"$LOCK_FILE"
  flock -n 9 || refuse "another deploy is running (lock $LOCK_FILE)"

  # ---- Pre-checks: nothing changes until all of these pass (exit 3). ----
  local branch
  branch="$(git symbolic-ref --short -q HEAD || true)"
  [ "$branch" = main ] || refuse "checkout is on '${branch:-detached HEAD}', not main"
  [ -z "$(git status --porcelain --untracked-files=no)" ] ||
    refuse "tracked files are modified: $(git status --porcelain --untracked-files=no | tr '\n' ' ')"
  command -v sqlite3 >/dev/null || refuse "sqlite3 CLI not installed (apt install sqlite3); no cp fallback"
  git fetch --quiet origin main || refuse "git fetch origin main failed"

  if [ -n "$want" ]; then
    TO="$(git rev-parse --verify --quiet "$want^{commit}")" || refuse "unknown commit: $want"
  else
    TO="$(git rev-parse --verify origin/main)"
  fi
  git merge-base --is-ancestor "$TO" origin/main || refuse "$TO is not on origin/main"
  git merge-base --is-ancestor HEAD "$TO" ||
    refuse "$TO is not ahead of HEAD $FROM (this script only moves forward; roll back via snapshot)"

  # ---- Nothing to do ----
  if [ "$TO" = "$FROM" ] && [ "$(built_commit)" = "$TO" ] && [ "$force" -eq 0 ]; then
    log "Already at ${TO:0:7} and built; checking health only"
    if wait_healthy "$TO"; then STATUS=noop; exit 0; fi
    report_failure
    exit 1
  fi

  # ---- Deploy (any failure from here is exit 1) ----
  CHANGED=1
  log "Deploying ${FROM:0:7} -> ${TO:0:7}"
  backup_db
  git merge --ff-only --quiet "$TO"
  log "Installing dependencies (scripts disabled)"
  npm ci --ignore-scripts --no-audit --no-fund
  log "Building native packages: ${NATIVE_PKGS[*]}"
  npm rebuild "${NATIVE_PKGS[@]}"
  log "Building"
  npm run build
  printf '{"commit":"%s","builtAt":"%s"}\n' "$TO" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$REPO/build-info.json.tmp"
  mv -f "$REPO/build-info.json.tmp" "$REPO/build-info.json"
  log "Restarting $APP"
  systemctl restart "$APP"

  if wait_healthy "$TO"; then
    STATUS=ok
    exit 0
  fi
  report_failure
  exit 1
}

trap finish EXIT
# main always exits; the brace group makes bash parse the whole line before running it.
# shellcheck disable=SC2317
{ main "$@"; exit; }
