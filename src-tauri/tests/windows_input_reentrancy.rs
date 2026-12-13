// Cross-host regression check for the vendored Tao code, including on macOS CI.
// PeekMessageW can run a nested window procedure even with PM_NOREMOVE.
#[test]
fn windows_input_looks_ahead_before_borrowing_locked_state() {
    for handler in [
        include_str!("../../vendor/tao/src/platform_impl/windows/keyboard.rs"),
        include_str!("../../vendor/tao/src/platform_impl/windows/minimal_ime.rs"),
    ] {
        assert!(
            !handler.contains("PeekMessageW("),
            "input handlers run under non-reentrant locks"
        );
    }
    let source = include_str!("../../vendor/tao/src/platform_impl/windows/event_loop.rs");
    let callback = source
        .split_once("fn public_window_callback_inner")
        .unwrap()
        .1;
    let lookahead = callback.find("PeekMessageW(").unwrap();
    for lock in ["KEY_EVENT_BUILDERS.lock()", "window_state.lock()"] {
        assert!(lookahead < callback.find(lock).unwrap());
    }
}
