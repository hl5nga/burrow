//! Read-only file browsing for the folder panel and document viewer: list a
//! directory and read a file, on this Mac or on a profile's host over the SSH
//! side channel. The only write is `fs_write`, which saves an edited document or
//! config file that already exists; there is no create, rename or delete here.

use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use serde::Serialize;

use crate::remote;
use crate::store::Store;

/// Bigger files aren't previewed: pulling them over SSH isn't worth it.
pub const MAX_PREVIEW: u64 = 2 * 1024 * 1024;
/// A NUL byte in the first bytes means binary.
const SNIFF: usize = 8192;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    dir: bool,
    link: bool,
    size: u64,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum FileContent {
    /// `utf8` false: shown with replacement characters and never saved back.
    Text {
        text: String,
        size: u64,
        utf8: bool,
    },
    TooLarge {
        size: u64,
    },
    Binary {
        size: u64,
    },
}

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn check_path(path: &str) -> Result<(), String> {
    if path.starts_with('/') && !path.contains(['\0', '\n']) {
        Ok(())
    } else {
        Err(format!("절대 경로가 아닙니다: {path}"))
    }
}

fn sort(mut entries: Vec<Entry>) -> Vec<Entry> {
    entries.sort_by(|a, b| {
        b.dir
            .cmp(&a.dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    entries
}

fn list_local(path: &str) -> Result<Vec<Entry>, String> {
    let entries = std::fs::read_dir(path).map_err(|e| format!("{path}: {e}"))?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let link = entry.file_type().map(|t| t.is_symlink()).unwrap_or(false);
        // Follow links for the kind and size, like `ls -L` would.
        let meta = std::fs::metadata(entry.path()).ok();
        out.push(Entry {
            name: entry.file_name().to_string_lossy().into_owned(),
            dir: meta.as_ref().is_some_and(|m| m.is_dir()),
            link,
            size: meta.map(|m| m.len()).unwrap_or(0),
        });
    }
    Ok(sort(out))
}

// GNU stat (Linux) and BSD stat (macOS) take different flags; both print
// "type|size|name" per entry, following symlinks (-L) for type and size.
const LIST_SCRIPT: &str = r#"cd -- "$1" || exit 3
set -- * .[!.]* ..?*
if stat -c %s / >/dev/null 2>&1; then fmt() { stat -L -c '%F|%s|%n' -- "$@"; }
else fmt() { stat -L -f '%HT|%z|%N' -- "$@"; }; fi
for f; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  if [ -L "$f" ]; then printf 'L'; fi
  fmt "$f" 2>/dev/null || printf 'broken|0|%s\n' "$f"
done
"#;

fn parse_listing(out: &str) -> Vec<Entry> {
    let entries = out
        .lines()
        .filter_map(|line| {
            let (link, line) = match line.strip_prefix('L') {
                // "L" + a type word: a type never starts with an uppercase L
                // in stat's output ("directory", "Directory", "regular file"...)
                // except "Link", which -L never reports.
                Some(rest) if rest.contains('|') => (true, rest),
                _ => (false, line),
            };
            let mut parts = line.splitn(3, '|');
            let kind = parts.next()?.to_lowercase();
            let size = parts.next()?.parse().unwrap_or(0);
            let name = parts.next()?.to_string();
            Some(Entry {
                name,
                dir: kind == "directory",
                link,
                size,
            })
        })
        .collect();
    sort(entries)
}

#[tauri::command(async)]
pub fn fs_list(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
    path: String,
) -> Result<Vec<Entry>, String> {
    check_path(&path)?;
    match profile_id {
        None => list_local(&path),
        Some(id) => {
            let profile = remote::load_profile(&store, &id)?;
            let command = format!("sh -s -- {}", quote(&path));
            let out = remote::side_command(
                &store,
                &profile,
                &command,
                Some(LIST_SCRIPT.as_bytes()),
                remote::ACTION_LIMIT,
            )
            .map_err(|e| format!("{path}: {e}"))?;
            Ok(parse_listing(&out))
        }
    }
}

fn classify(bytes: Vec<u8>, size: u64) -> FileContent {
    if bytes[..bytes.len().min(SNIFF)].contains(&0) {
        return FileContent::Binary { size };
    }
    // Anything else (EUC-KR, Latin-1) can be shown, but saving it back would
    // replace every byte that didn't decode.
    let (text, utf8) = match String::from_utf8(bytes) {
        Ok(text) => (text, true),
        Err(e) => (String::from_utf8_lossy(e.as_bytes()).into_owned(), false),
    };
    FileContent::Text { text, size, utf8 }
}

fn read_local(path: &Path) -> Result<FileContent, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("폴더입니다".into());
    }
    let size = meta.len();
    if size > MAX_PREVIEW {
        return Ok(FileContent::TooLarge { size });
    }
    let mut bytes = Vec::with_capacity(size as usize);
    std::fs::File::open(path)
        .and_then(|f| f.take(MAX_PREVIEW + 1).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    Ok(classify(bytes, size))
}

/// Size first, so a huge file never comes over the wire.
fn read_script(path: &str) -> String {
    format!(
        "f={p}; [ -f \"$f\" ] || {{ echo 'burrow:not-a-file'; exit 0; }}; \
         s=$(wc -c < \"$f\" | tr -d ' '); echo \"burrow:size:$s\"; \
         if [ \"$s\" -le {MAX_PREVIEW} ]; then cat -- \"$f\"; fi",
        p = quote(path)
    )
}

#[tauri::command(async)]
pub fn fs_read(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
    path: String,
) -> Result<FileContent, String> {
    check_path(&path)?;
    match profile_id {
        None => read_local(Path::new(&path)),
        Some(id) => {
            let profile = remote::load_profile(&store, &id)?;
            let script = read_script(&path);
            let out = remote::side_bytes(&store, &profile, &script, None, remote::TRANSFER_LIMIT)?;
            let cut = out.iter().position(|&b| b == b'\n').unwrap_or(out.len());
            let head = String::from_utf8_lossy(&out[..cut]);
            let body = out.get(cut + 1..).unwrap_or_default();
            if head == "burrow:not-a-file" {
                return Err("파일이 아닙니다".into());
            }
            let size = head
                .strip_prefix("burrow:size:")
                .and_then(|s| s.parse().ok())
                .ok_or("원격 파일 크기를 읽지 못했습니다")?;
            if size > MAX_PREVIEW {
                return Ok(FileContent::TooLarge { size });
            }
            Ok(classify(body.to_vec(), size))
        }
    }
}

/// Documents and config files the viewer may save. Keep in step with
/// `isEditable` in src/ui/file-browser.ts.
const EDITABLE: [&str; 10] = [
    "md", "markdown", "txt", "json", "yml", "yaml", "toml", "ini", "conf", "env",
];

fn is_editable(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    // `.env`, `.env.local`, `.env.example` …
    if name == ".env" || name.starts_with(".env.") {
        return true;
    }
    name.rsplit_once('.')
        .is_some_and(|(stem, ext)| !stem.is_empty() && EDITABLE.contains(&ext))
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SaveOutcome {
    Saved,
    /// The file is no longer what was opened; nothing was written.
    Changed,
}

/// `expected` is what the editor started from: a file that has moved on since
/// is left alone. None overwrites whatever is there.
fn write_local(path: &Path, text: &str, expected: Option<&str>) -> Result<SaveOutcome, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("파일이 아닙니다".into());
    }
    if let Some(expected) = expected {
        if std::fs::read(path).map_err(|e| e.to_string())? != expected.as_bytes() {
            return Ok(SaveOutcome::Changed);
        }
    }
    // In place, so permissions, ownership and symlinks stay as they are.
    std::fs::write(path, text).map_err(|e| e.to_string())?;
    Ok(SaveOutcome::Saved)
}

