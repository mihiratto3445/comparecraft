//! Folder comparison and synchronization.

use crate::archive::{self, Archive};
use crate::remote;
use crate::fileio::{make_backup, modified_ms, BackupSpec};
use crate::quick::{crc32_file, files_binary_equal, rules_verdict, BINARY_DIFFERENT, BINARY_SAME, RULES_SAME, SIMILAR};
use crate::snapshot::{self, Snapshot};
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparisonProgress {
    pub phase: &'static str,
    pub completed: usize,
    pub total: Option<usize>,
    pub discovered: usize,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FolderOptions {
    /// "timesize" | "size" | "binary" | "crc" | "rules"
    pub criteria: String,
    pub time_tolerance_secs: i64,
    /// Semicolon separated include masks for files (e.g. "*.rs;*.toml").
    pub include: String,
    /// Semicolon separated exclude masks for files and folders.
    pub exclude: String,
    /// Semicolon separated include masks for folders; empty or "*" includes all folders.
    pub include_folders: String,
    /// Date, size and content filters applied to files.
    pub other_filters: Vec<OtherFilter>,
    /// Skip protected operating system files (hidden + system attributes; Windows only).
    pub exclude_hidden: bool,
    /// Ignore folder structure: compare all files of both trees, paired by file name.
    pub flatten: bool,
    /// Timestamps exactly one hour apart are considered equal.
    pub ignore_dst: bool,
    /// Timestamps a whole number of hours (up to 24) apart are considered equal.
    pub ignore_tz: bool,
    pub ignore_case_names: bool,
    pub follow_symlinks: bool,
    pub dot_names_first: bool,
    /// Mark one-sided files whose identical content sits at another path as moved/renamed.
    pub detect_moves: bool,
    /// Skip items excluded by `.gitignore` files (and the `.git` folder).
    pub use_gitignore: bool,
    /// Items forced to be compared with each other although their names differ ("Align With").
    pub align: Vec<Alignment>,
    /// Show archive files (zip, jar, war, ear) as folders of their contents.
    pub expand_archives: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Alignment {
    /// Relative path of the parent folder ("" for the base folder), as shown on the left.
    pub parent: String,
    pub left: String,
    pub right: String,
}

/// A file filter on date, size or content. Files matching the condition are excluded.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct OtherFilter {
    /// "date" | "size" | "content"
    pub kind: String,
    pub enabled: bool,
    /// date: exclude files newer (true) or older (false) than the threshold.
    pub newer: bool,
    /// date: threshold relative to now, in days (takes precedence over `date`).
    pub days: Option<u32>,
    /// date: absolute threshold in ms since the epoch.
    pub date: Option<i64>,
    /// size: exclude files larger (true) or smaller (false) than `size` bytes.
    pub larger: bool,
    pub size: u64,
    /// content: exclude files not containing (true) or containing (false) `text`.
    pub not_containing: bool,
    pub text: String,
    pub case_sensitive: bool,
    pub whole_words: bool,
    pub regex: bool,
}

impl Default for OtherFilter {
    fn default() -> Self {
        OtherFilter {
            kind: String::new(),
            enabled: true,
            newer: false,
            days: None,
            date: None,
            larger: false,
            size: 0,
            not_containing: false,
            text: String::new(),
            case_sensitive: false,
            whole_words: false,
            regex: false,
        }
    }
}

impl FolderOptions {
    fn eq_names(&self, a: &str, b: &str) -> bool {
        if self.ignore_case_names { a.to_lowercase() == b.to_lowercase() } else { a == b }
    }
    fn name_key(&self, a: &str) -> String {
        if self.ignore_case_names { a.to_lowercase() } else { a.to_string() }
    }
}

impl Default for FolderOptions {
    fn default() -> Self {
        FolderOptions {
            criteria: "timesize".into(),
            time_tolerance_secs: 2,
            include: "*".into(),
            exclude: String::new(),
            include_folders: String::new(),
            other_filters: vec![],
            exclude_hidden: false,
            flatten: false,
            ignore_dst: false,
            ignore_tz: false,
            ignore_case_names: cfg!(any(windows, target_os = "macos")),
            follow_symlinks: false,
            dot_names_first: true,
            detect_moves: true,
            use_gitignore: false,
            align: vec![],
            expand_archives: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Side {
    pub name: String,
    pub size: u64,
    pub modified: Option<i64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Same,
    Similar,
    Diff,
    Left,
    Right,
    Error,
}

/// Verdict of a content comparison of a file pair, shown in the center column.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Content {
    SameBinary,
    Same,
    Similar,
    Different,
    DifferentBinary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub name: String,
    pub rel: String,
    pub dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left: Option<Side>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right: Option<Side>,
    /// Flattened compare: relative path of the item on each side.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right_path: Option<String>,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Result of the content comparison, when the criteria compared contents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Content>,
    /// Orphan whose identical content exists on the other side: that item's relative path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Node>,
}

impl Node {
    fn new(name: &str, rel: &str, dir: bool, status: Status) -> Node {
        Node {
            name: name.into(),
            rel: rel.into(),
            dir,
            left: None,
            right: None,
            left_path: None,
            right_path: None,
            status,
            newer: None,
            error: None,
            content: None,
            moved: None,
            children: vec![],
        }
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub files: u32,
    pub same: u32,
    pub similar: u32,
    pub diff: u32,
    pub left_only: u32,
    pub right_only: u32,
    /// Orphan pairs whose identical content sits at another path (counted once per pair).
    pub moved: u32,
    pub errors: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderResult {
    pub root: Node,
    pub summary: Summary,
}

fn lower_chars(s: &str) -> Vec<char> {
    s.to_lowercase().chars().collect()
}

/// Case-insensitive glob match supporting `*` and `?`, compiled once per mask.
struct Glob {
    chars: Vec<char>,
    /// "*" matches everything.
    all: bool,
    /// "*." selects names without an extension, as in the reference tool's filters.
    no_ext: bool,
}

impl Glob {
    fn new(pattern: &str) -> Glob {
        Glob { chars: lower_chars(pattern), all: pattern == "*", no_ext: pattern == "*." }
    }

    /// `n` is the already lowercased name.
    fn matches(&self, n: &[char]) -> bool {
        if self.all {
            return true;
        }
        if self.no_ext {
            return !n.contains(&'.');
        }
        let p = &self.chars;
        let (mut pi, mut ni) = (0usize, 0usize);
        let (mut star, mut mark) = (None, 0usize);
        while ni < n.len() {
            if pi < p.len() && (p[pi] == '?' || p[pi] == n[ni]) {
                pi += 1;
                ni += 1;
            } else if pi < p.len() && p[pi] == '*' {
                star = Some(pi);
                mark = ni;
                pi += 1;
            } else if let Some(s) = star {
                pi = s + 1;
                mark += 1;
                ni = mark;
            } else {
                return false;
            }
        }
        while pi < p.len() && p[pi] == '*' {
            pi += 1;
        }
        pi == p.len()
    }
}

/// Case-insensitive glob match supporting `*` and `?`.
pub fn glob_match(pattern: &str, name: &str) -> bool {
    Glob::new(pattern).matches(&lower_chars(name))
}

struct Masks {
    include: Vec<Glob>,
    exclude_files: Vec<Glob>,
    exclude_dirs: Vec<Glob>,
    /// Excludes anchored to the base folder (e.g. "/src/gen/" or "\docs\a.txt"), matched against the relative path.
    exclude_rel_files: Vec<Glob>,
    exclude_rel_dirs: Vec<Glob>,
    /// Folder include masks (name masks and base-anchored ones); both empty = all folders.
    include_dirs: Vec<Glob>,
    include_rel_dirs: Vec<Glob>,
}

/// Normalizes a base-anchored mask to "a/b" form, or None for a plain name mask.
fn rel_mask(m: &str) -> Option<String> {
    let t = m.replace('\\', "/");
    if !t.contains('/') {
        return None;
    }
    Some(t.trim_start_matches('/').to_string())
}

fn split_masks(s: &str) -> Vec<String> {
    s.split(';').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()
}

impl Masks {
    fn new(o: &FolderOptions) -> Masks {
        // As in the reference tool's -filters syntax, a leading '-' marks an exclusion.
        let (negated, mut include): (Vec<String>, Vec<String>) = split_masks(&o.include).into_iter().partition(|m| m.starts_with('-'));
        include.retain(|m| !m.ends_with('/') && !m.ends_with('\\'));
        if include.is_empty() {
            include.push("*".into());
        }
        let mut masks = Masks {
            include: include.into_iter().map(|m| Glob::new(&m)).collect(),
            exclude_files: vec![],
            exclude_dirs: vec![],
            exclude_rel_files: vec![],
            exclude_rel_dirs: vec![],
            include_dirs: vec![],
            include_rel_dirs: vec![],
        };
        let excludes = split_masks(&o.exclude).into_iter().chain(negated.into_iter().map(|m| m[1..].to_string()));
        for m in excludes {
            let dir_only = m.ends_with('/') || m.ends_with('\\');
            let body = m.trim_end_matches(['/', '\\']).to_string();
            match rel_mask(&body) {
                Some(r) => {
                    if !dir_only {
                        masks.exclude_rel_files.push(Glob::new(&r));
                    }
                    masks.exclude_rel_dirs.push(Glob::new(&r));
                }
                None => {
                    if !dir_only {
                        masks.exclude_files.push(Glob::new(&body));
                    }
                    masks.exclude_dirs.push(Glob::new(&body));
                }
            }
        }
        let dir_includes = split_masks(&o.include_folders);
        if !dir_includes.iter().any(|m| m == "*") {
            for m in dir_includes {
                let body = m.trim_end_matches(['/', '\\']);
                match rel_mask(body) {
                    Some(r) => masks.include_rel_dirs.push(Glob::new(&r)),
                    None => masks.include_dirs.push(Glob::new(body)),
                }
            }
        }
        masks
    }
    fn file_ok(&self, name: &str, rel: &str) -> bool {
        let n = lower_chars(name);
        let r = if self.exclude_rel_files.is_empty() { vec![] } else { lower_chars(rel) };
        self.include.iter().any(|m| m.matches(&n))
            && !self.exclude_files.iter().any(|m| m.matches(&n))
            && !self.exclude_rel_files.iter().any(|m| m.matches(&r))
    }
    fn dir_ok(&self, name: &str, rel: &str) -> bool {
        let n = lower_chars(name);
        let r = if self.include_rel_dirs.is_empty() && self.exclude_rel_dirs.is_empty() { vec![] } else { lower_chars(rel) };
        let included = (self.include_dirs.is_empty() && self.include_rel_dirs.is_empty())
            || self.include_dirs.iter().any(|m| m.matches(&n))
            || self.include_rel_dirs.iter().any(|m| m.matches(&r));
        included && !self.exclude_dirs.iter().any(|m| m.matches(&n)) && !self.exclude_rel_dirs.iter().any(|m| m.matches(&r))
    }
}

/// One pattern of a `.gitignore` file.
#[derive(Debug, Clone)]
struct GitRule {
    /// Folder holding the `.gitignore`, relative to the comparison root ("" for the root).
    base: String,
    /// Pattern without a leading or trailing '/'.
    pattern: String,
    negated: bool,
    dir_only: bool,
    /// The pattern has no '/' and therefore matches a name at any depth below `base`.
    any_depth: bool,
}

impl GitRule {
    fn matches(&self, rel: &str, name: &str, is_dir: bool, ci: bool) -> bool {
        if self.dir_only && !is_dir {
            return false;
        }
        let Some(below) = path_below(&self.base, rel) else { return false };
        if self.any_depth {
            return glob_seg_match(&self.pattern, name, ci);
        }
        glob_path_match(&self.pattern, below, ci)
    }
}

/// `rel` below `base`, or None when it is not inside that folder.
fn path_below<'a>(base: &str, rel: &'a str) -> Option<&'a str> {
    if base.is_empty() {
        return Some(rel);
    }
    rel.strip_prefix(base).and_then(|r| r.strip_prefix('/'))
}

/// Glob match of one path segment; `*` and `?` only.
fn glob_seg_match(pattern: &str, name: &str, ci: bool) -> bool {
    let p: Vec<char> = if ci { pattern.to_lowercase() } else { pattern.to_string() }.chars().collect();
    let n: Vec<char> = if ci { name.to_lowercase() } else { name.to_string() }.chars().collect();
    let (mut pi, mut ni) = (0usize, 0usize);
    let (mut star, mut mark) = (None, 0usize);
    while ni < n.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == n[ni]) {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ni;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ni = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Glob match of a slash-separated path where a whole `**` segment matches any number of segments.
fn glob_path_match(pattern: &str, path: &str, ci: bool) -> bool {
    fn rec(pat: &[&str], path: &[&str], ci: bool) -> bool {
        match pat.split_first() {
            None => path.is_empty(),
            Some((&"**", rest)) => (0..=path.len()).any(|i| rec(rest, &path[i..], ci)),
            Some((seg, rest)) => match path.split_first() {
                Some((name, tail)) if glob_seg_match(seg, name, ci) => rec(rest, tail, ci),
                _ => false,
            },
        }
    }
    rec(&pattern.split('/').collect::<Vec<_>>(), &path.split('/').collect::<Vec<_>>(), ci)
}

/// Appends the patterns of one `.gitignore` file to `out`.
fn parse_gitignore(text: &str, base: &str, out: &mut Vec<GitRule>) {
    for line in text.lines() {
        let line = line.strip_prefix('\u{feff}').unwrap_or(line);
        let mut s = line.trim_end();
        if s.is_empty() || s.starts_with('#') {
            continue;
        }
        let mut negated = false;
        if let Some(rest) = s.strip_prefix('\\') {
            // Escaped first character: a literal '#', '!' or space.
            s = rest;
        } else if let Some(rest) = s.strip_prefix('!') {
            negated = true;
            s = rest;
        }
        let mut dir_only = false;
        if let Some(rest) = s.strip_suffix('/') {
            dir_only = true;
            s = rest;
        }
        let anchored = s.starts_with('/');
        let body = s.trim_start_matches('/');
        if body.is_empty() {
            continue;
        }
        out.push(GitRule {
            base: base.to_string(),
            pattern: body.to_string(),
            negated,
            dir_only,
            any_depth: !anchored && !body.contains('/'),
        });
    }
}

/// Patterns of the `.gitignore` files that apply to a folder, parents first.
#[derive(Clone, Default)]
pub(crate) struct GitRules {
    rules: Vec<GitRule>,
}

impl GitRules {
    /// Rules of `dir`, extended by its own `.gitignore` (so deeper files win).
    fn read(&self, dir: &Loc, rel: &str, o: &FolderOptions) -> GitRules {
        if !o.use_gitignore {
            return self.clone();
        }
        let Some(path) = dir.disk() else { return self.clone() };
        let mut rules = self.rules.clone();
        if let Ok(text) = fs::read_to_string(path.join(".gitignore")) {
            parse_gitignore(&text, rel, &mut rules);
        }
        GitRules { rules }
    }

    /// Whether an entry is excluded; as in git, the last matching pattern wins.
    fn ignored(&self, rel: &str, name: &str, is_dir: bool, o: &FolderOptions) -> bool {
        let mut ignored = false;
        for rule in &self.rules {
            if rule.matches(rel, name, is_dir, o.ignore_case_names) {
                ignored = !rule.negated;
            }
        }
        ignored
    }

    /// Rules for `rel`, built from the root down (re-comparing a single item).
    fn at(root: &Loc, rel: &str, o: &FolderOptions) -> GitRules {
        let mut rules = GitRules::default().read(root, "", o);
        let mut loc = root.clone();
        let mut cur = String::new();
        for seg in rel.split('/').filter(|s| !s.is_empty()) {
            loc = loc.join(seg);
            cur = child_rel(&cur, seg);
            rules = rules.read(&loc, &cur, o);
        }
        rules
    }
}

/// Compiled form of an enabled `OtherFilter`.
enum Filter {
    Date { newer: bool, threshold: i64 },
    Size { larger: bool, size: u64 },
    Content { re: regex::bytes::Regex, not_containing: bool },
}

const CONTENT_FILTER_LIMIT: u64 = 64 << 20;

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl Filter {
    fn compile(f: &OtherFilter, now: i64) -> Option<Filter> {
        if !f.enabled {
            return None;
        }
        match f.kind.as_str() {
            "date" => {
                let threshold = f.days.map(|d| now - d as i64 * 86_400_000).or(f.date)?;
                Some(Filter::Date { newer: f.newer, threshold })
            }
            "size" => Some(Filter::Size { larger: f.larger, size: f.size }),
            "content" if !f.text.is_empty() => {
                let mut pat = if f.regex { f.text.clone() } else { regex::escape(&f.text) };
                if f.whole_words {
                    pat = format!(r"\b(?:{pat})\b");
                }
                let re = regex::bytes::RegexBuilder::new(&pat).case_insensitive(!f.case_sensitive).build().ok()?;
                Some(Filter::Content { re, not_containing: f.not_containing })
            }
            _ => None,
        }
    }

    /// Whether a file passes the filter. `path` is None for items without readable content (snapshots).
    fn keep(&self, path: Option<&Path>, m: &Meta) -> bool {
        match self {
            Filter::Date { newer, threshold } => match m.modified {
                Some(t) => !(if *newer { t > *threshold } else { t < *threshold }),
                None => true,
            },
            Filter::Size { larger, size } => !(if *larger { m.len > *size } else { m.len < *size }),
            Filter::Content { re, not_containing } => {
                let Some(p) = path else { return true };
                let mut buf = Vec::new();
                match fs::File::open(p).and_then(|f| f.take(CONTENT_FILTER_LIMIT).read_to_end(&mut buf)) {
                    Ok(_) => re.is_match(&buf) == *not_containing,
                    Err(_) => true,
                }
            }
        }
    }
}

/// Options plus the masks and filters compiled from them.
pub(crate) struct Ctx<'a> {
    o: &'a FolderOptions,
    masks: Masks,
    filters: Vec<Filter>,
    pending: RefCell<Option<HashMap<String, (Meta, Meta)>>>,
    progress: Option<&'a dyn Fn(ComparisonProgress)>,
    discovered: Cell<usize>,
    last_progress: Cell<Instant>,
    /// Set from another thread to stop the comparison (toolbar Stop).
    cancel: Option<&'a AtomicBool>,
}

impl<'a> Ctx<'a> {
    pub(crate) fn new(o: &'a FolderOptions) -> Ctx<'a> {
        let now = now_ms();
        Ctx {
            o, masks: Masks::new(o), filters: o.other_filters.iter().filter_map(|f| Filter::compile(f, now)).collect(),
            pending: RefCell::new(None), progress: None, discovered: Cell::new(0), last_progress: Cell::new(Instant::now()),
            cancel: None,
        }
    }

    /// Whether the comparison was asked to stop.
    fn stopped(&self) -> bool {
        self.cancel.is_some_and(|c| c.load(AtomicOrdering::Relaxed))
    }

    /// Fails with [`stopped_error`] once the comparison was asked to stop.
    fn check(&self) -> io::Result<()> {
        if self.stopped() { Err(stopped_error()) } else { Ok(()) }
    }

    fn notify(&self, phase: &'static str, completed: usize, total: Option<usize>, force: bool) {
        if let Some(progress) = self.progress {
            if force || self.last_progress.get().elapsed() >= Duration::from_millis(75) {
                self.last_progress.set(Instant::now());
                progress(ComparisonProgress { phase, completed, total, discovered: self.discovered.get() });
            }
        }
    }

    fn discover_file(&self) {
        if self.pending.borrow().is_some() {
            self.discovered.set(self.discovered.get() + 1);
            self.notify("scanning", 0, None, false);
        }
    }

    /// Whether an entry of `parent` is listed.
    fn accept(&self, parent: &Loc, name: &str, rel: &str, m: &Meta, git: &GitRules) -> bool {
        if self.o.exclude_hidden && m.protected {
            return false;
        }
        if self.o.use_gitignore && (git.ignored(rel, name, m.is_dir, self.o) || (m.is_dir && name == ".git")) {
            return false;
        }
        if m.is_dir {
            return self.masks.dir_ok(name, rel);
        }
        if !self.masks.file_ok(name, rel) {
            return false;
        }
        let path = parent.disk().map(|d| d.join(name));
        self.filters.iter().all(|f| f.keep(path.as_deref(), m))
    }
}

fn child_rel(rel: &str, name: &str) -> String {
    if rel.is_empty() { name.to_string() } else { format!("{rel}/{name}") }
}

/// Facts about a listed item, from the file system or a snapshot.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Meta {
    pub is_dir: bool,
    pub len: u64,
    pub modified: Option<i64>,
    /// Known CRC-32 of a snapshot file.
    pub crc: Option<u32>,
    /// Protected operating system item (hidden + system).
    pub protected: bool,
}

#[cfg(windows)]
fn is_protected(m: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    m.file_attributes() & 0x6 == 0x6
}

#[cfg(not(windows))]
fn is_protected(_m: &fs::Metadata) -> bool {
    false
}

impl Meta {
    fn from_fs(m: &fs::Metadata) -> Meta {
        Meta { is_dir: m.is_dir(), len: if m.is_dir() { 0 } else { m.len() }, modified: modified_ms(m), crc: None, protected: is_protected(m) }
    }

    fn from_remote(s: &remote::Stat) -> Meta {
        Meta { is_dir: s.is_dir, len: s.len, modified: s.modified, crc: None, protected: false }
    }
}

/// A folder (or file) on one side of a comparison: on disk, inside a snapshot, inside an archive
/// or on an SFTP server (its `sftp://` URL).
#[derive(Clone)]
pub(crate) enum Loc {
    Disk(PathBuf),
    Snap(Arc<Snapshot>, String),
    Arch(Arc<Archive>, String),
    Remote(String),
}

impl Loc {
    fn join(&self, name: &str) -> Loc {
        match self {
            // An archive file shown as a folder: its items are inside the archive.
            Loc::Disk(p) if p.file_name().and_then(|n| n.to_str()).is_some_and(archive::has_archive_ext) && p.is_file() => match archive::cached(p) {
                Ok(a) => Loc::Arch(a, name.to_string()),
                Err(_) => Loc::Disk(p.join(name)),
            },
            Loc::Disk(p) => Loc::Disk(p.join(name)),
            Loc::Snap(s, rel) => Loc::Snap(s.clone(), child_rel(rel, name)),
            Loc::Arch(a, rel) => Loc::Arch(a.clone(), child_rel(rel, name)),
            Loc::Remote(url) => Loc::Remote(format!("{}/{name}", url.trim_end_matches('/'))),
        }
    }

    fn join_rel(&self, rel: &str) -> Loc {
        rel.split('/').filter(|s| !s.is_empty()).fold(self.clone(), |l, seg| l.join(seg))
    }

    fn disk(&self) -> Option<&Path> {
        match self {
            Loc::Disk(p) => Some(p),
            Loc::Snap(..) | Loc::Arch(..) | Loc::Remote(..) => None,
        }
    }

    /// The contents of a file on disk or inside an archive; None for a snapshot, which has none.
    fn content(&self) -> io::Result<Option<Vec<u8>>> {
        match self {
            Loc::Disk(p) => fs::read(p).map(Some),
            Loc::Snap(..) => Ok(None),
            Loc::Arch(a, rel) => a.read(rel).map(Some),
            Loc::Remote(url) => remote::read(url).map(Some),
        }
    }

    fn entries(&self, follow: bool) -> io::Result<Vec<(String, Meta)>> {
        match self {
            // `is_archive` checks the extension before touching the disk.
            Loc::Disk(file) if archive::is_archive(file) => Ok(archive::cached(file)?.children("").map(|c| c.to_vec()).unwrap_or_default()),
            Loc::Disk(dir) => {
                let mut out = Vec::new();
                for e in fs::read_dir(dir)?.flatten() {
                    let meta = if follow { fs::metadata(e.path()) } else { fs::symlink_metadata(e.path()) };
                    if let Ok(m) = meta {
                        out.push((e.file_name().to_string_lossy().into_owned(), Meta::from_fs(&m)));
                    }
                }
                Ok(out)
            }
            Loc::Snap(s, rel) => s.children(rel).map(|c| c.to_vec()).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("{rel} not found in snapshot"))),
            Loc::Arch(a, rel) => a.children(rel).map(|c| c.to_vec()).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("{rel} not found in {}", a.path.display()))),
            Loc::Remote(url) => Ok(remote::list(url, follow)?.iter().map(|(n, s)| (n.clone(), Meta::from_remote(s))).collect()),
        }
    }

    /// Finds `name` inside this folder, falling back to a case-insensitive match when names are compared that way.
    fn child(&self, name: &str, o: &FolderOptions) -> Option<(String, Meta)> {
        if let Loc::Disk(dir) = self.as_folder() {
            let p = dir.join(name);
            let m = if o.follow_symlinks { fs::metadata(&p) } else { fs::symlink_metadata(&p) };
            if let Ok(m) = m {
                return Some((name.to_string(), self.expanded(name, Meta::from_fs(&m), o)));
            }
            if !o.ignore_case_names {
                return None;
            }
        }
        // On a server, one stat instead of listing the folder.
        if let Loc::Remote(url) = self {
            if let Ok(s) = remote::stat(&format!("{}/{name}", url.trim_end_matches('/'))) {
                return Some((name.to_string(), Meta::from_remote(&s)));
            }
            if !o.ignore_case_names {
                return None;
            }
        }
        let entries = self.entries(o.follow_symlinks).ok()?;
        let (n, m) = entries.iter().find(|(n, _)| n == name).or_else(|| entries.iter().find(|(n, _)| o.eq_names(n, name))).cloned()?;
        let m = self.expanded(&n, m, o);
        Some((n, m))
    }

    /// This location as a folder to look into: an archive file on disk becomes its root.
    fn as_folder(&self) -> Loc {
        match self {
            Loc::Disk(p) if archive::is_archive(p) => archive::cached(p).map_or_else(|_| self.clone(), |a| Loc::Arch(a, String::new())),
            _ => self.clone(),
        }
    }

    /// An archive file on disk is listed as a folder when archives are expanded.
    fn expanded(&self, name: &str, mut m: Meta, o: &FolderOptions) -> Meta {
        // Archives inside archives stay files.
        let on_disk = matches!(self, Loc::Disk(p) if !archive::is_archive(p));
        if o.expand_archives && !m.is_dir && on_disk && archive::has_archive_ext(name) {
            m.is_dir = true;
            m.len = 0;
        }
        m
    }

    /// Side shown for a compared root.
    fn root_side(&self, shown: &str) -> io::Result<Side> {
        match self {
            Loc::Disk(p) => Ok(side(shown, &Meta::from_fs(&fs::metadata(p)?))),
            Loc::Snap(s, _) => Ok(Side { name: s.root.clone(), size: 0, modified: None }),
            Loc::Arch(a, rel) => {
                let modified = if rel.is_empty() { fs::metadata(&a.path).ok().and_then(|m| modified_ms(&m)) } else { a.meta(rel).and_then(|m| m.modified) };
                Ok(Side { name: shown.into(), size: 0, modified })
            }
            Loc::Remote(url) => Ok(side(shown, &Meta::from_remote(&remote::stat(url)?))),
        }
    }
}

