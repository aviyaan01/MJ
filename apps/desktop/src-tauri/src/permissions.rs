use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopPermissions {
    pub app_opening: bool,
    pub app_closing: bool,
    pub file_read: bool,
    pub file_write: bool,
    pub system_monitoring: bool,
    pub notifications: bool,
    pub clipboard_write: bool,
    pub web_launch: bool,
    pub wake_word_standby: bool,
    pub configurable_shortcuts: bool,
    pub volume_control: bool,
    pub brightness_control: bool,
    pub lock_screen: bool,
    pub sleep_display: bool,
    pub window_control: bool,
    pub text_typing: bool,
    pub shortcut_press: bool,
    pub pc_shutdown: bool,
    pub pc_restart: bool,
    pub pc_sleep: bool,
    pub pc_logoff: bool,
}

impl Default for DesktopPermissions {
    fn default() -> Self {
        // Hardened defaults (Section 14): every OS-level capability ships OFF.
        Self {
            app_opening: false,
            app_closing: false,
            file_read: false,
            file_write: false,
            system_monitoring: false,
            notifications: false,
            clipboard_write: false,
            web_launch: false,
            wake_word_standby: false,
            configurable_shortcuts: false,
            volume_control: false,
            brightness_control: false,
            lock_screen: false,
            sleep_display: false,
            window_control: false,
            text_typing: false,
            shortcut_press: false,
            pc_shutdown: false,
            pc_restart: false,
            pc_sleep: false,
            pc_logoff: false,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAllowlist {
    pub approved_apps: Vec<String>,
    pub approved_domains: Vec<String>,
    pub approved_folders: Vec<String>,
}

#[derive(Default)]
pub struct DesktopAllowlistState(pub Mutex<DesktopAllowlist>);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlockedExecutablesPolicy {
    forbidden_executable_stems: Vec<String>,
    forbidden_script_extensions: Vec<String>,
}

const BLOCKED_EXECUTABLES_POLICY_JSON: &str =
    include_str!("../../../../packages/shared/policy/blocked-executables.json");

fn blocked_executables_policy() -> &'static BlockedExecutablesPolicy {
    static POLICY: OnceLock<BlockedExecutablesPolicy> = OnceLock::new();
    POLICY.get_or_init(|| {
        serde_json::from_str(BLOCKED_EXECUTABLES_POLICY_JSON)
            .expect("Canonical packages/shared/policy/blocked-executables.json must be valid JSON")
    })
}

fn permissions_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("Could not resolve local data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed creating local data dir: {e}"))?;
    Ok(dir.join("permissions.json"))
}

fn allowlist_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("Could not resolve local data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed creating local data dir: {e}"))?;
    Ok(dir.join("allowlist.json"))
}

