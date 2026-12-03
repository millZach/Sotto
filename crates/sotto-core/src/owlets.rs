//! Owlets on a host (ADR-0213): Sotto's named helpers, each a project-bound thread in its own
//! folder under `<data_dir>/owlets/<name>`, matching `src/shared/owlets.ts` and
//! `src/main/agents/owlets.ts`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const OWLETS_FOLDER: &str = "owlets";
pub const OWLET_NAME_MAX: usize = 40;
pub const OWLET_ROLE_MAX: usize = 200;
pub const OWLET_PROVIDERS: &[&str] = &["claude", "codex"];

pub const OWLET_REFUSAL_OFF: &str = "Owlets are available in Sotto Owl. Nothing was changed.";
pub const OWLET_REFUSAL_EMPTY: &str = "Give the owlet a name. Nothing was changed.";
pub const OWLET_REFUSAL_LONG: &str = "Keep the name to 40 characters. Nothing was changed.";
pub const OWLET_REFUSAL_CHARACTERS: &str =
    "Use letters, numbers, spaces and hyphens in the name. Nothing was changed.";
pub const OWLET_REFUSAL_ROLE: &str = "Keep the role to 200 characters. Nothing was changed.";
pub const OWLET_REFUSAL_TAKEN: &str =
    "An owlet on this computer has that name, or a folder by that name. Choose another name. Nothing was changed.";
pub const OWLET_REFUSAL_PROVIDER: &str =
    "An owlet runs on Claude Code or Codex, whose own memory Sotto turns off. Choose one of their models. Nothing was changed.";
pub const OWLET_REFUSAL_EXISTS: &str = "This owlet already exists. Nothing was changed.";
pub const OWLET_REFUSAL_MODEL: &str =
    "That model or its options are not ready on that computer. Choose a ready model. Nothing was made.";
pub const OWLET_REFUSAL_NOT_OWLET: &str = "This thread is not an owlet. Nothing was changed.";
pub const OWLET_REFUSAL_UNAVAILABLE: &str =
    "Owlets are unavailable on this computer. Update Sotto there. Nothing was changed.";
pub const OWLET_REFUSAL_NO_PROJECT: &str =
    "The owlet's folder did not appear as a project. Its folder was kept. Try again.";
pub const OWLET_REFUSAL_STOPPING: &str = "Sotto is stopping. Nothing more was made.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOwlet {
    pub name: String,
    pub role: String,
}

impl AgentOwlet {
    pub fn from_thread_extra(extra: &serde_json::Map<String, Value>) -> Option<Self> {
        let obj = extra.get("owlet")?.as_object()?;
        let name = obj.get("name")?.as_str()?.to_string();
        let role = obj.get("role")?.as_str()?.to_string();
        Some(Self { name, role })
    }

    pub fn to_value(&self) -> Value {
        json!({ "name": self.name, "role": self.role })
    }
}

/// Whether a thread's `extra` map carries a valid owlet object (ignoring `"owlet": null`).
pub fn is_owlet_thread(extra: &serde_json::Map<String, Value>) -> bool {
    AgentOwlet::from_thread_extra(extra).is_some()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwletNameProblem {
    Empty,
    Long,
    Characters,
}

impl OwletNameProblem {
    pub fn refusal(self) -> &'static str {
        match self {
            Self::Empty => OWLET_REFUSAL_EMPTY,
            Self::Long => OWLET_REFUSAL_LONG,
            Self::Characters => OWLET_REFUSAL_CHARACTERS,
        }
    }
}

pub fn owlet_provider_allowed(provider: Option<&str>) -> bool {
    provider.is_some_and(|p| OWLET_PROVIDERS.contains(&p))
}

