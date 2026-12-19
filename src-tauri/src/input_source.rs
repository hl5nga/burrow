//! The macOS keyboard input source (English / Korean …): read it for a small
//! indicator and switch it from a shortcut that is not the system's own, which
//! sometimes drops the Han/Eng key press.

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::{c_char, c_void, CStr};

    type Ref = *const c_void;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: Ref);
        fn CFArrayGetCount(array: Ref) -> isize;
        fn CFArrayGetValueAtIndex(array: Ref, index: isize) -> Ref;
        fn CFStringGetCString(s: Ref, buf: *mut c_char, size: isize, encoding: u32) -> u8;
    }

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        static kTISPropertyInputSourceID: Ref;
        fn TISCopyCurrentKeyboardInputSource() -> Ref;
        fn TISCreateInputSourceList(properties: Ref, include_all: u8) -> Ref;
        fn TISGetInputSourceProperty(source: Ref, key: Ref) -> Ref;
        fn TISSelectInputSource(source: Ref) -> i32;
    }

    const UTF8: u32 = 0x0800_0100;

    fn cf_string(s: Ref) -> Option<String> {
        if s.is_null() {
            return None;
        }
        let mut buf = [0 as c_char; 256];
        // SAFETY: `s` is a live CFString and `buf` is as large as declared.
        let ok = unsafe { CFStringGetCString(s, buf.as_mut_ptr(), buf.len() as isize, UTF8) };
        if ok == 0 {
            return None;
        }
        // SAFETY: CFStringGetCString NUL-terminates on success.
        Some(
            unsafe { CStr::from_ptr(buf.as_ptr()) }
                .to_string_lossy()
                .into_owned(),
        )
    }

    fn source_id(source: Ref) -> Option<String> {
        // SAFETY: `source` is a live TISInputSourceRef; the property is not owned by us.
        cf_string(unsafe { TISGetInputSourceProperty(source, kTISPropertyInputSourceID) })
    }

    pub fn current() -> Option<String> {
        // SAFETY: follows the Create/Copy rule: released below.
        let source = unsafe { TISCopyCurrentKeyboardInputSource() };
        if source.is_null() {
            return None;
        }
        let id = source_id(source);
        unsafe { CFRelease(source) };
        id
    }

    pub fn is_korean(id: &str) -> bool {
        id.contains("Korean")
    }

    /// Selects the first enabled source whose id satisfies `pick`.
    fn select(pick: impl Fn(&str) -> bool) -> Result<(), String> {
        // SAFETY: a null filter lists every enabled source; released below.
        let list = unsafe { TISCreateInputSourceList(std::ptr::null(), 0) };
        if list.is_null() {
            return Err("no input sources".into());
        }
        let mut result = Err("no matching input source is enabled".to_string());
        let count = unsafe { CFArrayGetCount(list) };
        for i in 0..count {
            let source = unsafe { CFArrayGetValueAtIndex(list, i) };
            let Some(id) = source_id(source) else {
                continue;
            };
            if !pick(&id) {
                continue;
            }
            if unsafe { TISSelectInputSource(source) } == 0 {
                result = Ok(());
                break;
            }
        }
        unsafe { CFRelease(list) };
        result
    }

    pub fn toggle() -> Result<(), String> {
        let korean = current().map(|id| is_korean(&id)).unwrap_or(false);
        if korean {
            // Prefer plain ABC / U.S. over other layouts.
            select(|id| id == "com.apple.keylayout.ABC" || id == "com.apple.keylayout.US")
                .or_else(|_| select(|id| id.starts_with("com.apple.keylayout.")))
        } else {
            // The input mode (…2SetKorean), not the parent input method.
            select(|id| is_korean(id) && id.matches('.').count() >= 3)
                .or_else(|_| select(is_korean))
        }
    }
}

/// Text services must be used from the main thread.
#[cfg(target_os = "macos")]
fn on_main<T: Send + 'static>(
    app: &tauri::AppHandle,
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(2))
        .map_err(|e| e.to_string())
}

/// The id of the current input source ("" when unknown).
#[tauri::command(async)]
pub fn input_source_get(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(on_main(&app, mac::current)?.unwrap_or_default())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(String::new())
    }
}

/// Flips between Korean and English, then returns the new id.
#[tauri::command(async)]
pub fn input_source_toggle(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        on_main(&app, mac::toggle)??;
        Ok(on_main(&app, mac::current)?.unwrap_or_default())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("input sources are only supported on macOS".into())
    }
}

/// Registers (or, with an empty combo, removes) a system-wide shortcut that
/// flips the input language even while another app is in front.
#[tauri::command]
pub fn global_language_hotkey(app: tauri::AppHandle, combo: String) -> Result<(), String> {
    use std::sync::Mutex;
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

    static CURRENT: Mutex<Option<Shortcut>> = Mutex::new(None);
    let shortcuts = app.global_shortcut();
    let mut current = CURRENT.lock().map_err(|e| e.to_string())?;
    if let Some(old) = current.take() {
        let _ = shortcuts.unregister(old);
    }
    if combo.trim().is_empty() {
        return Ok(());
    }
    let shortcut: Shortcut = combo.parse().map_err(|e| format!("{combo}: {e}"))?;
    shortcuts
        .on_shortcut(shortcut, |app, _, event| {
            if event.state() == ShortcutState::Pressed {
                let _ = input_source_toggle(app.clone());
            }
        })
        .map_err(|e| e.to_string())?;
    *current = Some(shortcut);
    Ok(())
}
