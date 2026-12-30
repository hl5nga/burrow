#!/bin/sh
# burrow-statusline-version: 3
# Burrow: Claude Code runs this as its status line and pipes it a JSON blob on
# stdin, which includes the account's rate-limit usage and the session's model.
# Keep the latest blob so Burrow can show the 5-hour and weekly percentages,
# and (inside tmux) the model of each window. Prints nothing of its own; a
# status line that was set up before Burrow's keeps running and showing.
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
# The status line that was there before (its command is kept in statusline-next)
# gets the same input. The file is opened here because $t is moved away below.
exec 3< "$t"
# A session reports no limits until its first answer (a window just opened), so
# it must not wipe the numbers another session saved.
if grep -q '"rate_limits"' "$t" || ! grep -q '"rate_limits"' "$d/usage.json" 2>/dev/null; then
  mv "$t" "$d/usage.json"
else
  rm -f "$t"
fi
if [ -z "$BURROW_STATUSLINE_CHAINED" ] && [ -s "$d/statusline-next" ]; then
  BURROW_STATUSLINE_CHAINED=1 sh -c "$(cat "$d/statusline-next")" <&3
fi
exit 0
