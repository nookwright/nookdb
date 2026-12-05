//! Text → search terms.
//!
//! The same function turns stored text and query words into terms, so a
//! query matches exactly when its terms equal the stored ones.
//!
//! 1. Unicode word segmentation (UAX #29). Words are split again at
//!    apostrophes, so `İstanbul'da` gives `istanbul` and `da`, and `don't`
//!    gives `don` and `t` (a query for `don't` matches it as a phrase).
//! 2. Each word is decomposed (NFKD) and its combining marks are dropped,
//!    which folds accents (`é` → `e`, `ş` → `s`, `İ` → `I`). Letters that
//!    do not decompose are folded by hand (`ı` → `i`, `ø` → `o`, `ß` →
//!    `ss`, ...). Then the word is lowercased, so `İstanbul`, `ISTANBUL`,
//!    `istanbul` and `ıstanbul` are one term. What NFKD split without
//!    marks (Hangul syllables) is recomposed (NFC).
//! 3. Numbers are terms (`2024`, `3.14`, `v2`). There is no stemming and
//!    there are no stop words: `notes` does not match `note` (use `note*`).
//! 4. Han and Hiragana text yields one term per character (UAX #29 has no
//!    dictionary for them). A query word made of several terms is searched
//!    as a phrase, so `東京` matches the two characters side by side and
//!    nothing else.
//!
//! Terms are capped at [`MAX_TERM_BYTES`] bytes (cut at a character
//! boundary), on both sides alike.
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

/// Longest term kept, in UTF-8 bytes. Longer terms are truncated.
pub const MAX_TERM_BYTES: usize = 64;

/// Characters that split a word in two (apostrophes).
const fn is_apostrophe(c: char) -> bool {
    matches!(c, '\'' | '\u{2019}' | '\u{02BC}' | '\u{FF07}')
}

/// Folds the letters NFKD leaves alone into ASCII. `None` keeps `c`.
const fn fold(c: char) -> Option<&'static str> {
    Some(match c {
        'ı' => "i",
        'ø' | 'Ø' => "o",
        'ł' | 'Ł' => "l",
        'đ' | 'Đ' | 'ð' | 'Ð' => "d",
        'ħ' | 'Ħ' => "h",
        'ß' | 'ẞ' => "ss",
        'æ' | 'Æ' => "ae",
        'œ' | 'Œ' => "oe",
        'þ' | 'Þ' => "th",
        _ => return None,
    })
}

/// Normalizes one word (no separators inside) into a term: accent folding,
/// letter folding, lowercasing, truncation. May return an empty string.
#[must_use]
pub fn normalize(word: &str) -> String {
    let mut out = String::with_capacity(word.len());
    for c in word.nfkd().filter(|c| !is_combining_mark(*c)) {
        match fold(c) {
            Some(s) => out.push_str(s),
            None => out.extend(c.to_lowercase()),
        }
    }
    // Lowercasing can produce combining marks again (`İ` → `i̇` when it was
    // not decomposed first); drop any that slipped through.
    out.retain(|c| !is_combining_mark(c));
    // Recompose what NFKD split without marks (Hangul syllables), so terms
    // stay readable in `explainSearch`.
    let mut out: String = out.nfc().collect();
    if out.len() > MAX_TERM_BYTES {
        let mut cut = MAX_TERM_BYTES;
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
    }
    out
}

/// The terms of `text`, in order. Positions are the indexes in the result.
#[must_use]
pub fn tokenize(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for word in text.unicode_words() {
        for piece in word.split(is_apostrophe) {
            let term = normalize(piece);
            if !term.is_empty() {
                out.push(term);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> Vec<String> {
        tokenize(s)
    }

    #[test]
    fn splits_on_word_boundaries_and_lowercases() {
        assert_eq!(
            t("Hello, World! Local-first DB."),
            ["hello", "world", "local", "first", "db"]
        );
        assert_eq!(t("  \t\n "), Vec::<String>::new());
    }

    #[test]
    fn turkish_dotted_and_dotless_i_all_match() {
        for s in ["İstanbul", "istanbul", "ISTANBUL", "ıstanbul", "IstanbuL"] {
            assert_eq!(t(s), ["istanbul"], "{s}");
        }
        assert_eq!(t("IŞIK ışık"), ["isik", "isik"]);
        assert_eq!(t("İstanbul'da"), ["istanbul", "da"]);
        assert_eq!(t("Diyarbakır’a"), ["diyarbakir", "a"]);
    }

    #[test]
    fn folds_accents() {
        assert_eq!(t("şçğöüı ŞÇĞÖÜİ"), ["scgoui", "scgoui"]);
        assert_eq!(
            t("café naïve résumé Ångström"),
            ["cafe", "naive", "resume", "angstrom"]
        );
        assert_eq!(
            t("Straße Øresund Łódź æon"),
            ["strasse", "oresund", "lodz", "aeon"]
        );
        // Precomposed and decomposed forms are one term.
        assert_eq!(t("e\u{301}t\u{e9}"), ["ete"]);
    }

    #[test]
    fn numbers_are_terms() {
        assert_eq!(
            t("v2 released 2024, pi is 3.14 and 1,000"),
            ["v2", "released", "2024", "pi", "is", "3.14", "and", "1,000"]
        );
        // Full-width digits fold to ASCII.
        assert_eq!(t("２０２４"), ["2024"]);
    }

    #[test]
    fn cjk_does_not_break() {
        assert_eq!(t("東京タワー"), ["東", "京", "タワー"]);
        assert_eq!(t("한국어 텍스트"), ["한국어", "텍스트"]);
    }

    #[test]
    fn long_terms_are_truncated_on_a_char_boundary() {
        let long = "ğ".repeat(100);
        let got = t(&long);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0], "g".repeat(MAX_TERM_BYTES));
        let multi = "\u{1F600}".repeat(40); // not a word: dropped
        assert_eq!(t(&multi), Vec::<String>::new());
        let han = "語".repeat(5);
        assert_eq!(t(&han).len(), 5);
        assert!(normalize(&"ж".repeat(40)).len() <= MAX_TERM_BYTES);
    }
}
