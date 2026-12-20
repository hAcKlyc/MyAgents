const SYSTEM_REMINDER_OPEN: &str = "<system-reminder>";
const SYSTEM_REMINDER_CLOSE: &str = "</system-reminder>";
const MAX_NESTED_REMINDERS: usize = 8;

// Match ECMAScript trim so a leading BOM cannot reveal a hidden event.
pub(crate) fn reminder_whitespace(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// Return the first XML-like tag inside a leading system-reminder envelope.
pub fn leading_system_reminder_kind(raw: &str) -> Option<&str> {
    let trimmed = raw.trim_start_matches(reminder_whitespace);
    let body = trimmed
        .strip_prefix(SYSTEM_REMINDER_OPEN)?
        .trim_start_matches(reminder_whitespace);
    let tag = body.strip_prefix('<')?;
    let end = tag.find(|character: char| {
        !(character.is_ascii_alphanumeric() || character == '_' || character == '-')
    })?;
    (end > 0).then_some(&tag[..end])
}

/// Return only the user-visible tail after leading system-reminder envelopes.
///
/// Plain user text passes through unchanged. A pure or malformed leading
/// reminder has no visible tail and therefore returns an empty string. This is
/// the Rust mirror of `src/shared/systemReminder.ts::stripLeadingSystemReminder`.
pub fn strip_leading_system_reminder(raw: &str) -> String {
    let mut text = raw;

    // JS parses the outer envelope and then at most eight nested envelopes.
    for depth in 0..=MAX_NESTED_REMINDERS {
        let trimmed = text.trim_start_matches(reminder_whitespace);
        if !trimmed.starts_with(SYSTEM_REMINDER_OPEN) {
            return text.to_owned();
        }
        let Some(close_idx) = trimmed.find(SYSTEM_REMINDER_CLOSE) else {
            return String::new();
        };
        let body = &trimmed[SYSTEM_REMINDER_OPEN.len()..close_idx];
        text = &trimmed[close_idx + SYSTEM_REMINDER_CLOSE.len()..];
        if body.contains("<CHANNEL_CONTEXT version=\"1\">")
            || body.contains("<SIBLING_SESSIONS version=\"1\"")
            || body.contains("<WORKSPACE_WORKERS_UPDATE version=\"1\"")
            || body.contains("<LITERAL_TAIL version=\"1\"/>")
        {
            text = text.strip_prefix('\n').unwrap_or(text);
            if depth == 0 {
                return text.to_owned();
            }
        } else {
            text = text.trim_matches(reminder_whitespace);
        }
    }
    text.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_plain_user_text() {
        assert_eq!(strip_leading_system_reminder("hello"), "hello");
    }

    #[test]
    fn returns_only_the_visible_tail() {
        assert_eq!(
            strip_leading_system_reminder(
                "<system-reminder><GOAL_CONTEXT>hidden</GOAL_CONTEXT></system-reminder>visible"
            ),
            "visible"
        );
    }

    #[test]
    fn extracts_only_a_leading_reminder_kind() {
        assert_eq!(
            leading_system_reminder_kind(
                "<system-reminder>\n<GOAL_CONTEXT>hidden</GOAL_CONTEXT></system-reminder>visible"
            ),
            Some("GOAL_CONTEXT")
        );
        assert_eq!(
            leading_system_reminder_kind("discuss <MEMORY_UPDATE>"),
            None
        );
    }

    #[test]
    fn versioned_board_keeps_the_literal_searchable_tail() {
        let tail = "  <system-reminder>literal</system-reminder>\n";
        for fragment in [
            "<SIBLING_SESSIONS version=\"1\" count=\"1\">",
            "<CHANNEL_CONTEXT version=\"1\">",
            "<WORKSPACE_WORKERS_UPDATE version=\"1\" mode=\"replace\">",
            "<LITERAL_TAIL version=\"1\"/>",
        ] {
            let query = format!("<system-reminder>{fragment}</system-reminder>\n{tail}");
            assert_eq!(strip_leading_system_reminder(&query), tail);
        }
    }

    #[test]
    fn drops_pure_and_unclosed_reminders() {
        assert_eq!(
            strip_leading_system_reminder(
                "<system-reminder><MEMORY_UPDATE>hidden</MEMORY_UPDATE></system-reminder>"
            ),
            ""
        );
        assert_eq!(strip_leading_system_reminder("<system-reminder>hidden"), "");
    }
}
