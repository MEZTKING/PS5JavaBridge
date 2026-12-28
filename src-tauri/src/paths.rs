use std::path::PathBuf;

pub fn data_root() -> PathBuf {
    if let Ok(custom) = std::env::var("JAMPTOR_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.trim().is_empty() {
            return PathBuf::from(appdata).join("JamptorConnect");
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn data_dir() -> PathBuf {
    data_root().join("data")
}

pub fn runtime_dir() -> PathBuf {
    data_root().join("runtime")
}

pub fn geyser_dir() -> PathBuf {
    runtime_dir().join("geyser")
}

pub fn portable_java_dir() -> PathBuf {
    runtime_dir().join("java")
}
