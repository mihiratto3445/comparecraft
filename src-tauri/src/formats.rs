//! File formats (Tools › File Formats): which viewer a file opens in and, for text formats, the
//! grammar, importance defaults, editing options and conversions used to compare it.
//!
//! The built-in list lives in `src/fileFormats.json`, shared with the UI. A `fileFormats` array
//! in settings.json replaces it once the user edits the list.

use crate::grammar::GrammarRule;
use serde::{Deserialize, Serialize};
use std::io;
use std::path::Path;
use std::process::{Command, Stdio};

const BUILTIN: &str = include_str!("../../src/fileFormats.json");

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Conversion {
    /// Command run on load: `%s` is the original file, `%t` the converted text file to write.
    pub load: String,
    /// Optional command run on save: `%s` is the saved text, `%t` the original file to write.
    pub save: String,
    pub disable_editing: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct External {
    /// Quick compare command; its exit code 0 means same. `%1`/`%2` are the files.
    pub quick: String,
    /// Compare command (`%1`, `%2`) and merge command (`%1`, `%2`, `%3` base, `%4` output).
    pub compare: String,
    pub merge: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct FileFormat {
    pub name: String,
    /// "text", "table", "picture", "hex" or "external".
    pub kind: String,
    /// `;`-separated file name masks.
    pub masks: String,
    pub grammar: Vec<GrammarRule>,
    /// Grammar items that are unimportant by default.
    pub unimportant: Vec<String>,
    pub tab_size: u32,
    pub insert_spaces: bool,
    pub lines_independent: bool,
    pub column_based: bool,
    pub convert: Conversion,
    /// Break lines longer than this many characters on load (0 = off).
    pub chars_per_line: u32,
    pub trim_trailing: bool,
    pub spaces_to_tabs: bool,
    pub external: External,
}

pub fn builtin() -> Vec<FileFormat> {
    serde_json::from_str(BUILTIN).expect("built-in file formats")
}

/// The user's list from settings.json, or the built-in list.
pub fn all() -> Vec<FileFormat> {
    crate::settings::load()
        .get("fileFormats")
        .and_then(|v| serde_json::from_value::<Vec<FileFormat>>(v.clone()).ok())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(builtin)
}

/// Whether a file name matches one of the `;`-separated masks (case-insensitive, `*` and `?`).
pub fn matches(masks: &str, path: &str) -> bool {
    let name = Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.to_string());
    masks.split(';').map(str::trim).filter(|m| !m.is_empty()).any(|m| crate::folder::glob_match(m, &name))
}

/// The first format in `list` whose masks match `path`.
pub fn find<'a>(list: &'a [FileFormat], path: &str) -> Option<&'a FileFormat> {
    list.iter().find(|f| matches(&f.masks, path))
}

/// The text format for a pair of files: the left file's, else the right file's.
pub fn text_format_for(list: &[FileFormat], left: &str, right: &str) -> Option<FileFormat> {
    [left, right].iter().filter(|p| !p.is_empty()).find_map(|p| find(list, p)).filter(|f| f.kind == "text").cloned()
}

/// Comparison rules extended by a format's grammar and default unimportant items.
pub fn apply(rules: &mut crate::diff::Rules, f: &FileFormat) {
    rules.grammar = f.grammar.clone();
    if rules.unimportant_items.is_empty() {
        rules.unimportant_items = f.unimportant.clone();
    }
    rules.lines_independent = f.lines_independent;
    rules.column_based = f.column_based;
}

/// Quick compare through an External format's quick command (`%1`, `%2`): exit code 0 means the
/// files are the same. `None` when the files don't belong to such a format.
pub fn external_quick(list: &[FileFormat], left: &str, right: &str) -> Option<i32> {
    let f = find(list, left).filter(|f| f.kind == "external" && !f.external.quick.trim().is_empty())?;
    Some(match run(&f.external.quick, &[("1", left), ("2", right)]) {
        Ok(0) => crate::quick::RULES_SAME,
        Ok(_) => crate::quick::RULES_DIFFERENT,
        Err(_) => crate::quick::UNKNOWN_ERROR,
    })
}

/// Splits a command line into words, honouring double and single quotes.
pub fn shell_words(cmd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut any = false;
    for c in cmd.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                any = true;
            }
            None if c.is_whitespace() => {
                if any || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
                any = false;
            }
            None => cur.push(c),
        }
    }
    if any || !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Runs a command template, replacing `%name` placeholders in each word; returns the exit code.
pub fn run(template: &str, vars: &[(&str, &str)]) -> io::Result<i32> {
    let words: Vec<String> = shell_words(template)
        .into_iter()
        .map(|w| vars.iter().fold(w, |acc, (k, v)| acc.replace(&format!("%{k}"), v)))
        .collect();
    let Some((prog, args)) = words.split_first() else {
        return Err(io::Error::other("empty command"));
    };
    let status = Command::new(prog).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).status()?;
    Ok(status.code().unwrap_or(-1))
}