pub fn load_allowlist_from_file(path: &Path) -> DesktopAllowlist {
    let Ok(raw) = fs::read_to_string(path) else {
        return DesktopAllowlist::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_allowlist_to_file(path: &Path, allowlist: &DesktopAllowlist) -> Result<(), String> {
    let json = serde_json::to_string_pretty(allowlist)
        .map_err(|e| format!("Failed serializing allowlist: {e}"))?;
    fs::write(path, json).map_err(|e| format!("Failed writing allowlist: {e}"))
}

pub fn load_allowlist(app: &AppHandle) -> DesktopAllowlist {
    let Ok(path) = allowlist_file_path(app) else {
        return DesktopAllowlist::default();
    };
    load_allowlist_from_file(&path)
}

pub fn save_allowlist(app: &AppHandle, allowlist: &DesktopAllowlist) -> Result<(), String> {
    let path = allowlist_file_path(app)?;
    save_allowlist_to_file(&path, allowlist)
}

pub fn load_permissions(app: &AppHandle) -> DesktopPermissions {
    let Ok(path) = permissions_file_path(app) else {
        return DesktopPermissions::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return DesktopPermissions::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_permissions(app: &AppHandle, perms: &DesktopPermissions) -> Result<(), String> {
    let path = permissions_file_path(app)?;
    let json = serde_json::to_string_pretty(perms)
        .map_err(|e| format!("Failed serializing permissions: {e}"))?;
    fs::write(path, json).map_err(|e| format!("Failed writing permissions: {e}"))
}

pub fn set_single_permission(
    app: &AppHandle,
    key: &str,
    enabled: bool,
) -> Result<DesktopPermissions, String> {
    let mut perms = load_permissions(app);
    match key {
        "appOpening" => perms.app_opening = enabled,
        "appClosing" => perms.app_closing = enabled,
        "fileRead" => perms.file_read = enabled,
        "fileWrite" => perms.file_write = enabled,
        "systemMonitoring" => perms.system_monitoring = enabled,
        "notifications" => perms.notifications = enabled,
        "clipboardWrite" => perms.clipboard_write = enabled,
        "webLaunch" => perms.web_launch = enabled,
        "wakeWordStandby" => perms.wake_word_standby = enabled,
        "configurableShortcuts" => perms.configurable_shortcuts = enabled,
        "volumeControl" => perms.volume_control = enabled,
        "brightnessControl" => perms.brightness_control = enabled,
        "lockScreen" => perms.lock_screen = enabled,
        "sleepDisplay" => perms.sleep_display = enabled,
        "windowControl" => perms.window_control = enabled,
        "textTyping" => perms.text_typing = enabled,
        "shortcutPress" => perms.shortcut_press = enabled,
        "pcShutdown" => perms.pc_shutdown = enabled,
        "pcRestart" => perms.pc_restart = enabled,
        "pcSleep" => perms.pc_sleep = enabled,
        "pcLogoff" => perms.pc_logoff = enabled,
        _ => return Err(format!("Unknown or unsupported single permission key: {key}")),
    }
    save_permissions(app, &perms)?;
    Ok(perms)
}

pub fn revoke_all_permissions(app: &AppHandle) -> Result<DesktopPermissions, String> {
    let perms = DesktopPermissions::default();
    save_permissions(app, &perms)?;
    Ok(perms)
}

pub fn has_shell_metachars(value: &str) -> bool {
    let meta_chars = ['|', '&', ';', '`', '$', '>', '<', '\r', '\n', '"', '\'', '\0'];
    value.chars().any(|c| meta_chars.contains(&c))
}

/// Structural path character check for local filesystem paths launched without a shell (`Command::new`).
/// Allows legitimate Windows path characters such as `'`, `$`, and `&` (e.g. `C:\Users\O'Brien\app.exe`)
/// while strictly rejecting NUL, ASCII control characters, newlines, and pipe/redirection characters.
pub fn has_forbidden_path_chars(value: &str) -> bool {
    value.chars().any(|c| {
        (c as u32) < 0x20
            || c == '\x7f'
            || matches!(c, '|' | ';' | '`' | '>' | '<' | '"')
    })
}

pub fn has_parent_dir_segment(raw: &str) -> bool {
    let slash_norm = raw.replace('\\', "/");
    slash_norm.split('/').any(|seg| seg == "..")
        || Path::new(raw)
            .components()
            .any(|c| matches!(c, Component::ParentDir))
}

pub fn is_forbidden_shell_target(target: &str) -> bool {
    let trimmed = target.trim();
    if trimmed.is_empty() || has_forbidden_path_chars(trimmed) {
        return true;
    }

    if has_parent_dir_segment(trimmed) {
        return true;
    }

    let normalized = trimmed.replace('\\', "/").to_lowercase();
    let base = normalized.rsplit('/').next().unwrap_or(&normalized).trim();
    if base.is_empty() {
        return true;
    }

    let policy = blocked_executables_policy();

    // Check script / batch extensions (.bat, .cmd, .ps1, .vbs, etc.)
    if let Some((_, ext)) = base.rsplit_once('.') {
        if policy.forbidden_script_extensions.iter().any(|e| e == ext) {
            return true;
        }
    }

    let stem = base.strip_suffix(".exe").unwrap_or(base);
    policy.forbidden_executable_stems.iter().any(|s| s == stem)
}

/// Strips Windows extended-length verbatim path prefix (`\\?\C:\...` -> `C:\...`),
/// while converting verbatim UNC paths (`\\?\UNC\server\share` -> `\\server\share`)
/// so UNC paths continue to be rejected by local-only validators.
pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("\\\\?\\unc\\") || lower.starts_with("//?/unc/") {
        let rest = &raw[8..];
        return PathBuf::from(format!("\\\\{rest}"));
    }
    if raw.starts_with("\\\\?\\") || raw.starts_with("//?/") {
        let rest = &raw[4..];
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

pub fn canonicalize_clean(path: &Path) -> std::io::Result<PathBuf> {
    fs::canonicalize(path).map(|p| strip_verbatim_prefix(&p))
}

fn is_absolute_local_path(raw: &str) -> bool {
    if Path::new(raw).is_absolute() {
        return true;
    }
    let bytes = raw.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// Validates structural path requirements for application launchers:
/// - must be a valid non-empty absolute local path (no UNC `\\...` or device namespace `\\?\UNC\`)
/// - handles Windows canonical verbatim drive paths (`\\?\C:\...`) by stripping the prefix first
/// - must have no shell metacharacters or `..` traversal components
/// - must end with `.exe` (case-insensitive)
/// - must not match any blocked shell, script interpreter, or LOLBin
pub fn validate_executable_candidate(target: &str) -> Result<PathBuf, String> {
    let cleaned_path = strip_verbatim_prefix(Path::new(target.trim()));
    let cleaned_cow = cleaned_path.to_string_lossy();
    let trimmed = cleaned_cow.trim();
    if trimmed.is_empty() || has_forbidden_path_chars(trimmed) {
        return Err("Executable path is empty or contains forbidden characters.".to_string());
    }
    if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        return Err("UNC network paths and device prefixes are forbidden.".to_string());
    }
    if is_forbidden_shell_target(trimmed) {
        return Err("Shells, script interpreters, and LOLBins are strictly forbidden.".to_string());
    }

    if !is_absolute_local_path(trimmed) {
        return Err("Application target must be an absolute path.".to_string());
    }
    let slash_norm = trimmed.replace('\\', "/");
    if slash_norm.split('/').any(|seg| seg == "..") {
        return Err("Parent directory traversal (..) is forbidden in executable paths.".to_string());
    }

    let path = Path::new(trimmed);
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("Parent directory traversal (..) is forbidden in executable paths.".to_string());
    }

    let file_name = slash_norm.rsplit('/').next().unwrap_or("");
    let has_exe_ext = file_name
        .rsplit_once('.')
        .map(|(_, ext)| ext.eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    if !has_exe_ext {
        return Err("Application launcher requires an explicit .exe file extension.".to_string());
    }

    Ok(PathBuf::from(trimmed))
}

/// Resolves and validates an executable path on disk before allowing or launching it.
/// Canonicalization catches symlinks / NTFS junctions redirecting to scripts or interpreters.
pub fn validate_approved_exe_path(target: &str) -> Result<PathBuf, String> {
    let candidate = validate_executable_candidate(target)?;
    let canonical = canonicalize_clean(&candidate)
        .map_err(|e| format!("Application executable could not be resolved: {e}"))?;
    if !canonical.is_file() {
        return Err("Application target must point to an existing executable file.".to_string());
    }
    let canonical_str = canonical.to_string_lossy();
    let revalidated = validate_executable_candidate(&canonical_str)?;
    Ok(revalidated)
}

pub fn normalize_exe_key(path: &Path) -> String {
    let stripped = strip_verbatim_prefix(path);
    let raw = stripped.to_string_lossy().replace('\\', "/");
    let clean = raw.trim_end_matches('/');
    if cfg!(windows) {
        clean.to_ascii_lowercase()
    } else {
        clean.to_string()
    }
}

pub fn is_exe_in_allowlist(canonical_exe: &Path, approved_apps: &[String]) -> bool {
    let target_key = normalize_exe_key(canonical_exe);
    approved_apps.iter().any(|entry| {
        let Ok(candidate) = validate_executable_candidate(entry) else {
            return false;
        };
        if let Ok(canonical_entry) = canonicalize_clean(&candidate) {
            if normalize_exe_key(&canonical_entry) == target_key {
                return true;
            }
        }
        normalize_exe_key(&candidate) == target_key
    })
}

pub fn normalize_approved_domain(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || has_shell_metachars(trimmed)
        || trimmed.contains('\\')
        || trimmed.contains('@')
        || trimmed.contains('*')
    {
        return None;
    }

    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };

    let parsed = url::Url::parse(&with_scheme).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let url::Host::Domain(domain) = parsed.host()? else {
        return None;
    };
    let clean = domain.trim_end_matches('.').to_ascii_lowercase();
    if clean.is_empty() || clean.starts_with('.') {
        return None;
    }
    Some(clean)
}

pub fn is_protected_system_path(path: &Path) -> bool {
    let stripped = strip_verbatim_prefix(path);
    let normalized = stripped
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    if normalized.is_empty() || normalized.starts_with("//") {
        return true;
    }
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
        || normalized.split('/').any(|seg| seg == "..")
    {
        return true;
    }

    // Strip any Windows drive prefix (`c:`, `d:`, etc.) so protected OS folders
    // are blocked across all drive letters, not only `C:`.
    let drive_stripped = {
        let bytes = normalized.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            &normalized[2..]
        } else {
            normalized.as_str()
        }
    };

    let blocked_roots = [
        "/windows",
        "/program files",
        "/program files (x86)",
        "/programdata",
        "/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/system",
    ];
    blocked_roots
        .iter()
        .any(|prefix| drive_stripped == *prefix || drive_stripped.starts_with(&format!("{prefix}/")))
}

pub fn is_path_within_allowlist(candidate: &Path, approved_folders: &[String]) -> Result<PathBuf, String> {
    let canonical = canonicalize_clean(candidate)
        .map_err(|e| format!("Target path could not be verified: {e}"))?;
    if is_protected_system_path(&canonical) {
        return Err("Access to protected system folders is forbidden.".to_string());
    }

    for folder in approved_folders {
        if let Ok(approved_canonical) = canonicalize_clean(Path::new(folder)) {
            if canonical == approved_canonical || canonical.starts_with(&approved_canonical) {
                return Ok(canonical);
            }
        }
    }

    Err("Target path is outside user-approved folders.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_lolbins_interpreters_and_script_extensions() {
        for bad in [
            "cmd.exe",
            "C:\\Windows\\System32\\cmd.exe",
            "powershell.exe",
            "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            "C:\\Python312\\python.exe",
            "C:\\Python312\\pythonw.exe",
            "C:\\Program Files\\nodejs\\node.exe",
            "C:\\Windows\\System32\\certutil.exe",
            "C:\\Windows\\System32\\mshta.exe",
            "C:\\Windows\\System32\\rundll32.exe",
            "C:\\Windows\\System32\\regsvr32.exe",
            "C:\\Windows\\System32\\wscript.exe",
            "C:\\Windows\\System32\\cscript.exe",
            "C:\\Tools\\script.bat",
            "C:\\Tools\\script.cmd",
            "C:\\Tools\\script.ps1",
            "C:\\Tools\\script.vbs",
            "C:\\Tools\\app.exe | whoami",
        ] {
            assert!(
                is_forbidden_shell_target(bad) || validate_executable_candidate(bad).is_err(),
                "expected forbidden/rejected for {bad}"
            );
        }
    }

    #[test]
    fn enforces_absolute_exe_path_validation() {
        assert!(validate_executable_candidate("notepad.exe").is_err());
        assert!(validate_executable_candidate("./app.exe").is_err());
        assert!(validate_executable_candidate("\\\\evil-server\\share\\app.exe").is_err());
        assert!(validate_executable_candidate("C:\\Tools\\..\\Windows\\notepad.exe").is_err());
        assert!(validate_executable_candidate("C:\\Tools\\script.ps1").is_err());
        assert!(validate_executable_candidate("C:\\Tools\\noext").is_err());
        assert!(validate_executable_candidate("C:\\Users\\ASUS\\Apps\\Code.exe").is_ok());
        assert!(validate_executable_candidate("C:\\Users\\O'Brien\\R&D\\App$1.exe").is_ok());
        assert!(validate_executable_candidate("C:\\Users\\x\\v1..2.exe").is_ok());
        assert!(validate_executable_candidate("\\\\?\\C:\\Users\\x\\app.exe").is_ok());
        assert!(validate_executable_candidate("\\\\?\\UNC\\server\\share\\a.exe").is_err());
    }

    #[test]
    fn handles_windows_verbatim_and_protected_paths_cross_platform() {
        assert_eq!(
            strip_verbatim_prefix(Path::new("\\\\?\\C:\\Users\\x\\app.exe")),
            PathBuf::from("C:\\Users\\x\\app.exe")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new("\\\\?\\UNC\\server\\share\\a.exe")),
            PathBuf::from("\\\\server\\share\\a.exe")
        );

        assert!(is_protected_system_path(Path::new("\\\\?\\C:\\Windows\\System32")));
        assert!(is_protected_system_path(Path::new("\\\\?\\C:\\Program Files\\App")));
        assert!(is_protected_system_path(Path::new("D:\\Windows\\System32")));
        assert!(is_protected_system_path(Path::new("D:\\Program Files (x86)\\Tool")));
        assert!(is_protected_system_path(Path::new("E:\\ProgramData\\Secrets")));
        assert!(is_protected_system_path(Path::new("C:\\Windows\\..")));
        assert!(is_protected_system_path(Path::new("C:\\Users\\x\\..\\Windows")));
        assert!(is_protected_system_path(Path::new("\\\\?\\UNC\\server\\share\\folder")));
        assert!(!is_protected_system_path(Path::new("\\\\?\\C:\\Users\\x\\Documents")));
        assert!(!is_protected_system_path(Path::new("C:\\Users\\x\\Projects\\a..b.txt")));
    }

    #[cfg(windows)]
    #[test]
    fn canonicalize_clean_strips_verbatim_prefix_on_windows_fs() {
        let tmp = std::env::temp_dir();
        let cleaned = canonicalize_clean(&tmp).expect("temp dir should canonicalize");
        assert!(!cleaned.to_string_lossy().starts_with("\\\\?\\"));
    }

    #[test]
    fn normalizes_valid_domains_and_rejects_malformed() {
        assert_eq!(
            normalize_approved_domain("https://docs.x.ai/guides"),
            Some("docs.x.ai".to_string())
        );
        assert_eq!(
            normalize_approved_domain("aistudio.google.com"),
            Some("aistudio.google.com".to_string())
        );
        assert_eq!(normalize_approved_domain("http://docs.x.ai"), None);
        assert_eq!(normalize_approved_domain("docs.x.ai@evil.com"), None);
        assert_eq!(normalize_approved_domain("evil.com\\.approved.com"), None);
        assert_eq!(normalize_approved_domain("*.approved.com"), None);
    }

    #[test]
    fn desktop_permissions_default_ships_all_capabilities_off() {
        let perms = DesktopPermissions::default();
        assert!(!perms.app_opening);
        assert!(!perms.app_closing);
        assert!(!perms.volume_control);
        assert!(!perms.brightness_control);
        assert!(!perms.lock_screen);
        assert!(!perms.sleep_display);
        assert!(!perms.window_control);
        assert!(!perms.text_typing);
        assert!(!perms.shortcut_press);
        assert!(!perms.pc_shutdown);
        assert!(!perms.pc_restart);
        assert!(!perms.pc_sleep);
        assert!(!perms.pc_logoff);
    }
}