fn is_combining_mark(ch: char) -> bool {
    matches!(
        ch as u32,
        0x0300..=0x036F
            | 0x0483..=0x0489
            | 0x0591..=0x05BD
            | 0x05BF
            | 0x05C1..=0x05C2
            | 0x05C4..=0x05C5
            | 0x05C7
            | 0x0610..=0x061A
            | 0x064B..=0x065F
            | 0x0670
            | 0x06D6..=0x06DC
            | 0x06DF..=0x06E4
            | 0x06E7..=0x06E8
            | 0x06EA..=0x06ED
            | 0x0900..=0x0903
            | 0x093A..=0x094F
            | 0x0951..=0x0957
            | 0x0962..=0x0963
            | 0x0981..=0x0983
            | 0x09BC
            | 0x09BE..=0x09C4
            | 0x09C7..=0x09C8
            | 0x09CB..=0x09CD
            | 0x09D7
            | 0x09E2..=0x09E3
            | 0x0A01..=0x0A03
            | 0x0A3C
            | 0x0A3E..=0x0A42
            | 0x0A47..=0x0A48
            | 0x0A4B..=0x0A4D
            | 0x0A81..=0x0A83
            | 0x0ABC
            | 0x0ABE..=0x0AC5
            | 0x0AC7..=0x0AC9
            | 0x0ACB..=0x0ACD
            | 0x0B82
            | 0x0BBE..=0x0BC2
            | 0x0BC6..=0x0BC8
            | 0x0BCA..=0x0BCD
            | 0x0BD7
            | 0x0C00..=0x0C04
            | 0x0C3E..=0x0C44
            | 0x0C46..=0x0C48
            | 0x0C4A..=0x0C4D
            | 0x0C81..=0x0C83
            | 0x0CBC
            | 0x0CBE..=0x0CC4
            | 0x0CC6..=0x0CC8
            | 0x0CCA..=0x0CCD
            | 0x0D00..=0x0D03
            | 0x0D3B..=0x0D44
            | 0x0D46..=0x0D48
            | 0x0D4A..=0x0D4D
            | 0x0D81..=0x0D83
            | 0x0DCA
            | 0x0DCF..=0x0DD4
            | 0x0DD6
            | 0x0DD8..=0x0DDF
            | 0x0E31
            | 0x0E34..=0x0E3A
            | 0x0E47..=0x0E4E
            | 0x0EB1
            | 0x0EB4..=0x0EBC
            | 0x0EC8..=0x0ECD
            | 0x0F18..=0x0F19
            | 0x0F35
            | 0x0F37
            | 0x0F39
            | 0x0F71..=0x0F84
            | 0x0F86..=0x0F87
            | 0x0F8D..=0x0FBC
            | 0x102B..=0x103E
            | 0x17B4..=0x17D3
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x20D0..=0x20FF
            | 0x3099..=0x309A
            | 0xFE20..=0xFE2F
    )
}

/// Excludes Unicode `Other_Alphabetic` symbols/numbers that Rust's `char::is_alphabetic` accepts
/// but ECMAScript `\p{L}` rejects (e.g., circled letters `Ⓐ`..`ⓩ` and Roman numerals).
fn is_unicode_letter(ch: char) -> bool {
    if !ch.is_alphabetic() || is_combining_mark(ch) {
        return false;
    }
    !matches!(
        ch as u32,
        0x2160..=0x2188 // Number Forms (Roman numerals, category Nl not L)
            | 0x24B6..=0x24E9 // Circled Latin letters (category So, e.g. Ⓐ)
            | 0x1F130..=0x1F189 // Squared/negative circled Latin letters (category So)
    )
}

