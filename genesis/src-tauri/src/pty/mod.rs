use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Serialize)]
pub struct PtyOutputEvent {
    pub session_id: String,
    pub data: String,
}

struct PtySessionInner {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
}

pub struct PtySessionManager {
    sessions: Mutex<HashMap<String, PtySessionInner>>,
}

impl Default for PtySessionManager {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

fn default_shell(shell: Option<String>) -> String {
    if let Some(s) = shell.filter(|v| !v.is_empty()) {
        return resolve_shell_executable(&s);
    }
    if cfg!(target_os = "windows") {
        resolve_shell_executable("powershell.exe")
    } else {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string())
    }
}

/// Resolve shell to an absolute path so CreateProcessW works when PATH is limited.
fn resolve_shell_executable(shell: &str) -> String {
    use std::path::Path;

    let token = shell.split_whitespace().next().unwrap_or(shell);
    let lower = token.to_lowercase();

    #[cfg(windows)]
    {
        let candidates: Vec<String> = if lower.contains("powershell") {
            let mut paths = Vec::new();
            if let Ok(windir) = std::env::var("WINDIR") {
                paths.push(format!(
                    r"{}\System32\WindowsPowerShell\v1.0\powershell.exe",
                    windir
                ));
            }
            if let Ok(comspec) = std::env::var("COMSPEC") {
                let pwsh = Path::new(&comspec)
                    .parent()
                    .map(|p| p.join("WindowsPowerShell").join("v1.0").join("powershell.exe"));
                if let Some(p) = pwsh {
                    paths.push(p.to_string_lossy().into_owned());
                }
            }
            paths.push(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe".to_string());
            paths
        } else if lower.contains("cmd") {
            let mut paths = Vec::new();
            if let Ok(comspec) = std::env::var("COMSPEC") {
                paths.push(comspec);
            }
            if let Ok(windir) = std::env::var("WINDIR") {
                paths.push(format!(r"{}\System32\cmd.exe", windir));
            }
            paths.push(r"C:\Windows\System32\cmd.exe".to_string());
            paths
        } else if Path::new(token).is_absolute() {
            return token.to_string();
        } else {
            return token.to_string();
        };

        for path in candidates {
            if Path::new(&path).exists() {
                return path;
            }
        }
    }

    token.to_string()
}

fn resolve_cwd(cwd: &str) -> String {
    use std::path::Path;

    let cleaned = cwd.replace('\0', "").trim().to_string();
    if !cleaned.is_empty() && Path::new(&cleaned).is_dir() {
        return cleaned;
    }

    if let Ok(home) = std::env::var("USERPROFILE") {
        if Path::new(&home).is_dir() {
            return home;
        }
    }

    std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| cleaned)
}

fn shell_args(shell: &str) -> Vec<String> {
    let lower = shell.to_lowercase();
    if lower.contains("powershell") {
        vec!["-NoLogo".to_string()]
    } else if lower.contains("cmd") {
        vec![]
    } else {
        vec![]
    }
}

#[tauri::command]
pub fn spawn_pty_session(
    app: AppHandle,
    manager: State<'_, PtySessionManager>,
    session_id: String,
    cwd: String,
    shell: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<(), String> {
    let shell_path = default_shell(shell);
    let work_dir = resolve_cwd(&cwd);

    #[cfg(windows)]
    if !std::path::Path::new(&shell_path).exists() {
        return Err(format!(
            "셸을 찾을 수 없습니다: {}. PowerShell 또는 CMD가 설치되어 있는지 확인해 주세요.",
            shell_path
        ));
    }

    let pty_system = native_pty_system();

    let size = PtySize {
        rows: rows.unwrap_or(24),
        cols: cols.unwrap_or(80),
        pixel_width: 0,
        pixel_height: 0,
    };

    let pair = pty_system
        .openpty(size)
        .map_err(|e| format!("PTY 생성 실패: {}", e))?;

    let mut cmd = CommandBuilder::new(&shell_path);
    for arg in shell_args(&shell_path) {
        cmd.arg(arg);
    }
    if !work_dir.is_empty() {
        cmd.cwd(&work_dir);
    }

    if shell_path.to_lowercase().contains("powershell") {
        cmd.env("TERM", "xterm-256color");
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("셸 실행 실패: {}", e))?;

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("PTY reader 생성 실패: {}", e))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("PTY writer 생성 실패: {}", e))?;

    let writer = Arc::new(Mutex::new(writer));
    let master = Arc::new(Mutex::new(pair.master));

    let sid = session_id.clone();
    let app_clone = app.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let data = String::from_utf8_lossy(&buf[..n]).to_string();
                    let _ = app_clone.emit(
                        "terminal_pty_output",
                        PtyOutputEvent {
                            session_id: sid.clone(),
                            data,
                        },
                    );
                }
                Err(_) => break,
            }
        }
        let _ = app_clone.emit(
            "terminal_pty_exit",
            serde_json::json!({ "session_id": sid }),
        );
    });

    manager.sessions.lock().map_err(|e| e.to_string())?.insert(
        session_id,
        PtySessionInner {
            writer,
            master,
            child,
        },
    );

    Ok(())
}

#[tauri::command]
pub fn write_pty(
    manager: State<'_, PtySessionManager>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    let sessions = manager.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| format!("세션을 찾을 수 없습니다: {}", session_id))?;
    let mut writer = session.writer.lock().map_err(|e| e.to_string())?;
    writer
        .write_all(data.as_bytes())
        .map_err(|e| format!("PTY 쓰기 실패: {}", e))?;
    writer.flush().map_err(|e| format!("PTY flush 실패: {}", e))?;
    Ok(())
}

#[tauri::command]
pub fn resize_pty(
    manager: State<'_, PtySessionManager>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let sessions = manager.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| format!("세션을 찾을 수 없습니다: {}", session_id))?;
    let master = session.master.lock().map_err(|e| e.to_string())?;
    master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("PTY 리사이즈 실패: {}", e))?;
    Ok(())
}

#[tauri::command]
pub fn kill_pty(
    manager: State<'_, PtySessionManager>,
    session_id: String,
) -> Result<(), String> {
    let mut sessions = manager.sessions.lock().map_err(|e| e.to_string())?;
    if let Some(mut session) = sessions.remove(&session_id) {
        let _ = session.child.kill();
        let _ = session.child.wait();
    }
    Ok(())
}

#[tauri::command]
pub fn list_pty_sessions(manager: State<'_, PtySessionManager>) -> Result<Vec<String>, String> {
    let sessions = manager.sessions.lock().map_err(|e| e.to_string())?;
    Ok(sessions.keys().cloned().collect())
}

// get_package_scripts moved to lib.rs (ActiveProjectRoot jail)