/// Whether one side of a folder comparison can be changed, and why not (the status under each pane).
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SideAccess {
    pub editable: bool,
    /// Short explanation, e.g. "Snapshot (read-only)"; empty for a writable folder.
    pub reason: String,
}

/// Decides [`SideAccess`] for a base folder path without changing anything on disk.
pub fn side_access(path: &str) -> SideAccess {
    let no = |reason: &str| SideAccess { editable: false, reason: reason.into() };
    let yes = |reason: &str| SideAccess { editable: true, reason: reason.into() };
    if path.trim().is_empty() {
        return no("No folder loaded");
    }
    if remote::is_remote(path) {
        return yes("Remote folder");
    }
    let p = Path::new(path);
    if p.is_dir() {
        return if dir_writable(p) { yes("") } else { no("Folder is read-only") };
    }
    if p.is_file() && snapshot::is_snapshot(p) {
        return no("Snapshot (read-only)");
    }
    if let Some((file, _)) = archive::split(path) {
        return if archive::is_writable(&file) { yes("Inside a zip archive: changes rewrite it") } else { no("Archive is read-only") };
    }
    no("Folder not found")
}

/// Whether the current user may create entries in `dir`, from its permission bits. Ownership
/// is read from `/proc/self` where it exists (Linux); elsewhere only the read-only flag counts.
fn dir_writable(dir: &Path) -> bool {
    let Ok(m) = fs::metadata(dir) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(me) = fs::metadata("/proc/self") {
            if me.uid() == 0 {
                return true;
            }
            let mode = m.mode();
            return if m.uid() == me.uid() { mode & 0o200 != 0 } else if m.gid() == me.gid() { mode & 0o020 != 0 } else { mode & 0o002 != 0 };
        }
    }
    !m.permissions().readonly()
}

/// Opens one side of a folder comparison: a folder, a snapshot file, an archive file or a folder inside an archive.
pub(crate) fn open_source(path: &str) -> io::Result<Option<Loc>> {
    if remote::is_remote(path) {
        return Ok(remote::stat(path)?.is_dir.then(|| Loc::Remote(path.to_string())));
    }
    let p = Path::new(path);
    if p.is_dir() {
        return Ok(Some(Loc::Disk(p.to_path_buf())));
    }
    if p.is_file() && snapshot::is_snapshot(p) {
        return Ok(Some(Loc::Snap(Arc::new(snapshot::load(p)?), String::new())));
    }
    if let Some((file, rel)) = archive::split(path) {
        let a = archive::cached(&file)?;
        if !a.is_dir(&rel) {
            return Ok(None);
        }
        return Ok(Some(Loc::Arch(a, rel)));
    }
    Ok(None)
}

/// Display order of names: letters and digits first, ignoring punctuation and spaces,
/// then accents, then punctuation, then case (lower before upper).
pub fn name_order(a: &str, b: &str) -> Ordering {
    name_key(a).cmp(&name_key(b)).then_with(|| a.cmp(b))
}

/// Normalized name parts: primary letters, accents, punctuation, case.
type NameParts = (Vec<char>, Vec<String>, Vec<(bool, char)>, Vec<bool>);

/// The normalized part of a display sort key, computed once per name.
fn name_key(s: &str) -> NameParts {
    use unicode_normalization::char::is_combining_mark;
    use unicode_normalization::UnicodeNormalization;
    let (mut primary, mut accents, mut punct, mut case): NameParts = (vec![], vec![], vec![], vec![]);
    for c in s.nfd() {
        if is_combining_mark(c) {
            if let Some(last) = accents.last_mut() {
                last.push(c);
            }
            continue;
        }
        let lower = c.to_lowercase().next().unwrap_or(c);
        if c.is_alphanumeric() {
            primary.push(lower);
            accents.push(String::new());
        }
        punct.push((c.is_alphanumeric(), lower));
        case.push(c.is_uppercase());
    }
    (primary, accents, punct, case)
}

/// Full display sort key of a listing entry: folders first, then dot names, then name order.
/// Cached per entry so sorting a listing normalizes each name only once.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct DisplayKey {
    not_dir: bool,
    not_dot: bool,
    name: NameParts,
    raw: String,
}

fn display_key(name: &str, dir: bool, dot_names_first: bool) -> DisplayKey {
    DisplayKey {
        not_dir: !dir,
        not_dot: !(dot_names_first && name.starts_with('.')),
        name: name_key(name),
        raw: name.to_string(),
    }
}

struct Listing {
    entries: BTreeMap<(String, bool), (String, Meta)>,
}

fn list(loc: &Loc, rel: &str, cx: &Ctx, git: &GitRules) -> io::Result<Listing> {
    let mut entries = BTreeMap::new();
    for (name, meta) in loc.entries(cx.o.follow_symlinks)? {
        let meta = loc.expanded(&name, meta, cx.o);
        let crel = child_rel(rel, &name);
        if !cx.accept(loc, &name, &crel, &meta, git) {
            continue;
        }
        entries.insert((cx.o.name_key(&name), meta.is_dir), (name, meta));
    }
    Ok(Listing { entries })
}

/// Recursively lists the accepted items of a folder (for snapshots), folders before their contents.
pub(crate) fn walk(loc: &Loc, rel: &str, cx: &Ctx, out: &mut Vec<(String, Meta)>) -> io::Result<()> {
    let git = GitRules::default().read(loc, rel, cx.o);
    walk_with(loc, rel, cx, &git, out)
}

fn walk_with(loc: &Loc, rel: &str, cx: &Ctx, git: &GitRules, out: &mut Vec<(String, Meta)>) -> io::Result<()> {
    for (_, (name, m)) in list(loc, rel, cx, git)?.entries {
        let crel = child_rel(rel, &name);
        let is_dir = m.is_dir;
        out.push((crel.clone(), m));
        if is_dir {
            let dir = loc.join(&name);
            let child = git.read(&dir, &crel, cx.o);
            let _ = walk_with(&dir, &crel, cx, &child, out);
        }
    }
    Ok(())
}

fn side(name: &str, m: &Meta) -> Side {
    Side { name: name.into(), size: if m.is_dir { 0 } else { m.len }, modified: m.modified }
}

/// Timestamp equality within the tolerance, optionally ignoring daylight-saving (1 hour) and
/// time-zone (whole hours up to a day) offsets.
fn times_equal(a: i64, b: i64, o: &FolderOptions) -> bool {
    const HOUR: i64 = 3_600_000;
    let tol = o.time_tolerance_secs.max(0) * 1000;
    let d = (a - b).abs();
    d <= tol || (o.ignore_dst && (d - HOUR).abs() <= tol) || (o.ignore_tz && (1..=24).any(|k| (d - k * HOUR).abs() <= tol))
}

fn timesize(l: &Side, r: &Side, o: &FolderOptions) -> Status {
    let times_eq = match (l.modified, r.modified) {
        (Some(a), Some(b)) => times_equal(a, b, o),
        _ => false,
    };
    if l.size == r.size && times_eq { Status::Same } else { Status::Diff }
}