/// Composes common Latin base + combining diacritic sequences into canonical NFC form so NFD
/// spellings (e.g. `Cafe\u{0301}`) match Node's `String.prototype.normalize('NFC')` (`Café`).
fn compose_latin_nfc(base: char, mark: char) -> Option<char> {
    match (base, mark) {
        ('A', '\u{0300}') => Some('\u{00C0}'), ('A', '\u{0301}') => Some('\u{00C1}'),
        ('A', '\u{0302}') => Some('\u{00C2}'), ('A', '\u{0303}') => Some('\u{00C3}'),
        ('A', '\u{0308}') => Some('\u{00C4}'), ('A', '\u{030A}') => Some('\u{00C5}'),
        ('C', '\u{0327}') => Some('\u{00C7}'),
        ('E', '\u{0300}') => Some('\u{00C8}'), ('E', '\u{0301}') => Some('\u{00C9}'),
        ('E', '\u{0302}') => Some('\u{00CA}'), ('E', '\u{0308}') => Some('\u{00CB}'),
        ('I', '\u{0300}') => Some('\u{00CC}'), ('I', '\u{0301}') => Some('\u{00CD}'),
        ('I', '\u{0302}') => Some('\u{00CE}'), ('I', '\u{0308}') => Some('\u{00CF}'),
        ('N', '\u{0303}') => Some('\u{00D1}'),
        ('O', '\u{0300}') => Some('\u{00D2}'), ('O', '\u{0301}') => Some('\u{00D3}'),
        ('O', '\u{0302}') => Some('\u{00D4}'), ('O', '\u{0303}') => Some('\u{00D5}'),
        ('O', '\u{0308}') => Some('\u{00D6}'),
        ('U', '\u{0300}') => Some('\u{00D9}'), ('U', '\u{0301}') => Some('\u{00DA}'),
        ('U', '\u{0302}') => Some('\u{00DB}'), ('U', '\u{0308}') => Some('\u{00DC}'),
        ('Y', '\u{0301}') => Some('\u{00DD}'),
        ('a', '\u{0300}') => Some('\u{00E0}'), ('a', '\u{0301}') => Some('\u{00E1}'),
        ('a', '\u{0302}') => Some('\u{00E2}'), ('a', '\u{0303}') => Some('\u{00E3}'),
        ('a', '\u{0308}') => Some('\u{00E4}'), ('a', '\u{030A}') => Some('\u{00E5}'),
        ('c', '\u{0327}') => Some('\u{00E7}'),
        ('e', '\u{0300}') => Some('\u{00E8}'), ('e', '\u{0301}') => Some('\u{00E9}'),
        ('e', '\u{0302}') => Some('\u{00EA}'), ('e', '\u{0308}') => Some('\u{00EB}'),
        ('i', '\u{0300}') => Some('\u{00EC}'), ('i', '\u{0301}') => Some('\u{00ED}'),
        ('i', '\u{0302}') => Some('\u{00EE}'), ('i', '\u{0308}') => Some('\u{00EF}'),
        ('n', '\u{0303}') => Some('\u{00F1}'),
        ('o', '\u{0300}') => Some('\u{00F2}'), ('o', '\u{0301}') => Some('\u{00F3}'),
        ('o', '\u{0302}') => Some('\u{00F4}'), ('o', '\u{0303}') => Some('\u{00F5}'),
        ('o', '\u{0308}') => Some('\u{00F6}'),
        ('u', '\u{0300}') => Some('\u{00F9}'), ('u', '\u{0301}') => Some('\u{00FA}'),
        ('u', '\u{0302}') => Some('\u{00FB}'), ('u', '\u{0308}') => Some('\u{00FC}'),
        ('y', '\u{0301}') => Some('\u{00FD}'), ('y', '\u{0308}') => Some('\u{00FF}'),
        ('C', '\u{030C}') => Some('\u{010C}'), ('c', '\u{030C}') => Some('\u{010D}'),
        ('S', '\u{030C}') => Some('\u{0160}'), ('s', '\u{030C}') => Some('\u{0161}'),
        ('Z', '\u{030C}') => Some('\u{017D}'), ('z', '\u{030C}') => Some('\u{017E}'),
        ('A', '\u{0304}') => Some('\u{0100}'), ('a', '\u{0304}') => Some('\u{0101}'),
        ('E', '\u{0304}') => Some('\u{0112}'), ('e', '\u{0304}') => Some('\u{0113}'),
        ('I', '\u{0304}') => Some('\u{012A}'), ('i', '\u{0304}') => Some('\u{012B}'),
        ('O', '\u{0304}') => Some('\u{014C}'), ('o', '\u{0304}') => Some('\u{014D}'),
        ('U', '\u{0304}') => Some('\u{016A}'), ('u', '\u{0304}') => Some('\u{016B}'),
        _ => None,
    }
}

