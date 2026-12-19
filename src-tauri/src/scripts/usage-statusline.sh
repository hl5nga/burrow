#!/bin/sh
# burrow-statusline-version: 2
# Burrow: Claude Code runs this as its status line and pipes it a JSON blob on
# stdin, which includes the account's rate-limit usage and the session's model.
# Keep the latest blob so Burrow can show the 5-hour and weekly percentages,
# and (inside tmux) the model of each window. Prints nothing, so Claude Code
# shows no status line of its own.
d="$HOME/.burrow"
umask 077
mkdir -p "$d" 2>/dev/null
t="$d/usage.json.$$"
cat > "$t" || { rm -f "$t"; exit 0; }
# A copy per tmux pane ("%7" -> panes/7.json), read by the agent dashboard.
p=${TMUX_PANE#%}
case "$p" in
  ''|*[!0-9]*) ;;
  *)
    if mkdir -p "$d/panes" 2>/dev/null && cp "$t" "$d/panes/$p.json.$$" 2>/dev/null; then
      mv "$d/panes/$p.json.$$" "$d/panes/$p.json"
      find "$d/panes" -name '*.json' -mtime +7 -exec rm -f {} + 2>/dev/null
    fi
    ;;
esac
mv "$t" "$d/usage.json"
exit 0
