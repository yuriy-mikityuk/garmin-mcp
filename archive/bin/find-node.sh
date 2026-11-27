# Sourced by the other scripts in this folder. Sets NODE to a Node 24 or newer
# (built-in SQLite, TypeScript without a build step), or leaves it empty.
# The system default on this Mac is Node 20, which cannot run the archive.
NODE=""
for candidate in "$HOME"/.nvm/versions/node/v2[4-9].*/bin/node /opt/homebrew/opt/node@24/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
	[ -x "$candidate" ] || continue
	major="$("$candidate" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
	if [ "$major" -ge 24 ] 2>/dev/null; then
		NODE="$candidate"
		break
	fi
done