pub fn normalize_nfc(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev: Option<char> = None;
    for ch in input.chars() {
        if let Some(p) = prev {
            if let Some(composed) = compose_latin_nfc(p, ch) {
                prev = Some(composed);
                continue;
            }
            out.push(p);
        }
        prev = Some(ch);
    }
    if let Some(p) = prev {
        out.push(p);
    }
    out
}

fn is_windows_reserved(name: &str) -> bool {
    let lower = name.to_lowercase();
    if matches!(lower.as_str(), "con" | "prn" | "aux" | "nul") {
        return true;
    }
    if let Some(rest) = lower.strip_prefix("com").or_else(|| lower.strip_prefix("lpt")) {
        let mut chars = rest.chars();
        if let (Some(ch), None) = (chars.next(), chars.next()) {
            return matches!(ch, '0'..='9' | '¹' | '²' | '³');
        }
    }
    false
}

/// Why a name cannot be an owlet's, or `None` when it can (`owletNameProblem` in `src/shared/owlets.ts`).
pub fn owlet_name_problem(name: &str) -> Option<OwletNameProblem> {
    let trimmed = normalize_nfc(name.trim());
    if trimmed.is_empty() {
        return Some(OwletNameProblem::Empty);
    }
    if trimmed.encode_utf16().count() > OWLET_NAME_MAX {
        return Some(OwletNameProblem::Long);
    }
    let mut chars = trimmed.chars();
    let first = chars.next()?;
    if !(is_unicode_letter(first) || first.is_numeric()) {
        return Some(OwletNameProblem::Characters);
    }
    for ch in chars {
        if !(is_unicode_letter(ch) || ch.is_numeric() || is_combining_mark(ch) || matches!(ch, ' ' | '\'' | '-')) {
            return Some(OwletNameProblem::Characters);
        }
    }
    if is_windows_reserved(&trimmed) {
        return Some(OwletNameProblem::Characters);
    }
    None
}

/// Validates name and role as `owletOf` (`src/main/agents/owlets.ts:39-44`).
pub fn validate_owlet(name: &str, role: &str) -> Result<AgentOwlet, &'static str> {
    if let Some(problem) = owlet_name_problem(name) {
        return Err(problem.refusal());
    }
    if name.encode_utf16().count() > OWLET_NAME_MAX * 2 {
        return Err(OWLET_REFUSAL_LONG);
    }
    if role.encode_utf16().count() > OWLET_ROLE_MAX * 2 {
        return Err(OWLET_REFUSAL_ROLE);
    }
    let trimmed_role = role.trim();
    if trimmed_role.encode_utf16().count() > OWLET_ROLE_MAX {
        return Err(OWLET_REFUSAL_ROLE);
    }
    Ok(AgentOwlet {
        name: normalize_nfc(name.trim()),
        role: trimmed_role.to_string(),
    })
}

/// Case-insensitive NFC name comparison (`sameOwletName` in `src/shared/owlets.ts`).
pub fn same_owlet_name(a: &str, b: &str) -> bool {
    normalize_nfc(a.trim()).to_lowercase() == normalize_nfc(b.trim()).to_lowercase()
}

pub fn owlets_root(data_directory: &Path) -> PathBuf {
    data_directory.join(OWLETS_FOLDER)
}

pub fn owlet_folder(data_directory: &Path, name: &str) -> PathBuf {
    owlets_root(data_directory).join(name)
}

/// Whether `folder` is inside `<data_directory>/owlets/` so Claude/Codex disable provider memory there
/// (`inOwletFolder` in `src/main/agents/owlets.ts:23-28`, ADR-0213 decision 4).
pub fn in_owlet_folder(data_directory: &Path, folder: &str) -> bool {
    if folder.trim().is_empty() {
        return false;
    }
    let root_folded = fold_path(&owlets_root(data_directory));
    let folder_folded = fold_path(Path::new(folder));
    folder_folded.starts_with(&format!("{root_folded}/"))
}

