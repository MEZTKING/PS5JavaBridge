use crate::paths::portable_java_dir;
use regex::Regex;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use tokio::process::Command;

const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaRuntime {
    pub path: String,
    pub source: String,
    pub version: String,
    pub major: u32,
    pub vendor: String,
    pub compatible: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaDetectionResult {
    pub recommended: Option<JavaRuntime>,
    pub runtimes: Vec<JavaRuntime>,
}

fn parse_version(output: &str) -> Option<(String, u32, String)> {
    let re = Regex::new(r#"(?i)version\s+"([^"]+)""#).ok()?;
    let raw = re.captures(output)?.get(1)?.as_str().to_string();
    let major = if raw.starts_with("1.") {
        raw.split('.').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0)
    } else {
        raw.split(|c: char| !c.is_ascii_digit())
            .next()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    };
    let vendor = output.lines().nth(1).unwrap_or("").trim().to_string();
    Some((raw, major, vendor))
}

async fn inspect_java(exe: String, source: String) -> Option<JavaRuntime> {
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        Command::new(&exe)
            .arg("-version")
            .creation_flags(CREATE_NO_WINDOW)
            .output(),
    )
    .await
    .ok()?
    .ok()?;

    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    let (version, major, vendor) = parse_version(&combined)?;
    Some(JavaRuntime {
        path: exe,
        source,
        version,
        major,
        vendor,
        compatible: major >= 21,
    })
}

fn collect_candidates() -> Vec<(String, String)> {
    let mut out = Vec::new();

    // 1. App-managed Portable Java 21 JRE
    let pdir = portable_java_dir();
    if pdir.exists() {
        if let Ok(entries) = fs::read_dir(&pdir) {
            for e in entries.flatten() {
                let exe = e.path().join("bin").join("java.exe");
                if exe.exists() {
                    out.push((exe.to_string_lossy().to_string(), "Portable (App Managed)".to_string()));
                }
            }
        }
        let direct = pdir.join("bin").join("java.exe");
        if direct.exists() {
            out.push((direct.to_string_lossy().to_string(), "Portable (App Managed)".to_string()));
        }
    }

    // 2. JAVA_HOME
    if let Ok(jh) = std::env::var("JAVA_HOME") {
        let exe = PathBuf::from(jh).join("bin").join("java.exe");
        if exe.exists() {
            out.push((exe.to_string_lossy().to_string(), "JAVA_HOME".to_string()));
        }
    }

    // 3. System PATH
    out.push(("java.exe".to_string(), "System PATH".to_string()));

    // 4. Standard Windows JDK roots
    let roots = [
        "C:\\Program Files\\Eclipse Adoptium",
        "C:\\Program Files\\Java",
        "C:\\Program Files\\Microsoft",
        "C:\\Program Files\\Zulu",
        "C:\\Program Files\\BellSoft",
        "C:\\Program Files\\Amazon Corretto",
        "C:\\Program Files\\Semeru",
    ];
    for root in roots {
        let rpath = Path::new(root);
        if !rpath.exists() {
            continue;
        }
        let label = rpath.file_name().unwrap_or_default().to_string_lossy().to_string();
        if let Ok(entries) = fs::read_dir(rpath) {
            for e in entries.flatten() {
                let exe = e.path().join("bin").join("java.exe");
                if exe.exists() {
                    out.push((exe.to_string_lossy().to_string(), label.clone()));
                }
            }
        }
    }

    out
}

pub async fn detect_java_runtimes() -> JavaDetectionResult {
    let candidates = collect_candidates();
    let mut seen = HashSet::new();
    let mut unique = Vec::new();
    for (p, src) in candidates {
        let key = fs::canonicalize(&p)
            .map(|c| c.to_string_lossy().to_lowercase())
            .unwrap_or_else(|_| p.to_lowercase());
        if seen.insert(key) {
            unique.push((p, src));
        }
    }

    let mut handles = Vec::new();
    for (p, src) in unique {
        handles.push(tokio::spawn(inspect_java(p, src)));
    }

    let mut runtimes = Vec::new();
    for h in handles {
        if let Ok(Some(rt)) = h.await {
            runtimes.push(rt);
        }
    }

    runtimes.sort_by(|a, b| {
        b.compatible
            .cmp(&a.compatible)
            .then_with(|| (b.major == 21).cmp(&(a.major == 21)))
            .then_with(|| b.major.cmp(&a.major))
    });

    let recommended = runtimes.iter().find(|r| r.compatible).cloned();
    JavaDetectionResult { recommended, runtimes }
}
