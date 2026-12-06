#!/usr/bin/env python3
"""The typing benchmark's reports (`bench-typing.sh`), summarized.

  bench-typing-summary.py <folder>               one build's typing phases, as Markdown
  bench-typing-summary.py <before> <after>       two builds side by side

Each phase's numbers are the median over the folder's `app/typing-<n>.json` runs: how long each key held the main thread
(`keyWorkMs`) and waited for the next frame (`keyFrameMs`), at the median, 90th percentile and worst, the keys over 50 ms,
the CPU time per second of typing, the hitches per second, and the view bodies run per key.
"""
import json
import statistics
import sys
from pathlib import Path

PHASES = ["type-thread", "type-thread-pushes", "type-thread-stream", "type-watcher", "type-watcher-pushes",
          "type-watcher-stream", "watcher-stream"]
BODIES = ["ReplyTextField", "WatcherTextField", "ComposerCard", "ReplyDock", "WatcherDock", "WatcherConversationPane",
          "WatcherHero", "WatcherMessage", "Conversation", "ThreadView", "ThreadsView", "MainTabs", "RootView", "MarkdownText"]


def runs(folder):
    reports = []
    for path in sorted(Path(folder, "app").glob("typing-*.json")):
        data = json.loads(path.read_text())
        if data.get("phase") == "finished":
            reports.append(data["phases"])
    return reports


def median(values):
    values = [v for v in values if v is not None]
    return statistics.median(values) if values else None


def phase_row(reports, name):
    phases = [r[name] for r in reports if name in r]
    if not phases:
        return None
    row = {
        "runs": len(phases),
        "work50": median([p.get("keyWorkMs", {}).get("p50") for p in phases]),
        "work90": median([p.get("keyWorkMs", {}).get("p90") for p in phases]),
        "workMax": median([p.get("keyWorkMs", {}).get("max") for p in phases]),
        "frame50": median([p.get("keyFrameMs", {}).get("p50") for p in phases]),
        "frame90": median([p.get("keyFrameMs", {}).get("p90") for p in phases]),
        "frameMax": median([p.get("keyFrameMs", {}).get("max") for p in phases]),
        "over50": median([p.get("keyFrameMs", {}).get("over50") for p in phases]),
        "cpuPerS": median([p["cpuMs"] / max(p["frames"]["seconds"], 0.001) for p in phases]),
        "hitchMsPerS": median([p["frames"]["hitchMsPerSecond"] for p in phases]),
        "typed": median([p.get("typedChars") for p in phases]),
    }
    for body in BODIES:
        row["body." + body] = median([per_key_or_second(p, "body." + body) for p in phases])
    return row


def per_key_or_second(phase, counter):
    """One run's count per key typed, or per second in a phase with no keys, so the median is of the runs' rates."""
    keys = phase.get("keyWorkMs", {}).get("n") or 0
    per = keys if keys else phase["frames"]["seconds"]
    return phase["counts"].get(counter, 0) / per if per else None


def fmt(value, digits=1):
    return "–" if value is None else f"{value:,.{digits}f}"


def table(rows, label):
    lines = [f"### {label}", "",
             "| Phase | key work p50 / p90 / max ms | key to frame p50 / p90 / max ms | keys > 50 ms | CPU ms/s | hitch ms/s |",
             "|---|---:|---:|---:|---:|---:|"]
    for name, row in rows.items():
        if row is None:
            lines.append(f"| {name} | – | – | – | – | – |")
            continue
        lines.append(f"| {name} | {fmt(row['work50'])} / {fmt(row['work90'])} / {fmt(row['workMax'])} | "
                     f"{fmt(row['frame50'])} / {fmt(row['frame90'])} / {fmt(row['frameMax'])} | {fmt(row['over50'], 0)} | "
                     f"{fmt(row['cpuPerS'], 0)} | {fmt(row['hitchMsPerS'])} |")
    lines += ["", "Bodies per key (per second in `watcher-stream`):", "",
              "| Phase | " + " | ".join(BODIES) + " |", "|---|" + "---:|" * len(BODIES)]
    for name, row in rows.items():
        if row is None:
            continue
        lines.append(f"| {name} | " + " | ".join(fmt(row["body." + b], 2) for b in BODIES) + " |")
    return "\n".join(lines)


def summarize(folder):
    reports = runs(folder)
    return {name: phase_row(reports, name) for name in PHASES}, len(reports)


def main(args):
    if len(args) == 1:
        rows, count = summarize(args[0])
        print(f"## iPhone typing benchmark ({count} finished runs)\n")
        print(table(rows, "This build"))
    elif len(args) == 2:
        before, nb = summarize(args[0])
        after, na = summarize(args[1])
        print(f"## iPhone typing benchmark (before {nb} runs, after {na} runs)\n")
        print(table(before, "Before"))
        print()
        print(table(after, "After"))
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
