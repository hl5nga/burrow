//! Claude Code's subscription usage (5-hour and weekly limits) for the top chip.
//!
//! The only supported source is Claude Code's status-line command, which is
//! piped a JSON blob containing `rate_limits`. "Install" points that setting
//! at a tiny script that keeps the latest blob in `~/.burrow/usage.json`; the
//! app then reads the file — locally, or over the SSH side channel. A status
//! line someone else set up is kept: the script runs it with the same input.

use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};

use crate::remote;
use crate::store::Store;

const STATUSLINE_SCRIPT: &str = include_str!("scripts/usage-statusline.sh");
const READ_SCRIPT: &str = include_str!("scripts/usage-read.sh");
const MARKER: &str = "usage-statusline.sh";
const STATUSLINE_COMMAND: &str = "sh \"$HOME/.burrow/usage-statusline.sh\"";

#[derive(Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    /// 0–100 (can exceed 100 behind a spend-limited gateway).
    pub percent: f64,
    /// Unix seconds when this window resets.
    pub resets_at: Option<i64>,
}

#[derive(Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSample {
    /// The status-line hook is set up on that host.
    pub installed: bool,
    /// Seconds since Claude Code last refreshed the numbers.
    pub age_secs: Option<i64>,
    pub five_hour: Option<Window>,
    pub seven_day: Option<Window>,
    /// The hook wrote data, but without rate limits (API-key login).
    pub no_limits: bool,
    /// Which generation of the status-line script is on that host (1 = the first, usage only).
    pub script_version: u32,
}

/// The generation of `usage-statusline.sh` this build ships.
#[allow(dead_code)] // the frontend compares against this number
pub const SCRIPT_VERSION: u32 = 3;

fn window(v: &Value) -> Option<Window> {
    let percent = v.get("used_percentage")?.as_f64()?;
    Some(Window {
        percent,
        resets_at: v.get("resets_at").and_then(Value::as_i64),
    })
}

fn parse(out: &str) -> UsageSample {
    let mut sample = UsageSample::default();
    let (mut now, mut mtime) = (None, None);
    for line in out.lines() {
        let Some((key, value)) = line
            .trim()
            .strip_prefix("burrow:")
            .and_then(|l| l.split_once(':'))
        else {
            continue;
        };
        match key {
            "installed" => sample.installed = value == "1",
            "version" => sample.script_version = value.parse().unwrap_or(1),
            "now" => now = value.parse::<i64>().ok(),
            "mtime" => mtime = value.parse::<i64>().ok(),
            "json" => {
                if let Ok(json) = serde_json::from_str::<Value>(value) {
                    match json.get("rate_limits") {
                        Some(limits) => {
                            sample.five_hour = limits.get("five_hour").and_then(window);
                            sample.seven_day = limits.get("seven_day").and_then(window);
                        }
                        None => sample.no_limits = true,
                    }
                }
            }
            _ => {}
        }
    }
    // Numbers kept from before a reset say nothing about the new window.
    if let Some(now) = now {
        for window in [&mut sample.five_hour, &mut sample.seven_day] {
            if window
                .as_ref()
                .is_some_and(|w| w.resets_at.is_some_and(|at| at <= now))
            {
                *window = None;
            }
        }
    }
    if let (Some(now), Some(mtime)) = (now, mtime) {
        sample.age_secs = Some((now - mtime).max(0));
    }
    sample
}

