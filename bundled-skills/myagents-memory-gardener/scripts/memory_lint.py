#!/usr/bin/env python3
"""Generic memory lint for MyAgents long-term memory workspaces."""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import date, datetime
from pathlib import Path


LARGE_RULE_BYTES = 50 * 1024
STATE_FILE = "memory/gardener/state.json"


class Report:
    def __init__(self) -> None:
        self.items: list[dict[str, str]] = []

    def add(self, level: str, check: str, message: str) -> None:
        self.items.append({"level": level, "check": check, "message": message})

    def red(self, check: str, message: str) -> None:
        self.add("RED", check, message)

    def warn(self, check: str, message: str) -> None:
        self.add("WARN", check, message)

    def info(self, check: str, message: str) -> None:
        self.add("INFO", check, message)


def find_repo_from_cwd() -> Path:
    current = Path.cwd().resolve()
    for candidate in (current, *current.parents):
        if (candidate / ".claude" / "rules").is_dir():
            return candidate
    return current


def rule_files(repo: Path) -> list[Path]:
    """Inventory direct regular Markdown files; do not impose a template layout."""
    rules = repo / ".claude" / "rules"
    if rules.parent.is_symlink() or rules.is_symlink() or not rules.is_dir():
        return []
    return sorted(
        (path for path in rules.iterdir()
         if not path.is_symlink() and path.is_file() and path.suffix.lower() == ".md"),
        key=lambda path: path.name,
    )


def rel(repo: Path, path: Path) -> str:
    try:
        return path.relative_to(repo).as_posix()
    except ValueError:
        return path.as_posix()


def parse_iso_date(text: str) -> date | None:
    match = re.search(r"(\d{4})-(\d{2})-(\d{2})", text)
    if not match:
        return None
    try:
        return date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
    except ValueError:
        return None


def inspect_rules(repo: Path, report: Report) -> list[Path]:
    """Report size once per rule. Names suggest roles, not required files."""
    memory_files = []
    sizes = []
    for path in rule_files(repo):
        name = path.name.lower()
        if not any(kind in name for kind in ("soul", "user", "memory")) and not re.fullmatch(
            r"(?:\d+-)?(?:identity|principles|team|goals|workplace)\.md", name
        ):
            report.info("substrate", rel(repo, path))
            continue
        memory_files.append(path)
        size = path.stat().st_size
        sizes.append(size)
        report.add("WARN" if size > LARGE_RULE_BYTES else "INFO", "budget",
                   f"{rel(repo, path)} · {size / 1024:.1f}KB")
    if len(sizes) > 1:
        report.info("budget", f"识别到的 {len(sizes)} 份规则合计 {sum(sizes) / 1024:.1f}KB")
    return memory_files


def check_last_molt_report(repo: Path, report: Report) -> None:
    molts_dir = repo / "memory" / "molts"
    if molts_dir.parent.is_symlink() or molts_dir.is_symlink():
        return
    candidates: list[tuple[date, int, Path]] = []
    for path in molts_dir.glob("*molt*.md"):
        if path.name.endswith(".progress.md") or path.is_symlink() or not path.is_file():
            continue
        parsed = parse_iso_date(path.name)
        if parsed:
            number = re.search(r"molt-(\d+)", path.name)
            candidates.append((parsed, int(number.group(1)) if number else 0, path))
    if candidates:
        report.info("molt", f"最近的反思报告: {rel(repo, max(candidates)[2])}")


def show_verification_dates(report: Report, path: Path, text: str) -> None:
    dates = set(re.findall(r"\bverified[: ]+(\d{4}-\d{2}-\d{2})", text, flags=re.I))
    if dates:
        report.info("verified", f"{path.name} 核验日期 · {', '.join(sorted(dates))}")


def has_anchor(text: str, anchor: str) -> bool:
    """Best effort for common Markdown headings and explicit HTML anchors."""
    if re.search(rf"""(?:id|name)=["']{re.escape(anchor)}["']""", text, re.I):
        return True
    for title in re.findall(r"^#{1,6}[ \t]+(.+)$", text, re.M):
        slug = re.sub(r"[^\w\s-]", "", title.strip()).lower().replace(" ", "-")
        if slug == anchor.lower():
            return True
    return False


def check_memory_pointers(repo: Path, report: Report, text: str) -> None:
    references = set(re.findall(
        r"memory/((?:topics|daily|channels(?:/[\w.%-]+)*)/[\w.%-]+\.md)(?:#([\w.-]+))?", text
    ))
    for name, anchor in sorted(references):
        parts = name.split("/")
        if any(part in {".", ".."} for part in parts):
            continue
        path = repo / "memory" / name
        if any((repo / "memory").joinpath(*parts[:i]).is_symlink() for i in range(len(parts) + 1)):
            report.info("pointer", f"跳过符号链接，需人工核对: {name}")
        elif not path.is_file():
            report.red("pointer", f"未找到 {name}，请核对原文是否为实际引用")
        elif anchor:
            try:
                content = path.read_text(encoding="utf-8")
            except (OSError, UnicodeError):
                report.warn("pointer", f"无法读取记忆文件: {name}")
                continue
            if not has_anchor(content, anchor):
                report.warn("pointer", f"未识别到目标锚点，请核对: {name}#{anchor}")


def mark_run(repo: Path) -> None:
    path = repo / STATE_FILE
    if (repo / "memory").is_symlink() or path.parent.is_symlink() or path.is_symlink():
        sys.exit("Cannot record a run through a symbolic link")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"last_run": datetime.now().isoformat(timespec="seconds")}, indent=2)
        + "\n",
        encoding="utf-8",
    )
    print(f"recorded run -> {STATE_FILE}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=None, help="Workspace root. Defaults to nearest cwd parent with .claude/rules.")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--mark-run", action="store_true")
    args = parser.parse_args()

    repo = Path(args.repo).expanduser().resolve() if args.repo else find_repo_from_cwd()
    if args.mark_run:
        mark_run(repo)
        return 0

    report = Report()
    check_last_molt_report(repo, report)
    for memory_path in inspect_rules(repo, report):
        try:
            text = memory_path.read_text(encoding="utf-8")
        except (OSError, UnicodeError) as exc:
            report.warn("substrate", f"无法读取 {rel(repo, memory_path)}: {exc}")
            continue
        show_verification_dates(report, memory_path, text)
        check_memory_pointers(repo, report, text)

    if args.json:
        print(json.dumps(report.items, ensure_ascii=False, indent=2))
        return 0

    for level in ("RED", "WARN", "INFO"):
        for item in report.items:
            if item["level"] == level:
                print(f"[{level}] [{item['check']}] {item['message']}")
    if not report.items:
        print("未发现默认布局的记忆文件。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