/// Compares two files (`lf`/`rf` are the files themselves), with the content verdict when contents were compared.
fn compare_files(lf: &Loc, rf: &Loc, lm: &Meta, rm: &Meta, l: &Side, r: &Side, o: &FolderOptions) -> io::Result<(Status, Option<Content>)> {
    let same_size = l.size == r.size;
    let binary = |eq: bool| if eq { (Status::Same, Some(Content::SameBinary)) } else { (Status::Diff, Some(Content::DifferentBinary)) };
    let (lp, rp) = match (lf.disk(), rf.disk()) {
        (Some(lp), Some(rp)) => (lp, rp),
        // A file inside an archive: compare the unpacked contents, or CRCs (zips store them; tar files don't).
        _ if !matches!(lf, Loc::Snap(..)) && !matches!(rf, Loc::Snap(..)) && matches!(o.criteria.as_str(), "binary" | "rules" | "crc") => {
            if o.criteria == "crc" {
                let crc = |f: &Loc, m: &Meta| -> io::Result<Option<u32>> {
                    match (m.crc, f.disk()) {
                        (Some(c), _) => Ok(Some(c)),
                        (None, Some(p)) => crc32_file(p).map(Some),
                        (None, None) => Ok(f.content()?.map(|b| crc32fast::hash(&b))),
                    }
                };
                return Ok(binary(same_size && crc(lf, lm)? == crc(rf, rm)?));
            }
            if o.criteria == "binary" && !same_size {
                return Ok(binary(false));
            }
            if l.size > RULES_SIZE_LIMIT || r.size > RULES_SIZE_LIMIT {
                return Ok(binary(same_size && lf.content()? == rf.content()?));
            }
            let (a, b) = (lf.content()?.unwrap_or_default(), rf.content()?.unwrap_or_default());
            return Ok(if o.criteria == "binary" { binary(a == b) } else { rules_status(&a, &b) });
        }
        // A snapshot side has no content: use CRCs when both are known, else size and time.
        _ => {
            let crc = |f: &Loc, m: &Meta| -> io::Result<Option<u32>> {
                match (m.crc, f.disk()) {
                    (Some(c), _) => Ok(Some(c)),
                    (None, Some(p)) => crc32_file(p).map(Some),
                    (None, None) => Ok(f.content()?.map(|b| crc32fast::hash(&b))),
                }
            };
            let has_crc = lm.crc.is_some() || rm.crc.is_some();
            if has_crc && matches!(o.criteria.as_str(), "crc" | "binary" | "rules") {
                if !same_size {
                    return Ok(binary(false));
                }
                if let (Some(a), Some(b)) = (crc(lf, lm)?, crc(rf, rm)?) {
                    return Ok(binary(a == b));
                }
            }
            return Ok((timesize(l, r, o), None));
        }
    };
    Ok(match o.criteria.as_str() {
        "size" => (if same_size { Status::Same } else { Status::Diff }, None),
        "binary" => binary(same_size && files_binary_equal(lp, rp)?),
        "crc" => binary(same_size && crc32_file(lp)? == crc32_file(rp)?),
        "rules" => {
            if same_size && files_binary_equal(lp, rp)? {
                (Status::Same, Some(Content::SameBinary))
            } else if l.size > RULES_SIZE_LIMIT || r.size > RULES_SIZE_LIMIT {
                (Status::Diff, Some(Content::Different))
            } else {
                rules_status(&fs::read(lp)?, &fs::read(rp)?)
            }
        }
        _ => (timesize(l, r, o), None),
    })
}

/// Files above this size are not compared with the text rules.
const RULES_SIZE_LIMIT: u64 = 32 * 1024 * 1024;

/// Rules-based verdict for two files' contents.
fn rules_status(a: &[u8], b: &[u8]) -> (Status, Option<Content>) {
    match rules_verdict(a, b) {
        BINARY_SAME => (Status::Same, Some(Content::SameBinary)),
        RULES_SAME => (Status::Same, Some(Content::Same)),
        SIMILAR => (Status::Similar, Some(Content::Similar)),
        // Binary content is compared byte for byte.
        BINARY_DIFFERENT => (Status::Diff, Some(Content::DifferentBinary)),
        _ => (Status::Diff, Some(Content::Different)),
    }
}

fn newer(l: &Side, r: &Side, o: &FolderOptions) -> Option<String> {
    match (l.modified, r.modified) {
        (Some(a), Some(b)) if !times_equal(a, b, o) => Some(if a > b { "left" } else { "right" }.into()),
        _ => None,
    }
}

fn orphan_tree(parent: &Loc, rel: &str, name: &str, m: &Meta, left: bool, cx: &Ctx, sum: &mut Summary, git: &GitRules) -> Node {
    let s = side(name, m);
    let mut node = Node::new(name, rel, m.is_dir, if left { Status::Left } else { Status::Right });
    if left {
        node.left = Some(s);
    } else {
        node.right = Some(s);
    }
    if m.is_dir {
        let loc = parent.join(name);
        let child = git.read(&loc, rel, cx.o);
        match list(&loc, rel, cx, &child) {
            Ok(l) => {
                let mut entries: Vec<_> = l.entries.into_iter().collect();
                entries.sort_by_cached_key(|e| display_key(&e.0 .0, e.0 .1, cx.o.dot_names_first));
                for (_, (cname, cm)) in entries {
                    if cx.stopped() { break; }
                    let crel = format!("{rel}/{cname}");
                    node.children.push(orphan_tree(&loc, &crel, &cname, &cm, left, cx, sum, &child));
                }
            }
            Err(e) => node.error = Some(e.to_string()),
        }
    } else {
        sum.files += 1;
        cx.discover_file();
        if left { sum.left_only += 1 } else { sum.right_only += 1 }
    }
    node
}

fn compare_dirs(lp: &Loc, rp: &Loc, rel: &str, cx: &Ctx, sum: &mut Summary, lgit: &GitRules, rgit: &GitRules) -> io::Result<Vec<Node>> {
    cx.check()?;
    let o = cx.o;
    let ll = list(lp, rel, cx, lgit)?;
    let rl = list(rp, rel, cx, rgit)?;
    // Aligned pairs: the right entry is listed under the left entry's key.
    let mut aligned: BTreeMap<(String, bool), (String, bool)> = BTreeMap::new();
    for a in o.align.iter().filter(|a| o.eq_names(&a.parent, rel)) {
        let find = |l: &Listing, name: &str| l.entries.iter().find(|(_, (n, _))| o.eq_names(n, name)).map(|(k, _)| k.clone());
        if let (Some(lk), Some(rk)) = (find(&ll, &a.left), find(&rl, &a.right)) {
            if lk.1 == rk.1 && lk != rk {
                aligned.insert(lk, rk);
            }
        }
    }
    let hidden: Vec<&(String, bool)> = aligned.values().collect();
    let mut keys: Vec<(String, bool)> = ll.entries.keys().chain(rl.entries.keys().filter(|k| !hidden.contains(k))).cloned().collect();
    keys.sort_by_cached_key(|k| display_key(&k.0, k.1, o.dot_names_first));
    keys.dedup();
    let mut out = Vec::new();
    for key in keys {
        cx.check()?;
        let l = ll.entries.get(&key);
        let r = match aligned.get(&key) {
            Some(rk) if l.is_some() => rl.entries.get(rk),
            // A right entry consumed by an alignment is not also paired by name.
            _ if hidden.contains(&&key) => None,
            _ => rl.entries.get(&key),
        };
        let node = match (l, r) {
            (Some((ln, lm)), None) => orphan_tree(lp, &child_rel(rel, ln), ln, lm, true, cx, sum, lgit),
            (None, Some((rn, rm))) => orphan_tree(rp, &child_rel(rel, rn), rn, rm, false, cx, sum, rgit),
            (Some((ln, lm)), Some((rn, rm))) => pair_node(lp, rp, &child_rel(rel, ln), ln, lm, rn, rm, cx, sum, lgit, rgit),
            (None, None) => continue,
        };
        out.push(node);
    }
    Ok(out)
}

/// Compares an item present on both sides (`lp`/`rp` are the parent folders).
#[allow(clippy::too_many_arguments)]
fn pair_node(lp: &Loc, rp: &Loc, crel: &str, ln: &str, lm: &Meta, rn: &str, rm: &Meta, cx: &Ctx, sum: &mut Summary, lgit: &GitRules, rgit: &GitRules) -> Node {
    let o = cx.o;
    let ls = side(ln, lm);
    let rs = side(rn, rm);
    if lm.is_dir {
        let mut node = Node::new(ln, crel, true, Status::Same);
        node.left = Some(ls);
        node.right = Some(rs);
        let (lchild, rchild) = (lp.join(ln), rp.join(rn));
        let lch = lgit.read(&lchild, crel, o);
        let rch = rgit.read(&rchild, crel, o);
        match compare_dirs(&lchild, &rchild, crel, cx, sum, &lch, &rch) {
            Ok(ch) => {
                node.status = folder_status(&ch);
                node.newer = if node.status == Status::Diff { content_newer(&ch) } else { None };
                node.children = ch;
            }
            Err(e) => {
                node.status = Status::Error;
                node.error = Some(e.to_string());
                sum.errors += 1;
            }
        }
        node
    } else {
        sum.files += 1;
        cx.discover_file();
        let deferred = if let Some(pending) = cx.pending.borrow_mut().as_mut() {
            pending.insert(crel.to_string(), (lm.clone(), rm.clone()));
            true
        } else { false };
        let (status, content, error) = if deferred {
            (Status::Same, None, None)
        } else {
            match compare_files(&lp.join(ln), &rp.join(rn), lm, rm, &ls, &rs, o) {
                Ok((status, content)) => (status, content, None),
                Err(error) => (Status::Error, None, Some(error.to_string())),
            }
        };
        match status {
            Status::Same => sum.same += 1,
            Status::Similar => sum.similar += 1,
            Status::Error => sum.errors += 1,
            _ => sum.diff += 1,
        }
        let mut node = Node::new(ln, crel, false, status);
        node.newer = if status == Status::Diff { newer(&ls, &rs, o) } else { None };
        node.left = Some(ls);
        node.right = Some(rs);
        node.error = error;
        node.content = content;
        node
    }
}

/// Right-side name of an item aligned with a differently named one.
fn aligned_right<'a>(parent: &str, name: &str, o: &'a FolderOptions) -> Option<&'a str> {
    o.align.iter().find(|a| o.eq_names(&a.parent, parent) && o.eq_names(&a.left, name)).map(|a| a.right.as_str())
}

/// Maps a relative path (left names) to the right side's names, following alignments.
pub fn right_rel(rel: &str, o: &FolderOptions) -> String {
    let mut parent = String::new();
    let mut out: Vec<String> = vec![];
    for seg in rel.split('/').filter(|s| !s.is_empty()) {
        out.push(aligned_right(&parent, seg, o).unwrap_or(seg).to_string());
        parent = child_rel(&parent, seg);
    }
    out.join("/")
}