fn run_local(script: &str) -> Result<String, String> {
    let mut child = Command::new("/bin/sh")
        .arg("-s")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    child
        .stdin
        .take()
        .ok_or("no stdin")?
        .write_all(script.as_bytes())
        .map_err(|e| e.to_string())?;
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Runs `script` on this Mac (profile_id None) or the profile's host.
fn run(store: &Store, profile_id: &Option<String>, script: &str) -> Result<String, String> {
    match profile_id {
        None => run_local(script),
        Some(id) => {
            let profile = remote::load_profile(store, id)?;
            // Reading is quick; installing and removing scripts run the same way.
            remote::side_command(
                store,
                &profile,
                "sh -s",
                Some(script.as_bytes()),
                remote::ACTION_LIMIT,
            )
        }
    }
}

#[tauri::command(async)]
pub fn usage_sample(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
) -> Result<UsageSample, String> {
    Ok(parse(&run(&store, &profile_id, READ_SCRIPT)?))
}

/// What happens to the command kept in `~/.burrow/statusline-next`.
#[derive(Debug, PartialEq)]
enum Chain {
    /// There was no status line: nothing to run after ours.
    Clear,
    /// Ours is already set: what was saved then still stands.
    Keep,
    /// Someone else's command, to run after ours.
    Save(String),
}

fn is_ours(command: &str) -> bool {
    command.contains(MARKER)
}

fn parse_settings(existing: &str) -> Result<Value, String> {
    if existing.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(existing).map_err(|e| format!("settings.json을 읽을 수 없습니다: {e}"))
}

fn to_settings(root: &Value) -> Result<String, String> {
    serde_json::to_string_pretty(root)
        .map(|s| s + "\n")
        .map_err(|e| e.to_string())
}

/// `settings.json` with Burrow's `statusLine`, and what to do with the one that
/// was there. Its other fields (padding and such) stay.
fn with_statusline(existing: &str) -> Result<(String, Chain), String> {
    let mut root = parse_settings(existing)?;
    let obj = root
        .as_object_mut()
        .ok_or("settings.json이 JSON 객체가 아닙니다")?;
    let chain = match obj.get("statusLine") {
        None | Some(Value::Null) => Chain::Clear,
        Some(current) => match current.get("command").and_then(Value::as_str) {
            Some(command) if is_ours(command) => Chain::Keep,
            Some(command) => Chain::Save(command.to_string()),
            // Not a command we could run afterwards, so it isn't replaced.
            None => return Err("이미 다른 statusLine 설정이 있어 덮어쓰지 않았습니다".into()),
        },
    };
    let line = obj.entry("statusLine").or_insert_with(|| json!({}));
    if !line.is_object() {
        *line = json!({});
    }
    line["type"] = json!("command");
    line["command"] = json!(STATUSLINE_COMMAND);
    Ok((to_settings(&root)?, chain))
}

/// `settings.json` with Burrow's `statusLine` taken out: the earlier command
/// comes back if there was one. A status line that isn't ours is left alone.
fn without_statusline(existing: &str, earlier: Option<&str>) -> Result<String, String> {
    let mut root = parse_settings(existing)?;
    if let Some(obj) = root.as_object_mut() {
        let ours = obj
            .get("statusLine")
            .and_then(|s| s.get("command"))
            .and_then(Value::as_str)
            .is_some_and(is_ours);
        match earlier {
            Some(command) if ours => obj["statusLine"]["command"] = json!(command),
            None if ours => {
                obj.remove("statusLine");
            }
            _ => {}
        }
    }
    to_settings(&root)
}

/// Writes the status-line script and the command it runs afterwards.
fn install_script(chain: &Chain) -> String {
    let next = match chain {
        Chain::Clear => "rm -f \"$d/statusline-next\"\n".to_string(),
        Chain::Keep => String::new(),
        Chain::Save(command) => format!(
            "cat > \"$d/statusline-next\" <<'BURROW_NEXT_EOF'\n{command}\nBURROW_NEXT_EOF\n"
        ),
    };
    format!(
        "set -e; d=\"$HOME/.burrow\"; mkdir -p \"$d\"; chmod 700 \"$d\"\n\
         cat > \"$d/usage-statusline.sh\" <<'BURROW_USAGE_EOF'\n{STATUSLINE_SCRIPT}BURROW_USAGE_EOF\n\
         chmod 755 \"$d/usage-statusline.sh\"\n{next}"
    )
}

/// The command saved at install time, after a marker line: login banners can
/// precede the output on some hosts.
fn read_earlier(store: &Store, profile_id: &Option<String>) -> Result<Option<String>, String> {
    let out = run(
        store,
        profile_id,
        "echo burrow:next; cat \"$HOME/.burrow/statusline-next\" 2>/dev/null; true",
    )?;
    Ok(out
        .split_once("burrow:next\n")
        .map(|(_, command)| command.trim_end_matches('\n').to_string())
        .filter(|command| !command.is_empty()))
}

const SETTINGS_PATH: &str = "$HOME/.claude/settings.json";

/// Reads the host's settings.json ("" if none), so it can be merged here.
fn read_settings(store: &Store, profile_id: &Option<String>) -> Result<String, String> {
    let out = run(
        store,
        profile_id,
        &format!("cat \"{SETTINGS_PATH}\" 2>/dev/null; true"),
    )?;
    // Login banners can precede the file on some hosts; the file starts at "{".
    Ok(match out.find('{') {
        Some(i) => out[i..].to_string(),
        None => String::new(),
    })
}

fn write_settings(store: &Store, profile_id: &Option<String>, body: &str) -> Result<(), String> {
    let script = format!(
        "set -e; mkdir -p \"$HOME/.claude\"; f=\"{SETTINGS_PATH}\"; \
         [ -f \"$f\" ] && cp -p \"$f\" \"$f.burrow-backup\"; \
         cat > \"$f.burrow-tmp\" <<'BURROW_SETTINGS_EOF'\n{body}BURROW_SETTINGS_EOF\n\
         mv \"$f.burrow-tmp\" \"$f\"\n"
    );
    run(store, profile_id, &script).map(|_| ())
}

#[tauri::command(async)]
pub fn usage_install(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
) -> Result<(), String> {
    // Check the settings first: nothing is written if the merge is refused.
    let (merged, chain) = with_statusline(&read_settings(&store, &profile_id)?)?;
    run(&store, &profile_id, &install_script(&chain))?;
    write_settings(&store, &profile_id, &merged)
}

/// Rewrites only the script file of an already installed hook (settings.json is
/// not touched), so hosts set up by an older Burrow gain newer features.
#[tauri::command(async)]
pub fn usage_upgrade_script(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
) -> Result<(), String> {
    let script = format!(
        "d=\"$HOME/.burrow\"; [ -f \"$d/usage-statusline.sh\" ] || exit 0; \
         cat > \"$d/usage-statusline.sh.new\" <<'BURROW_USAGE_EOF'\n{}BURROW_USAGE_EOF\n\
         chmod 755 \"$d/usage-statusline.sh.new\" && mv \"$d/usage-statusline.sh.new\" \"$d/usage-statusline.sh\"\n",
        STATUSLINE_SCRIPT
    );
    run(&store, &profile_id, &script).map(|_| ())
}

#[tauri::command(async)]
pub fn usage_uninstall(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
) -> Result<(), String> {
    let existing = read_settings(&store, &profile_id)?;
    if !existing.trim().is_empty() {
        let earlier = read_earlier(&store, &profile_id)?;
        let restored = without_statusline(&existing, earlier.as_deref())?;
        write_settings(&store, &profile_id, &restored)?;
    }
    run(
        &store,
        &profile_id,
        "cd \"$HOME/.burrow\" 2>/dev/null && rm -f usage-statusline.sh usage.json statusline-next; true",
    )
    .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rate_limits_and_age() {
        let out = "Last login: x\nburrow:installed:1\nburrow:now:1000\nburrow:mtime:940\n\
            burrow:json:{\"cost\":{},\"rate_limits\":{\"five_hour\":{\"used_percentage\":23.5,\"resets_at\":1738425600},\"seven_day\":{\"used_percentage\":41.2,\"resets_at\":1738857600}}}\n";
        let s = parse(out);
        assert!(s.installed && !s.no_limits);
        assert_eq!(s.age_secs, Some(60));
        assert_eq!(
            s.five_hour,
            Some(Window {
                percent: 23.5,
                resets_at: Some(1738425600)
            })
        );
        assert_eq!(s.seven_day.unwrap().percent, 41.2);
    }

    #[test]
    fn api_key_login_has_no_limits() {
        let s =
            parse("burrow:installed:1\nburrow:now:5\nburrow:mtime:5\nburrow:json:{\"cost\":{}}\n");
        assert!(s.no_limits && s.five_hour.is_none());
        assert!(!parse("burrow:installed:0\nburrow:now:5\n").installed);
    }

    #[test]
    fn install_adds_statusline_and_keeps_other_settings() {
        let (out, chain) = with_statusline("{\"model\":\"opus\"}").unwrap();
        assert_eq!(chain, Chain::Clear);
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["model"], "opus");
        assert_eq!(v["statusLine"]["command"], STATUSLINE_COMMAND);
        // Again over our own entry, and over an empty file.
        assert_eq!(with_statusline(&out).unwrap().1, Chain::Keep);
        assert!(with_statusline("").is_ok());
    }

    #[test]
    fn install_keeps_someone_elses_statusline_running() {
        let theirs =
            "{\"statusLine\":{\"type\":\"command\",\"command\":\"~/my.sh\",\"padding\":2}}";
        let (out, chain) = with_statusline(theirs).unwrap();
        assert_eq!(chain, Chain::Save("~/my.sh".into()));
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["statusLine"]["command"], STATUSLINE_COMMAND);
        assert_eq!(v["statusLine"]["padding"], 2);
        // Uninstall puts theirs back...
        let back: Value =
            serde_json::from_str(&without_statusline(&out, Some("~/my.sh")).unwrap()).unwrap();
        assert_eq!(back, serde_json::from_str::<Value>(theirs).unwrap());
        // ...and leaves it alone if ours is no longer the one set.
        let v: Value =
            serde_json::from_str(&without_statusline(theirs, Some("other")).unwrap()).unwrap();
        assert_eq!(v["statusLine"]["command"], "~/my.sh");
        // A status line that isn't a command can't be run afterwards.
        assert!(with_statusline("{\"statusLine\":{\"type\":\"static\"}}").is_err());
    }

    #[test]
    fn uninstall_removes_only_ours() {
        let (ours, _) = with_statusline("{\"model\":\"opus\"}").unwrap();
        let v: Value = serde_json::from_str(&without_statusline(&ours, None).unwrap()).unwrap();
        assert!(v.get("statusLine").is_none());
        assert_eq!(v["model"], "opus");
    }

    /// Runs `script` with `home` as HOME and `input` on stdin; returns stdout.
    fn sh(home: &std::path::Path, script: &str, input: &str) -> String {
        let mut child = Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .env("HOME", home)
            .env_remove("TMUX_PANE")
            .env_remove("BURROW_STATUSLINE_CHAINED")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
        String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap()
    }

    #[test]
    fn installed_script_feeds_the_earlier_command_and_keeps_known_limits() {
        let home = std::env::temp_dir().join(format!("burrow-chain-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        // Quotes and variables in the earlier command must survive being saved.
        let earlier = r#"printf 'seen %s:' "${HOME##*/burrow-}"; cat"#;
        sh(&home, &install_script(&Chain::Save(earlier.into())), "");
        let script = home.join(".burrow/usage-statusline.sh");
        let script = std::fs::read_to_string(script).unwrap();
        assert_eq!(script, STATUSLINE_SCRIPT);

        let saved = || std::fs::read_to_string(home.join(".burrow/usage.json")).unwrap();
        let limits = "{\"rate_limits\":{}}";
        let out = sh(&home, &script, limits);
        assert!(
            out.starts_with("seen chain-test-") && out.ends_with(limits),
            "{out}"
        );
        assert_eq!(saved(), limits);
        // A session with no limits yet still reaches the earlier command, but
        // doesn't wipe the saved numbers.
        let out = sh(&home, &script, "{\"cost\":{}}");
        assert!(out.ends_with("{\"cost\":{}}"), "{out}");
        assert_eq!(saved(), limits);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn limits_past_their_reset_are_dropped() {
        let s = parse(
            "burrow:now:100\nburrow:json:{\"rate_limits\":{\"five_hour\":{\"used_percentage\":9,\"resets_at\":100},\"seven_day\":{\"used_percentage\":8,\"resets_at\":101}}}\n",
        );
        assert!(s.five_hour.is_none() && !s.no_limits);
        assert_eq!(s.seven_day.unwrap().percent, 8.0);
    }

    #[test]
    fn status_script_keeps_a_copy_per_tmux_pane() {
        // (TMUX_PANE, whether a per-pane copy is expected)
        for (n, (pane, expect)) in [("%7", true), ("", false), ("%x", false)]
            .iter()
            .enumerate()
        {
            let home =
                std::env::temp_dir().join(format!("burrow-pane-test-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&home);
            std::fs::create_dir_all(&home).unwrap();
            let mut child = Command::new("/bin/sh")
                .arg("-c")
                .arg(STATUSLINE_SCRIPT)
                .env("HOME", &home)
                .env("TMUX_PANE", pane)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(b"{\"model\":{\"display_name\":\"Opus\"}}")
                .unwrap();
            child.wait_with_output().unwrap();
            assert!(home.join(".burrow/usage.json").exists());
            let copy = home.join(".burrow/panes/7.json");
            assert_eq!(copy.exists(), *expect, "TMUX_PANE={pane:?}");
            if *expect {
                assert_eq!(
                    std::fs::read_to_string(&copy).unwrap(),
                    "{\"model\":{\"display_name\":\"Opus\"}}"
                );
            } else {
                assert!(!home.join(".burrow/panes").exists());
            }
            let _ = std::fs::remove_dir_all(&home);
        }
    }

    #[test]
    fn script_version_matches_the_shipped_script() {
        let line = format!("# burrow-statusline-version: {SCRIPT_VERSION}");
        assert!(STATUSLINE_SCRIPT.lines().any(|l| l == line));
        assert_eq!(parse("burrow:version:2\n").script_version, 2);
        assert_eq!(parse("burrow:installed:1\n").script_version, 0);
    }

    #[test]
    fn status_script_stores_stdin_atomically() {
        let home = std::env::temp_dir().join(format!("burrow-usage-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let mut child = Command::new("/bin/sh")
            .arg("-c")
            .arg(STATUSLINE_SCRIPT)
            .env("HOME", &home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"{\"rate_limits\":{}}")
            .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.stdout.is_empty());
        let saved = std::fs::read_to_string(home.join(".burrow/usage.json")).unwrap();
        assert_eq!(saved, "{\"rate_limits\":{}}");
        let _ = std::fs::remove_dir_all(&home);
    }
}
