#!/bin/sh
# Entry point for the daily run (launchd); also fine by hand when the output should go to the log:
#   archive/bin/sync.sh                the daily sync, up to 400 requests
#   archive/bin/sync.sh --budget 950   a bigger catch-up (950 in one run is the most that was tried)
#   archive/bin/sync.sh --once-a-day   what launchd runs, at 11:30, 15:30 and at login: nothing to do
#                                      once a complete sync has gone well today
# Do not use the garmin MCP tools heavily while it runs: they share the same key.
#
# Finds a Node that can run the archive, runs the sync with the key from the
# project's .env, then the copy on another disk when one is set up, appends the
# output to data/logs/sync.log, and shows a macOS notification when the run
# could not do its job. Nothing here prints the key.
set -u
umask 077

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/../.env"
LOG_DIR="$ROOT/data/logs"
LOG="$LOG_DIR/sync.log"
mkdir -p "$LOG_DIR"

notify() {
	/usr/bin/osascript -e "display notification \"$1\" with title \"Архив Garmin\"" >/dev/null 2>&1 || true
}

. "$ROOT/bin/find-node.sh"
if [ -z "$NODE" ]; then
	echo "$(date '+%F %T') no Node 24 or newer found; sync not started" >>"$LOG"
	notify "Не найден Node 24, синхронизация не запущена"
	exit 3
fi
if [ ! -r "$ENV_FILE" ]; then
	echo "$(date '+%F %T') $ENV_FILE is missing or unreadable; sync not started" >>"$LOG"
	notify "Не найден файл .env с ключом, синхронизация не запущена"
	exit 3
fi

# When the Mac has just woken up, launchd can start the job before the network is back.
# Wait for it instead of reporting a failure; if it does not come, the next run catches up.
HOST="personal.connectapi.garmin.com"
tries=0
until /usr/bin/nc -z -G 5 "$HOST" 443 >/dev/null 2>&1; do
	tries=$((tries + 1))
	if [ "$tries" -ge 8 ]; then
		echo "$(date '+%F %T') no connection to $HOST after about two minutes; nothing done this time" >>"$LOG"
		exit 0
	fi
	sleep 15
done

# caffeinate keeps the Mac from going back to sleep for the few minutes the run takes.
/usr/bin/caffeinate -i "$NODE" --env-file="$ENV_FILE" --experimental-strip-types --no-warnings "$ROOT/src/cli.ts" sync --wait 900 "$@" >>"$LOG" 2>&1
code=$?
case "$code" in
	0) ;;
	2) notify "Garmin отклонил ключ или он не задан. Архив не обновляется." ;;
	*) notify "Часть синхронизации не удалась, подробности в sync.log" ;;
esac

# Then the copy on another disk, when one is set up (bin/archive backup <folder>): made when the
# disk is connected, skipped when it is not. It needs no key. Its own trouble, or a disk away for a
# week, is a notification of its own; the exit code stays the sync's.
/usr/bin/caffeinate -i "$NODE" --experimental-strip-types --no-warnings "$ROOT/src/cli.ts" backup >>"$LOG" 2>&1 ||
	notify "Копия архива на другом диске не обновилась, подробности в sync.log"
exit "$code"