fn item_node(left: &Loc, right: &Loc, rel: &str, cx: &Ctx) -> Option<Node> {
    let o = cx.o;
    let mut sum = Summary::default();
    let (parent, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    let lp = left.join_rel(parent);
    let rp = right.join_rel(&right_rel(parent, o));
    let lgit = GitRules::at(left, parent, o);
    let rgit = GitRules::at(right, &right_rel(parent, o), o);
    let l = lp.child(name, o).filter(|(n, m)| cx.accept(&lp, n, rel, m, &lgit));
    let r = rp.child(aligned_right(parent, name, o).unwrap_or(name), o).filter(|(n, m)| cx.accept(&rp, n, &child_rel(parent, n), m, &rgit));
    Some(match (l, r) {
        (Some((ln, lm)), Some((rn, rm))) if lm.is_dir == rm.is_dir => pair_node(&lp, &rp, rel, &ln, &lm, &rn, &rm, cx, &mut sum, &lgit, &rgit),
        (Some((ln, lm)), _) => orphan_tree(&lp, rel, &ln, &lm, true, cx, &mut sum, &lgit),
        (None, Some((rn, rm))) => orphan_tree(&rp, rel, &rn, &rm, false, cx, &mut sum, &rgit),
        (None, None) => return None,
    })
}

/// Re-compares a single item (Refresh Selection / Compare Contents). Returns None when it no longer exists
/// on either side or is now filtered out.
pub fn compare_item(left: &str, right: &str, rel: &str, o: &FolderOptions) -> Option<Node> {
    compare_items(left, right, &[rel.to_string()], o).pop().flatten()
}

/// `compare_item` for several items, opening each side once.
pub fn compare_items(left: &str, right: &str, rels: &[String], o: &FolderOptions) -> Vec<Option<Node>> {
    let (Ok(Some(l)), Ok(Some(r))) = (open_source(left), open_source(right)) else {
        return rels.iter().map(|_| None).collect();
    };
    let cx = Ctx::new(o);
    rels.iter().map(|rel| item_node(&l, &r, rel, &cx)).collect()
}

fn folder_status(children: &[Node]) -> Status {
    if children.iter().any(|c| matches!(c.status, Status::Diff | Status::Left | Status::Right | Status::Error)) {
        Status::Diff
    } else if children.iter().any(|c| c.status == Status::Similar) {
        Status::Similar
    } else {
        Status::Same
    }
}

/// Newest modification time of a change below `children`, per side: a differing file counts for
/// the side that is newer, an orphan for the side it exists on.
fn newest_changes(children: &[Node]) -> (Option<i64>, Option<i64>) {
    let mut l: Option<i64> = None;
    let mut r: Option<i64> = None;
    for c in children {
        if c.dir {
            let (cl, cr) = newest_changes(&c.children);
            l = l.max(cl);
            r = r.max(cr);
            continue;
        }
        let modified = |side: &str| if side == "left" { c.left.as_ref() } else { c.right.as_ref() }.and_then(|s| s.modified);
        match (c.status, c.newer.as_deref()) {
            (Status::Left, _) => l = l.max(modified("left")),
            (Status::Right, _) => r = r.max(modified("right")),
            (Status::Diff, Some(side)) if side == "left" => l = l.max(modified("left")),
            (Status::Diff, Some(_)) => r = r.max(modified("right")),
            _ => {}
        }
    }
    (l, r)
}

/// Side holding a folder's newest change. A folder is colored by its content, so it only shows as
/// newer on the side whose newest difference lives there; without a timestamp winner both sides
/// stay plain differences.
fn content_newer(children: &[Node]) -> Option<String> {
    match newest_changes(children) {
        (Some(l), Some(r)) if l > r => Some("left".into()),
        (Some(l), Some(r)) if r > l => Some("right".into()),
        (Some(_), None) => Some("left".into()),
        (None, Some(_)) => Some("right".into()),
        _ => None,
    }
}

/// A file found while flattening a tree.
struct FlatFile {
    rel: String,
    name: String,
    parent: Loc,
    meta: Meta,
}

fn collect_files(loc: &Loc, rel: &str, cx: &Ctx, git: &GitRules, out: &mut Vec<FlatFile>) -> io::Result<()> {
    cx.check()?;
    for (_, (name, meta)) in list(loc, rel, cx, git)?.entries {
        let crel = child_rel(rel, &name);
        if meta.is_dir {
            // Unreadable subfolders are skipped; there is no folder node to carry the error.
            let dir = loc.join(&name);
            let child = git.read(&dir, &crel, cx.o);
            let _ = collect_files(&dir, &crel, cx, &child, out);
        } else {
            out.push(FlatFile { rel: crel, name, parent: loc.clone(), meta });
        }
    }
    Ok(())
}

/// "Ignore folder structure": files of both trees paired by name, identical relative paths first.
fn compare_flat(left: &Loc, right: &Loc, cx: &Ctx, sum: &mut Summary) -> io::Result<Vec<Node>> {
    let o = cx.o;
    let (mut lf, mut rf) = (vec![], vec![]);
    let (lgit, rgit) = (GitRules::default().read(left, "", o), GitRules::default().read(right, "", o));
    collect_files(left, "", cx, &lgit, &mut lf)?;
    collect_files(right, "", cx, &rgit, &mut rf)?;
    let mut groups: BTreeMap<String, (Vec<FlatFile>, Vec<FlatFile>)> = BTreeMap::new();
    for f in lf {
        groups.entry(o.name_key(&f.name)).or_default().0.push(f);
    }
    for f in rf {
        groups.entry(o.name_key(&f.name)).or_default().1.push(f);
    }
    let mut pairs: Vec<(Option<FlatFile>, Option<FlatFile>)> = vec![];
    for (_, (mut ls, mut rs)) in groups {
        ls.sort_by(|a, b| a.rel.cmp(&b.rel));
        rs.sort_by(|a, b| a.rel.cmp(&b.rel));
        let mut rs: Vec<Option<FlatFile>> = rs.into_iter().map(Some).collect();
        let mut rest = vec![];
        for l in ls {
            match rs.iter().position(|r| r.as_ref().is_some_and(|r| o.eq_names(&r.rel, &l.rel))) {
                Some(i) => pairs.push((Some(l), rs[i].take())),
                None => rest.push(l),
            }
        }
        let mut rrest = rs.into_iter().flatten();
        for l in rest {
            pairs.push((Some(l), rrest.next()));
        }
        pairs.extend(rrest.map(|r| (None, Some(r))));
    }
    let mut used: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(pairs.len());
    for (l, r) in pairs {
        let mut node = match (&l, &r) {
            (Some(l), Some(r)) => pair_node(&l.parent, &r.parent, &l.rel, &l.name, &l.meta, &r.name, &r.meta, cx, sum, &lgit, &rgit),
            (Some(l), None) => orphan_tree(&l.parent, &l.rel, &l.name, &l.meta, true, cx, sum, &lgit),
            (None, Some(r)) => orphan_tree(&r.parent, &r.rel, &r.name, &r.meta, false, cx, sum, &rgit),
            (None, None) => continue,
        };
        node.left_path = l.map(|f| f.rel);
        node.right_path = r.map(|f| f.rel);
        let base = node.left_path.clone().or_else(|| node.right_path.clone()).unwrap_or_default();
        let mut rel = base.clone();
        let mut n = 1;
        while !used.insert(rel.clone()) {
            rel = format!("{base}\u{1}{n}");
            n += 1;
        }
        node.rel = rel;
        out.push(node);
    }
    out.sort_by_cached_key(|n| (display_key(&n.name, false, o.dot_names_first), n.rel.clone()));
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn finish_comparison(nodes: &mut [Node], left: &Loc, right: &Loc, cx: &Ctx, pending: &mut HashMap<String, (Meta, Meta)>, sum: &mut Summary, total: usize, lgit: &GitRules, rgit: &GitRules, verdicts: &mut std::vec::IntoIter<Verdict>) {
    // With precomputed verdicts the worker pool already reported progress.
    let report = verdicts.len() == 0;
    for node in nodes {
        if cx.stopped() { return; }
        if node.dir {
            let left_child = node.left.as_ref().map_or_else(|| left.clone(), |side| left.join(&side.name));
            let right_child = node.right.as_ref().map_or_else(|| right.clone(), |side| right.join(&side.name));
            let lch = lgit.read(&left_child, &node.rel, cx.o);
            let rch = rgit.read(&right_child, &node.rel, cx.o);
            finish_comparison(&mut node.children, &left_child, &right_child, cx, pending, sum, total, &lch, &rch, verdicts);
            if node.left.is_some() && node.right.is_some() && node.error.is_none() {
                node.status = folder_status(&node.children);
                node.newer = if node.status == Status::Diff { content_newer(&node.children) } else { None };
            }
            continue;
        }
        if let (Some(left_side), Some(right_side)) = (&node.left, &node.right) {
            let left_rel = node.left_path.as_deref().unwrap_or(&node.rel);
            let (left_meta, right_meta) = pending.remove(left_rel).expect("discovered paired file metadata");
            let (status, content, error) = match verdicts.next() {
                Some(v) => {
                    sum.files += 1;
                    match v.status {
                        Status::Same => sum.same += 1,
                        Status::Similar => sum.similar += 1,
                        Status::Error => sum.errors += 1,
                        _ => sum.diff += 1,
                    }
                    (v.status, v.content, v.error)
                }
                None => {
                    let left_parent = node.left_path.as_ref().map_or_else(|| left.clone(), |path| left.join_rel(path.rsplit_once('/').map_or("", |(parent, _)| parent)));
                    let right_parent = node.right_path.as_ref().map_or_else(|| right.clone(), |path| right.join_rel(path.rsplit_once('/').map_or("", |(parent, _)| parent)));
                    let compared = pair_node(&left_parent, &right_parent, left_rel, &left_side.name, &left_meta, &right_side.name, &right_meta, cx, sum, lgit, rgit);
                    (compared.status, compared.content, compared.error)
                }
            };
            node.status = status;
            node.newer = if status == Status::Diff { newer(left_side, right_side, cx.o) } else { None };
            node.content = content;
            node.error = error;
        } else {
            sum.files += 1;
            if node.left.is_some() { sum.left_only += 1 } else { sum.right_only += 1 }
        }
        if report {
            cx.notify("comparing", sum.files as usize, Some(total), false);
        }
    }
}

/// A paired file whose content comparison can run on a worker thread.
struct FileJob {
    lp: Loc,
    rp: Loc,
    ln: String,
    rn: String,
    lm: Meta,
    rm: Meta,
}

struct Verdict {
    status: Status,
    content: Option<Content>,
    error: Option<String>,
}

fn judge(j: &FileJob, o: &FolderOptions) -> Verdict {
    let ls = side(&j.ln, &j.lm);
    let rs = side(&j.rn, &j.rm);
    match compare_files(&j.lp.join(&j.ln), &j.rp.join(&j.rn), &j.lm, &j.rm, &ls, &rs, o) {
        Ok((status, content)) => Verdict { status, content, error: None },
        Err(e) => Verdict { status: Status::Error, content: None, error: Some(e.to_string()) },
    }
}

/// Collects the paired files in `finish_comparison` traversal order.
fn collect_jobs(nodes: &[Node], left: &Loc, right: &Loc, pending: &HashMap<String, (Meta, Meta)>, jobs: &mut Vec<FileJob>) {
    for node in nodes {
        if node.dir {
            let left_child = node.left.as_ref().map_or_else(|| left.clone(), |side| left.join(&side.name));
            let right_child = node.right.as_ref().map_or_else(|| right.clone(), |side| right.join(&side.name));
            collect_jobs(&node.children, &left_child, &right_child, pending, jobs);
            continue;
        }
        if let (Some(ls), Some(rs)) = (&node.left, &node.right) {
            let left_rel = node.left_path.as_deref().unwrap_or(&node.rel);
            let (lm, rm) = pending.get(left_rel).expect("discovered paired file metadata");
            let lp = node.left_path.as_ref().map_or_else(|| left.clone(), |path| left.join_rel(path.rsplit_once('/').map_or("", |(parent, _)| parent)));
            let rp = node.right_path.as_ref().map_or_else(|| right.clone(), |path| right.join_rel(path.rsplit_once('/').map_or("", |(parent, _)| parent)));
            jobs.push(FileJob { lp, rp, ln: ls.name.clone(), rn: rs.name.clone(), lm: lm.clone(), rm: rm.clone() });
        }
    }
}

/// Content verdicts in job order, computed on a small worker pool. Progress is reported from
/// the calling thread as results arrive; orphans count as already completed.
fn judge_all(jobs: &[FileJob], o: &FolderOptions, cx: &Ctx, total: usize) -> Vec<Verdict> {
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).clamp(1, 8).min(jobs.len());
    if threads <= 1 {
        return jobs.iter().map_while(|j| (!cx.stopped()).then(|| judge(j, o))).collect();
    }
    let cancel = cx.cancel;
    let base = total - jobs.len();
    let queue = Mutex::new(jobs.iter().enumerate());
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        for _ in 0..threads {
            let (queue, tx) = (&queue, tx.clone());
            scope.spawn(move || loop {
                if cancel.is_some_and(|c| c.load(AtomicOrdering::Relaxed)) { break; }
                let next = queue.lock().unwrap_or_else(|p| p.into_inner()).next();
                let Some((i, job)) = next else { break };
                if tx.send((i, judge(job, o))).is_err() {
                    break;
                }
            });
        }
        drop(tx);
        let mut out: Vec<Option<Verdict>> = (0..jobs.len()).map(|_| None).collect();
        let mut completed = 0;
        while let Ok((i, v)) = rx.recv() {
            out[i] = Some(v);
            completed += 1;
            cx.notify("comparing", base + completed, Some(total), false);
        }
        // A stopped comparison leaves gaps; the caller discards the partial result.
        out.into_iter().map_while(|v| v).collect()
    })
}

pub fn compare_folders(left: &str, right: &str, o: &FolderOptions) -> io::Result<FolderResult> {
    compare_folders_impl(left, right, o, None, None)
}

/// Groups one-sided files of a tree by size and content checksum.
fn orphan_checksums(nodes: &[Node], left: bool, root: &str, out: &mut HashMap<(u64, u32), Vec<String>>) {
    for n in nodes {
        if n.dir {
            orphan_checksums(&n.children, left, root, out);
            continue;
        }
        if n.left.is_some() && n.right.is_some() {
            continue;
        }
        let Some(side) = (if left { &n.left } else { &n.right }) else { continue };
        let rel = if left { n.left_path.as_deref().unwrap_or(&n.rel) } else { n.right_path.as_deref().unwrap_or(&n.rel) };
        if let Ok(crc) = crc32_file(&join_rel(root, rel)) {
            out.entry((side.size, crc)).or_default().push(rel.to_string());
        }
    }
}

/// Marks one-sided files whose content is identical to a one-sided file at another path, so a
/// move or rename is not reported as an unrelated deletion plus a new file. Only unambiguous
/// pairs (exactly one candidate of that content on each side) are matched, so several copies of
/// the same file are not paired arbitrarily.
fn detect_moves(nodes: &mut [Node], left: &Loc, right: &Loc, sum: &mut Summary) {
    let (Some(lroot), Some(rroot)) = (left.disk(), right.disk()) else { return };
    let (ls, rs) = (lroot.to_string_lossy().into_owned(), rroot.to_string_lossy().into_owned());
    let (mut lc, mut rc) = (HashMap::new(), HashMap::new());
    orphan_checksums(nodes, true, &ls, &mut lc);
    orphan_checksums(nodes, false, &rs, &mut rc);
    let mut moved: HashMap<String, String> = HashMap::new();
    for (key, lefts) in &lc {
        if let Some(rights) = rc.get(key) {
            if lefts.len() == 1 && rights.len() == 1 {
                moved.insert(lefts[0].clone(), rights[0].clone());
                moved.insert(rights[0].clone(), lefts[0].clone());
            }
        }
    }
    if !moved.is_empty() {
        annotate_moves(nodes, &moved, sum);
    }
}

fn annotate_moves(nodes: &mut [Node], moved: &HashMap<String, String>, sum: &mut Summary) {
    for n in nodes {
        if n.dir {
            annotate_moves(&mut n.children, moved, sum);
            continue;
        }
        let key = if n.status == Status::Left {
            n.left_path.clone().unwrap_or_else(|| n.rel.clone())
        } else if n.status == Status::Right {
            n.right_path.clone().unwrap_or_else(|| n.rel.clone())
        } else {
            continue;
        };
        if let Some(partner) = moved.get(&key) {
            n.moved = Some(partner.clone());
            // A move is one logical change, counted once for the pair.
            if n.status == Status::Left {
                sum.left_only = sum.left_only.saturating_sub(1);
                sum.right_only = sum.right_only.saturating_sub(1);
                sum.moved += 1;
            }
        }
    }
}

pub fn compare_folders_with_progress(left: &str, right: &str, o: &FolderOptions, progress: &dyn Fn(ComparisonProgress)) -> io::Result<FolderResult> {
    compare_folders_impl(left, right, o, Some(progress), None)
}

/// The error of a comparison stopped through its cancel flag.
pub fn stopped_error() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, "Comparison stopped")
}

/// Whether an error is the one a stopped comparison ends with.
pub fn is_stopped(e: &io::Error) -> bool {
    e.kind() == io::ErrorKind::Interrupted && e.to_string() == "Comparison stopped"
}

/// Like [`compare_folders_with_progress`] (progress optional), but stops early with
/// [`stopped_error`] once `cancel` is set. Scanning, listing and per-file comparisons check the
/// flag between items; a single large file in progress is finished first.
pub fn compare_folders_cancellable(left: &str, right: &str, o: &FolderOptions, progress: Option<&dyn Fn(ComparisonProgress)>, cancel: &AtomicBool) -> io::Result<FolderResult> {
    compare_folders_impl(left, right, o, progress, Some(cancel))
}

fn compare_folders_impl(left: &str, right: &str, o: &FolderOptions, progress: Option<&dyn Fn(ComparisonProgress)>, cancel: Option<&AtomicBool>) -> io::Result<FolderResult> {
    let mut cx = Ctx::new(o);
    cx.progress = progress;
    cx.cancel = cancel;
    cx.check()?;
    cx.notify("scanning", 0, None, true);
    let lp = open_source(left)?.ok_or_else(|| io::Error::other(format!("Left folder not found: {left}")))?;
    let rp = open_source(right)?.ok_or_else(|| io::Error::other(format!("Right folder not found: {right}")))?;
    // Content criteria defer paired files so their verdicts can be computed in parallel.
    let content_criteria = matches!(o.criteria.as_str(), "binary" | "crc" | "rules");
    if progress.is_some() || content_criteria { *cx.pending.borrow_mut() = Some(HashMap::new()); }
    let mut sum = Summary::default();
    let (lgit, rgit) = (GitRules::default().read(&lp, "", o), GitRules::default().read(&rp, "", o));
    let mut children = if o.flatten { compare_flat(&lp, &rp, &cx, &mut sum)? } else { compare_dirs(&lp, &rp, "", &cx, &mut sum, &lgit, &rgit)? };
    // Errors of stopped subfolders are recorded on their nodes; the flag decides.
    cx.check()?;
    let pending = cx.pending.borrow_mut().take();
    if let Some(mut pending) = pending {
        let total = sum.files as usize;
        sum = Summary { errors: sum.errors, ..Summary::default() };
        cx.notify("comparing", 0, Some(total), true);
        let verdicts = if content_criteria && total > 1 {
            let mut jobs = Vec::new();
            collect_jobs(&children, &lp, &rp, &pending, &mut jobs);
            judge_all(&jobs, o, &cx, total)
        } else {
            Vec::new()
        };
        cx.check()?;
        finish_comparison(&mut children, &lp, &rp, &cx, &mut pending, &mut sum, total, &lgit, &rgit, &mut verdicts.into_iter());
        cx.check()?;
        cx.notify("comparing", total, Some(total), true);
    }
    if o.detect_moves && !o.flatten {
        detect_moves(&mut children, &lp, &rp, &mut sum);
        cx.check()?;
    }
    let mut root = Node::new("", "", true, folder_status(&children));
    root.newer = if root.status == Status::Diff { content_newer(&children) } else { None };
    root.left = Some(lp.root_side(left)?);
    root.right = Some(rp.root_side(right)?);
    root.children = children;
    Ok(FolderResult { root, summary: sum })
}

/// Compares two folders structurally and plans a sync. Actions reading from or writing into a
/// snapshot side are dropped, as a snapshot has no content and is read-only.
pub fn plan_sync_folders(left: &str, right: &str, o: &FolderOptions, mode: &str) -> io::Result<Vec<Action>> {
    let o = FolderOptions { flatten: false, ..o.clone() };
    let res = compare_folders(left, right, &o)?;
    let mut actions = plan_sync(&res.root, left, right, mode);
    let snaps: Vec<&Path> = [left, right].into_iter().map(Path::new).filter(|p| p.is_file()).collect();
    if !snaps.is_empty() {
        let touches = |p: &str| snaps.iter().any(|s| Path::new(p).starts_with(s));
        actions.retain(|a| !touches(&a.to) && !a.from.as_deref().is_some_and(touches));
    }
    Ok(actions)
}

// ---------------------------------------------------------------- sync

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    /// "copy" | "move" | "delete" | "rename" | "mkdir" | "touch" | "chmod"
    pub op: String,
    /// Source path (copy, move, rename) or, for touch, the item whose timestamp is copied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    pub to: String,
    pub rel: String,
    pub dir: bool,
    pub size: u64,
    /// touch: new modification time in ms since the epoch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<i64>,
    /// chmod: permission bits to set, limited to `mask`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask: Option<u32>,
    /// touch: also apply to folder contents.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recursive: bool,
    /// The user confirmed writing inside a zip: a copy or delete there rewrites the archive.
    /// Without it, archives stay read-only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub archive_write: bool,
}

pub fn join_rel(root: &str, rel: &str) -> PathBuf {
    let mut p = PathBuf::from(root);
    for part in rel.split('/').filter(|s| !s.is_empty()) {
        p.push(part);
    }
    p
}

fn tree_size(n: &Node, left: bool) -> u64 {
    if n.dir {
        n.children.iter().map(|c| tree_size(c, left)).sum()
    } else {
        let s = if left { &n.left } else { &n.right };
        s.as_ref().map(|s| s.size).unwrap_or(0)
    }
}

/// Modes: update-right, update-left, update-both, mirror-right, mirror-left.
pub fn plan_sync(root: &Node, left_root: &str, right_root: &str, mode: &str) -> Vec<Action> {
    let mut out = Vec::new();
    for c in &root.children {
        plan_node(c, Path::new(left_root), Path::new(right_root), mode, &mut out);
    }
    out
}

/// Path of a node's item on one side, below that side's parent folder (names can differ by case or alignment).
fn node_path(parent: &Path, n: &Node, left: bool) -> PathBuf {
    let s = if left { &n.left } else { &n.right };
    parent.join(s.as_ref().map(|s| s.name.as_str()).unwrap_or(&n.name))
}

fn copy_action(n: &Node, src_parent: &Path, dst_parent: &Path, from_left: bool) -> Action {
    let src = node_path(src_parent, n, from_left);
    // Replace the existing target item; otherwise keep the source side's name.
    let dst = if (if from_left { &n.right } else { &n.left }).is_some() { node_path(dst_parent, n, !from_left) } else { node_path(dst_parent, n, from_left) };
    Action {
        op: "copy".into(),
        from: Some(src.to_string_lossy().into_owned()),
        to: dst.to_string_lossy().into_owned(),
        rel: n.rel.clone(),
        dir: n.dir,
        size: tree_size(n, from_left),
        ..Action::default()
    }
}