/// Converts `path` with a load command and reads the converted text.
pub fn convert_load(path: &str, command: &str) -> io::Result<crate::fileio::TextFile> {
    let dir = std::env::temp_dir().join("comparecraft-convert");
    std::fs::create_dir_all(&dir)?;
    let target = dir.join(format!(
        "{}-{}.txt",
        std::process::id(),
        Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    ));
    let real = crate::archive::resolve(path)?;
    let code = run(command, &[("s", &real.to_string_lossy()), ("t", &target.to_string_lossy())])?;
    if code != 0 || !target.exists() {
        return Err(io::Error::other(format!("conversion failed (exit code {code})")));
    }
    let mut file = crate::fileio::load_text(&target.to_string_lossy())?;
    let _ = std::fs::remove_file(&target);
    let meta = std::fs::metadata(&real)?;
    file.path = path.to_string();
    file.size = meta.len();
    file.modified = crate::fileio::modified_ms(&meta);
    Ok(file)
}

/// Runs a save command: `%s` is the text just written to a temporary file, `%t` the real file.
pub fn convert_save(saved_text: &Path, target: &str, command: &str) -> io::Result<()> {
    let code = run(command, &[("s", &saved_text.to_string_lossy()), ("t", target)])?;
    if code != 0 {
        return Err(io::Error::other(format!("save conversion failed (exit code {code})")));
    }
    Ok(())
}

/// Breaks lines longer than `n` characters (Format › Conversion › characters per line).
pub fn break_lines(lines: Vec<String>, n: usize) -> Vec<String> {
    if n == 0 {
        return lines;
    }
    let mut out = Vec::with_capacity(lines.len());
    for l in lines {
        let chars: Vec<char> = l.chars().collect();
        if chars.len() <= n {
            out.push(l);
            continue;
        }
        for chunk in chars.chunks(n) {
            out.push(chunk.iter().collect());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_formats_parse_and_compile() {
        let list = builtin();
        assert!(list.len() > 10);
        for f in &list {
            for r in &f.grammar {
                if r.kind == "regex" {
                    assert!(regex::Regex::new(&r.pattern).is_ok(), "{}: {}", f.name, r.pattern);
                }
            }
        }
        assert_eq!(find(&list, "/x/main.rs").unwrap().name, "Rust");
        assert_eq!(find(&list, "C:\\a\\Program.CS").unwrap().name, "C#");
        assert_eq!(find(&list, "data.xlsx").unwrap().kind, "table");
        assert_eq!(find(&list, "README").unwrap().name, "Everything else");
    }

    #[test]
    fn format_comments_become_unimportant() {
        let list = builtin();
        let mut rules = crate::diff::Rules::default();
        apply(&mut rules, find(&list, "a.py").unwrap());
        let v = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let r = crate::diff::diff_lines(&v(&["x = 1  # old"]), &v(&["x = 1  # new"]), &rules);
        assert_eq!(r.important, 0);
    }

    #[test]
    fn words_and_breaks() {
        assert_eq!(shell_words(r#"tool "a b" 'c d' e"#), vec!["tool", "a b", "c d", "e"]);
        assert_eq!(break_lines(vec!["abcdefg".into(), "ab".into()], 3), vec!["abc", "def", "g", "ab"]);
    }

    #[cfg(unix)]
    #[test]
    fn external_quick_compare_uses_exit_code() {
        let list = vec![FileFormat { name: "Ext".into(), kind: "external".into(), masks: "*.ext".into(), external: External { quick: "cmp -s %1 %2".into(), ..Default::default() }, ..Default::default() }];
        let d = tempfile::tempdir().unwrap();
        let (a, b, c) = (d.path().join("a.ext"), d.path().join("b.ext"), d.path().join("c.ext"));
        std::fs::write(&a, "x").unwrap();
        std::fs::write(&b, "x").unwrap();
        std::fs::write(&c, "y").unwrap();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        assert_eq!(external_quick(&list, &s(&a), &s(&b)), Some(crate::quick::RULES_SAME));
        assert_eq!(external_quick(&list, &s(&a), &s(&c)), Some(crate::quick::RULES_DIFFERENT));
        assert_eq!(external_quick(&list, "x.txt", "y.txt"), None);
    }

    #[cfg(unix)]
    #[test]
    fn load_conversion_runs_command() {
        let d = tempfile::tempdir().unwrap();
        let src = d.path().join("in.dat");
        std::fs::write(&src, "hello\n").unwrap();
        let f = convert_load(src.to_str().unwrap(), "cp %s %t").unwrap();
        assert_eq!(f.lines, vec!["hello"]);
        assert_eq!(f.path, src.to_str().unwrap());
        assert!(convert_load(src.to_str().unwrap(), "false").is_err());
    }
}
