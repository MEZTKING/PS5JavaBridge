use crate::paths::{data_dir, geyser_dir};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::PathBuf;
use std::time::Duration;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const GEYSER_OPTIONAL_PACK_URL: &str =
    "https://download.geysermc.org/v2/projects/geyseroptionalpack/versions/latest/builds/latest/downloads/geyseroptionalpack";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackRecord {
    pub id: String,
    pub name: String,
    pub kind: String, // "bedrock" | "converted-java" | "optional-pack"
    pub source_url: Option<String>,
    pub base_item: String,
    pub custom_items_count: usize,
    pub vanilla_textures_count: usize,
    pub size_bytes: u64,
    pub updated_at: String,
}

fn packs_meta_path() -> PathBuf {
    data_dir().join("packs.json")
}

fn geyser_packs_dir() -> PathBuf {
    geyser_dir().join("packs")
}

fn geyser_mappings_dir() -> PathBuf {
    geyser_dir().join("custom_mappings")
}

pub fn load_pack_records() -> Vec<PackRecord> {
    let p = packs_meta_path();
    let mut records: Vec<PackRecord> = fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    // Keep records in sync with files still present in runtime/geyser/packs/
    let packs_dir = geyser_packs_dir();
    records.retain(|r| packs_dir.join(format!("{}.mcpack", r.id)).exists());
    records
}

fn save_pack_records(records: &[PackRecord]) {
    let _ = fs::create_dir_all(data_dir());
    if let Ok(json) = serde_json::to_string_pretty(records) {
        let _ = fs::write(packs_meta_path(), json);
    }
}

fn deterministic_uuid(seed: &str) -> String {
    let mut h = Sha256::new();
    h.update(seed.as_bytes());
    let b = h.finalize();
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-4{:01x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3],
        b[4], b[5],
        b[6] & 0x0f, b[7],
        (b[8] & 0x3f) | 0x80, b[9],
        b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

fn sanitize_id(raw: &str) -> String {
    let s: String = raw
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let trimmed = s.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "custom_pack".to_string()
    } else {
        trimmed.chars().take(40).collect()
    }
}