fn delete_action(n: &Node, parent: &Path, left: bool) -> Action {
    Action {
        op: "delete".into(),
        to: node_path(parent, n, left).to_string_lossy().into_owned(),
        rel: n.rel.clone(),
        dir: n.dir,
        size: tree_size(n, left),
        ..Action::default()
    }
}

fn plan_node(n: &Node, lp: &Path, rp: &Path, mode: &str, out: &mut Vec<Action>) {
    let to_right = matches!(mode, "update-right" | "update-both" | "mirror-right");
    let to_left = matches!(mode, "update-left" | "update-both" | "mirror-left");
    let mirror = mode.starts_with("mirror");
    match n.status {
        Status::Left => {
            if to_right {
                out.push(copy_action(n, lp, rp, true));
            } else if mirror {
                out.push(delete_action(n, lp, true));
            }
        }
        Status::Right => {
            if to_left {
                out.push(copy_action(n, rp, lp, false));
            } else if mirror {
                out.push(delete_action(n, rp, false));
            }
        }
        _ if n.dir => {
            let (l, r) = (node_path(lp, n, true), node_path(rp, n, false));
            for c in &n.children {
                plan_node(c, &l, &r, mode, out);
            }
        }
        Status::Diff => {
            let newer = n.newer.as_deref();
            if mirror {
                if to_right {
                    out.push(copy_action(n, lp, rp, true));
                } else {
                    out.push(copy_action(n, rp, lp, false));
                }
            } else if to_right && newer == Some("left") {
                out.push(copy_action(n, lp, rp, true));
            } else if to_left && newer == Some("right") {
                out.push(copy_action(n, rp, lp, false));
            }
        }
        _ => {}
    }
}

fn copy_file_preserving(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(p) = to.parent() {
        fs::create_dir_all(p)?;
    }
    fs::copy(from, to)?;
    if let Ok(m) = fs::metadata(from).and_then(|m| m.modified()) {
        if let Ok(f) = fs::OpenOptions::new().write(true).open(to) {
            let _ = f.set_modified(m);
        }
    }
    Ok(())
}

pub fn copy_recursive(from: &Path, to: &Path) -> io::Result<()> {
    // Archives are read-only: nothing is copied into one, but files and folders copy out of it.
    let target = to.to_string_lossy();
    if archive::is_member(&target) {
        return Err(archive::read_only_error(&target));
    }
    if let Some((file, rel)) = archive::split(&from.to_string_lossy()).filter(|(_, rel)| !rel.is_empty()) {
        return copy_out(&*archive::cached(&file)?, &rel, to);
    }
    let m = fs::symlink_metadata(from)?;
    if m.is_dir() {
        fs::create_dir_all(to)?;
        for e in fs::read_dir(from)? {
            let e = e?;
            copy_recursive(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(())
    } else {
        copy_file_preserving(from, to)
    }
}

/// Whether `p` is a folder on disk or a folder inside an archive.
fn is_folder(p: &Path) -> bool {
    p.is_dir() || archive::split(&p.to_string_lossy()).filter(|(_, rel)| !rel.is_empty()).is_some_and(|(file, rel)| archive::cached(&file).is_ok_and(|a| a.is_dir(&rel)))
}

/// Unpacks a file or folder of an archive to `to`, keeping modification times.
fn copy_out(a: &Archive, rel: &str, to: &Path) -> io::Result<()> {
    let meta = a.meta(rel).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("{rel} not found in {}", a.path.display())))?;
    if meta.is_dir {
        fs::create_dir_all(to)?;
        for (name, _) in a.children(rel).unwrap_or_default() {
            copy_out(a, &child_rel(rel, name), &to.join(name))?;
        }
    } else {
        if let Some(p) = to.parent() {
            fs::create_dir_all(p)?;
        }
        fs::write(to, a.read(rel)?)?;
    }
    if let Some(ms) = meta.modified {
        let _ = set_mtime(to, ms);
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub rel: String,
    pub op: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The zip file and path inside it that a confirmed copy or delete writes to, if it writes into a zip.
fn zip_write_target(a: &Action) -> Option<(PathBuf, String)> {
    if !a.archive_write || !matches!(a.op.as_str(), "copy" | "delete") {
        return None;
    }
    archive::split(&a.to).filter(|(file, rel)| !rel.is_empty() && archive::is_writable(file))
}

/// What copying `from` (on disk or inside an archive) to `rel` inside a zip puts there.
fn zip_puts(from: &Path, rel: &str, out: &mut Vec<(String, archive::Put)>) -> io::Result<()> {
    if let Some((file, inner)) = archive::split(&from.to_string_lossy()).filter(|(_, r)| !r.is_empty()) {
        let a = archive::cached(&file)?;
        return zip_puts_from_archive(&a, &inner, rel, out);
    }
    let m = fs::symlink_metadata(from)?;
    if !m.is_dir() {
        out.push((rel.to_string(), archive::Put::File(from.to_path_buf())));
        return Ok(());
    }
    out.push((rel.to_string(), archive::Put::Dir(modified_ms(&m))));
    let mut kids: Vec<_> = fs::read_dir(from)?.collect::<io::Result<_>>()?;
    kids.sort_by_key(|e| e.file_name());
    kids.iter().try_for_each(|e| zip_puts(&e.path(), &child_rel(rel, &e.file_name().to_string_lossy()), out))
}

fn zip_puts_from_archive(a: &Archive, inner: &str, rel: &str, out: &mut Vec<(String, archive::Put)>) -> io::Result<()> {
    let meta = a.meta(inner).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("{inner} not found in {}", a.path.display())))?;
    if !meta.is_dir {
        out.push((rel.to_string(), archive::Put::Bytes(a.read(inner)?, meta.modified)));
        return Ok(());
    }
    out.push((rel.to_string(), archive::Put::Dir(meta.modified)));
    a.children(inner).unwrap_or_default().iter().try_for_each(|(name, _)| zip_puts_from_archive(a, &child_rel(inner, name), &child_rel(rel, name), out))
}

/// Applies the confirmed copies and deletes inside one zip in a single rewrite, returning one result per action.
fn write_zip_batch(file: &Path, batch: &[(&Action, String)]) -> Vec<io::Result<()>> {
    let mut remove = Vec::new();
    let mut put = Vec::new();
    let prepared: Vec<io::Result<()>> = batch
        .iter()
        .map(|(a, rel)| match a.op.as_str() {
            "delete" => {
                remove.push(rel.clone());
                Ok(())
            }
            _ => a.from.as_deref().ok_or_else(|| io::Error::other("copy without source")).and_then(|f| zip_puts(Path::new(f), rel, &mut put)),
        })
        .collect();
    if !put.is_empty() || !remove.is_empty() {
        if let Err(e) = archive::update_zip(file, &remove, &put) {
            let msg = e.to_string();
            return prepared.into_iter().map(|r| r.and_then(|_| Err(io::Error::other(msg.clone())))).collect();
        }
    }
    prepared
}

/// Runs file operations. With `backup`, an existing destination file replaced by a copy or move is
/// first saved to its backup location. Confirmed copies and deletes inside a zip
/// ([`Action::archive_write`]) run after the others, one rewrite per archive.
/// A folder action that touches an SFTP location: copies in either direction and new folders.
/// Other changes on a server (delete, move, rename, touch, permissions) aren't supported.
fn remote_action(a: &Action, backup: Option<&BackupSpec>) -> io::Result<()> {
    let to_remote = remote::is_remote(&a.to);
    match (a.op.as_str(), a.from.as_deref()) {
        ("copy", Some(from)) => {
            if let Some(spec) = backup {
                if to_remote {
                    remote::backup(&a.to, spec)?;
                } else if Path::new(&a.to).is_file() {
                    make_backup(Path::new(&a.to), spec)?;
                }
            }
            match (remote::is_remote(from), to_remote) {
                (true, false) => remote::download_recursive(from, Path::new(&a.to)),
                (false, true) => remote::upload_recursive(Path::new(from), &a.to),
                _ => {
                    // Server to server: through a temporary copy on disk.
                    let tmp = std::env::temp_dir().join(format!("comparecraft-remote-copy-{}", std::process::id()));
                    let _ = fs::remove_dir_all(&tmp);
                    let item = tmp.join("item");
                    let res = remote::download_recursive(from, &item).and_then(|()| remote::upload_recursive(&item, &a.to));
                    let _ = fs::remove_dir_all(&tmp);
                    res
                }
            }
        }
        ("mkdir", _) if to_remote => remote::mkdir_all(&a.to),
        (op, from) => Err(remote::unsupported(op, if to_remote { &a.to } else { from.unwrap_or_default() })),
    }
}

pub fn execute(actions: &[Action], use_trash: bool, backup: Option<&BackupSpec>) -> Vec<ActionResult> {
    let mut zips: BTreeMap<PathBuf, Vec<(usize, &Action, String)>> = BTreeMap::new();
    actions.iter().enumerate().for_each(|(i, a)| {
        if let Some((file, rel)) = zip_write_target(a) {
            zips.entry(file).or_default().push((i, a, rel));
        }
    });
    let mut zip_results: HashMap<usize, io::Result<()>> = HashMap::new();
    let mut results: Vec<Option<ActionResult>> = actions
        .iter()
        .map(|a| {
            if zip_write_target(a).is_some() {
                return None;
            }
            let to = Path::new(&a.to);
            let from = a.from.as_deref().map(Path::new);
            // Archives are read-only: nothing is written inside or moved out of one (copies out are fine).
            let from_member = a.from.as_deref().is_some_and(archive::is_member);
            let need_from = || from.ok_or_else(|| io::Error::other(format!("{} without source", a.op)));
            let backup_target = || -> io::Result<()> {
                match backup {
                    Some(spec) if fs::symlink_metadata(to).is_ok_and(|m| m.is_file()) => make_backup(to, spec),
                    _ => Ok(()),
                }
            };
            let res: io::Result<()> = match a.op.as_str() {
                _ if archive::is_member(&a.to) => Err(archive::read_only_error(&a.to)),
                "move" | "rename" if from_member => Err(archive::read_only_error(a.from.as_deref().unwrap_or_default())),
                _ if remote::is_remote(&a.to) || a.from.as_deref().is_some_and(remote::is_remote) => remote_action(a, backup),
                "copy" => need_from().and_then(|f| {
                    backup_target()?;
                    // Replacing a folder with a file (or vice versa) requires removal first.
                    if to.exists() && to.is_dir() != is_folder(f) {
                        remove(to, use_trash)?;
                    }
                    copy_recursive(f, to)
                }),
                "move" => need_from().and_then(|f| {
                    backup_target()?;
                    if to.exists() && to.is_dir() != f.is_dir() {
                        remove(to, use_trash)?;
                    }
                    move_item(f, to)
                }),
                "delete" => remove(to, use_trash),
                "rename" => need_from().and_then(|f| rename_item(f, to)),
                "mkdir" => fs::create_dir_all(to),
                "touch" => match (a.time, from) {
                    (_, Some(f)) => touch_from(f, to, a.recursive),
                    (Some(t), None) => touch_at(to, t, a.recursive),
                    _ => Err(io::Error::other("touch without time or source")),
                },
                "chmod" => set_mode(to, a.mode.unwrap_or(0), a.mask.unwrap_or(0o777)),
                other => Err(io::Error::other(format!("unknown op {other}"))),
            };
            Some(ActionResult { rel: a.rel.clone(), op: a.op.clone(), ok: res.is_ok(), error: res.err().map(|e| e.to_string()) })
        })
        .collect();
    zips.iter().for_each(|(file, batch)| {
        let items: Vec<(&Action, String)> = batch.iter().map(|(_, a, rel)| (*a, rel.clone())).collect();
        batch.iter().map(|(i, _, _)| *i).zip(write_zip_batch(file, &items)).for_each(|(i, r)| drop(zip_results.insert(i, r)));
    });
    zip_results.into_iter().for_each(|(i, res)| {
        let a = &actions[i];
        results[i] = Some(ActionResult { rel: a.rel.clone(), op: a.op.clone(), ok: res.is_ok(), error: res.err().map(|e| e.to_string()) });
    });
    results.into_iter().flatten().collect()
}

/// Moves a file or folder, merging into an existing target folder and falling back to copy + delete
/// across file systems.
fn move_item(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(p) = to.parent() {
        fs::create_dir_all(p)?;
    }
    let src_dir = fs::symlink_metadata(from)?.is_dir();
    if src_dir && to.is_dir() {
        for e in fs::read_dir(from)? {
            let e = e?;
            move_item(&e.path(), &to.join(e.file_name()))?;
        }
        return fs::remove_dir(from);
    }
    if !src_dir && to.is_file() {
        fs::remove_file(to)?;
    }
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_recursive(from, to)?;
    remove(from, false)
}

fn rename_item(from: &Path, to: &Path) -> io::Result<()> {
    // A case-only rename on a case-insensitive file system reports the target as existing.
    let same = |a: &Path, b: &Path| a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase();
    if to.symlink_metadata().is_ok() && !same(from, to) {
        return Err(io::Error::new(io::ErrorKind::AlreadyExists, format!("{} already exists", to.display())));
    }
    fs::rename(from, to)
}

fn set_mtime(p: &Path, ms: i64) -> io::Result<()> {
    let t = filetime::FileTime::from_unix_time(ms.div_euclid(1000), (ms.rem_euclid(1000) * 1_000_000) as u32);
    filetime::set_symlink_file_times(p, filetime::FileTime::from_last_access_time(&fs::symlink_metadata(p)?), t)
}

fn touch_at(p: &Path, ms: i64, recursive: bool) -> io::Result<()> {
    if recursive && fs::symlink_metadata(p)?.is_dir() {
        for e in fs::read_dir(p)? {
            touch_at(&e?.path(), ms, true)?;
        }
    }
    set_mtime(p, ms)
}

/// Copies the timestamp of `src` (and, recursively, of matching children) onto `dst`.
fn touch_from(src: &Path, dst: &Path, recursive: bool) -> io::Result<()> {
    if recursive && fs::symlink_metadata(dst)?.is_dir() && src.is_dir() {
        for e in fs::read_dir(dst)? {
            let e = e?;
            let s = src.join(e.file_name());
            if s.symlink_metadata().is_ok() {
                touch_from(&s, &e.path(), true)?;
            }
        }
    }
    let ms = modified_ms(&fs::symlink_metadata(src)?).ok_or_else(|| io::Error::other("source has no timestamp"))?;
    set_mtime(dst, ms)
}

/// Sets the permission bits selected by `mask` to their value in `mode`. On Windows only the
/// owner-write bit is meaningful and maps to the read-only attribute.
fn set_mode(p: &Path, mode: u32, mask: u32) -> io::Result<()> {
    let m = fs::metadata(p)?;
    let mut perms = m.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let cur = perms.mode();
        perms.set_mode((cur & !mask) | (mode & mask));
    }
    #[cfg(not(unix))]
    if mask & 0o200 != 0 {
        perms.set_readonly(mode & 0o200 == 0);
    }
    fs::set_permissions(p, perms)
}

/// Facts about a path used by the file-operation dialogs (replace confirmation, attributes).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemInfo {
    pub exists: bool,
    pub dir: bool,
    pub size: u64,
    pub modified: Option<i64>,
    /// Unix permission bits (on Windows: 0o444, plus 0o222 unless read-only).
    pub mode: u32,
}

pub fn item_info(p: &Path) -> ItemInfo {
    let url = p.to_string_lossy();
    if remote::is_remote(&url) {
        return match remote::stat(&url) {
            Ok(s) => ItemInfo { exists: true, dir: s.is_dir, size: s.len, modified: s.modified, mode: if s.is_dir { 0o755 } else { 0o644 } },
            Err(_) => ItemInfo { exists: false, dir: false, size: 0, modified: None, mode: 0 },
        };
    }
    let member = archive::split(&p.to_string_lossy()).filter(|(_, rel)| !rel.is_empty());
    if let Some((file, rel)) = member {
        let meta = archive::cached(&file).ok().and_then(|a| a.meta(&rel));
        return match meta {
            Some(m) => ItemInfo { exists: true, dir: m.is_dir, size: m.len, modified: m.modified, mode: 0o444 },
            None => ItemInfo { exists: false, dir: false, size: 0, modified: None, mode: 0 },
        };
    }
    match fs::symlink_metadata(p) {
        Ok(m) => {
            #[cfg(unix)]
            let mode = {
                use std::os::unix::fs::PermissionsExt;
                m.permissions().mode() & 0o7777
            };
            #[cfg(not(unix))]
            let mode = if m.permissions().readonly() { 0o444 } else { 0o666 };
            ItemInfo { exists: true, dir: m.is_dir(), size: if m.is_dir() { 0 } else { m.len() }, modified: modified_ms(&m), mode }
        }
        Err(_) => ItemInfo { exists: false, dir: false, size: 0, modified: None, mode: 0 },
    }
}

