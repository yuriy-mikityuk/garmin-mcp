#!/bin/sh
# Sends data/dashboard.html to the server that shows it behind a password (the /health/ page of the
# owner's site). Where it goes comes from the project's .env:
#   HEALTH_UPLOAD=health-upload@example.org     the server's upload user
#   HEALTH_UPLOAD_KEY=~/.ssh/health_upload      a key the server lets do one thing only: replace the page
# The server takes the page on stdin through a forced command (see the site's deploy/health-setup.sh),
# so this key cannot open a shell there. Nothing is set up: nothing is sent, exit 0.
set -u
ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/../.env"
PAGE="${1:-$ROOT/data/dashboard.html}"
# Only these two lines of .env are read; the keys in it are never loaded here.
# Read like node --env-file reads it: "export ", spaces around "=", a CR at the end, a " # comment" and quotes are not part of the value.
value() { [ -r "$ENV_FILE" ] && sed -n "s/^\(export[[:space:]]\{1,\}\)\{0,1\}$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -1 | sed -e 's/\r$//' -e 's/[[:space:]]*$//' -e 's/[[:space:]]#.*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"; }
TARGET="$(value HEALTH_UPLOAD)"
KEY="$(value HEALTH_UPLOAD_KEY)"
case "$KEY" in "~/"*) KEY="$HOME/${KEY#\~/}" ;; esac
if [ -z "$TARGET" ] || [ -z "$KEY" ]; then
	echo "publish: HEALTH_UPLOAD and HEALTH_UPLOAD_KEY are not set in .env; nothing sent"
	exit 0
fi
if [ ! -s "$PAGE" ]; then
	echo "publish: there is no page at $PAGE; run bin/archive dashboard first" >&2
	exit 1
fi
# ControlMaster/ControlPath off: a master connection to the same host from ~/.ssh/config (as root, say)
# must not carry this session, or the page would go to that account's shell instead of the forced command.
/usr/bin/ssh -i "$KEY" -o IdentitiesOnly=yes -o ControlMaster=no -o ControlPath=none -o ForwardAgent=no -o ClearAllForwardings=yes -o PermitLocalCommand=no -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=2 \
	-T "$TARGET" <"$PAGE"
code=$?
[ "$code" -eq 0 ] || echo "publish: the upload failed (ssh exit code $code)" >&2
exit "$code"