/// The number POSIX `cksum` prints, to compare with a file on the host.
fn cksum(data: &[u8]) -> u32 {
    let mut crc: u32 = 0;
    let mut feed = |byte: u8| {
        crc ^= u32::from(byte) << 24;
        for _ in 0..8 {
            let carry = crc & 0x8000_0000 != 0;
            crc <<= 1;
            if carry {
                crc ^= 0x04C1_1DB7;
            }
        }
    };
    data.iter().for_each(|&b| feed(b));
    // The length follows the data, lowest byte first.
    let mut len = data.len();
    while len > 0 {
        feed(len as u8);
        len >>= 8;
    }
    !crc
}

/// Remote: land the text in a temp file first, and copy it over the original
/// only when all `len` bytes arrived. A dropped connection ends stdin like any
/// other end of input, so the size is the only proof the text is complete.
/// With `expected`, the original must also still be what was opened.
fn write_script(path: &str, len: usize, expected: Option<&str>) -> String {
    let unchanged = expected.map_or_else(String::new, |old| {
        format!(
            "[ \"$(cksum < \"$f\" | tr -s ' ')\" = '{} {}' ] || {{ echo 'burrow:changed'; exit 0; }}; ",
            cksum(old.as_bytes()),
            old.len()
        )
    });
    format!(
        "f={p}; [ -f \"$f\" ] || {{ echo 'burrow:not-a-file'; exit 0; }}; \
         t=\"$f.burrow-tmp.$$\"; trap 'rm -f \"$t\"' EXIT; \
         (umask 077; cat > \"$t\") || exit 1; \
         [ \"$(wc -c < \"$t\" | tr -d ' ')\" = {len} ] || {{ echo 'burrow:incomplete'; exit 0; }}; \
         {unchanged}\
         cat -- \"$t\" > \"$f\" && echo 'burrow:saved'",
        p = quote(path)
    )
}