fn remove(p: &Path, use_trash: bool) -> io::Result<()> {
    if use_trash {
        if trash::delete(p).is_ok() {
            return Ok(());
        }
    }
    if fs::symlink_metadata(p)?.is_dir() {
        fs::remove_dir_all(p)
    } else {
        fs::remove_file(p)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_set_cancel_flag_stops_the_comparison() {
        let dir = std::env::temp_dir().join(format!("cc-cancel-{}", std::process::id()));
        let (l, r) = (dir.join("l"), dir.join("r"));
        for d in [&l, &r] {
            fs::create_dir_all(d.join("sub")).unwrap();
            for i in 0..20 { fs::write(d.join(format!("sub/f{i}.txt")), format!("{i}")).unwrap(); }
        }
        let (ls, rs) = (l.to_string_lossy().into_owned(), r.to_string_lossy().into_owned());
        let flag = AtomicBool::new(true);
        for criteria in ["timesize", "binary"] {
            let o = FolderOptions { criteria: criteria.into(), ..FolderOptions::default() };
            let err = compare_folders_cancellable(&ls, &rs, &o, None, &flag).unwrap_err();
            assert!(is_stopped(&err), "{criteria}: {err}");
        }
        // Stopping from inside progress: the flag is set as soon as comparing starts.
        let flag = AtomicBool::new(false);
        let o = FolderOptions { criteria: "binary".into(), ..FolderOptions::default() };
        let err = compare_folders_cancellable(&ls, &rs, &o, Some(&|p: ComparisonProgress| if p.phase == "comparing" { flag.store(true, AtomicOrdering::Relaxed) }), &flag).unwrap_err();
        assert!(is_stopped(&err));
        // An unset flag gives the same result as a plain comparison.
        let clear = AtomicBool::new(false);
        let a = serde_json::to_value(compare_folders_cancellable(&ls, &rs, &o, None, &clear).unwrap()).unwrap();
        let b = serde_json::to_value(compare_folders(&ls, &rs, &o).unwrap()).unwrap();
        assert_eq!(a, b);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn side_access_explains_why_a_side_cannot_be_changed() {
        let dir = std::env::temp_dir().join(format!("cc-access-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let d = dir.to_string_lossy().into_owned();
        assert_eq!(side_access(&d), SideAccess { editable: true, reason: String::new() });
        assert!(!side_access("").editable);
        assert_eq!(side_access("").reason, "No folder loaded");
        assert_eq!(side_access(&format!("{d}/missing")).reason, "Folder not found");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn progress_preserves_results_and_reports_completed_total() {
        let (_directory, left, right) = fixture();
        for (criteria, flatten) in ["timesize", "size", "binary", "crc", "rules"].into_iter().flat_map(|criteria| [false, true].map(|flatten| (criteria, flatten))) {
            let options = FolderOptions { criteria: criteria.into(), flatten, ..Default::default() };
            let updates = RefCell::new(Vec::new());
            let result = compare_folders_with_progress(&left, &right, &options, &|update| updates.borrow_mut().push(update)).unwrap();
            let expected = compare_folders(&left, &right, &options).unwrap();
            assert_eq!(serde_json::to_value(&result).unwrap(), serde_json::to_value(expected).unwrap());
            let updates = updates.into_inner();
            assert_eq!(updates[0].phase, "scanning");
            assert_eq!(updates[0].total, None);
            let comparing = updates.iter().find(|update| update.phase == "comparing").unwrap();
            assert_eq!(comparing.completed, 0);
            assert_eq!(comparing.total, Some(result.summary.files as usize));
            let last = updates.last().unwrap();
            assert_eq!(last.completed, result.summary.files as usize);
            assert_eq!(last.total, Some(last.completed));
        }
    }

    #[test]
    fn progress_handles_empty_and_invalid_folders() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().to_string_lossy();
        let updates = RefCell::new(Vec::new());
        let report = |update| updates.borrow_mut().push(update);
        let result = compare_folders_with_progress(&path, &path, &FolderOptions::default(), &report).unwrap();
        assert_eq!(result.summary.files, 0);
        assert_eq!(updates.borrow().last().unwrap().total, Some(0));
        assert!(compare_folders_with_progress("", &path, &FolderOptions::default(), &report).is_err());
    }

    #[test]
    fn progress_preserves_case_alignment_filters_and_snapshots() {
        let directory = tempfile::tempdir().unwrap();
        let left = directory.path().join("left");
        let right = directory.path().join("right");
        write(&left.join("sub/same.txt"), "same");
        write(&right.join("SUB/SAME.txt"), "same");
        write(&left.join("old/left.txt"), "left");
        write(&right.join("new/right.txt"), "right");
        write(&left.join("ignored/file.txt"), "ignored");
        let options = FolderOptions {
            criteria: "binary".into(), ignore_case_names: true, exclude: "ignored/".into(),
            align: vec![
                Alignment { parent: "".into(), left: "old".into(), right: "new".into() },
                Alignment { parent: "old".into(), left: "left.txt".into(), right: "right.txt".into() },
            ],
            ..Default::default()
        };
        let snapshot = directory.path().join("right.ccsnap").to_string_lossy().into_owned();
        crate::snapshot::save_snapshot(&right.to_string_lossy(), &snapshot, true, true, Some(&options)).unwrap();
        for target in [right.to_string_lossy().into_owned(), snapshot] {
            let expected = compare_folders(&left.to_string_lossy(), &target, &options).unwrap();
            let actual = compare_folders_with_progress(&left.to_string_lossy(), &target, &options, &|_| {}).unwrap();
            assert_eq!(serde_json::to_value(actual).unwrap(), serde_json::to_value(expected).unwrap());
        }
    }

    #[test]
    fn name_order_dot_prefix_groups_follow_folders_first() {
        let entries = vec![("api", true), ("README.md", false), (".vscode", true), (".git", false), (".github", true), ("app.yml", false), (".env", false), (".streamlit", true)];
        let mut entries: Vec<_> = entries.into_iter().map(|(name, dir)| (name.to_string(), dir)).collect();
        entries.sort_by_cached_key(|entry| super::display_key(&entry.0, entry.1, true));
        assert_eq!(entries.iter().map(|entry| entry.0.as_str()).collect::<Vec<_>>(), [".github", ".streamlit", ".vscode", "api", ".env", ".git", "app.yml", "README.md"]);
        entries.sort_by_cached_key(|entry| super::display_key(&entry.0, entry.1, false));
        assert_eq!(entries.iter().map(|entry| entry.0.as_str()).collect::<Vec<_>>(), ["api", ".github", ".streamlit", ".vscode", "app.yml", ".env", ".git", "README.md"]);
    }

    #[test]
    fn name_order_legacy_options_default_to_dot_first() {
        let options: super::FolderOptions = serde_json::from_str("{}").unwrap();
        assert!(options.dot_names_first);
        let options: super::FolderOptions = serde_json::from_str(r#"{"dotNamesFirst":false}"#).unwrap();
        assert!(!options.dot_names_first);
    }

    #[test]
    fn name_order_applies_to_trees_flattening_and_snapshots() {
        let directory = tempfile::tempdir().unwrap();
        let left = directory.path().join("left");
        let right = directory.path().join("right");
        for base in [&left, &right] {
            for name in ["api/a.txt", ".github/workflow.yml", ".streamlit/config.toml", ".vscode/settings.json", ".git", ".env", "app.yml", "README.md", "nested/.vscode/config", "nested/api/config"] {
                write(&base.join(name), "same");
            }
        }
        for name in ["orphan/.vscode/config", "orphan/api/config", "orphan/.git", "orphan/app.yml"] {
            write(&left.join(name), "orphan");
        }
        let left = left.to_string_lossy().into_owned();
        let right = right.to_string_lossy().into_owned();
        let options = FolderOptions::default();
        let names = |node: &Node| node.children.iter().map(|child| child.name.clone()).collect::<Vec<_>>();
        let first = compare_folders(&left, &right, &options).unwrap();
        assert_eq!(names(&first.root), [".github", ".streamlit", ".vscode", "api", "nested", "orphan", ".env", ".git", "app.yml", "README.md"]);
        assert_eq!(names(find(&first.root, "nested")), [".vscode", "api"]);
        assert_eq!(names(find(&first.root, "orphan")), [".vscode", "api", ".git", "app.yml"]);
        let alphabetical = FolderOptions { dot_names_first: false, ..options.clone() };
        let legacy = compare_folders(&left, &right, &alphabetical).unwrap();
        assert_eq!(names(&legacy.root), ["api", ".github", "nested", "orphan", ".streamlit", ".vscode", "app.yml", ".env", ".git", "README.md"]);
        assert_eq!(names(find(&legacy.root, "nested")), ["api", ".vscode"]);
        assert_eq!(names(find(&legacy.root, "orphan")), ["api", ".vscode", "app.yml", ".git"]);
        assert_eq!(serde_json::to_value(&first.summary).unwrap(), serde_json::to_value(&legacy.summary).unwrap());
        let snapshot = directory.path().join("right.ccsnap").to_string_lossy().into_owned();
        crate::snapshot::save_snapshot(&right, &snapshot, false, true, Some(&options)).unwrap();
        for option in [&options, &alphabetical] {
            let disk = compare_folders(&left, &right, option).unwrap();
            let snap = compare_folders(&left, &snapshot, option).unwrap();
            assert_eq!(names(&disk.root), names(&snap.root));
            assert_eq!(names(find(&disk.root, "nested")), names(find(&snap.root, "nested")));
        }
        let flat_options = FolderOptions { flatten: true, ..options };
        let flat = compare_folders(&left, &right, &flat_options).unwrap();
        assert!(flat.root.children.iter().take(3).all(|node| node.name.starts_with('.')));
        let flat_legacy = compare_folders(&left, &right, &FolderOptions { dot_names_first: false, ..flat_options }).unwrap();
        assert_eq!(flat_legacy.root.children[0].name, "app.yml");
        let identities = |result: &FolderResult| {
            let mut rows = result.root.children.iter().map(|node| format!("{}:{:?}:{:?}", node.rel, node.left_path, node.right_path)).collect::<Vec<_>>();
            rows.sort();
            rows
        };
        assert_eq!(identities(&flat), identities(&flat_legacy));
    }

    #[test]
    fn name_order_ignores_punctuation_then_accents_then_case() {
        let mut v = vec!["9.txt", "b.txt", "a.txt", "Ä.txt", "a-c.txt", "ab.txt", "a_b.txt", "A2.txt", "10.txt", "x.y.w", "xy", "Zeta.txt", "zeta2.txt", "b c.txt"];
        v.sort_by(|a, b| super::name_order(a, b));
        assert_eq!(v, ["10.txt", "9.txt", "A2.txt", "a_b.txt", "ab.txt", "a-c.txt", "a.txt", "Ä.txt", "b c.txt", "b.txt", "xy", "x.y.w", "zeta2.txt", "Zeta.txt"]);
    }

    use super::*;
    use std::time::{Duration, SystemTime};

    fn write(p: &Path, s: &str) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, s).unwrap();
    }
    fn set_time(p: &Path, secs_ago: u64) {
        let f = fs::OpenOptions::new().write(true).open(p).unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(secs_ago)).unwrap();
    }

    #[test]
    fn glob() {
        assert!(glob_match("*.rs", "main.RS"));
        assert!(glob_match("a?c*", "abcdef"));
        assert!(!glob_match("*.rs", "main.rsx"));
        assert!(glob_match("*", ""));
        assert!(glob_match("*.", "Makefile") && !glob_match("*.", "a.txt"));
    }

    #[test]
    fn negated_include_masks_exclude() {
        let (_d, l, r) = fixture();
        let o = FolderOptions { include: "*.txt;-sub/;-.git/".into(), ..Default::default() };
        let res = compare_folders(&l, &r, &o).unwrap();
        let names: Vec<&str> = res.root.children.iter().map(|c| c.rel.as_str()).collect();
        assert!(!names.contains(&"sub") && !names.contains(&".git"), "{names:?}");
        assert!(names.contains(&"same.txt"));
    }

    fn fixture() -> (tempfile::TempDir, String, String) {
        let d = tempfile::tempdir().unwrap();
        let l = d.path().join("L");
        let r = d.path().join("R");
        write(&l.join("same.txt"), "hello");
        write(&r.join("same.txt"), "hello");
        write(&l.join("changed.txt"), "left version");
        write(&r.join("changed.txt"), "right");
        write(&l.join("onlyleft.txt"), "x");
        write(&r.join("sub/onlyright.txt"), "y");
        write(&l.join("sub/ws.txt"), "a  b\n");
        write(&r.join("sub/ws.txt"), "a b\r\n");
        write(&l.join(".git/HEAD"), "ref");
        let t = 1000;
        for p in ["same.txt", "sub/ws.txt"] {
            set_time(&l.join(p), t);
            set_time(&r.join(p), t);
        }
        set_time(&l.join("changed.txt"), 10);
        set_time(&r.join("changed.txt"), 5000);
        (d, l.to_string_lossy().into(), r.to_string_lossy().into())
    }

    fn find<'a>(n: &'a Node, rel: &str) -> &'a Node {
        if n.rel == rel {
            return n;
        }
        for c in &n.children {
            if rel.starts_with(&c.rel) {
                return find(c, rel);
            }
        }
        panic!("{rel} not found");
    }

    #[test]
    fn gitignore_hides_listed_items() {
        let d = tempfile::tempdir().unwrap();
        let (l, r) = (d.path().join("L"), d.path().join("R"));
        for base in [&l, &r] {
            write(&base.join(".gitignore"), "node_modules/\n*.log\n!keep.log\n/build\ndocs/**/*.tmp\n");
            write(&base.join("src/main.rs"), "same");
            write(&base.join("sub/.gitignore"), "*.tmp\n");
            write(&base.join(".git/HEAD"), "ref");
        }
        for name in ["node_modules/x.js", "sub/debug.log", "sub/keep.log", "build/out.bin", "docs/a/b.tmp", "sub/scratch.tmp"] {
            write(&l.join(name), "only left");
        }
        let (ls, rs) = (l.to_string_lossy().into_owned(), r.to_string_lossy().into_owned());
        let listed = |use_gitignore: bool| -> Vec<String> {
            let o = FolderOptions { use_gitignore, ignore_case_names: false, ..Default::default() };
            let res = compare_folders(&ls, &rs, &o).unwrap();
            let mut v = vec![];
            fn all(n: &Node, v: &mut Vec<String>) {
                for c in &n.children {
                    v.push(c.rel.clone());
                    all(c, v);
                }
            }
            all(&res.root, &mut v);
            v.sort();
            v
        };
        let on = listed(true);
        for hidden in ["node_modules", "node_modules/x.js", "sub/debug.log", "build", "docs/a/b.tmp", "sub/scratch.tmp", ".git", ".git/HEAD"] {
            assert!(!on.contains(&hidden.to_string()), "{hidden} should be ignored: {on:?}");
        }
        for shown in [".gitignore", "sub/.gitignore", "src/main.rs", "sub/keep.log"] {
            assert!(on.contains(&shown.to_string()), "{shown} should be listed: {on:?}");
        }
        let off = listed(false);
        assert!(off.iter().any(|r| r == "node_modules/x.js") && off.iter().any(|r| r == "sub/debug.log"));
        // A single re-compared item follows the same rules.
        let o = FolderOptions { use_gitignore: true, ignore_case_names: false, ..Default::default() };
        assert!(compare_item(&ls, &rs, "sub/debug.log", &o).is_none());
        assert!(compare_item(&ls, &rs, "sub/keep.log", &o).is_some());
    }

    #[test]
    fn detects_moves_and_renames() {
        let d = tempfile::tempdir().unwrap();
        let (l, r) = (d.path().join("L"), d.path().join("R"));
        write(&l.join("old/name.txt"), "moved content");
        write(&r.join("new/place.txt"), "moved content");
        write(&l.join("a.txt"), "a");
        write(&r.join("a.txt"), "a");
        let (ls, rs) = (l.to_string_lossy().into_owned(), r.to_string_lossy().into_owned());
        let res = compare_folders(&ls, &rs, &FolderOptions { ignore_case_names: false, ..Default::default() }).unwrap();
        assert_eq!(find(&res.root, "old/name.txt").moved.as_deref(), Some("new/place.txt"));
        assert_eq!(find(&res.root, "new/place.txt").moved.as_deref(), Some("old/name.txt"));
        // The item keeps its orphan status, but the pair counts once as a move.
        assert_eq!(find(&res.root, "old/name.txt").status, Status::Left);
        assert_eq!((res.summary.left_only, res.summary.right_only, res.summary.moved), (0, 0, 1));
        let plain = compare_folders(&ls, &rs, &FolderOptions { detect_moves: false, ignore_case_names: false, ..Default::default() }).unwrap();
        assert!(find(&plain.root, "old/name.txt").moved.is_none());
        assert_eq!((plain.summary.left_only, plain.summary.right_only, plain.summary.moved), (1, 1, 0));
        // Two identical candidates on a side are ambiguous and stay unpaired.
        write(&r.join("dup/copy1.txt"), "moved content");
        let res = compare_folders(&ls, &rs, &FolderOptions { ignore_case_names: false, ..Default::default() }).unwrap();
        assert_eq!(res.summary.moved, 0);
        assert!(find(&res.root, "old/name.txt").moved.is_none());
    }

    #[test]
    fn compares_and_syncs() {
        let (_d, l, r) = fixture();
        let o = FolderOptions { exclude: ".git/".into(), criteria: "rules".into(), ..Default::default() };
        let res = compare_folders(&l, &r, &o).unwrap();
        let root = &res.root;
        assert_eq!(find(root, "same.txt").status, Status::Same);
        assert_eq!(find(root, "changed.txt").status, Status::Diff);
        assert_eq!(find(root, "changed.txt").newer.as_deref(), Some("left"));
        assert_eq!(find(root, "onlyleft.txt").status, Status::Left);
        assert_eq!(find(root, "sub/onlyright.txt").status, Status::Right);
        assert_eq!(find(root, "sub/ws.txt").status, Status::Similar);
        assert!(root.children.iter().all(|c| c.name != ".git"));
        assert_eq!(res.summary.left_only, 1);
        assert_eq!(res.summary.right_only, 1);

        let plan = plan_sync(root, &l, &r, "mirror-right");
        let ops: Vec<(String, String)> = plan.iter().map(|a| (a.op.clone(), a.rel.clone())).collect();
        assert!(ops.contains(&("copy".into(), "changed.txt".into())));
        assert!(ops.contains(&("copy".into(), "onlyleft.txt".into())));
        assert!(ops.contains(&("delete".into(), "sub/onlyright.txt".into())));
        let results = execute(&plan, false, None);
        assert!(results.iter().all(|r| r.ok), "{results:?}");

        let o2 = FolderOptions { exclude: ".git/".into(), criteria: "binary".into(), ..Default::default() };
        let after = compare_folders(&l, &r, &o2).unwrap();
        assert_eq!(after.summary.diff, 1, "only ws.txt differs in binary"); // ws.txt
        assert_eq!(after.summary.left_only + after.summary.right_only, 0);
    }

    #[test]
    fn folders_are_colored_by_the_newest_change_below_them() {
        let d = tempfile::tempdir().unwrap();
        let l = d.path().join("L");
        let r = d.path().join("R");
        // The only difference below "old" is older on the left.
        write(&l.join("old/sub/x.txt"), "left");
        write(&r.join("old/sub/x.txt"), "right");
        set_time(&l.join("old/sub/x.txt"), 5000);
        set_time(&r.join("old/sub/x.txt"), 10);
        // The only difference below "mixed" is a file the right side does not have.
        write(&l.join("mixed/keep.txt"), "same");
        write(&r.join("mixed/keep.txt"), "same");
        set_time(&l.join("mixed/keep.txt"), 10);
        set_time(&r.join("mixed/keep.txt"), 10);
        write(&l.join("mixed/x.txt"), "x");
        set_time(&l.join("mixed/x.txt"), 10);
        // Equal timestamps have no winner, so "tie" keeps both sides red.
        write(&l.join("tie/x.txt"), "left");
        write(&r.join("tie/x.txt"), "right");
        set_time(&l.join("tie/x.txt"), 10);
        set_time(&r.join("tie/x.txt"), 10);
        let (ls, rs) = (l.to_string_lossy().into_owned(), r.to_string_lossy().into_owned());
        let root = compare_folders(&ls, &rs, &FolderOptions::default()).unwrap().root;
        assert_eq!(find(&root, "old").status, Status::Diff);
        assert_eq!(find(&root, "old").newer.as_deref(), Some("right"));
        assert_eq!(find(&root, "old/sub").newer.as_deref(), Some("right"));
        assert_eq!(find(&root, "mixed").status, Status::Diff);
        assert_eq!(find(&root, "mixed").newer.as_deref(), Some("left"));
        assert_eq!(find(&root, "tie").newer, None);
        // The progress pass finishes the deferred files, then rolls the folders up as well.
        let progress = compare_folders_with_progress(&ls, &rs, &FolderOptions::default(), &|_| {}).unwrap().root;
        assert_eq!(find(&progress, "old").newer.as_deref(), Some("right"));
        assert_eq!(find(&progress, "old/sub").newer.as_deref(), Some("right"));
        assert_eq!(find(&progress, "mixed").newer.as_deref(), Some("left"));
        assert_eq!(find(&progress, "tie").newer, None);
    }

    #[test]
    fn update_right_only_copies_newer() {
        let (_d, l, r) = fixture();
        let res = compare_folders(&l, &r, &FolderOptions { exclude: ".git/".into(), ..Default::default() }).unwrap();
        let plan = plan_sync(&res.root, &l, &r, "update-left");
        let rels: Vec<&str> = plan.iter().map(|a| a.rel.as_str()).collect();
        assert_eq!(rels, vec!["sub/onlyright.txt"]);
    }

    fn act(op: &str, from: Option<&Path>, to: &Path) -> Action {
        Action { op: op.into(), from: from.map(|f| f.to_string_lossy().into_owned()), to: to.to_string_lossy().into_owned(), ..Action::default() }
    }
    #[test]
    fn confirmed_copies_and_deletes_rewrite_a_zip() {
        let d = tempfile::tempdir().unwrap();
        let z = d.path().join("a.zip");
        crate::archive::tests::write_zip(&z, &[("keep.txt", b"keep"), ("old.txt", b"old"), ("gone/", b""), ("gone/x.txt", b"x"), ("f.txt", b"was a file")]);
        let other = d.path().join("b.zip");
        crate::archive::tests::write_zip(&other, &[("in/b.txt", b"from b")]);
        fs::create_dir_all(d.path().join("src/sub")).unwrap();
        fs::write(d.path().join("src/sub/n.txt"), "nested").unwrap();
        fs::write(d.path().join("new.txt"), "new").unwrap();
        fs::write(d.path().join("old.txt"), "replaced").unwrap();
        let member = |rel: &str| z.join(rel);
        let confirmed = |a: Action| Action { archive_write: true, ..a };
        let actions = [
            confirmed(act("copy", Some(&d.path().join("new.txt")), &member("new.txt"))),
            confirmed(act("copy", Some(&d.path().join("old.txt")), &member("old.txt"))),
            confirmed(act("copy", Some(&d.path().join("src")), &member("f.txt/src"))),
            confirmed(act("copy", Some(&other.join("in")), &member("in"))),
            confirmed(act("delete", None, &member("gone"))),
        ];
        let res = execute(&actions, false, None);
        assert!(res.iter().all(|r| r.ok), "{res:?}");
        let a = crate::archive::Archive::open(&z).unwrap();
        let names: Vec<_> = a.children("").unwrap().iter().map(|(n, m)| format!("{n}{}", if m.is_dir { "/" } else { "" })).collect();
        assert_eq!(names, ["f.txt/", "in/", "keep.txt", "new.txt", "old.txt"]);
        assert_eq!(a.read("keep.txt").unwrap(), b"keep");
        assert_eq!(a.read("old.txt").unwrap(), b"replaced");
        assert_eq!(a.read("f.txt/src/sub/n.txt").unwrap(), b"nested");
        assert_eq!(a.read("in/b.txt").unwrap(), b"from b");
        // Without confirmation the archive stays read-only, and other formats are always read-only.
        let res = execute(&[act("delete", None, &member("keep.txt"))], false, None);
        assert!(!res[0].ok && res[0].error.as_deref().unwrap_or_default().contains("read-only"));
        let t = d.path().join("a.tar");
        crate::archive::tests::write_tar(&t, crate::archive::Codec::None, &[("x.txt", b"x")]);
        let res = execute(&[confirmed(act("delete", None, &t.join("x.txt")))], false, None);
        assert!(!res[0].ok);
        assert!(crate::archive::Archive::open(&z).unwrap().read("keep.txt").is_ok());
        let info = item_info(&member("old.txt"));
        assert_eq!((info.exists, info.size), (true, 8));
        assert!(!item_info(&member("gone/x.txt")).exists);
    }


    #[test]
    fn file_operations() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        write(&p.join("a/x.txt"), "x");
        write(&p.join("b/x.txt"), "old");
        write(&p.join("c.txt"), "c");
        // Move merges a folder into an existing one and replaces files.
        let res = execute(&[act("move", Some(&p.join("a")), &p.join("b"))], false, None);
        assert!(res[0].ok, "{res:?}");
        assert!(!p.join("a").exists());
        assert_eq!(fs::read_to_string(p.join("b/x.txt")).unwrap(), "x");
        // Rename refuses to overwrite.
        let res = execute(&[act("rename", Some(&p.join("c.txt")), &p.join("b/x.txt"))], false, None);
        assert!(!res[0].ok);
        let res = execute(&[act("rename", Some(&p.join("c.txt")), &p.join("d.txt"))], false, None);
        assert!(res[0].ok && p.join("d.txt").exists());
        // mkdir and touch with a fixed time and from another item.
        let res = execute(&[act("mkdir", None, &p.join("n/m"))], false, None);
        assert!(res[0].ok && p.join("n/m").is_dir());
        let t = Action { time: Some(1_000_000_000_000), ..act("touch", None, &p.join("d.txt")) };
        assert!(execute(&[t], false, None)[0].ok);
        assert_eq!(item_info(&p.join("d.txt")).modified, Some(1_000_000_000_000));
        assert!(execute(&[act("touch", Some(&p.join("d.txt")), &p.join("b/x.txt"))], false, None)[0].ok);
        assert_eq!(item_info(&p.join("b/x.txt")).modified, Some(1_000_000_000_000));
        let info = item_info(&p.join("b"));
        assert!(info.exists && info.dir);
        assert!(!item_info(&p.join("nope")).exists);
    }

    #[cfg(unix)]
    #[test]
    fn chmod_respects_mask() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("f");
        write(&f, "x");
        fs::set_permissions(&f, fs::Permissions::from_mode(0o644)).unwrap();
        // Set owner execute, clear other read, leave everything else.
        let a = Action { mode: Some(0o100), mask: Some(0o104), ..act("chmod", None, &f) };
        assert!(execute(&[a], false, None)[0].ok);
        assert_eq!(item_info(&f).mode & 0o777, 0o740);
    }

    #[test]
    fn compare_single_item_and_anchored_excludes() {
        let (_d, l, r) = fixture();
        let o = FolderOptions { exclude: ".git/".into(), ..Default::default() };
        let n = compare_item(&l, &r, "changed.txt", &o).unwrap();
        assert_eq!(n.status, Status::Diff);
        let n = compare_item(&l, &r, "sub/onlyright.txt", &o).unwrap();
        assert_eq!(n.status, Status::Right);
        assert!(compare_item(&l, &r, "missing.txt", &o).is_none());
        // A mask with a separator is anchored to the base folder.
        let o = FolderOptions { exclude: ".git/;/sub/ws.txt".into(), ..Default::default() };
        let res = compare_folders(&l, &r, &o).unwrap();
        let sub = find(&res.root, "sub");
        assert!(sub.children.iter().all(|c| c.rel != "sub/ws.txt"));
        let o = FolderOptions { exclude: ".git/;/sub/".into(), ..Default::default() };
        let res = compare_folders(&l, &r, &o).unwrap();
        assert!(res.root.children.iter().all(|c| c.rel != "sub"));
    }

    #[test]
    fn align_pairs_differently_named_items() {
        let d = tempfile::tempdir().unwrap();
        let (l, r) = (d.path().join("L"), d.path().join("R"));
        write(&l.join("old.txt"), "same");
        write(&r.join("new.txt"), "same");
        write(&l.join("dl/f.txt"), "1");
        write(&r.join("dr/f.txt"), "2");
        set_time(&l.join("old.txt"), 1000);
        set_time(&r.join("new.txt"), 1000);
        set_time(&l.join("dl/f.txt"), 9000);
        set_time(&r.join("dr/f.txt"), 1000);
        let (ls, rs) = (l.to_string_lossy().into_owned(), r.to_string_lossy().into_owned());
        let o = FolderOptions {
            align: vec![
                Alignment { parent: "".into(), left: "old.txt".into(), right: "new.txt".into() },
                Alignment { parent: "".into(), left: "dl".into(), right: "dr".into() },
            ],
            ..Default::default()
        };
        let res = compare_folders(&ls, &rs, &o).unwrap();
        assert_eq!(res.root.children.len(), 2, "{:?}", res.root.children.iter().map(|c| &c.rel).collect::<Vec<_>>());
        let f = find(&res.root, "old.txt");
        assert_eq!(f.status, Status::Same);
        assert_eq!(f.right.as_ref().unwrap().name, "new.txt");
        assert_eq!(find(&res.root, "dl/f.txt").status, Status::Diff);
        assert_eq!(right_rel("dl/f.txt", &o), "dr/f.txt");
        assert_eq!(compare_item(&ls, &rs, "dl/f.txt", &o).unwrap().status, Status::Diff);
        // Sync writes into the aligned right folder, not a new "dl".
        let plan = plan_sync(&res.root, &ls, &rs, "mirror-right");
        assert!(plan.iter().all(|a| !a.to.contains("/dl/") && !a.to.contains("\\dl\\")), "{plan:?}");
        assert!(plan.iter().any(|a| a.to.ends_with("f.txt") && a.to.contains("dr")));
    }

    #[test]
    fn no_extension_mask() {
        let d = tempfile::tempdir().unwrap();
        let (l, r) = (d.path().join("L"), d.path().join("R"));
        write(&l.join("Makefile"), "a");
        write(&l.join("a.txt"), "a");
        fs::create_dir_all(&r).unwrap();
        let o = FolderOptions { exclude: "*.".into(), ..Default::default() };
        let res = compare_folders(&l.to_string_lossy(), &r.to_string_lossy(), &o).unwrap();
        let names: Vec<&str> = res.root.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["a.txt"]);
    }
    fn set_ms(p: &Path, ms: i64) {
        set_mtime(p, ms).unwrap();
    }

    fn rels(n: &Node) -> Vec<String> {
        n.children.iter().map(|c| c.rel.clone()).collect()
    }

    #[test]
    fn flatten_pairs_by_name() {
        let d = tempfile::tempdir().unwrap();
        let (l, r) = (d.path().join("L"), d.path().join("R"));
        write(&l.join("a/x.txt"), "1");
        write(&l.join("b/x.txt"), "2");
        write(&l.join("y.txt"), "3");
        write(&r.join("a/x.txt"), "1");
        write(&r.join("c/x.txt"), "2");
        write(&r.join("d/e/y.txt"), "3");
        write(&r.join("z.txt"), "4");
        for p in [l.join("a/x.txt"), l.join("b/x.txt"), l.join("y.txt"), r.join("a/x.txt"), r.join("c/x.txt"), r.join("d/e/y.txt")] {
            set_ms(&p, 1_600_000_000_000);
        }
        let o = FolderOptions { flatten: true, ignore_case_names: false, ..Default::default() };
        let res = compare_folders(&l.to_string_lossy(), &r.to_string_lossy(), &o).unwrap();
        let ch = &res.root.children;
        assert!(ch.iter().all(|c| !c.dir));
        let got: Vec<(&str, Option<&str>, Option<&str>, Status)> =
            ch.iter().map(|c| (c.name.as_str(), c.left_path.as_deref(), c.right_path.as_deref(), c.status)).collect();
        assert_eq!(
            got,
            vec![
                ("x.txt", Some("a/x.txt"), Some("a/x.txt"), Status::Same),
                ("x.txt", Some("b/x.txt"), Some("c/x.txt"), Status::Same),
                ("y.txt", Some("y.txt"), Some("d/e/y.txt"), Status::Same),
                ("z.txt", None, Some("z.txt"), Status::Right),
            ]
        );
        assert_eq!(rels(&res.root), vec!["a/x.txt", "b/x.txt", "y.txt", "z.txt"]);
        assert_eq!((res.summary.files, res.summary.same, res.summary.right_only), (4, 3, 1));
        let json = serde_json::to_value(&ch[1]).unwrap();
        assert_eq!(json["leftPath"], "b/x.txt");
        assert_eq!(json["rightPath"], "c/x.txt");
        // Sync always works on the folder structure.
        let plan = plan_sync_folders(&l.to_string_lossy(), &r.to_string_lossy(), &o, "mirror-right").unwrap();
        assert!(plan.iter().any(|a| a.op == "copy" && a.rel == "b"), "{plan:?}");
    }

    #[test]
    fn other_filters() {
        let d = tempfile::tempdir().unwrap();
        let (l, r) = (d.path().join("L"), d.path().join("R"));
        write(&l.join("old.txt"), "Hello World");
        write(&l.join("new.txt"), "hello worldwide");
        write(&l.join("big.bin"), &"x".repeat(1000));
        write(&l.join("sub/old2.txt"), "nothing");
        fs::create_dir_all(&r).unwrap();
        set_time(&l.join("old.txt"), 10 * 86_400);
        set_time(&l.join("sub/old2.txt"), 10 * 86_400);
        let names = |filters: Vec<OtherFilter>| -> Vec<String> {
            let o = FolderOptions { other_filters: filters, ignore_case_names: false, ..Default::default() };
            let res = compare_folders(&l.to_string_lossy(), &r.to_string_lossy(), &o).unwrap();
            let mut v = vec![];
            fn all(n: &Node, v: &mut Vec<String>) {
                for c in &n.children {
                    if !c.dir {
                        v.push(c.rel.clone());
                    }
                    all(c, v);
                }
            }
            all(&res.root, &mut v);
            v.sort();
            v
        };
        let f = |kind: &str| OtherFilter { kind: kind.into(), ..Default::default() };
        // Older than 5 days excluded.
        assert_eq!(names(vec![OtherFilter { days: Some(5), ..f("date") }]), vec!["big.bin", "new.txt"]);
        // Newer than 5 days excluded.
        assert_eq!(names(vec![OtherFilter { days: Some(5), newer: true, ..f("date") }]), vec!["old.txt", "sub/old2.txt"]);
        assert_eq!(names(vec![OtherFilter { larger: true, size: 100, ..f("size") }]), vec!["new.txt", "old.txt", "sub/old2.txt"]);
        assert_eq!(names(vec![OtherFilter { size: 100, ..f("size") }]), vec!["big.bin"]);
        // Containing "world" (case-insensitive) excluded.
        assert_eq!(names(vec![OtherFilter { text: "WORLD".into(), ..f("content") }]), vec!["big.bin", "sub/old2.txt"]);
        assert_eq!(names(vec![OtherFilter { text: "WORLD".into(), case_sensitive: true, ..f("content") }]).len(), 4);
        assert_eq!(names(vec![OtherFilter { text: "world".into(), whole_words: true, ..f("content") }]), vec!["big.bin", "new.txt", "sub/old2.txt"]);
        assert_eq!(names(vec![OtherFilter { text: "world".into(), not_containing: true, ..f("content") }]), vec!["new.txt", "old.txt"]);
        assert_eq!(names(vec![OtherFilter { text: "^x+$".into(), regex: true, ..f("content") }]), vec!["new.txt", "old.txt", "sub/old2.txt"]);
        assert_eq!(names(vec![OtherFilter { text: "world".into(), enabled: false, ..f("content") }]).len(), 4);
        let parsed: OtherFilter = serde_json::from_str(r#"{"kind":"size","size":5}"#).unwrap();
        assert!(parsed.enabled);
    }

    #[test]
    fn include_folders() {
        let (_d, l, r) = fixture();
        let o = FolderOptions { include_folders: "nomatch".into(), ..Default::default() };
        let res = compare_folders(&l, &r, &o).unwrap();
        assert!(res.root.children.iter().all(|c| !c.dir), "{:?}", rels(&res.root));
        assert!(res.root.children.iter().any(|c| c.rel == "same.txt"));
        let o = FolderOptions { include_folders: "s*".into(), ..Default::default() };
        let res = compare_folders(&l, &r, &o).unwrap();
        let dirs: Vec<&str> = res.root.children.iter().filter(|c| c.dir).map(|c| c.rel.as_str()).collect();
        assert_eq!(dirs, vec!["sub"]);
        let o = FolderOptions { include_folders: "/sub".into(), ..Default::default() };
        assert!(compare_item(&l, &r, "sub", &o).is_some());
        assert!(compare_item(&l, &r, ".git", &o).is_none());
        let o = FolderOptions { include_folders: "*".into(), ..Default::default() };
        assert!(compare_item(&l, &r, ".git", &o).is_some());
    }

    #[test]
    fn dst_and_time_zone_offsets() {
        let d = tempfile::tempdir().unwrap();
        let (l, r) = (d.path().join("L"), d.path().join("R"));
        write(&l.join("dst.txt"), "a");
        write(&r.join("dst.txt"), "a");
        write(&l.join("tz.txt"), "a");
        write(&r.join("tz.txt"), "a");
        let t = 1_600_000_000_000;
        set_ms(&l.join("dst.txt"), t + 3_600_000 + 1000);
        set_ms(&r.join("dst.txt"), t);
        set_ms(&l.join("tz.txt"), t);
        set_ms(&r.join("tz.txt"), t + 5 * 3_600_000);
        let (ls, rs) = (l.to_string_lossy().into_owned(), r.to_string_lossy().into_owned());
        let st = |o: &FolderOptions, rel: &str| {
            let n = compare_item(&ls, &rs, rel, o).unwrap();
            (n.status, n.newer)
        };
        let plain = FolderOptions::default();
        assert_eq!(st(&plain, "dst.txt"), (Status::Diff, Some("left".into())));
        assert_eq!(st(&plain, "tz.txt"), (Status::Diff, Some("right".into())));
        let dst = FolderOptions { ignore_dst: true, ..Default::default() };
        assert_eq!(st(&dst, "dst.txt"), (Status::Same, None));
        assert_eq!(st(&dst, "tz.txt").0, Status::Diff);
        let tz = FolderOptions { ignore_tz: true, ..Default::default() };
        assert_eq!(st(&tz, "tz.txt"), (Status::Same, None));
        assert_eq!(st(&tz, "dst.txt"), (Status::Same, None));
        // Equal times never report a newer side, even when sizes differ.
        fs::write(r.join("tz.txt"), "bb").unwrap();
        set_ms(&r.join("tz.txt"), t + 5 * 3_600_000);
        assert_eq!(st(&tz, "tz.txt"), (Status::Diff, None));
    }

    #[test]
    fn snapshot_round_trip() {
        let (d, l, r) = fixture();
        let snap = d.path().join("right.ccsnap");
        let snap_s = snap.to_string_lossy().into_owned();
        fs::create_dir_all(Path::new(&r).join("empty/deeper")).unwrap();
        let o = FolderOptions { exclude: ".git/".into(), ignore_case_names: false, ..Default::default() };
        let n = crate::snapshot::save_snapshot(&r, &snap_s, true, false, Some(&o)).unwrap();
        // same.txt, changed.txt, sub, sub/onlyright.txt, sub/ws.txt (empty folders omitted)
        assert_eq!(n, 5);
        let json: serde_json::Value = serde_json::from_slice(&fs::read(&snap).unwrap()).unwrap();
        assert_eq!(json["format"], "comparecraft-snapshot");
        assert_eq!(json["version"], 1);
        assert!(json["entries"].as_array().unwrap().iter().all(|e| e["dir"] == true || e["crc"].is_u64()));
        let disk = compare_folders(&l, &r, &o).unwrap();
        let vs_snap = compare_folders(&l, &snap_s, &o).unwrap();
        assert_eq!(vs_snap.root.right.as_ref().unwrap().name, r);
        for rel in ["same.txt", "changed.txt", "onlyleft.txt", "sub/onlyright.txt", "sub/ws.txt"] {
            assert_eq!(find(&vs_snap.root, rel).status, find(&disk.root, rel).status, "{rel}");
        }
        assert_eq!(find(&vs_snap.root, "changed.txt").newer.as_deref(), Some("left"));
        // CRC comparison against the snapshot's checksums.
        let crc = FolderOptions { criteria: "crc".into(), ..o.clone() };
        let res = compare_folders(&l, &snap_s, &crc).unwrap();
        assert_eq!(find(&res.root, "same.txt").status, Status::Same);
        assert_eq!(find(&res.root, "sub/ws.txt").status, Status::Diff);
        // Snapshot on the left, with empty folders, sniffed without the extension.
        let snap2 = d.path().join("snap.json");
        let n2 = crate::snapshot::save_snapshot(&r, &snap2.to_string_lossy(), false, true, Some(&o)).unwrap();
        assert_eq!(n2, 7);
        let res = compare_folders(&snap2.to_string_lossy(), &r, &o).unwrap();
        assert_eq!(res.summary.files, 4);
        assert_eq!(res.summary.same, 4, "{:?}", res.summary);
        assert_eq!(find(&res.root, "empty/deeper").status, Status::Same);
        // Single items and sync planning against a snapshot.
        assert_eq!(compare_item(&l, &snap_s, "sub/onlyright.txt", &o).unwrap().status, Status::Right);
        assert_eq!(compare_item(&l, &snap_s, "same.txt", &o).unwrap().status, Status::Same);
        let plan = plan_sync_folders(&l, &snap_s, &o, "mirror-left").unwrap();
        assert!(plan.iter().all(|a| !a.from.as_deref().unwrap_or("").starts_with(&snap_s) && !a.to.starts_with(&snap_s)), "{plan:?}");
        assert!(plan.iter().any(|a| a.op == "delete" && a.rel == "onlyleft.txt"), "{plan:?}");
        assert!(plan.iter().all(|a| a.op == "delete"), "{plan:?}");
    }

    #[test]
    fn execute_backs_up_replaced_files() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        write(&p.join("src/a.txt"), "new");
        write(&p.join("dst/a.txt"), "old");
        write(&p.join("src/b.txt"), "new b");
        let spec = BackupSpec { kind: "folder".into(), dir: Some("bak".into()) };
        let res = execute(
            &[act("copy", Some(&p.join("src/a.txt")), &p.join("dst/a.txt")), act("move", Some(&p.join("src/b.txt")), &p.join("dst/b.txt"))],
            false,
            Some(&spec),
        );
        assert!(res.iter().all(|r| r.ok), "{res:?}");
        assert_eq!(fs::read_to_string(p.join("dst/a.txt")).unwrap(), "new");
        assert_eq!(fs::read_to_string(p.join("dst/bak/a.txt")).unwrap(), "old");
        assert!(!p.join("dst/bak/b.txt").exists());
        let spec = BackupSpec { kind: "nameTildeExt".into(), dir: None };
        write(&p.join("src/a.txt"), "newer");
        assert!(execute(&[act("move", Some(&p.join("src/a.txt")), &p.join("dst/a.txt"))], false, Some(&spec))[0].ok);
        assert_eq!(fs::read_to_string(p.join("dst/a~.txt")).unwrap(), "new");
    }

    use crate::archive::tests::{write_tar, write_zip};
    use crate::archive::Codec;

    #[test]
    fn tar_and_compressed_files_compare_as_folders() {
        let d = tempfile::tempdir().unwrap();
        let (l, r) = (d.path().join("L"), d.path().join("R"));
        fs::create_dir_all(&l).unwrap();
        fs::create_dir_all(&r).unwrap();
        write_tar(&l.join("src.tar.gz"), Codec::Gzip, &[("a.txt", b"same"), ("b.txt", b"left")]);
        write_tar(&r.join("src.tar.gz"), Codec::Gzip, &[("a.txt", b"same"), ("b.txt", b"right"), ("c.txt", b"new")]);
        let gz = |s: &[u8]| {
            let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            std::io::Write::write_all(&mut e, s).unwrap();
            e.finish().unwrap()
        };
        fs::write(l.join("app.log.gz"), gz(b"one\n")).unwrap();
        fs::write(r.join("app.log.gz"), gz(b"two\n")).unwrap();
        let (ls, rs) = (l.to_string_lossy().into_owned(), r.to_string_lossy().into_owned());
        // Tar has no stored CRCs, so CRC comparison reads the unpacked contents.
        for criteria in ["crc", "binary", "rules"] {
            let o = FolderOptions { criteria: criteria.into(), expand_archives: true, ..Default::default() };
            let res = compare_folders(&ls, &rs, &o).unwrap();
            assert_eq!(find(&res.root, "src.tar.gz/a.txt").status, Status::Same, "{criteria}");
            assert_eq!(find(&res.root, "src.tar.gz/b.txt").status, Status::Diff, "{criteria}");
            assert_eq!(find(&res.root, "src.tar.gz/c.txt").status, Status::Right, "{criteria}");
            assert_eq!(find(&res.root, "app.log.gz/app.log").status, Status::Diff, "{criteria}");
        }
        // A tar file is a base folder too.
        let base = compare_folders(&l.join("src.tar.gz").to_string_lossy(), &r.join("src.tar.gz").to_string_lossy(), &FolderOptions::default()).unwrap();
        assert_eq!(base.root.children.len(), 3);
        let out = d.path().join("out");
        assert!(execute(&[act("copy", Some(&r.join("src.tar.gz")), &out)], false, None)[0].ok);
        assert!(out.is_file(), "an archive file itself copies as a file");
        assert!(execute(&[act("copy", Some(&r.join("src.tar.gz/c.txt")), &d.path().join("c.txt"))], false, None)[0].ok);
        assert_eq!(fs::read_to_string(d.path().join("c.txt")).unwrap(), "new");
    }

    #[test]
    fn archive_files_compare_as_folders() {
        let d = tempfile::tempdir().unwrap();
        let zip = d.path().join("a.zip");
        write_zip(&zip, &[("same.txt", b"same"), ("sub/changed.txt", b"left"), ("sub/only-in-zip.txt", b"z")]);
        let dir = d.path().join("R");
        write(&dir.join("same.txt"), "same");
        write(&dir.join("sub/changed.txt"), "right");
        let (zs, ds) = (zip.to_string_lossy().into_owned(), dir.to_string_lossy().into_owned());
        let o = FolderOptions { criteria: "binary".into(), ..Default::default() };
        let r = compare_folders(&zs, &ds, &o).unwrap();
        assert_eq!(find(&r.root, "same.txt").status, Status::Same);
        assert_eq!(find(&r.root, "sub/changed.txt").status, Status::Diff);
        assert_eq!(find(&r.root, "sub/only-in-zip.txt").status, Status::Left);
        assert_eq!(r.summary.left_only, 1);
        // A folder inside an archive is a base folder too, with `/` or `\` separators.
        let sub = compare_folders(&format!("{zs}/sub"), &dir.join("sub").to_string_lossy(), &o).unwrap();
        assert_eq!(sub.root.children.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["changed.txt", "only-in-zip.txt"]);
        assert!(compare_folders(&format!("{zs}\\sub"), &ds, &o).is_ok());
        assert!(compare_folders(&format!("{zs}/same.txt"), &ds, &o).is_err());
        // Zips store CRCs, so CRC comparison needs no unpacking; rules-based compares the text.
        let crc = compare_folders(&zs, &ds, &FolderOptions { criteria: "crc".into(), ..Default::default() }).unwrap();
        assert_eq!(find(&crc.root, "sub/changed.txt").content, Some(Content::DifferentBinary));
        let rules = compare_folders(&zs, &ds, &FolderOptions { criteria: "rules".into(), ..Default::default() }).unwrap();
        assert_eq!(find(&rules.root, "same.txt").content, Some(Content::SameBinary));
    }

    #[test]
    fn expand_archives_shows_archives_inside_folders() {
        let d = tempfile::tempdir().unwrap();
        let (l, r) = (d.path().join("L"), d.path().join("R"));
        fs::create_dir_all(&l).unwrap();
        fs::create_dir_all(&r).unwrap();
        write_zip(&l.join("app.jar"), &[("A.class", b"one"), ("META-INF/MANIFEST.MF", b"m")]);
        write_zip(&r.join("app.jar"), &[("A.class", b"two"), ("META-INF/MANIFEST.MF", b"m")]);
        write_zip(&l.join("lib.zip"), &[("x.txt", b"x")]);
        let (ls, rs) = (l.to_string_lossy().into_owned(), r.to_string_lossy().into_owned());
        let plain = compare_folders(&ls, &rs, &FolderOptions { criteria: "binary".into(), ..Default::default() }).unwrap();
        let jar = find(&plain.root, "app.jar");
        assert!(!jar.dir && jar.children.is_empty());
        let o = FolderOptions { criteria: "binary".into(), expand_archives: true, ..Default::default() };
        let expanded = compare_folders(&ls, &rs, &o).unwrap();
        let jar = find(&expanded.root, "app.jar");
        assert!(jar.dir);
        assert_eq!(jar.status, Status::Diff);
        assert_eq!(find(&expanded.root, "app.jar/A.class").status, Status::Diff);
        assert_eq!(find(&expanded.root, "app.jar/META-INF/MANIFEST.MF").status, Status::Same);
        assert_eq!(find(&expanded.root, "lib.zip/x.txt").status, Status::Left);
        // Refreshing one item inside an expanded archive finds it again.
        let item = compare_item(&ls, &rs, "app.jar/A.class", &o).unwrap();
        assert_eq!(item.status, Status::Diff);
    }

    #[test]
    fn archives_are_read_only_but_files_copy_out() {
        let d = tempfile::tempdir().unwrap();
        let zip = d.path().join("a.zip");
        write_zip(&zip, &[("dir/f.txt", b"inside")]);
        let member = zip.join("dir/f.txt");
        let out = d.path().join("out/f.txt");
        let res = execute(&[act("copy", Some(&member), &out)], false, None);
        assert!(res[0].ok, "{:?}", res[0].error);
        assert_eq!(fs::read_to_string(&out).unwrap(), "inside");
        for a in [act("copy", Some(&out), &zip.join("dir/new.txt")), act("delete", None, &member), act("move", Some(&member), &d.path().join("m.txt"))] {
            let res = execute(&[a], false, None);
            assert!(!res[0].ok);
            assert!(res[0].error.as_deref().unwrap_or_default().contains("read-only"), "{:?}", res[0].error);
        }
        assert_eq!(crate::archive::cached(&zip).unwrap().read("dir/f.txt").unwrap(), b"inside");
        // A folder copies out into an existing folder without replacing what is already there.
        write(&d.path().join("out2/dir/keep.txt"), "keep");
        assert!(execute(&[act("copy", Some(&zip.join("dir")), &d.path().join("out2/dir"))], false, None)[0].ok);
        assert_eq!(fs::read_to_string(d.path().join("out2/dir/f.txt")).unwrap(), "inside");
        assert!(d.path().join("out2/dir/keep.txt").exists());
    }
}
