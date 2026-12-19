# Lists every tmux pane on the host with the bottom of its screen, for the
# agent dashboard. Read-only: nothing inside the panes or tmux.conf changes.
# Non-interactive ssh lacks Homebrew's PATH, so look there as well.
T=$(command -v tmux 2>/dev/null)
[ -n "$T" ] || for d in /opt/homebrew/bin /usr/local/bin; do [ -x "$d/tmux" ] && T=$d/tmux && break; done
[ -n "$T" ] || { echo burrow:no-tmux; exit 0; }
# tmux turns tabs in -F output into "_", so: fixed space-separated fields, then
# the command, window name and session name (any may contain spaces) joined
# by a marker that's most unlikely to appear in a name someone actually picked.
panes=$("$T" list-panes -a -F 'burrow:pane #{pane_id} #{window_index} #{pane_index} #{pane_active} #{window_active} #{pane_current_command}::burrow::#{window_name}::burrow::#{session_name}' 2>/dev/null) || { echo burrow:no-server; exit 0; }
printf '%s\n' "$panes"
printf '%s\n' "$panes" | cut -d' ' -f2 | while read -r id; do
  # The model Claude Code reported for this pane (see usage-statusline.sh), with its age in seconds.
  f="$HOME/.burrow/panes/${id#%}.json"
  if [ -f "$f" ]; then
    m=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null)
    echo "burrow:meta $id $(( $(date +%s) - ${m:-0} )) $(tr -d '\n' < "$f")"
  fi
  # The git branch of the pane's folder (a short commit id when detached).
  d=$("$T" display-message -p -t "$id" '#{pane_current_path}' 2>/dev/null)
  if [ -n "$d" ] && command -v git >/dev/null 2>&1; then
    b=$(git -C "$d" symbolic-ref --short -q HEAD 2>/dev/null || git -C "$d" rev-parse --short HEAD 2>/dev/null)
    [ -n "$b" ] && echo "burrow:git $id $b"
  fi
  echo "burrow:capture $id"
  "$T" capture-pane -p -J -t "$id" -S -30 2>/dev/null | sed 's/^/|/'
done
