//! File format grammars: classifies the characters of a text into grammar items (comments,
//! strings, keywords, numbers…) so that items can be marked unimportant or steer alignment.
//!
//! A grammar is an ordered list of rules. At each position the first rule that matches there
//! wins; characters no rule claims belong to no item. Rule kinds:
//!
//! * `line`  – `start` up to the end of the line (`// comment`, `# comment`).
//! * `block` – `start` up to `end`, which may be on a later line unless `singleLine` is set or the
//!   format's lines are independent; `escape` skips the character after it (`"a\"b"`).
//! * `list`  – whole words from `words` (`caseInsensitive` folds case).
//! * `regex` – a regular expression match starting at the position.
//!
//! The TypeScript tokenizer in `src/grammar.ts` implements the same rules for syntax colouring.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct GrammarRule {
    /// Grammar item this rule belongs to ("Comments", "Strings", …); several rules may share one.
    pub name: String,
    /// "line", "block", "list" or "regex".
    pub kind: String,
    pub start: String,
    pub end: String,
    pub escape: String,
    pub words: Vec<String>,
    pub pattern: String,
    pub case_insensitive: bool,
    pub single_line: bool,
    /// Alignment weight of lines made only of this item: "low", "normal" (default) or "high".
    pub weight: String,
    /// Colour used by syntax highlighting: comment, string, keyword, number, tag, other.
    pub style: String,
}

/// A run of characters (char indices, end exclusive) claimed by rule `rule`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub start: usize,
    pub end: usize,
    pub rule: usize,
}

enum Compiled {
    Line(Vec<char>),
    Block { start: Vec<char>, end: Vec<char>, escape: Option<char>, single: bool },
    List { words: HashSet<String>, ci: bool },
    Regex(regex::Regex),
    Never,
}

