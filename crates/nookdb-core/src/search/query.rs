//! Search query syntax.
//!
//! | syntax | meaning |
//! | --- | --- |
//! | `local first` | documents containing both terms (AND) |
//! | `nook*` | a term starting with `nook` |
//! | `"local first"` | the terms side by side, in this order |
//! | `-draft`, `-"old notes"` | documents without the term / phrase |
//!
//! Words are normalized like stored text (see [`super::tokenize`]). A word
//! that normalizes into several terms (`e-mail`, `don't`, `東京`) is a
//! phrase. A `*` inside quotes makes that word a prefix (`"local fir*"`).
//! There is no `OR`; punctuation other than `"`, a leading `-` and a
//! trailing `*` is part of a word and is dropped by normalization.
//!
//! A query without any term that is not excluded matches nothing.
use super::tokenize::tokenize;

/// One position of a clause: a term, or every term starting with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Slot {
    /// The normalized term (or prefix).
    pub term: String,
    /// `true` for a prefix (`term*`).
    pub prefix: bool,
}

/// A term, prefix or phrase: one slot per position.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Clause {
    /// Positions, in order. One slot for a term or prefix, more for a phrase.
    pub slots: Vec<Slot>,
    /// `true` for an excluded clause (`-term`).
    pub negated: bool,
}

impl Clause {
    /// The clause as query text, normalized: `nook*`, `"local first"`,
    /// `-draft`.
    #[must_use]
    pub fn display(&self) -> String {
        let words: Vec<String> = self
            .slots
            .iter()
            .map(|s| {
                if s.prefix {
                    format!("{}*", s.term)
                } else {
                    s.term.clone()
                }
            })
            .collect();
        let body = if words.len() == 1 {
            words.join("")
        } else {
            format!("\"{}\"", words.join(" "))
        };
        if self.negated {
            format!("-{body}")
        } else {
            body
        }
    }
}

/// A parsed query.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Query {
    /// Every clause, in query order. Empty clauses are dropped.
    pub clauses: Vec<Clause>,
}

impl Query {
    /// Parses `text`. Never fails: anything that is not syntax is text.
    #[must_use]
    pub fn parse(text: &str) -> Self {
        let chars: Vec<char> = text.chars().collect();
        let mut clauses = Vec::new();
        let mut i = 0;
        while i < chars.len() {
            if chars[i].is_whitespace() {
                i += 1;
                continue;
            }
            let mut negated = false;
            if chars[i] == '-' && chars.get(i + 1).is_some_and(|c| !c.is_whitespace()) {
                negated = true;
                i += 1;
            }
            let slots = if chars[i] == '"' {
                let start = i + 1;
                let end = chars[start..]
                    .iter()
                    .position(|&c| c == '"')
                    .map_or(chars.len(), |p| start + p);
                i = end + 1;
                let inner: String = chars[start..end].iter().collect();
                inner.split_whitespace().flat_map(word_slots).collect()
            } else {
                let start = i;
                while i < chars.len() && !chars[i].is_whitespace() && chars[i] != '"' {
                    i += 1;
                }
                let word: String = chars[start..i].iter().collect();
                word_slots(&word)
            };
            if !slots.is_empty() {
                clauses.push(Clause { slots, negated });
            }
        }
        Self { clauses }
    }

    /// `true` when the query has a clause that is not excluded: only such a
    /// query can match anything.
    #[must_use]
    pub fn has_positive(&self) -> bool {
        self.clauses.iter().any(|c| !c.negated)
    }
}

/// The slots of one whitespace-free word; a trailing `*` makes its last
/// term a prefix.
fn word_slots(word: &str) -> Vec<Slot> {
    let prefix = word.ends_with('*');
    let terms = tokenize(word.trim_end_matches('*'));
    let n = terms.len();
    terms
        .into_iter()
        .enumerate()
        .map(|(i, term)| Slot {
            term,
            prefix: prefix && i + 1 == n,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(q: &str) -> Vec<String> {
        Query::parse(q)
            .clauses
            .iter()
            .map(Clause::display)
            .collect()
    }

    #[test]
    fn plain_terms_prefixes_phrases_and_exclusions() {
        assert_eq!(shown("Local  FIRST"), ["local", "first"]);
        assert_eq!(shown("nook*"), ["nook*"]);
        assert_eq!(shown("\"local first\" db"), ["\"local first\"", "db"]);
        assert_eq!(shown("-draft -\"old notes\""), ["-draft", "-\"old notes\""]);
        assert_eq!(shown("\"local fir*\""), ["\"local fir*\""]);
    }

    #[test]
    fn multi_term_words_are_phrases() {
        assert_eq!(shown("e-mail"), ["\"e mail\""]);
        assert_eq!(shown("İstanbul'da"), ["\"istanbul da\""]);
        assert_eq!(shown("東京*"), ["\"東 京*\""]);
    }

    #[test]
    fn stray_syntax_is_harmless() {
        assert_eq!(Query::parse("").clauses, []);
        assert_eq!(Query::parse("  - * \"\" \"  ").clauses, []);
        assert_eq!(shown("\"unterminated phrase"), ["\"unterminated phrase\""]);
        assert_eq!(shown("a - b"), ["a", "b"]);
        assert!(!Query::parse("-only").has_positive());
        assert!(Query::parse("x -y").has_positive());
    }
}
