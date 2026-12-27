#!/usr/bin/env python3
"""Prepare a MyAgents memory molt run."""

from __future__ import annotations

import argparse
import re
import sys
from datetime import date
from pathlib import Path


def find_repo_from_cwd() -> Path:
    current = Path.cwd().resolve()
    for candidate in (current, *current.parents):
        if (candidate / ".claude" / "rules").is_dir():
            return candidate
    print("ERROR: cannot find workspace with .claude/rules; pass --repo", file=sys.stderr)
    sys.exit(1)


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


def collect_recent_logs(memory_dir: Path, today: date, days: int = 30) -> list[Path]:
    rows: list[tuple[date, Path]] = []
    if memory_dir.is_symlink() or not memory_dir.is_dir():
        return []
    for folder in (memory_dir, memory_dir / "daily"):
        if folder.is_symlink() or not folder.is_dir():
            continue
        for path in folder.glob("*.md"):
            if path.is_symlink() or not path.is_file():
                continue
            parsed = parse_iso_date(path.name)
            if parsed and 0 <= (today - parsed).days <= days:
                rows.append((parsed, path))
    rows.sort(key=lambda item: item[0], reverse=True)
    return [path for _, path in rows]


def channel_notes(memory_dir: Path) -> list[Path]:
    folder = memory_dir / "channels"
    if memory_dir.is_symlink() or folder.is_symlink() or not folder.is_dir():
        return []
    return sorted(
        path for path in folder.rglob("*.md")
        if path.name.lower() != "readme.md" and not path.is_symlink() and path.is_file()
    )


def topic_last_updated(path: Path) -> tuple[date | None, str]:
    try:
        with path.open(encoding="utf-8", errors="ignore") as topic:
            head = topic.read(2000)
    except OSError:
        return None, "?"
    match = re.search(r"[Ll]ast\s*[Uu]pdated[:\s]*\*?\s*(\d{4}-\d{2}-\d{2})", head)
    if match:
        return parse_iso_date(match.group(1)), "header"
    return date.fromtimestamp(path.stat().st_mtime), "mtime"


def molt_files(molts_dir: Path) -> tuple[Path | None, Path | None, int]:
    """List the latest report and notes independently. Numbers only name new files."""
    reports = []
    notes = []
    if not molts_dir.parent.is_symlink() and not molts_dir.is_symlink():
        for path in molts_dir.glob("*molt*.md"):
            parsed = parse_iso_date(path.name)
            if not parsed or path.is_symlink() or not path.is_file():
                continue
            match = re.search(r"molt-(\d+)", path.name)
            group = notes if path.name.endswith(".progress.md") else reports
            group.append((parsed, int(match.group(1)) if match else 0, path))
    highest = max((n for _, n, _ in reports + notes), default=0)
    return max(reports)[2] if reports else None, max(notes)[2] if notes else None, highest


def bold_lead(text: str, maxlen: int = 90) -> str:
    lead = re.sub(r"\s+", " ", text).strip()
    return lead if len(lead) <= maxlen else lead[: maxlen - 1] + "..."


def last_molt_promises(last_file: Path | None) -> list[str]:
    if last_file is None:
        return []
    try:
        text = last_file.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    match = re.search(r"#{2,4}\s*(?:给下次 molt 的承诺|Next Molt Promises)\s*\n(.*?)(?=\n#|\Z)", text, re.S)
    if not match:
        return []
    return [
        bold_lead(re.sub(r"^\s*(?:-|\d+\.)\s*", "", line), 90)
        for line in match.group(1).splitlines()
        if re.match(r"^\s*(?:-|\d+\.)\s", line)
    ]


def flags_file(repo: Path) -> Path | None:
    path = repo / "memory" / "gardener" / "flags-for-molt.md"
    if path.parent.parent.is_symlink() or path.parent.is_symlink() or path.is_symlink():
        return None
    return path if path.is_file() else None


def init_progress(repo: Path, today: date) -> None:
    molts_dir = repo / "memory" / "molts"
    if (repo / "memory").is_symlink() or molts_dir.is_symlink():
        sys.exit("Cannot create notes through a linked memory directory")
    last_file, notes, highest = molt_files(molts_dir)
    if notes and not notes.with_suffix("").with_suffix(".md").exists():
        print(f"existing notes: {rel(repo, notes)}")
        return
    progress_path = molts_dir / f"{today.isoformat()}-molt-{highest + 1:03d}.progress.md"

    sources = [
        path for path in rule_files(repo)
        if any(kind in path.name.lower() for kind in ("soul", "user", "memory"))
        or re.fullmatch(r"(?:\d+-)?(?:identity|principles|team|goals|workplace)\.md", path.name.lower())
    ]
    if last_file:
        sources.append(last_file)
    flags = flags_file(repo)
    if flags:
        sources.append(flags)

    molts_dir.mkdir(parents=True, exist_ok=True)
    with progress_path.open("x", encoding="utf-8") as output:
        output.write(f"# Molt notes - {today.isoformat()}\n")
        if sources:
            output.write("\n## Possible sources\n")
            for path in sources:
                output.write(f"- `{rel(repo, path)}`\n")
    print(f"created: {rel(repo, progress_path)}")


def print_preparation(repo: Path, today: date) -> None:
    memory_dir = repo / "memory"
    report, notes, _ = molt_files(memory_dir / "molts")
    print(f"# Molt Preparation - {today.isoformat()}")
    for label, paths in (
        ("Rules", rule_files(repo)),
        ("Recent logs", collect_recent_logs(memory_dir, today)),
        ("Channel notes", channel_notes(memory_dir)),
    ):
        if paths:
            print(f"\n## {label}")
            for path in paths:
                print(f"- `{rel(repo, path)}`")

    topics_dir = memory_dir / "topics"
    if not memory_dir.is_symlink() and not topics_dir.is_symlink():
        topics = [p for p in sorted(topics_dir.glob("*.md")) if not p.is_symlink() and p.is_file()]
        if topics:
            print("\n| Topic | Last updated | Source |\n|---|---|---|")
            for path in topics:
                last, source = topic_last_updated(path)
                print(f"| {path.name} | {last or '?'} | {source} |")

    if notes:
        print(f"\nLatest notes: `{rel(repo, notes)}`")
    if report:
        print(f"\nLatest report: `{rel(repo, report)}`")
        for item in last_molt_promises(report):
            print(f"- {item}")

    flags = flags_file(repo)
    if flags:
        print(f"\nGardener: `{rel(repo, flags)}`")
        for line in flags.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if line.startswith("- ") and not line.lower().startswith("- [x]"):
                print(f"- {bold_lead(line[2:])}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=None)
    parser.add_argument("--init-progress", action="store_true", help="Create optional notes or locate an existing draft.")
    args = parser.parse_args()

    repo = Path(args.repo).expanduser().resolve() if args.repo else find_repo_from_cwd()
    today = date.today()
    if args.init_progress:
        init_progress(repo, today)
    else:
        print_preparation(repo, today)
    return 0


if __name__ == "__main__":
    sys.exit(main())