pub struct Grammar {
    rules: Vec<Compiled>,
    pub defs: Vec<GrammarRule>,
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

impl Grammar {
    pub fn new(defs: &[GrammarRule]) -> Grammar {
        let rules = defs
            .iter()
            .map(|r| match r.kind.as_str() {
                "line" if !r.start.is_empty() => Compiled::Line(r.start.chars().collect()),
                "block" if !r.start.is_empty() && !r.end.is_empty() => Compiled::Block {
                    start: r.start.chars().collect(),
                    end: r.end.chars().collect(),
                    escape: r.escape.chars().next(),
                    single: r.single_line,
                },
                "list" => Compiled::List {
                    words: r.words.iter().map(|w| if r.case_insensitive { w.to_lowercase() } else { w.clone() }).collect(),
                    ci: r.case_insensitive,
                },
                "regex" if !r.pattern.is_empty() => regex::RegexBuilder::new(&r.pattern)
                    .case_insensitive(r.case_insensitive)
                    .build()
                    .map(Compiled::Regex)
                    .unwrap_or(Compiled::Never),
                _ => Compiled::Never,
            })
            .collect();
        Grammar { rules, defs: defs.to_vec() }
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// Spans of every line. A block left open at the end of a line continues on the next one
    /// unless `independent` is set.
    pub fn scan(&self, lines: &[String], independent: bool) -> Vec<Vec<Span>> {
        let mut open: Option<usize> = None;
        lines
            .iter()
            .map(|line| {
                if independent {
                    open = None;
                }
                let (spans, still) = self.scan_line(line, open);
                open = still;
                spans
            })
            .collect()
    }

    /// Finds the end of block `ri` from char `from`; returns (end exclusive, closed).
    fn block_end(&self, ri: usize, chars: &[char], from: usize) -> (usize, bool) {
        let Compiled::Block { end, escape, .. } = &self.rules[ri] else { return (chars.len(), true) };
        let mut i = from;
        while i < chars.len() {
            if Some(chars[i]) == *escape {
                i += 2;
                continue;
            }
            if chars[i..].starts_with(end) {
                return (i + end.len(), true);
            }
            i += 1;
        }
        (chars.len(), false)
    }

    fn scan_line(&self, line: &str, open: Option<usize>) -> (Vec<Span>, Option<usize>) {
        let chars: Vec<char> = line.chars().collect();
        let byte_of: Vec<usize> = line.char_indices().map(|(b, _)| b).chain(std::iter::once(line.len())).collect();
        let mut spans = Vec::new();
        let mut pos = 0;
        if let Some(ri) = open {
            let (end, closed) = self.block_end(ri, &chars, 0);
            spans.push(Span { start: 0, end, rule: ri });
            if !closed {
                return (spans, Some(ri));
            }
            pos = end;
        }
        // Next regex match of each rule at or after the current position, cached.
        let mut next_re: Vec<Option<(usize, usize)>> = vec![None; self.rules.len()];
        let mut re_from: Vec<usize> = vec![usize::MAX; self.rules.len()];
        let mut carry = None;
        while pos < chars.len() {
            let at_word_start = pos == 0 || !is_word(chars[pos - 1]);
            let mut hit: Option<(usize, usize)> = None;
            for (ri, rule) in self.rules.iter().enumerate() {
                match rule {
                    Compiled::Line(start) if chars[pos..].starts_with(start) => hit = Some((ri, chars.len())),
                    Compiled::Block { start, single, .. } if chars[pos..].starts_with(start) => {
                        let (end, closed) = self.block_end(ri, &chars, pos + start.len());
                        if !closed && !*single {
                            carry = Some(ri);
                        }
                        hit = Some((ri, end));
                    }
                    Compiled::List { words, ci } if at_word_start && is_word(chars[pos]) => {
                        let mut e = pos;
                        while e < chars.len() && is_word(chars[e]) {
                            e += 1;
                        }
                        let w: String = chars[pos..e].iter().collect();
                        let w = if *ci { w.to_lowercase() } else { w };
                        if words.contains(&w) {
                            hit = Some((ri, e));
                        }
                    }
                    Compiled::Regex(re) => {
                        let b = byte_of[pos];
                        let stale = match next_re[ri] {
                            Some((s, _)) => s < b || re_from[ri] > b,
                            None => re_from[ri] > b,
                        };
                        if stale {
                            re_from[ri] = b;
                            next_re[ri] = re.find_at(line, b).map(|m| (m.start(), m.end()));
                        }
                        if let Some((s, e)) = next_re[ri] {
                            if s == b && e > s {
                                let end = byte_of.partition_point(|&x| x < e);
                                hit = Some((ri, end));
                            }
                        }
                    }
                    _ => {}
                }
                if hit.is_some() {
                    break;
                }
            }
            match hit {
                Some((ri, end)) => {
                    spans.push(Span { start: pos, end, rule: ri });
                    pos = end.max(pos + 1);
                }
                None => {
                    // Skip the rest of a word so lists and numbers only match whole words.
                    if is_word(chars[pos]) {
                        while pos < chars.len() && is_word(chars[pos]) {
                            pos += 1;
                        }
                    } else {
                        pos += 1;
                    }
                }
            }
        }
        (spans, carry)
    }
}

/// Per-character flags for one line: which characters belong to unimportant items.
pub fn unimportant_mask(len: usize, spans: &[Span], defs: &[GrammarRule], unimportant: &HashSet<&str>) -> Option<Vec<bool>> {
    let mut mask: Option<Vec<bool>> = None;
    for s in spans {
        if unimportant.contains(defs[s.rule].name.as_str()) {
            let m = mask.get_or_insert_with(|| vec![false; len]);
            for f in m.iter_mut().take(s.end.min(len)).skip(s.start) {
                *f = true;
            }
        }
    }
    mask
}

/// Alignment weight adjustment of a line: `Some("low")` when every non-blank character belongs to
/// low-weight items, `Some("high")` when any belongs to a high-weight item.
pub fn line_weight<'a>(line: &str, spans: &[Span], defs: &'a [GrammarRule]) -> Option<&'a str> {
    if spans.iter().any(|s| defs[s.rule].weight == "high") {
        return Some("high");
    }
    let chars: Vec<char> = line.chars().collect();
    let mut low = vec![false; chars.len()];
    let mut any = false;
    for s in spans.iter().filter(|s| defs[s.rule].weight == "low") {
        any = true;
        for f in low.iter_mut().take(s.end.min(chars.len())).skip(s.start) {
            *f = true;
        }
    }
    if any && chars.iter().zip(&low).all(|(c, l)| *l || c.is_whitespace()) {
        return Some("low");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(name: &str, kind: &str) -> GrammarRule {
        GrammarRule { name: name.into(), kind: kind.into(), ..Default::default() }
    }

    fn c_like() -> Vec<GrammarRule> {
        vec![
            GrammarRule { start: "//".into(), ..rule("Comments", "line") },
            GrammarRule { start: "/*".into(), end: "*/".into(), ..rule("Comments", "block") },
            GrammarRule { start: "\"".into(), end: "\"".into(), escape: "\\".into(), single_line: true, ..rule("Strings", "block") },
            GrammarRule { words: vec!["if".into(), "return".into()], ..rule("Keywords", "list") },
            GrammarRule { pattern: r"\d+(\.\d+)?".into(), ..rule("Numbers", "regex") },
        ]
    }

    fn names(g: &Grammar, line: &str, spans: &[Span]) -> Vec<(String, String)> {
        let chars: Vec<char> = line.chars().collect();
        spans.iter().map(|s| (g.defs[s.rule].name.clone(), chars[s.start..s.end].iter().collect())).collect()
    }

    #[test]
    fn scans_items() {
        let g = Grammar::new(&c_like());
        let line = r#"if (x) return "a\"b" + 12; // done"#;
        let spans = g.scan(&[line.to_string()], false);
        assert_eq!(
            names(&g, line, &spans[0]),
            vec![
                ("Keywords".into(), "if".into()),
                ("Keywords".into(), "return".into()),
                ("Strings".into(), r#""a\"b""#.into()),
                ("Numbers".into(), "12".into()),
                ("Comments".into(), "// done".into()),
            ]
        );
    }

    #[test]
    fn keywords_and_numbers_need_whole_words() {
        let g = Grammar::new(&c_like());
        let spans = g.scan(&["iffy x1 returned".to_string()], false);
        assert!(spans[0].is_empty());
    }

    #[test]
    fn blocks_span_lines_unless_independent() {
        let g = Grammar::new(&c_like());
        let lines: Vec<String> = ["a /* one", "two", "three */ b"].iter().map(|s| s.to_string()).collect();
        let spans = g.scan(&lines, false);
        assert_eq!(spans[0], vec![Span { start: 2, end: 8, rule: 1 }]);
        assert_eq!(spans[1], vec![Span { start: 0, end: 3, rule: 1 }]);
        assert_eq!(spans[2], vec![Span { start: 0, end: 8, rule: 1 }]);
        let spans = g.scan(&lines, true);
        assert!(spans[1].is_empty());
    }

    #[test]
    fn masks_and_weights() {
        let mut defs = c_like();
        defs.push(GrammarRule { pattern: r"^\s*[{}]+\s*$".into(), weight: "low".into(), ..rule("Braces", "regex") });
        let g = Grammar::new(&defs);
        let line = "x = 1; // note";
        let spans = g.scan(&[line.to_string()], false);
        let set: HashSet<&str> = ["Comments"].into_iter().collect();
        let mask = unimportant_mask(line.chars().count(), &spans[0], &g.defs, &set).unwrap();
        assert_eq!(mask.iter().filter(|m| **m).count(), "// note".len());
        let brace = "  }";
        let spans = g.scan(&[brace.to_string()], false);
        assert_eq!(line_weight(brace, &spans[0], &g.defs), Some("low"));
    }
}