/// Saves an edited document or config file. Existing files of the types in
/// `EDITABLE` only.
#[tauri::command(async)]
pub fn fs_write(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
    path: String,
    text: String,
    expected: Option<String>,
) -> Result<SaveOutcome, String> {
    check_path(&path)?;
    if !is_editable(&path) {
        return Err("이 종류의 파일은 저장할 수 없습니다".into());
    }
    let expected = expected.as_deref();
    match profile_id {
        None => write_local(Path::new(&path), &text, expected),
        Some(id) => {
            let profile = remote::load_profile(&store, &id)?;
            let out = remote::side_command(
                &store,
                &profile,
                &write_script(&path, text.len(), expected),
                Some(text.as_bytes()),
                remote::TRANSFER_LIMIT,
            )?;
            if out.contains("burrow:not-a-file") {
                return Err("파일이 아닙니다".into());
            }
            if out.contains("burrow:incomplete") {
                return Err("전송이 중간에 끊겨 저장하지 않았습니다. 원본은 그대로입니다".into());
            }
            if out.contains("burrow:changed") {
                return Ok(SaveOutcome::Changed);
            }
            if !out.contains("burrow:saved") {
                return Err("원격 저장에 실패했습니다".into());
            }
            Ok(SaveOutcome::Saved)
        }
    }
}

/// Pictures an HTML preview may inline. Bigger ones are left out.
const MAX_ASSET: u64 = 1024 * 1024;

fn image_mime(path: &str) -> Option<&'static str> {
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        _ => return None,
    })
}

