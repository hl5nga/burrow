//! Pasting a clipboard image into a terminal: the image becomes a file on the
//! tab's host (this Mac, or a profile's host over the side channel) and the
//! path is what gets pasted — AI CLIs like Claude Code read images by path.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::remote;
use crate::store::Store;

/// Clipboard images older than this are removed on the next upload.
const KEEP_MINUTES: u32 = 24 * 60;

fn file_name() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("clip-{ms}.png")
}

/// Writes the pasteboard's PNG to `path` with AppleScript — the native
/// pasteboard, so no clipboard plugin and no permission prompt.
fn clipboard_png(path: &Path) -> Result<(), String> {
    let script = [
        "set f to open for access (POSIX file (item 1 of argv)) with write permission",
        "try",
        "write (the clipboard as «class PNGf») to f",
        "on error e",
        "close access f",
        "error e",
        "end try",
        "close access f",
    ];
    let mut cmd = Command::new("osascript");
    cmd.arg("-e").arg("on run argv");
    for line in script {
        cmd.arg("-e").arg(line);
    }
    let out = cmd
        .arg("-e")
        .arg("end run")
        .arg(path)
        .output()
        .map_err(|e| e.to_string())?;
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if out.status.success() && size > 0 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())
    } else {
        let _ = std::fs::remove_file(path);
        Err("클립보드에 이미지가 없습니다".into())
    }
}

fn local_dir(store: &Store) -> Result<PathBuf, String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    let uid = std::fs::metadata(store.root())
        .map_err(|e| e.to_string())?
        .uid();
    let dir = PathBuf::from(format!("/tmp/burrow-{uid}"));
    let _ = std::fs::DirBuilder::new().mode(0o700).create(&dir);
    // /tmp is shared: refuse a directory someone else made.
    let meta = std::fs::symlink_metadata(&dir).map_err(|e| e.to_string())?;
    if !meta.is_dir() || meta.uid() != uid {
        return Err(format!("{}를 쓸 수 없습니다", dir.display()));
    }
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
        .map_err(|e| e.to_string())?;
    Ok(dir)
}

fn prune_local(dir: &Path) {
    let cutoff = std::time::Duration::from_secs(u64::from(KEEP_MINUTES) * 60);
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > cutoff);
        if old && name.to_string_lossy().starts_with("clip-") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Saves the clipboard image on the tab's host and returns the file's path.
/// `profile_id` None means this Mac.
#[tauri::command(async)]
pub fn clip_image_save(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
) -> Result<String, String> {
    let dir = local_dir(&store)?;
    prune_local(&dir);
    let local = dir.join(file_name());
    clipboard_png(&local)?;
    let Some(id) = profile_id else {
        return Ok(local.display().to_string());
    };
    let profile = remote::load_profile(&store, &id)?;
    let bytes = std::fs::read(&local).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&local);
    let name = file_name();
    // One round trip: private dir, prune, stream the bytes in, print the path.
    let script = format!(
        "umask 077; d=/tmp/burrow-$(id -u); mkdir -p \"$d\" && chmod 700 \"$d\" && \
         [ -O \"$d\" ] || {{ echo \"$d is not ours\" >&2; exit 1; }}; \
         find \"$d\" -name 'clip-*' -mmin +{KEEP_MINUTES} -delete 2>/dev/null; \
         cat > \"$d/{name}\" && printf '%s\\n' \"$d/{name}\""
    );
    let out = remote::side_command(
        &store,
        &profile,
        &script,
        Some(&bytes),
        remote::TRANSFER_LIMIT,
    )?;
    out.lines()
        .rev()
        .find(|l| l.ends_with(&name))
        .map(str::to_string)
        .ok_or_else(|| "원격 경로를 받지 못했습니다".into())
}

/// Biggest file a drop will copy to a remote host.
const MAX_DROP: u64 = 25 * 1024 * 1024;

/// A name that is safe in a shell and in a path: letters, digits, `.`, `_`, `-`.
fn drop_name(original: &str) -> String {
    let clean: String = original
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let clean = clean.trim_start_matches('.');
    let clean = if clean.is_empty() { "file" } else { clean };
    format!(
        "drop-{}-{}",
        file_name()
            .trim_start_matches("clip-")
            .trim_end_matches(".png"),
        clean
    )
}

