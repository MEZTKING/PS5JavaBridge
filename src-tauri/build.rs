use std::env;
use std::fs;
use std::path::Path;

fn main() {
    println!("cargo:rerun-if-changed=.env.webhook");
    println!("cargo:rerun-if-env-changed=JAMPTOR_BUG_WEBHOOK");

    let raw = env::var("JAMPTOR_BUG_WEBHOOK")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| fs::read_to_string(".env.webhook").ok())
        .unwrap_or_default();
    let trimmed = raw.trim();

    // Light XOR mask so the webhook is never stored in git AND not trivial plaintext in binary strings
    let key: &[u8] = b"JamptorConnect2026BugReportMask!";
    let encoded: Vec<u8> = trimmed
        .as_bytes()
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ key[i % key.len()])
        .collect();

    let out_dir = env::var("OUT_DIR").expect("OUT_DIR not set");
    let dest = Path::new(&out_dir).join("webhook_cfg.rs");
    let code = format!(
        "pub const WEBHOOK_MASKED: &[u8] = &{:?};\npub const WEBHOOK_KEY: &[u8] = &{:?};\n",
        encoded, key
    );
    fs::write(dest, code).expect("Failed writing webhook_cfg.rs");

    tauri_build::build();
}
