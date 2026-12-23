# Lists every tmux pane on the host with the bottom of its screen, for the
# agent dashboard. Read-only: nothing inside the panes or tmux.conf changes.
# This runs every few seconds, so it starts as few processes as it can.
# Non-interactive ssh lacks Homebrew's PATH, so look there as well.
T=$(command -v tmux 2>/dev/null)
[ -n "$T" ] || for d in /opt/homebrew/bin /usr/local/bin; do [ -x "$d/tmux" ] && T=$d/tmux && break; done
[ -n "$T" ] || { echo burrow:no-tmux; exit 0; }
NL='
'
sep='::burrow-path::'
# tmux turns tabs in -F output into "_", so: fixed space-separated fields, then
# the command, window name and session name (any may contain spaces) joined
# by a marker that's most unlikely to appear in a name someone actually picked.
# -u: non-interactive ssh has no locale, and tmux would print "_" for Hangul.
panes=$("$T" -u list-panes -a -F "burrow:pane #{pane_id} #{window_index} #{pane_index} #{pane_active} #{window_active} #{pane_current_command}::burrow::#{window_name}::burrow::#{session_name}$sep#{pane_current_path}" 2>/dev/null) || { echo burrow:no-server; exit 0; }

# Sets $branch for a folder (a short commit id when detached), by reading
# .git/HEAD here instead of starting git for every pane.
branch_of() {
  branch= g= d=$1
  while [ -n "$d" ]; do
    if [ -d "$d/.git" ]; then g=$d/.git; break; fi
    # A worktree or submodule: .git is a file that says where its data is.
    if [ -f "$d/.git" ]; then
      l=; IFS= read -r l < "$d/.git"
      g=${l#gitdir: }
      case $g in /*) ;; *) g=$d/$g ;; esac
      break
    fi
    d=${d%/*}
  done
  [ -n "$g" ] && [ -r "$g/HEAD" ] || return 0
  head=; IFS= read -r head < "$g/HEAD"
  case $head in
    'ref: refs/heads/.invalid')
      # A reftable repository: only git itself can read it.
      branch=$(git -C "$1" symbolic-ref --short -q HEAD 2>/dev/null) ;;
    'ref: refs/heads/'*) branch=${head#ref: refs/heads/} ;;
    'ref: '*) ;;
    ?*) branch=$(printf '%.7s' "$head") ;;
  esac
}

# Age of the model data each pane's status line left (see usage-statusline.sh).
mt=$(stat -c '%n %Y' "$HOME"/.burrow/panes/*.json 2>/dev/null || stat -f '%N %m' "$HOME"/.burrow/panes/*.json 2>/dev/null)
[ -z "$mt" ] || now=$(date +%s)

while IFS= read -r line; do
  case $line in 'burrow:pane '*) printf '%s\n' "${line%%$sep*}" ;; esac
done <<PANES
$panes
PANES

ids=
while IFS= read -r line; do
  case $line in 'burrow:pane '*) ;; *) continue ;; esac
  id=${line#burrow:pane }
  id=${id%% *}
  ids="$ids $id"
  k=${id#%}
  case $mt in
    *"/$k.json "*)
      m=${mt#*"/$k.json "}
      m=${m%%"$NL"*}
      json= l=
      while IFS= read -r l || [ -n "$l" ]; do json=$json$l; done < "$HOME/.burrow/panes/$k.json"
      printf 'burrow:meta %s %s %s\n' "$id" "$((now - m))" "$json"
      ;;
  esac
  branch_of "${line#*$sep}"
  [ -z "$branch" ] || printf 'burrow:git %s %s\n' "$id" "$branch"
done <<PANES
$panes
PANES

# Every screen in one tmux call. The marker carries this shell's pid, so
# nothing on a screen can pass for the start of another pane.
mark="@@burrow-$$"
set --
for id in $ids; do
  set -- "$@" display-message -p -t "$id" "$mark #{pane_id}" ';' capture-pane -p -J -t "$id" -S -30 ';'
done
if screens=$("$T" -u "$@" 2>/dev/null); then
  printf '%s\n' "$screens" | sed -e "s/^$mark /burrow:capture /" -e t -e 's/^/|/'
else
  # A pane closed in between, which stops tmux's command list: one at a time.
  for id in $ids; do
    echo "burrow:capture $id"
    "$T" -u capture-pane -p -J -t "$id" -S -30 2>/dev/null | sed 's/^/|/'
  done
fi