/// A file dropped onto a terminal tab. On this Mac its own path is used; on a
/// host the file is copied there first (the host can't see this Mac's disk),
/// and the copy's path comes back.
#[tauri::command(async)]
pub fn drop_file_prepare(
    store: tauri::State<'_, Arc<Store>>,
    profile_id: Option<String>,
    path: String,
) -> Result<String, String> {
    let Some(id) = profile_id else {
        return Ok(path);
    };
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("폴더는 원격으로 복사할 수 없습니다".into());
    }
    if meta.len() > MAX_DROP {
        return Err(format!(
            "파일이 너무 큽니다 ({} MB 이하만 복사)",
            MAX_DROP / 1024 / 1024
        ));
    }
    let profile = remote::load_profile(&store, &id)?;
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let base = Path::new(&path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let name = drop_name(&base);
    let script = format!(
        "umask 077; d=/tmp/burrow-$(id -u); mkdir -p \"$d\" && chmod 700 \"$d\" && \
         [ -O \"$d\" ] || {{ echo \"$d is not ours\" >&2; exit 1; }}; \
         find \"$d\" -name 'drop-*' -mmin +{KEEP_MINUTES} -delete 2>/dev/null; \
         cat > \"$d/{name}\" && printf '%s\\n' \"$d/{name}\""
    );
    let out = remote::side_command(
        &store,
        &profile,
        &script,
        Some(&bytes),
        remote::TRANSFER_LIMIT,
    )?;
    out.lines()
        .rev()
        .find(|l| l.ends_with(&name))
        .map(str::to_string)
        .ok_or_else(|| "원격 경로를 받지 못했습니다".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dropped_file_names_are_shell_safe() {
        let n = drop_name("내 파일 (1).txt");
        assert!(n.starts_with("drop-") && n.ends_with(".txt"));
        assert!(n
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)));
        assert!(drop_name("..").ends_with("-file") || drop_name("..").contains("file"));
    }

    #[test]
    fn file_names_are_plain_and_unique_enough() {
        let a = file_name();
        std::thread::sleep(std::time::Duration::from_millis(2));
        assert!(a.starts_with("clip-") && a.ends_with(".png"));
        assert_ne!(a, file_name());
        assert!(a
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.'));
    }

    #[test]
    fn pruning_removes_only_old_clips() {
        let dir = std::env::temp_dir().join(format!("bclip-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("clip-1.png");
        let other = dir.join("notes.txt");
        let fresh = dir.join("clip-2.png");
        for p in [&old, &other, &fresh] {
            std::fs::write(p, b"x").unwrap();
        }
        let past = SystemTime::now() - std::time::Duration::from_secs(25 * 3600);
        for p in [&old, &other] {
            std::fs::File::options()
                .write(true)
                .open(p)
                .unwrap()
                .set_modified(past)
                .unwrap();
        }
        prune_local(&dir);
        assert!(!old.exists());
        assert!(other.exists() && fresh.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

/// Puts text on the system clipboard. Done natively because a copy triggered
/// by the native Edit menu arrives without a browser user gesture, and the
/// webview refuses `navigator.clipboard` / `execCommand("copy")` without one.
///
/// On macOS it goes straight to NSPasteboard as an exact UTF-8 → NSString
/// conversion. The old `pbcopy` route decoded its stdin by the process's locale
/// or user text encoding, so Korean (and any non-English) text could land on
/// the clipboard as mojibake depending on how the app was launched.
#[tauri::command]
pub fn clip_text_write(text: String) -> Result<(), String> {
    // Session 0 in the input trace = "what the app put on the clipboard".
    crate::pty::trace_input(0, text.as_bytes());
    write_text(&text)
}

#[cfg(target_os = "macos")]
fn write_text(text: &str) -> Result<(), String> {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    use objc2_foundation::NSString;
    let pasteboard = NSPasteboard::generalPasteboard();
    pasteboard.clearContents();
    let string = NSString::from_str(text);
    // SAFETY: NSPasteboardTypeString is a valid, immutable AppKit constant.
    let ok = pasteboard.setString_forType(&string, unsafe { NSPasteboardTypeString });
    if ok {
        Ok(())
    } else {
        Err("클립보드에 쓰지 못했습니다".into())
    }
}

#[cfg(not(target_os = "macos"))]
fn write_text(_text: &str) -> Result<(), String> {
    Err("clipboard write is only implemented on macOS".into())
}

#[cfg(test)]
mod text_tests {
    use super::*;

    #[test]
    #[cfg(target_os = "macos")]
    fn korean_text_survives_the_clipboard() {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
        let text = "권장안 Bill/Supplier를 Copy Equipment의 대상 범위";
        clip_text_write(text.into()).unwrap();
        // Read it back from the pasteboard itself, not through a CLI that
        // converts to the reader's locale encoding.
        let back = NSPasteboard::generalPasteboard()
            .stringForType(unsafe { NSPasteboardTypeString })
            .map(|s| s.to_string());
        assert_eq!(back.as_deref(), Some(text));
    }
}