/// A small picture next to an HTML file as a `data:` URI, so the sandboxed
/// preview (which may fetch nothing) can show it.
#[tauri::command(async)]
pub fn fs_read_data_uri(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
    path: String,
) -> Result<String, String> {
    check_path(&path)?;
    let mime = image_mime(&path).ok_or("지원하지 않는 이미지 형식입니다")?;
    let b64 = match profile_id {
        None => {
            let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.len() > MAX_ASSET {
                return Err("이미지가 너무 크거나 파일이 아닙니다".into());
            }
            crate::tmux::base64(&std::fs::read(&path).map_err(|e| e.to_string())?)
        }
        Some(id) => {
            let profile = remote::load_profile(&store, &id)?;
            let script = format!(
                "f={p}; [ -f \"$f\" ] || {{ echo 'burrow:not-a-file'; exit 0; }}; \
                 s=$(wc -c < \"$f\" | tr -d ' '); echo \"burrow:size:$s\"; \
                 if [ \"$s\" -le {MAX_ASSET} ]; then base64 < \"$f\" | tr -d '\\n'; fi",
                p = quote(&path)
            );
            let out =
                remote::side_command(&store, &profile, &script, None, remote::TRANSFER_LIMIT)?;
            let (head, body) = out.split_once('\n').unwrap_or((&out, ""));
            let size: u64 = head
                .strip_prefix("burrow:size:")
                .and_then(|s| s.parse().ok())
                .ok_or("원격 이미지를 읽지 못했습니다")?;
            if size > MAX_ASSET {
                return Err("이미지가 너무 큽니다".into());
            }
            body.trim().to_string()
        }
    };
    Ok(format!("data:{mime};base64,{b64}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listing_parses_both_stat_dialects() {
        let gnu = "directory|4096|src\nregular file|12|README.md\nLregular file|3|link.txt\nbroken|0|dead\n";
        let bsd = "Directory|128|src\nRegular File|12|a|b.md\n";
        let g = parse_listing(gnu);
        assert_eq!(
            g[0],
            Entry {
                name: "src".into(),
                dir: true,
                link: false,
                size: 4096
            }
        );
        assert!(g.iter().any(|e| e.name == "link.txt" && e.link && !e.dir));
        let b = parse_listing(bsd);
        assert!(b[0].dir);
        assert_eq!(b[1].name, "a|b.md", "names may contain the separator");
    }

    #[test]
    fn local_script_matches_std_listing() {
        let dir = std::env::temp_dir().join(format!("bfs-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("b.txt"), "hello").unwrap();
        std::fs::write(dir.join(".hidden"), "").unwrap();
        std::fs::write(dir.join("it's here.md"), "x").unwrap();
        std::os::unix::fs::symlink(dir.join("b.txt"), dir.join("ln")).unwrap();
        let out = std::process::Command::new("sh")
            .args(["-c", LIST_SCRIPT, "sh", dir.to_str().unwrap()])
            .output()
            .unwrap();
        let listed = parse_listing(&String::from_utf8_lossy(&out.stdout));
        assert_eq!(listed, list_local(dir.to_str().unwrap()).unwrap());
        assert_eq!(listed[0].name, "sub");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn remote_read_script_succeeds_for_large_files_without_sending_them() {
        let dir = std::env::temp_dir().join(format!("bfrs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let big = dir.join("it's big");
        std::fs::write(&big, vec![b'a'; MAX_PREVIEW as usize + 1]).unwrap();
        let out = std::process::Command::new("sh")
            .args(["-c", &read_script(big.to_str().unwrap())])
            .output()
            .unwrap();
        assert!(out.status.success());
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            format!("burrow:size:{}", MAX_PREVIEW + 1)
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_small_picture_types_are_inlined() {
        assert_eq!(image_mime("/a/b/logo.PNG"), Some("image/png"));
        assert_eq!(image_mime("/a/icon.svg"), Some("image/svg+xml"));
        assert_eq!(image_mime("/a/notes.txt"), None);
        assert_eq!(image_mime("/a/noext"), None);
    }

    #[test]
    fn saving_rewrites_only_existing_editable_files() {
        let dir = std::env::temp_dir().join(format!("burrow-write-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.md");
        std::fs::write(&file, "old").unwrap();
        write_local(&file, "새 내용\n", None).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "새 내용\n");
        assert!(write_local(&dir.join("missing.md"), "x", None).is_err());
        assert!(write_local(&dir, "x", None).is_err());
        for ok in [
            "/x/README.MD",
            "/x/.env",
            "/x/.env.local",
            "/x/a.json",
            "/x/c.yml",
            "/x/a.txt",
        ] {
            assert!(is_editable(ok), "{ok}");
        }
        for no in ["/x/a.rs", "/x/run.sh", "/x/env", "/x/.json", "/x/a.png"] {
            assert!(!is_editable(no), "{no}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_cut_off_upload_leaves_the_original_alone() {
        use std::io::Write as _;
        use std::process::{Command, Stdio};
        let dir = std::env::temp_dir().join(format!("burrow-upload-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("it's notes.md");
        std::fs::write(&file, "original\n").unwrap();
        let text = "새 내용 one\ntwo\n";
        let save = |sent: &[u8]| {
            let script = write_script(file.to_str().unwrap(), text.len(), Some("original\n"));
            let mut child = Command::new("sh")
                .args(["-c", &script])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(sent).unwrap();
            String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap()
        };

        assert!(save(&text.as_bytes()[..7]).contains("burrow:incomplete"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "original\n");
        assert!(save(text.as_bytes()).contains("burrow:saved"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        // No temp file is left behind either way.
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_changed_since_it_was_opened_is_not_overwritten() {
        use std::io::Write as _;
        use std::process::{Command, Stdio};
        let dir = std::env::temp_dir().join(format!("burrow-changed-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("notes.md");
        // Longer than a byte can count, so the length part of cksum is covered.
        let opened = "열었을 때의 내용\r\n".repeat(40);
        let remote_save = |expected: Option<&str>| {
            let script = write_script(file.to_str().unwrap(), 4, expected);
            let mut child = Command::new("sh")
                .args(["-c", &script])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(b"mine").unwrap();
            String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap()
        };
        let content = || std::fs::read_to_string(&file).unwrap();

        std::fs::write(&file, "the agent's edit").unwrap();
        assert_eq!(
            write_local(&file, "mine", Some(&opened)).unwrap(),
            SaveOutcome::Changed
        );
        assert!(remote_save(Some(&opened)).contains("burrow:changed"));
        assert_eq!(content(), "the agent's edit");
        // Told to overwrite, both do.
        assert!(remote_save(None).contains("burrow:saved"));
        assert_eq!(content(), "mine");

        for expected in [opened.as_str(), ""] {
            std::fs::write(&file, expected).unwrap();
            assert!(remote_save(Some(expected)).contains("burrow:saved"));
            std::fs::write(&file, expected).unwrap();
            assert_eq!(
                write_local(&file, "mine", Some(expected)).unwrap(),
                SaveOutcome::Saved
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_that_is_not_utf8_is_marked() {
        // "한글" in EUC-KR.
        let euc_kr = vec![0xc7, 0xd1, 0xb1, 0xdb];
        assert!(matches!(
            classify(euc_kr, 4),
            FileContent::Text { utf8: false, .. }
        ));
        assert!(matches!(
            classify("한글".into(), 6),
            FileContent::Text { utf8: true, .. }
        ));
    }

    #[test]
    fn reads_refuse_binary_and_large_files() {
        let dir = std::env::temp_dir().join(format!("bfr-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("t.md"), "# 제목\n").unwrap();
        std::fs::write(dir.join("b.bin"), [1u8, 0, 2]).unwrap();
        std::fs::write(dir.join("big"), vec![b'a'; MAX_PREVIEW as usize + 1]).unwrap();
        assert!(matches!(
            read_local(&dir.join("t.md")).unwrap(),
            FileContent::Text { .. }
        ));
        assert!(matches!(
            read_local(&dir.join("b.bin")).unwrap(),
            FileContent::Binary { .. }
        ));
        assert!(matches!(
            read_local(&dir.join("big")).unwrap(),
            FileContent::TooLarge { .. }
        ));
        assert!(check_path("relative").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