fn prettify_item_name(raw: &str) -> String {
    raw.split(['_', '-', '/'])
        .filter(|s| !s.is_empty())
        .map(|w| {
            let mut ch = w.chars();
            match ch.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().collect::<String>() + ch.as_str(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn infer_base_item(item_name: &str, override_base: &str) -> String {
    if !override_base.is_empty() && override_base != "auto" {
        return if override_base.contains(':') {
            override_base.to_string()
        } else {
            format!("minecraft:{}", override_base)
        };
    }
    let lower = item_name.to_lowercase();
    if lower.ends_with("_eye") || lower.contains("ender_eye") {
        "minecraft:ender_eye".to_string()
    } else if lower.contains("sword") || lower.contains("blade") || lower.contains("katana") {
        "minecraft:diamond_sword".to_string()
    } else if lower.contains("pickaxe") {
        "minecraft:diamond_pickaxe".to_string()
    } else if lower.contains("axe") {
        "minecraft:diamond_axe".to_string()
    } else if lower.contains("bow") {
        "minecraft:bow".to_string()
    } else if lower.contains("shield") {
        "minecraft:shield".to_string()
    } else if lower.contains("key") {
        "minecraft:trial_key".to_string()
    } else if lower.contains("totem") {
        "minecraft:totem_of_undying".to_string()
    } else if lower.contains("wand") || lower.contains("staff") {
        "minecraft:carrot_on_a_stick".to_string()
    } else {
        "minecraft:paper".to_string()
    }
}

fn extract_model_ref(item_json: &Value) -> Option<String> {
    // Handle modern Java 1.21.4+ item definitions:
    // { "model": { "type": "minecraft:model", "model": "ns:item/foo" } }
    // OR { "model": { "type": "minecraft:select", "fallback": { "model": "ns:item/foo" }, "cases": [...] } }
    fn walk(v: &Value) -> Option<String> {
        if let Some(obj) = v.as_object() {
            if let Some(fb) = obj.get("fallback") {
                if let Some(found) = walk(fb) {
                    return Some(found);
                }
            }
            if let Some(Value::String(m)) = obj.get("model") {
                return Some(m.clone());
            }
            if let Some(inner) = obj.get("model") {
                if let Some(found) = walk(inner) {
                    return Some(found);
                }
            }
            if let Some(Value::Array(cases)) = obj.get("cases") {
                for c in cases {
                    if let Some(found) = walk(c) {
                        return Some(found);
                    }
                }
            }
        }
        None
    }
    walk(item_json)
}

fn resolve_namespaced(spec: &str, default_ns: &str) -> (String, String) {
    if let Some((ns, path)) = spec.split_once(':') {
        (ns.to_string(), path.to_string())
    } else {
        (default_ns.to_string(), spec.to_string())
    }
}

pub fn import_pack_bytes(
    filename: &str,
    bytes: &[u8],
    source_url: Option<String>,
    base_item_override: Option<String>,
) -> Result<PackRecord, String> {
    if bytes.len() < 22 || !bytes.starts_with(b"PK\x03\x04") {
        return Err("File is not a valid .zip or .mcpack archive.".to_string());
    }

    fs::create_dir_all(geyser_packs_dir()).map_err(|e| e.to_string())?;
    fs::create_dir_all(geyser_mappings_dir()).map_err(|e| e.to_string())?;

    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Could not open archive: {}", e))?;

    // Check if archive is already a Bedrock .mcpack (has manifest.json) or a Java pack (has pack.mcmeta)
    let mut has_manifest = false;
    let mut has_mcmeta = false;
    let mut all_files: HashMap<String, Vec<u8>> = HashMap::new();

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().replace('\\', "/");
        if name == "manifest.json" || name.ends_with("/manifest.json") {
            has_manifest = true;
        }
        if name == "pack.mcmeta" {
            has_mcmeta = true;
        }
        // Cap individual extracted file size at 25 MB for safety
        if entry.size() <= 25 * 1024 * 1024 {
            let mut buf = Vec::with_capacity(entry.size() as usize);
            if entry.read_to_end(&mut buf).is_ok() {
                all_files.insert(name, buf);
            }
        }
    }

    let clean_base = filename
        .trim_end_matches(".mcpack")
        .trim_end_matches(".zip")
        .trim_end_matches(".ZIP")
        .trim_end_matches(".MCPACK");
    let pack_id = sanitize_id(clean_base);
    let display_name = clean_base.to_string();
    let base_override = base_item_override.unwrap_or_else(|| "auto".to_string());

    // Case 1: Native Bedrock .mcpack — install directly!
    if has_manifest {
        let dest = geyser_packs_dir().join(format!("{}.mcpack", pack_id));
        fs::write(&dest, bytes).map_err(|e| e.to_string())?;
        let rec = PackRecord {
            id: pack_id,
            name: display_name,
            kind: "bedrock".to_string(),
            source_url,
            base_item: "native".to_string(),
            custom_items_count: 0,
            vanilla_textures_count: 0,
            size_bytes: bytes.len() as u64,
            updated_at: Utc::now().to_rfc3339(),
        };
        upsert_record(rec.clone());
        return Ok(rec);
    }

    if !has_mcmeta {
        return Err("Archive does not contain manifest.json (Bedrock) or pack.mcmeta (Java resource pack).".to_string());
    }

    // Case 2: Java Edition Resource Pack -> Convert to Bedrock .mcpack + Geyser v2 custom_mappings!
    // Load any en_us.json language maps for nicer display names
    let mut lang_map: HashMap<String, String> = HashMap::new();
    for (k, v) in &all_files {
        if k.ends_with("/lang/en_us.json") {
            if let Ok(Value::Object(m)) = serde_json::from_slice::<Value>(v) {
                for (lk, lv) in m {
                    if let Some(s) = lv.as_str() {
                        lang_map.insert(lk, s.to_string());
                    }
                }
            }
        }
    }

    let mut out_buf = Cursor::new(Vec::new());
    let mut writer = ZipWriter::new(&mut out_buf);
    let zip_opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    // 1. manifest.json
    let header_uuid = deterministic_uuid(&format!("jamptor-header-{}", pack_id));
    let module_uuid = deterministic_uuid(&format!("jamptor-module-{}", pack_id));
    let manifest = json!({
        "format_version": 2,
        "header": {
            "name": display_name,
            "description": "Converted for PS5 by Jamptor Connect",
            "uuid": header_uuid,
            "version": [1, 0, 0],
            "min_engine_version": [1, 21, 0]
        },
        "modules": [
            {
                "type": "resources",
                "uuid": module_uuid,
                "version": [1, 0, 0]
            }
        ]
    });
    writer.start_file("manifest.json", zip_opts).map_err(|e| e.to_string())?;
    writer
        .write_all(serde_json::to_string_pretty(&manifest).unwrap().as_bytes())
        .map_err(|e| e.to_string())?;

    // 2. pack_icon.png
    if let Some(png) = all_files.get("pack.png") {
        writer.start_file("pack_icon.png", zip_opts).map_err(|e| e.to_string())?;
        writer.write_all(png).map_err(|e| e.to_string())?;
    }

    // 3. Vanilla texture overrides (assets/minecraft/textures/item|block|entity/...)
    let mut vanilla_count = 0usize;
    for (path, data) in &all_files {
        if !path.ends_with(".png") {
            continue;
        }
        let target = if let Some(rest) = path.strip_prefix("assets/minecraft/textures/item/") {
            Some(format!("textures/items/{}", rest))
        } else if let Some(rest) = path.strip_prefix("assets/minecraft/textures/block/") {
            Some(format!("textures/blocks/{}", rest))
        } else if let Some(rest) = path.strip_prefix("assets/minecraft/textures/entity/") {
            Some(format!("textures/entity/{}", rest))
        } else {
            None
        };
        if let Some(t) = target {
            writer.start_file(&t, zip_opts).map_err(|e| e.to_string())?;
            writer.write_all(data).map_err(|e| e.to_string())?;
            vanilla_count += 1;
        }
    }

    // 4. Modern custom item_model items (assets/<ns>/items/<name>.json)
    let mut item_texture_data = Map::new();
    let mut geyser_items_by_base: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut custom_count = 0usize;

    let mut item_def_paths: Vec<&String> = all_files
        .keys()
        .filter(|p| p.starts_with("assets/") && p.contains("/items/") && p.ends_with(".json"))
        .collect();
    item_def_paths.sort();

    for def_path in item_def_paths {
        let parts: Vec<&str> = def_path.split('/').collect();
        if parts.len() < 4 || parts[2] != "items" {
            continue;
        }
        let ns = parts[1];
        let item_rel = parts[3..].join("/");
        let item_name = item_rel.trim_end_matches(".json");
        let java_model_id = format!("{}:{}", ns, item_name);

        let Ok(def_json) = serde_json::from_slice::<Value>(&all_files[def_path]) else {
            continue;
        };

        // Resolve item model -> texture path
        let mut tex_bytes: Option<&Vec<u8>> = None;
        if let Some(model_ref) = extract_model_ref(&def_json) {
            let (m_ns, m_path) = resolve_namespaced(&model_ref, ns);
            let model_file = format!("assets/{}/models/{}.json", m_ns, m_path);
            if let Some(m_raw) = all_files.get(&model_file) {
                if let Ok(m_json) = serde_json::from_slice::<Value>(m_raw) {
                    if let Some(textures_obj) = m_json.get("textures").and_then(|v| v.as_object()) {
                        let preferred = textures_obj
                            .get("layer0")
                            .or_else(|| textures_obj.get("particle"))
                            .or_else(|| textures_obj.values().next())
                            .and_then(|v| v.as_str());
                        if let Some(tex_ref) = preferred {
                            let (t_ns, t_path) = resolve_namespaced(tex_ref, &m_ns);
                            let tex_file = format!("assets/{}/textures/{}.png", t_ns, t_path);
                            tex_bytes = all_files.get(&tex_file);
                        }
                    }
                }
            }
        }
        // Fallback: direct texture lookup assets/<ns>/textures/item/<item_name>.png
        if tex_bytes.is_none() {
            let direct = format!("assets/{}/textures/item/{}.png", ns, item_name);
            tex_bytes = all_files.get(&direct);
        }

        let Some(png_data) = tex_bytes else {
            continue;
        };

        let safe_key = sanitize_id(&format!("{}_{}", ns, item_name));
        let icon_name = format!("jamptor_{}", safe_key);
        let bedrock_tex_rel = format!("textures/items/{}", icon_name);
        let bedrock_tex_file = format!("{}.png", bedrock_tex_rel);

        writer.start_file(&bedrock_tex_file, zip_opts).map_err(|e| e.to_string())?;
        writer.write_all(png_data).map_err(|e| e.to_string())?;

        item_texture_data.insert(
            icon_name.clone(),
            json!({ "textures": bedrock_tex_rel }),
        );

        let nice_name = lang_map
            .get(&format!("{}.{}", ns, item_name))
            .or_else(|| lang_map.get(&format!("item.{}.{}", ns, item_name)))
            .cloned()
            .unwrap_or_else(|| prettify_item_name(item_name));

        let base_item = infer_base_item(item_name, &base_override);
        let mapping_entry = json!({
            "type": "definition",
            "model": java_model_id,
            "bedrock_identifier": format!("jamptor:{}", safe_key),
            "display_name": nice_name,
            "bedrock_options": {
                "icon": icon_name,
                "allow_offhand": true
            }
        });
        geyser_items_by_base.entry(base_item).or_default().push(mapping_entry);
        custom_count += 1;
    }

    if !item_texture_data.is_empty() {
        let item_tex_json = json!({
            "resource_pack_name": format!("jamptor_{}", pack_id),
            "texture_name": "atlas.items",
            "texture_data": item_texture_data
        });
        writer
            .start_file("textures/item_texture.json", zip_opts)
            .map_err(|e| e.to_string())?;
        writer
            .write_all(serde_json::to_string_pretty(&item_tex_json).unwrap().as_bytes())
            .map_err(|e| e.to_string())?;
    }

    writer.finish().map_err(|e| e.to_string())?;
    let mcpack_bytes = out_buf.into_inner();

    let dest_pack = geyser_packs_dir().join(format!("{}.mcpack", pack_id));
    fs::write(&dest_pack, &mcpack_bytes).map_err(|e| e.to_string())?;

    // Write GeyserMC 2.13 v2 custom_mappings JSON if custom items were converted
    let dest_mapping = geyser_mappings_dir().join(format!("{}.json", pack_id));
    if !geyser_items_by_base.is_empty() {
        let mapping_root = json!({
            "format_version": 2,
            "items": geyser_items_by_base
        });
        fs::write(
            &dest_mapping,
            serde_json::to_string_pretty(&mapping_root).unwrap(),
        )
        .map_err(|e| e.to_string())?;
    } else if dest_mapping.exists() {
        let _ = fs::remove_file(&dest_mapping);
    }

    let rec = PackRecord {
        id: pack_id,
        name: display_name,
        kind: "converted-java".to_string(),
        source_url,
        base_item: base_override,
        custom_items_count: custom_count,
        vanilla_textures_count: vanilla_count,
        size_bytes: mcpack_bytes.len() as u64,
        updated_at: Utc::now().to_rfc3339(),
    };
    upsert_record(rec.clone());
    Ok(rec)
}

pub async fn import_pack_from_url(
    url: &str,
    base_item_override: Option<String>,
) -> Result<PackRecord, String> {
    let clean = url.trim();
    if !clean.starts_with("https://") && !clean.starts_with("http://") {
        return Err("Resource pack URL must start with https:// or http://".to_string());
    }
    let client = reqwest::Client::builder()
        .user_agent("JamptorConnect/2.3")
        .connect_timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client.get(clean).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Failed downloading pack (HTTP {})", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > 80 * 1024 * 1024 {
        return Err("Resource pack is larger than the 80 MB limit.".to_string());
    }

    let guessed_name = clean
        .split('?')
        .next()
        .unwrap_or(clean)
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("server_pack.zip");

    import_pack_bytes(guessed_name, &bytes, Some(clean.to_string()), base_item_override)
}

pub async fn install_geyser_optional_pack() -> Result<PackRecord, String> {
    let client = reqwest::Client::builder()
        .user_agent("JamptorConnect/2.3")
        .connect_timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .get(GEYSER_OPTIONAL_PACK_URL)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("GeyserOptionalPack download HTTP {}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if !bytes.starts_with(b"PK\x03\x04") {
        return Err("Downloaded GeyserOptionalPack failed integrity check.".to_string());
    }

    fs::create_dir_all(geyser_packs_dir()).map_err(|e| e.to_string())?;
    let dest = geyser_packs_dir().join("geyser_optional_pack.mcpack");
    fs::write(&dest, &bytes).map_err(|e| e.to_string())?;

    let rec = PackRecord {
        id: "geyser_optional_pack".to_string(),
        name: "GeyserOptionalPack (Java Animations & UI)".to_string(),
        kind: "optional-pack".to_string(),
        source_url: Some(GEYSER_OPTIONAL_PACK_URL.to_string()),
        base_item: "native".to_string(),
        custom_items_count: 0,
        vanilla_textures_count: 0,
        size_bytes: bytes.len() as u64,
        updated_at: Utc::now().to_rfc3339(),
    };
    upsert_record(rec.clone());
    Ok(rec)
}

pub fn remove_pack(id: &str) -> Vec<PackRecord> {
    let safe = sanitize_id(id);
    let _ = fs::remove_file(geyser_packs_dir().join(format!("{}.mcpack", safe)));
    let _ = fs::remove_file(geyser_mappings_dir().join(format!("{}.json", safe)));
    let mut records = load_pack_records();
    records.retain(|r| r.id != safe);
    save_pack_records(&records);
    records
}

fn upsert_record(rec: PackRecord) {
    let mut records = load_pack_records();
    if let Some(pos) = records.iter().position(|r| r.id == rec.id) {
        records[pos] = rec;
    } else {
        records.push(rec);
    }
    save_pack_records(&records);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_real_heros_journey_pack_if_present() {
        let sample = PathBuf::from(
            r"C:\Users\Rakib\.gemini\antigravity\brain\33c323d4-f10f-4d52-8574-92e4866bade0\.user_uploaded\media_1798495847348_ad3cf2ef.zip",
        );
        if !sample.exists() {
            return;
        }
        let tmp = std::env::temp_dir().join("jamptor-pack-unit-test");
        let _ = fs::remove_dir_all(&tmp);
        std::env::set_var("JAMPTOR_DATA_DIR", &tmp);

        let bytes = fs::read(&sample).expect("read sample zip");
        let rec = import_pack_bytes("HerosJourney-v2.0.4-Resource-Pack.zip", &bytes, None, None)
            .expect("convert java pack");
        assert_eq!(rec.kind, "converted-java");
        assert_eq!(rec.custom_items_count, 16);

        let mcpack = tmp.join("runtime").join("geyser").join("packs").join(format!("{}.mcpack", rec.id));
        let mapping = tmp.join("runtime").join("geyser").join("custom_mappings").join(format!("{}.json", rec.id));
        assert!(mcpack.exists());
        assert!(mapping.exists());
        let mapping_json: Value = serde_json::from_str(&fs::read_to_string(&mapping).unwrap()).unwrap();
        assert_eq!(mapping_json["format_version"], 2);
        assert_eq!(mapping_json["items"]["minecraft:ender_eye"].as_array().unwrap().len(), 16);
    }
}