fn fold_path(path: &Path) -> String {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().map_or_else(|_| path.to_path_buf(), |cwd| cwd.join(path))
    };
    let raw = abs.to_string_lossy().replace('\\', "/");
    let trimmed = raw.trim_end_matches('/');
    if cfg!(windows) {
        trimmed.to_lowercase()
    } else {
        trimmed.to_string()
    }
}

/// Whether `project_path` is a folder inside `<data_dir>/owlets/` not referenced by any owlet thread
/// (`strayOwletFolder` in `src/main/agents/owlets.ts:144-147`).
pub fn stray_owlet_folder(
    root: &Path,
    project_path: &str,
    project_id: &str,
    owlet_projects: &HashSet<String>,
) -> bool {
    if owlet_projects.contains(project_id) {
        return false;
    }
    let root_folded = fold_path(root);
    let path_folded = fold_path(Path::new(project_path));
    path_folded.starts_with(&format!("{root_folded}/"))
}

/// System instructions given to an owlet's provider (`owletInstructions` in `src/shared/owlets.ts`).
pub fn owlet_instructions(owlet: &AgentOwlet) -> String {
    let mut lines = vec![format!(
        "You are {}, an owlet: a long-lived helper the user named in Sotto. Every conversation with you is more turns in this one thread, in a folder of your own.",
        owlet.name
    )];
    if !owlet.role.is_empty() {
        lines.push(format!("Your role, in the user's words: {}", owlet.role));
    }
    lines.push("The user answers every question and permission card; you never answer your own.".into());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_owlet_names_and_roles_like_node() {
        assert_eq!(owlet_name_problem("   "), Some(OwletNameProblem::Empty));
        assert_eq!(owlet_name_problem(&"a".repeat(41)), Some(OwletNameProblem::Long));
        assert_eq!(owlet_name_problem("../bad"), Some(OwletNameProblem::Characters));
        assert_eq!(owlet_name_problem("CON"), Some(OwletNameProblem::Characters));
        assert_eq!(owlet_name_problem("lpt1"), Some(OwletNameProblem::Characters));
        assert_eq!(owlet_name_problem("com²"), Some(OwletNameProblem::Characters));
        assert_eq!(owlet_name_problem("Probe owlet"), None);
        assert_eq!(owlet_name_problem("O'Reilly-Helper 2"), None);
        assert_eq!(owlet_name_problem("か\u{3099}いど"), None);
        assert_eq!(owlet_name_problem("Ⓐlpha"), Some(OwletNameProblem::Characters));
        assert_eq!(owlet_name_problem("🅰lpha"), Some(OwletNameProblem::Characters));
        assert_eq!(owlet_name_problem("Ⅰ"), None);

        let ok = validate_owlet("  Probe owlet  ", "  Answers probes  ").unwrap();
        assert_eq!(ok.name, "Probe owlet");
        assert_eq!(ok.role, "Answers probes");
        let nfc = validate_owlet("Cafe\u{0301}", "Role").unwrap();
        assert_eq!(nfc.name, "Café");
        assert!(same_owlet_name("Cafe\u{0301}", "café"));
        assert_eq!(validate_owlet("Probe", &"x".repeat(201)), Err(OWLET_REFUSAL_ROLE));
        assert!(same_owlet_name("Probe Owlet", "  probe owlet "));
    }

    #[test]
    fn detects_owlet_folders_and_stray_owlet_folders() {
        let data = Path::new("/data");
        assert!(in_owlet_folder(data, "/data/owlets/Probe"));
        assert!(!in_owlet_folder(data, "/data/owlets"));
        assert!(!in_owlet_folder(data, "/data/projects/App"));
        assert!(!in_owlet_folder(data, ""));

        let root = Path::new("/data/owlets");
        let mut active = HashSet::new();
        active.insert("p-active".to_string());
        assert!(stray_owlet_folder(root, "/data/owlets/Orphan", "p-orphan", &active));
        assert!(!stray_owlet_folder(root, "/data/owlets/Active", "p-active", &active));
        assert!(!stray_owlet_folder(root, "/data/projects/App", "p-other", &active));
    }
}
