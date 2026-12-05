#!/bin/sh
# The hourly job (launchd, a few minutes past every hour): a small sync of the day's data, so a new night or workout
# arrives within the hour, then the dashboard, then the dashboard to the server when that is set up.
# The big daily run (bin/sync.sh at 11:30) keeps working through the backlog; the two never run at
# once (the archive's lock), and this one stays clear of :30. Everything goes to data/logs/hourly.log;
# no notifications: the page itself says when the archive is out of date.
set -u
umask 077

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/../.env"
LOG_DIR="$ROOT/data/logs"
LOG="$LOG_DIR/hourly.log"
mkdir -p "$LOG_DIR"
# Keep the log to its last 20,000 lines (about a month).
if [ -f "$LOG" ] && [ "$(wc -l <"$LOG")" -gt 20000 ]; then
	tail -n 15000 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi
echo "$(date '+%F %T') hourly run" >>"$LOG"

. "$ROOT/bin/find-node.sh"
if [ -z "$NODE" ]; then
	echo "$(date '+%F %T') no Node 24 or newer found; nothing done" >>"$LOG"
	exit 3
fi

# A Mac that has just woken may not have the network yet. Without it the page is still made
# (from what the archive has) but nothing is fetched or sent.
online=yes
tries=0
until /usr/bin/nc -z -G 5 personal.connectapi.garmin.com 443 >/dev/null 2>&1; do
	tries=$((tries + 1))
	if [ "$tries" -ge 4 ]; then
		online=no
		break
	fi
	sleep 15
done

if [ "$online" = no ]; then
	echo "$(date '+%F %T') no connection to Garmin after about a minute; no sync, the page is made from what the archive has" >>"$LOG"
elif [ ! -r "$ENV_FILE" ]; then
	echo "$(date '+%F %T') $ENV_FILE is missing or unreadable; no sync" >>"$LOG"
else
	# Only what a new night or workout brings, and the morning's Body Battery (daily_extra); the backlog
	# is the daily run's. A run limited with --only is not a complete sync: the page's "out of date"
	# warning rests on the daily run, though a later good hourly run mends an hourly run that failed.
	/usr/bin/caffeinate -i "$NODE" --env-file="$ENV_FILE" --experimental-strip-types --no-warnings "$ROOT/src/cli.ts" sync --budget 40 \
		--only activity_list,daily_summary,sleep,hrv_summary,vo2max,body_battery,daily_extra,activity_files,activity_details >>"$LOG" 2>&1 || {
		code=$?
		echo "$(date '+%F %T') sync ended with exit code $code" >>"$LOG"
	}
fi

flags=""
[ "$online" = yes ] || flags="--offline"
# shellcheck disable=SC2086
"$NODE" --env-file-if-exists="$ENV_FILE" --experimental-strip-types --no-warnings "$ROOT/src/cli.ts" dashboard $flags >>"$LOG" 2>&1 || {
	echo "$(date '+%F %T') the dashboard could not be made; nothing sent" >>"$LOG"
	exit 1
}
[ "$online" = yes ] || exit 0
"$ROOT/bin/publish-dashboard.sh" >>"$LOG" 2>&1
