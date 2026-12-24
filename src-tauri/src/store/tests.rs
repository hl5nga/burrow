use super::*;
use std::os::unix::fs::MetadataExt;
use std::sync::atomic::AtomicU32;

static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

struct TempRoot(PathBuf);

impl TempRoot {
    fn new() -> Self {
        let n = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("burrow-store-test-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        Self(dir)
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn sample_command(i: usize) -> Command {
    Command {
        id: format!("cmd-{i}"),
        name: format!("배포 {i}"),
        command: format!("npm run deploy -- --target {i}"),
        description: "프로덕션 배포".repeat(20),
        kind: CommandType::SshProfile,
        ssh_host: Some("home-laptop.tailnet.ts.net".into()),
        ssh_user: Some("felix".into()),
        ssh_port: Some(22222),
        tmux_session: Some("burrow".into()),
        transport: Transport::Mosh,
        vpn_pre_connect: Some("tailscale up".into()),
        vpn_post_disconnect: Some("tailscale down".into()),
        home_networks: vec![HomeNetwork {
            gateway_mac: "3c:52:a1:00:0e:09".into(),
            name: "집".into(),
        }],
    }
}

#[test]
fn missing_files_are_created_with_defaults_and_presets() {
    let root = TempRoot::new();
    let store = Store::open(root.0.clone()).unwrap();

    assert_eq!(store.load::<ConfigFile>().promotion_threshold, 3);
    assert_eq!(
        store.load::<GuardrailsFile>().rules,
        GuardrailsFile::default().rules
    );
    assert_eq!(store.load::<SecretsPatternsFile>().patterns.len(), 5);
    assert_eq!(
        store.load::<KeybindingsFile>().bindings,
        KeybindingsFile::default().bindings
    );
    assert!(KeybindingsFile::default().bindings.len() >= 18);
    assert!(store.load::<CommandsFile>().commands.is_empty());
    assert!(store.stats().hosts.contains_key("local"));

    for name in [
        "commands.json",
        "config.json",
        "guardrails.json",
        "secrets-patterns.json",
        "keybindings.json",
        "stats.json",
    ] {
        let text = fs::read_to_string(root.0.join(name)).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["version"], CURRENT_VERSION, "{name}");
    }
    assert!(store.take_recoveries().is_empty());
}

#[test]
fn every_kind_round_trips_through_get_and_put() {
    let root = TempRoot::new();
    let store = Store::open(root.0.clone()).unwrap();

    for kind in [
        "commands",
        "stats",
        "config",
        "agent-patterns",
        "guardrails",
        "secrets-patterns",
        "keybindings",
        "tasks",
    ] {
        let value = store.get_json(kind).unwrap();
        store.put_json(kind, value.clone()).unwrap();
        assert_eq!(store.get_json(kind).unwrap(), value, "{kind}");
    }

    let mut commands = store.load::<CommandsFile>();
    commands.commands.push(sample_command(1));
    store
        .put_json("commands", serde_json::to_value(&commands).unwrap())
        .unwrap();
    let reopened = Store::open(root.0.clone()).unwrap();
    assert_eq!(reopened.load::<CommandsFile>(), commands);

    assert!(store.get_json("nope").is_err());
    assert!(store
        .put_json(
            "config",
            serde_json::json!({ "promotionThreshold": "five" })
        )
        .is_err());
}

#[test]
fn a_corrupt_file_is_backed_up_and_recreated() {
    let root = TempRoot::new();
    fs::create_dir_all(&root.0).unwrap();
    let broken = "{ \"version\": 1, \"rules\": [ oops";
    fs::write(root.0.join("guardrails.json"), broken).unwrap();

    let store = Store::open(root.0.clone()).unwrap();
    assert_eq!(
        store.load::<GuardrailsFile>().rules,
        GuardrailsFile::default().rules
    );
    assert_eq!(
        fs::read_to_string(root.0.join("guardrails.json.bak")).unwrap(),
        broken
    );

    let recoveries = store.take_recoveries();
    assert_eq!(recoveries.len(), 1);
    assert!(recoveries[0].file.ends_with("guardrails.json"));
    assert!(store.take_recoveries().is_empty());
    // The recreated file parses on the next load, so no further recovery.
    store.load::<GuardrailsFile>();
    assert!(store.take_recoveries().is_empty());
}

#[test]
fn hand_edited_json_loads_despite_missing_and_unknown_fields() {
    let root = TempRoot::new();
    fs::create_dir_all(&root.0).unwrap();
    fs::write(
        root.0.join("commands.json"),
        r#"{
          "commands": [
            { "name": "테스트", "command": "npm test", "type": "shell", "myNote": "extra" },
            { "name": "집 노트북", "command": "", "type": "ssh-profile", "sshHost": "home" }
          ],
          "futureField": true
        }"#,
    )
    .unwrap();
    fs::write(root.0.join("config.json"), r#"{ "promotionThreshold": 3 }"#).unwrap();

    let store = Store::open(root.0.clone()).unwrap();
    let commands = store.load::<CommandsFile>().commands;
    assert_eq!(commands.len(), 2);
    assert_eq!(commands[0].name, "테스트");
    assert_eq!(commands[0].transport, Transport::Auto);
    assert_eq!(commands[1].kind, CommandType::SshProfile);
    assert_eq!(commands[1].ssh_host.as_deref(), Some("home"));

    let config = store.load::<ConfigFile>();
    assert_eq!(config.promotion_threshold, 3);
    assert_eq!(config.version, CURRENT_VERSION);
    assert!(store.take_recoveries().is_empty());
}

#[test]
fn stats_are_written_only_on_flush() {
    let root = TempRoot::new();
    let store = Store::open(root.0.clone()).unwrap();
    let on_disk = || fs::read_to_string(root.0.join("stats.json")).unwrap();
    let before = on_disk();

    store.update_stats(|s| {
        let local = s.hosts.entry("local".into()).or_default();
        *local.global.entry("git status".into()).or_default() += 1;
    });
    assert_eq!(on_disk(), before, "update_stats must not write immediately");

    store.flush_stats().unwrap();
    let saved: StatsFile = serde_json::from_str(&on_disk()).unwrap();
    assert_eq!(saved.hosts["local"].global["git status"], 1);

    // Nothing changed since the last flush: the file is left alone.
    fs::write(root.0.join("stats.json"), "sentinel").unwrap();
    store.flush_stats().unwrap();
    assert_eq!(on_disk(), "sentinel");
}

#[test]
fn files_and_directory_are_private() {
    let root = TempRoot::new();
    let store = Store::open(root.0.clone()).unwrap();
    store.load::<CommandsFile>();
    assert_eq!(fs::metadata(&root.0).unwrap().mode() & 0o777, 0o700);
    assert_eq!(
        fs::metadata(root.0.join("commands.json")).unwrap().mode() & 0o777,
        0o600
    );
}

#[test]
fn concurrent_writers_never_expose_a_partial_file() {
    let root = TempRoot::new();
    let store = Arc::new(Store::open(root.0.clone()).unwrap());
    let big = CommandsFile {
        version: CURRENT_VERSION,
        commands: (0..300).map(sample_command).collect(),
    };
    store.save(&big).unwrap();

    let writers: Vec<_> = (0..4)
        .map(|_| {
            let (store, big) = (Arc::clone(&store), big.clone());
            thread::spawn(move || {
                for _ in 0..40 {
                    store.save(&big).unwrap();
                }
            })
        })
        .collect();
    let reader = {
        let path = root.0.join("commands.json");
        thread::spawn(move || {
            for _ in 0..400 {
                let text = fs::read_to_string(&path).unwrap();
                serde_json::from_str::<CommandsFile>(&text).expect("partial file observed");
            }
        })
    };
    for w in writers {
        w.join().unwrap();
    }
    reader.join().unwrap();

    let leftovers: Vec<_> = fs::read_dir(&root.0)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "temp files left behind");
}

/// Child side of `killing_the_writer_mid_write_leaves_a_valid_file`.
#[test]
#[ignore]
fn crash_writer() {
    let Some(root) = std::env::var_os("BURROW_CRASH_ROOT") else {
        return;
    };
    let store = Store::open(PathBuf::from(root)).unwrap();
    let big = CommandsFile {
        version: CURRENT_VERSION,
        commands: (0..2000).map(sample_command).collect(),
    };
    loop {
        store.save(&big).unwrap();
    }
}

#[test]
fn killing_the_writer_mid_write_leaves_a_valid_file() {
    let root = TempRoot::new();
    for round in 0..5 {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "store::tests::crash_writer",
                "--ignored",
                "--nocapture",
            ])
            .env("BURROW_CRASH_ROOT", &root.0)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        thread::sleep(Duration::from_millis(300 + round * 70));
        child.kill().unwrap(); // SIGKILL: no chance to clean up
        child.wait().unwrap();

