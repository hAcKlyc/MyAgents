/// Stable lexical workspace identity shared by Rust domains.
///
/// This intentionally does not canonicalize because historical tasks and
/// sessions may reference workspaces that are not currently mounted.
pub(crate) fn normalize_workspace_path_identity(path: &str) -> String {
    let windows_style = (path.len() >= 2 && path.as_bytes()[1] == b':')
        || path.starts_with("\\\\")
        || path.starts_with("//");
    let mut normalized = if windows_style {
        path.replace('\\', "/")
    } else {
        path.to_string()
    };
    if normalized.is_empty() {
        return normalized;
    }

    // canonicalize() on Windows uses extended-length drive or UNC paths.
    // Keep other device namespaces distinct from ordinary project paths.
    if let Some(rest) = normalized.strip_prefix("//?/") {
        if rest.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && rest.get(1..3) == Some(":/")
        {
            normalized.drain(..4);
        } else if rest
            .get(..4)
            .is_some_and(|s| s.eq_ignore_ascii_case("UNC/"))
        {
            normalized.drain(2..8);
        }
    }

    let bytes = normalized.as_bytes();
    let min_len = if bytes.len() >= 3 && bytes[1] == b':' && bytes[2] == b'/' {
        3
    } else if normalized.starts_with("//") {
        2
    } else if normalized.starts_with('/') {
        1
    } else {
        0
    };
    while normalized.len() > min_len && normalized.ends_with('/') {
        normalized.pop();
    }

    if (normalized.len() >= 2 && normalized.as_bytes()[1] == b':') || normalized.starts_with("//") {
        normalized.make_ascii_lowercase();
    }
    normalized
}

#[cfg(test)]
mod tests {
    use super::normalize_workspace_path_identity as identity;

    #[test]
    fn canonical_paths_retain_their_windows_workspace_identity() {
        assert_eq!(identity(r"\\?\C:\Projects\A"), identity("c:/projects/a/"));
        assert_eq!(identity("//?/C:/"), "c:/");
        assert_eq!(identity(r"\\?\UNC\Host\Share\A"), "//host/share/a");
        assert_ne!(identity("//?/Volume{abc}/A"), identity("//Volume{abc}/A"));
        assert_ne!(identity("//?/C:relative"), identity("C:relative"));
        assert_ne!(identity("//?/UNC/host/share/b"), identity("//host/share/a"));
    }
}