        let text = fs::read_to_string(root.0.join("commands.json")).unwrap();
        let file: CommandsFile = serde_json::from_str(&text).expect("file corrupted by a crash");
        assert!(file.commands.is_empty() || file.commands.len() == 2000);
    }
}

#[test]
fn agent_presets_fill_files_written_before_them() {
    let root = TempRoot::new();
    let store = Store::open(root.0.clone()).unwrap();
    fs::write(
        root.0.join("agent-patterns.json"),
        r#"{"version":1,"tools":{}}"#,
    )
    .unwrap();
    let value = store.get_json("agent-patterns").unwrap();
    let tools = value["tools"].as_object().unwrap();
    assert!(tools.contains_key("claude-code"));
    assert_eq!(tools["claude-code"]["commands"][0], "claude");
    assert!(!tools["claude-code"]["waitingApproval"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn older_pattern_files_absorb_new_presets_once() {
    let root = TempRoot::new();
    let store = Store::open(root.0.clone()).unwrap();
    // A file from before presets were versioned: its own edits, old phrases.
    fs::write(
        root.0.join("agent-patterns.json"),
        r#"{"version":1,"tools":{"claude-code":{"label":"Mine","commands":["claude"],
            "detect":["Claude Code"],"waitingApproval":[],"working":["my spinner"],
            "error":[],"idle":["\\? for shortcuts"]}}}"#,
    )
    .unwrap();
    let value = store.get_json("agent-patterns").unwrap();
    let cc = &value["tools"]["claude-code"];
    assert_eq!(cc["label"], "Mine");
    let detect: Vec<&str> = cc["detect"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(detect.contains(&"Claude Code") && detect.contains(&"bypass permissions on"));
    assert!(cc["working"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == "my spinner"));
    assert_eq!(value["presetRevision"], model::PRESET_REVISION);

    // Absorbed once: a phrase the user removes afterwards stays removed.
    let mut edited = value.clone();
    edited["tools"]["claude-code"]["detect"] = serde_json::json!(["Claude Code"]);
    store.put_json("agent-patterns", edited).unwrap();
    let again = store.get_json("agent-patterns").unwrap();
    assert_eq!(
        again["tools"]["claude-code"]["detect"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn old_task_files_get_serials_and_completion_times() {
    let root = TempRoot::new();
    let store = Store::open(root.0.clone()).unwrap();
    fs::write(
        root.0.join("tasks.json"),
        r#"{"version":1,"selectedProject":null,
        "projects":[{"id":"p","name":"A","profileId":null,"tmuxSession":null,"template":""},
                    {"id":"q","name":"B","profileId":null,"tmuxSession":null,"template":""}],
        "tasks":[
          {"id":"t3","projectId":"p","title":"third","status":"done","createdAt":300,"updatedAt":900},
          {"id":"t1","projectId":"p","title":"first","status":"todo","createdAt":100,"updatedAt":100},
          {"id":"t2","projectId":"p","title":"second","status":"todo","createdAt":200,"updatedAt":200},
          {"id":"u1","projectId":"q","title":"other","status":"todo","createdAt":50,"updatedAt":50}
        ]}"#,
    )
    .unwrap();
    let value = store.get_json("tasks").unwrap();
    let serial = |id: &str| {
        value["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == id)
            .unwrap()["serial"]
            .clone()
    };
    // Numbered by creation order, separately per project.
    assert_eq!(serial("t1"), 1);
    assert_eq!(serial("t2"), 2);
    assert_eq!(serial("t3"), 3);
    assert_eq!(serial("u1"), 1);
    let p = &value["projects"][0];
    assert_eq!(p["nextSerial"], 4);
    // Done without a completion time: the last change stands in for it.
    let t3 = &value["tasks"][0];
    assert_eq!(t3["completedAt"], 900);
    // Already-numbered files are left alone, and numbers are not reused.
    let again = store.get_json("tasks").unwrap();
    assert_eq!(again, value);
}

#[test]
fn patching_config_changes_only_the_named_settings() {
    let root = TempRoot::new();
    let store = Arc::new(Store::open(root.0.clone()).unwrap());
    let patch = |v: serde_json::Value| v.as_object().unwrap().clone();

    // Features saving at the same moment each keep their own change.
    let threads: Vec<_> = [
        serde_json::json!({ "theme": "paper" }),
        serde_json::json!({ "locale": "ko" }),
        serde_json::json!({ "fontLevel": 5 }),
        serde_json::json!({ "autoOpenId": "local" }),
    ]
    .into_iter()
    .map(|value| {
        let store = Arc::clone(&store);
        let patch = patch(value);
        std::thread::spawn(move || store.patch_config(patch).unwrap())
    })
    .collect();
    threads.into_iter().for_each(|t| t.join().unwrap());

    let config = store.load::<ConfigFile>();
    assert_eq!(config.theme, "paper");
    assert_eq!(config.locale, "ko");
    assert_eq!(config.font_level, 5);
    assert_eq!(config.auto_open_id.as_deref(), Some("local"));
    assert_eq!(config.promotion_threshold, 3);

    assert!(store
        .patch_config(patch(serde_json::json!({ "themeName": "x" })))
        .is_err());
    assert!(store
        .patch_config(patch(serde_json::json!({ "fontLevel": "big" })))
        .is_err());
    assert_eq!(store.load::<ConfigFile>().theme, "paper");
}

#[test]
fn shell_commands_move_to_the_saved_list_once() {
    let root = TempRoot::new();
    let store = Store::open(root.0.clone()).unwrap();
    let ssh = sample_command(1);
    let shell = Command {
        id: "sh".into(),
        name: "배포".into(),
        command: " npm run deploy ".into(),
        kind: CommandType::Shell,
        ..Default::default()
    };
    // An entry with nothing to run stays where it is rather than vanishing.
    let blank = Command {
        id: "blank".into(),
        kind: CommandType::Shell,
        ..Default::default()
    };
    store
        .save(&CommandsFile {
            version: CURRENT_VERSION,
            commands: vec![ssh.clone(), shell, blank.clone()],
        })
        .unwrap();

    store.merge_shell_commands().unwrap();
    store.merge_shell_commands().unwrap();

    assert_eq!(store.load::<CommandsFile>().commands, vec![ssh, blank]);
    let saved = store.load::<SavedCommandsFile>().commands;
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].command, "npm run deploy");
    assert_eq!(saved[0].name, "배포");
    assert_eq!(saved[0].host, None);
    let backup = fs::read_to_string(root.0.join("commands.json.pre-merge")).unwrap();
    assert!(backup.contains("npm run deploy"));
}
