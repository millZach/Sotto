#!/usr/bin/env python3
"""Partition SottoUITests journeys into duration-balanced xcodebuild shards.

Discovers every XCTestCase test method under Tests/SottoUITests/ (excluding the
opt-in Duo and benchmark suites skipped by verify-ui.sh) from the Swift sources
and distributes them greedily by measured per-phone CI duration so each shard
runs in roughly the same wall-clock time. Any newly added test method is
discovered automatically and assigned a default weight, so no test can be
silently dropped.

Usage:
  python3 Scripts/ui-shard.py <shard>/<total> [--phone small|large|both] [--tests-dir DIR]
  python3 Scripts/ui-shard.py --skip-args
  python3 Scripts/ui-shard.py --verify [total] [--phone small|large|both] [--tests-dir DIR]
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

TARGET_NAME = "SottoUITests"
SKIPPED_CLASSES = (
    "PerformanceJourneyTests",
    "DuoCaptureTests",
    "DuoJourneyTests",
)
SKIPPED_CLASS_SET = frozenset(SKIPPED_CLASSES)

# Measured (small, large) durations in seconds on macos-26 (CI run 48208413740,
# December 9, 2026 UTC; testAppearanceAndLargerTextPersist on small uses 56.3 s
# from passing job 147959926290 in run 48202134543 — the median across the three
# post-wait-check small runs 28.7 s, 56.3 s, 133.1 s — to exclude a one-off 60 s
# idle timeout). Tests that skip on the large phone or require opt-in flags carry
# 0.2 s. Newly added methods get DEFAULT_WEIGHT seconds until refreshed.
DEFAULT_WEIGHT = 40.0
TEST_WEIGHTS: dict[str, tuple[float, float]] = {
    "FocusJourneyTests/testALongThreadShowsItsEndWithoutAScroll": (58.9, 52.0),
    "FocusJourneyTests/testANeedsYouRowOpensItsThreadOnTheQuestion": (11.3, 19.5),
    "FocusJourneyTests/testAPhoneThatCantAnswerCanOnlyKeepWatcherAskingFirst": (25.8, 25.4),
    "FocusJourneyTests/testAPictureThreadStaysStillUnderItsReader": (177.2, 147.5),
    "FocusJourneyTests/testAReceiptRowOpensItsThread": (36.3, 35.9),
    "FocusJourneyTests/testAReplyWhereWatcherChangedFilesItselfSaysSo": (40.9, 64.4),
    "FocusJourneyTests/testARequestSheetLeadsWithWhatItAsks": (11.3, 15.0),
    "FocusJourneyTests/testARowsLongPressOffersSettle": (10.1, 13.1),
    "FocusJourneyTests/testARunOfStepsOpensInPlaceAndFoldsAgain": (14.4, 14.1),
    "FocusJourneyTests/testASettledRowsLongPressOffersRestore": (23.9, 28.4),
    "FocusJourneyTests/testASharedFileAndLinkLandInWatchersBox": (19.6, 10.2),
    "FocusJourneyTests/testAThreadStaysInsideTheScreenAtTheLargestTextSizes": (60.6, 0.2),
    "FocusJourneyTests/testAThreadStaysOnScreenWhileItsComputerReconnects": (19.2, 11.2),
    "FocusJourneyTests/testAThreadWithPicturesStaysAtItsEnd": (92.8, 89.8),
    "FocusJourneyTests/testAThreadWithPicturesStaysAtItsEndWhileAReplyStreams": (111.5, 108.3),
    "FocusJourneyTests/testAThreadsSettingsChangeFromItsReplyBox": (74.8, 71.6),
    "FocusJourneyTests/testAWaitingCardStaysAboveTheBoxWhileWatcherKeepsWriting": (44.5, 29.7),
    "FocusJourneyTests/testAWholeCardStaysAnswerableOverALowerOneWhileWatcherWrites": (32.7, 26.4),
    "FocusJourneyTests/testAWorkersCardIsAnsweredInWatchersPage": (31.4, 39.8),
    "FocusJourneyTests/testAgentsOpensADelegatedThreadAndBackReturnsToTheSheet": (41.9, 52.1),
    "FocusJourneyTests/testAnsweringAQuestionKeepsTheConversationAtItsEnd": (69.7, 27.1),
    "FocusJourneyTests/testAppearanceAndLargerTextPersist": (56.3, 29.3),
    "FocusJourneyTests/testAttachmentListAboveTheDraftOpensFiles": (35.5, 35.3),
    "FocusJourneyTests/testComputerScopePreservesSearchAndLandscape": (49.6, 36.9),
    "FocusJourneyTests/testCreateThreadByBrowsingANewFolder": (21.3, 27.8),
    "FocusJourneyTests/testCreateThreadInAKnownProject": (28.0, 23.1),
    "FocusJourneyTests/testFocusSearchAndNavigation": (90.0, 107.4),
    "FocusJourneyTests/testFolderReadTimeoutInBothAppearances": (21.7, 30.8),
    "FocusJourneyTests/testIdleCPUInAThread": (0.2, 0.2),
    "FocusJourneyTests/testIdleCPUInAThreadWithTheKeyboardOpen": (0.2, 0.2),
    "FocusJourneyTests/testIdleCPUInAThreadWithoutLoopingAnimations": (0.2, 0.2),
    "FocusJourneyTests/testIdleCPUOnThreads": (0.2, 0.2),
    "FocusJourneyTests/testIdleCPUOnThreadsWithoutLoopingAnimations": (0.2, 0.2),
    "FocusJourneyTests/testLaunchPerformance": (0.2, 0.2),
    "FocusJourneyTests/testNewThreadFieldsOpenFromTheirWholeBox": (19.3, 26.4),
    "FocusJourneyTests/testPastingACopiedFileAttachesItAndWordsStayWords": (23.5, 31.4),
    "FocusJourneyTests/testPressingTheChosenTabAgainScrollsItsPageToTheTop": (21.5, 19.1),
    "FocusJourneyTests/testRecoveryAndNeutralDeliveryFeedbackInBothAppearances": (41.6, 39.7),
    "FocusJourneyTests/testScrollingCPUOnThreads": (0.2, 0.2),
    "FocusJourneyTests/testSearchClosesOnReturn": (10.0, 11.8),
    "FocusJourneyTests/testSendMediumThreadConfirmFirst": (33.2, 29.3),
    "FocusJourneyTests/testSendMediumThreadMessageFirst": (29.3, 28.1),
    "FocusJourneyTests/testSendMediumThreadNoKeyboard": (20.5, 25.2),
    "FocusJourneyTests/testSendMediumThreadThreeLines": (34.9, 30.9),
    "FocusJourneyTests/testSendMediumThreadTogether": (26.9, 45.2),
    "FocusJourneyTests/testSendWatcherIdle": (25.9, 25.8),
    "FocusJourneyTests/testSendWatcherNoKeyboard": (24.8, 22.5),
    "FocusJourneyTests/testSendWatcherWorking": (25.3, 26.7),
    "FocusJourneyTests/testSettingsThemeAppearanceDensityAndAlerts": (80.3, 70.2),
    "FocusJourneyTests/testSheetHeadersAndDefaultsStackAtTheLargestTextSizes": (24.1, 0.2),
    "FocusJourneyTests/testShowEarlierMessagesShowsWhatItBrings": (77.0, 102.7),
    "FocusJourneyTests/testStopAllAsksFirst": (27.2, 26.4),
    "FocusJourneyTests/testStreamingCPUInTheThread": (0.2, 0.2),
    "FocusJourneyTests/testStreamingCPUInTheThreadPublishingEverything": (0.2, 0.2),
    "FocusJourneyTests/testStreamingCPUOnThreads": (0.2, 0.2),
    "FocusJourneyTests/testStreamingCPUOnThreadsPublishingEverything": (0.2, 0.2),
    "FocusJourneyTests/testStreamingCPUOnWatcher": (0.2, 0.2),
    "FocusJourneyTests/testTheOwletsTabListsOwletsEditsOneAndMakesOne": (50.8, 30.9),
    "FocusJourneyTests/testThePullRequestChipOpensItsSheetAndBabysitsIt": (42.3, 43.1),
    "FocusJourneyTests/testTheReplyBoxGoesSmallInAThreadAndComesBackToWrite": (23.3, 13.7),
    "FocusJourneyTests/testTheSettingsSheetOpensAtTheTopWithEveryProviderClosed": (37.3, 28.5),
    "FocusJourneyTests/testTheSmallReplyBoxOffersStopAndANewEmptyThreadStaysFull": (66.4, 0.2),
    "FocusJourneyTests/testTheWatcherTabOpensAndTakesAMessage": (40.1, 34.3),
    "FocusJourneyTests/testThreadPageKeepsItsPlaceAndReadsMarkdown": (67.5, 66.4),
    "FocusJourneyTests/testThreadsAndComputersInTheGlowLook": (23.4, 30.1),
    "FocusJourneyTests/testTypingCPUInAReply": (0.2, 0.2),
    "FocusJourneyTests/testTypingCPUInAReplyPublishingEverything": (0.2, 0.2),
    "FocusJourneyTests/testTypingCPUInWatcher": (0.2, 0.2),
    "FocusJourneyTests/testWatchAThreadFromItsPageAndStopWatchingFromItsPage": (46.2, 64.0),
    "FocusJourneyTests/testWatcherIsWorkingStaysAboveATallBox": (24.4, 19.8),
    "FocusJourneyTests/testWatchersBoxChangesItsModelAndStartsANewWatcher": (33.2, 35.3),
    "FocusJourneyTests/testWatchersBoxGoesSmallAndComesBackToWrite": (13.3, 0.2),
    "FocusJourneyTests/testWatchersHeroScrollsAwayAndTheWatcherTabBringsItBack": (31.8, 37.8),
    "FocusJourneyTests/testWatchersNewWordsLeaveAReaderOfEarlierMessagesWhereTheyAre": (41.1, 37.6),
    "FocusJourneyTests/testWatchersOwnTurnStopsFromItsBox": (25.3, 15.7),
    "FocusJourneyTests/testWatchersPermissionsChangeFromItsBox": (70.7, 74.7),
    "FocusJourneyTests/testWordsSelectedInAReplyAreAddedToThePrompt": (41.9, 42.8),
}


def weight_for(test_id: str, phone: str) -> float:
    pair = TEST_WEIGHTS.get(test_id)
    if pair is None:
        return DEFAULT_WEIGHT
    if phone == "small":
        return pair[0]
    if phone == "large":
        return pair[1]
    return (pair[0] + pair[1]) / 2.0


def _raw_string_hashes(source: str, pos: int) -> int:
    """Return the count of leading `#` characters if `source[pos:]` starts a raw string literal."""
    j = pos
    n = len(source)
    while j < n and source[j] == "#":
        j += 1
    if j > pos and j < n and source[j] == '"':
        return j - pos
    return 0


def _consume_string_literal(source: str, start: int, hashes: int, out: list[str]) -> int:
    """Replace a Swift single-line or multiline string literal with spaces, preserving newlines."""
    n = len(source)
    i = start
    out.extend(" " * hashes)
    i += hashes
    multiline = source[i : i + 3] == '"""'
    delim_len = 3 if multiline else 1
    out.extend(" " * delim_len)
    i += delim_len
    closing = ('"""' if multiline else '"') + ("#" * hashes)
    escape_prefix = "\\" + ("#" * hashes)

    while i < n:
        if source.startswith(closing, i):
            out.extend(" " * len(closing))
            return i + len(closing)
        if source.startswith(escape_prefix, i):
            after = i + len(escape_prefix)
            if after < n and source[after] == "(":
                out.extend(" " * (len(escape_prefix) + 1))
                i = after + 1
                paren_depth = 1
                while i < n and paren_depth > 0:
                    ch = source[i]
                    if ch == "(":
                        paren_depth += 1
                        out.append(" ")
                        i += 1
                    elif ch == ")":
                        paren_depth -= 1
                        out.append(" ")
                        i += 1
                    elif ch == '"' or (ch == "#" and _raw_string_hashes(source, i) > 0):
                        nested_hashes = _raw_string_hashes(source, i)
                        i = _consume_string_literal(source, i, nested_hashes, out)
                    else:
                        out.append("\n" if ch == "\n" else " ")
                        i += 1
                continue
            if after < n:
                out.extend(" " * len(escape_prefix))
                out.append("\n" if source[after] == "\n" else " ")
                i = after + 1
                continue
        if not multiline and source[i] == "\n":
            out.append("\n")
            return i + 1
        out.append("\n" if source[i] == "\n" else " ")
        i += 1
    return i


def _raw_regex_hashes(source: str, pos: int) -> int:
    """Return the count of leading `#` characters if `source[pos:]` starts an extended Swift regex `#/.../#`."""
    j = pos
    n = len(source)
    while j < n and source[j] == "#":
        j += 1
    if j > pos and j < n and source[j] == "/":
        return j - pos
    return 0


def _consume_extended_regex(source: str, start: int, hashes: int, out: list[str]) -> int:
    """Replace an extended Swift regex literal `#/.../#` with spaces, preserving newlines."""
    n = len(source)
    i = start + hashes + 1
    out.extend(" " * (hashes + 1))
    closing = "/" + ("#" * hashes)
    while i < n:
        if source.startswith(closing, i):
            out.extend(" " * len(closing))
            return i + len(closing)
        out.append("\n" if source[i] == "\n" else " ")
        i += 1
    return i


def strip_swift_comments_and_strings(source: str) -> str:
    """Replace Swift comments, strings and extended `#/.../#` regex literals with spaces while keeping newlines."""
    out: list[str] = []
    i = 0
    n = len(source)
    block_comment_depth = 0
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if block_comment_depth > 0:
            if ch == "/" and nxt == "*":
                block_comment_depth += 1
                out.extend((" ", " "))
                i += 2
            elif ch == "*" and nxt == "/":
                block_comment_depth -= 1
                out.extend((" ", " "))
                i += 2
            elif ch == "\n":
                out.append("\n")
                i += 1
            else:
                out.append(" ")
                i += 1
            continue
        if ch == "/" and nxt == "/":
            while i < n and source[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and nxt == "*":
            block_comment_depth = 1
            out.extend((" ", " "))
            i += 2
            continue
        if ch == "#":
            raw_hashes = _raw_string_hashes(source, i)
            if raw_hashes > 0:
                i = _consume_string_literal(source, i, raw_hashes, out)
                continue
            regex_hashes = _raw_regex_hashes(source, i)
            if regex_hashes > 0:
                i = _consume_extended_regex(source, i, regex_hashes, out)
                continue
        if ch == '"':
            i = _consume_string_literal(source, i, 0, out)
            continue
        out.append(ch)
        i += 1
    return "".join(out)


CLASS_RE = re.compile(r"\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^{]+)")
EXTENSION_RE = re.compile(r"\bextension\s+([A-Za-z_][A-Za-z0-9_]*)\b")
BASE_IDENT_RE = re.compile(r"(?:[A-Za-z_][A-Za-z0-9_]*\.)*([A-Za-z_][A-Za-z0-9_]*)")
TEST_FUNC_RE = re.compile(
    r"^(?!.*\b(?:private|fileprivate)\b).*\bfunc\s+(test[A-Za-z0-9_]*)\s*\(\s*\)(?:\s*(?:async|throws))*\s*(?:\{|$)"
)


def _resolve_xctest_classes(cleaned_files: list[tuple[Path, str]]) -> set[str]:
    """Return every class that inherits from XCTestCase directly or through a custom subclass."""
    parents: dict[str, set[str]] = {}
    for _path, cleaned in cleaned_files:
        for match in CLASS_RE.finditer(cleaned):
            class_name, bases_clause = match.group(1), match.group(2)
            # Stop before any generic `where` clause.
            bases_part = re.split(r"\bwhere\b", bases_clause, maxsplit=1)[0]
            bases = set()
            for raw_base in bases_part.split(","):
                ident = BASE_IDENT_RE.search(raw_base)
                if ident:
                    bases.add(ident.group(1))
            parents.setdefault(class_name, set()).update(bases)

    xctest_classes: set[str] = set()
    changed = True
    while changed:
        changed = False
        for class_name, bases in parents.items():
            if class_name in xctest_classes:
                continue
            if "XCTestCase" in bases or (bases & xctest_classes):
                xctest_classes.add(class_name)
                changed = True
    return xctest_classes


def _type_from_header(header: str, xctest_classes: set[str]) -> str | None:
    """Return the XCTestCase subclass name from an accumulated top-level header before `{`."""
    matches: list[tuple[int, str]] = []
    for match in CLASS_RE.finditer(header):
        matches.append((match.start(), match.group(1)))
    for match in EXTENSION_RE.finditer(header):
        matches.append((match.start(), match.group(1)))
    if not matches:
        return None
    _, name = max(matches, key=lambda item: item[0])
    return name if name in xctest_classes else None


def discover_tests(tests_dir: Path) -> list[str]:
    """Return sorted <Class>/<method> identifiers for all active UI tests."""
    cleaned_files: list[tuple[Path, str]] = []
    for path in sorted(tests_dir.glob("*.swift")):
        cleaned = strip_swift_comments_and_strings(path.read_text(encoding="utf-8"))
        cleaned_files.append((path, cleaned))

    xctest_classes = _resolve_xctest_classes(cleaned_files)
    discovered: set[str] = set()

    for path, cleaned in cleaned_files:
        brace_depth = 0
        current_type: str | None = None
        type_depth: int | None = None
        header_buf: list[str] = []

        for line in cleaned.splitlines():
            stripped = line.strip()
            if current_type is not None and brace_depth == type_depth and current_type not in SKIPPED_CLASS_SET:
                func_match = TEST_FUNC_RE.match(stripped)
                if func_match:
                    discovered.add(f"{current_type}/{func_match.group(1)}")

            for ch in line:
                if ch == "{":
                    if brace_depth == 0:
                        current_type = _type_from_header("".join(header_buf), xctest_classes)
                        type_depth = 1 if current_type is not None else None
                        header_buf.clear()
                    brace_depth += 1
                elif ch == "}":
                    brace_depth -= 1
                    if brace_depth < 0:
                        raise ValueError(f"{path}: unexpected closing brace while scanning UI tests")
                    if type_depth is not None and brace_depth < type_depth:
                        current_type = None
                        type_depth = None
                    if brace_depth == 0:
                        header_buf.clear()
                elif brace_depth == 0:
                    if ch == ";":
                        header_buf.clear()
                    else:
                        header_buf.append(ch)
            if brace_depth == 0:
                header_buf.append("\n")

        if brace_depth != 0:
            raise ValueError(f"{path}: unbalanced braces (depth {brace_depth}) while scanning UI tests")

    return sorted(discovered)


def assign_shards(tests: list[str], total: int, phone: str = "both") -> list[list[str]]:
    """Assign tests to `total` shards using longest-processing-time-first balancing."""
    weighted = sorted(tests, key=lambda name: (-weight_for(name, phone), name))
    loads = [0.0] * total
    shards: list[list[str]] = [[] for _ in range(total)]
    for name in weighted:
        target = min(range(total), key=lambda idx: (loads[idx], idx))
        shards[target].append(name)
        loads[target] += weight_for(name, phone)
    return [sorted(items) for items in shards]


def parse_shard_spec(spec: str) -> tuple[int, int]:
    match = re.fullmatch(r"([1-9][0-9]*)/([1-9][0-9]*)", spec)
    if not match:
        raise ValueError(f"invalid shard '{spec}'; expected <index>/<total> such as 1/2")
    index, total = int(match.group(1)), int(match.group(2))
    if index > total:
        raise ValueError(f"shard index {index} exceeds total {total}")
    return index, total


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("spec", nargs="?", help="Shard specifier such as 1/2, or shard count with --verify")
    parser.add_argument("--verify", action="store_true", help="Verify shard partition covers every discovered test")
    parser.add_argument("--skip-args", action="store_true", help="Print -skip-testing flags for non-Focus suites")
    parser.add_argument("--phone", choices=("small", "large", "both"), default="both")
    parser.add_argument("--tests-dir", type=Path, default=None)
    args = parser.parse_args(argv[1:])

    if args.skip_args:
        for cls in SKIPPED_CLASSES:
            print(f"-skip-testing:{TARGET_NAME}/{cls}")
        return 0

    ios_root = Path(__file__).resolve().parent.parent
    tests_dir = args.tests_dir or (ios_root / "Tests" / "SottoUITests")
    tests = discover_tests(tests_dir)
    if not tests:
        print(f"ui-shard.py: found no XCTestCase methods under {tests_dir}", file=sys.stderr)
        return 1

    if args.verify:
        try:
            total = int(args.spec) if args.spec is not None else 2
        except ValueError:
            print(f"ui-shard.py: invalid shard count '{args.spec}'", file=sys.stderr)
            return 2
        if total < 1:
            print("ui-shard.py: shard count must be at least 1", file=sys.stderr)
            return 2
        phones = ("small", "large") if args.phone == "both" else (args.phone,)
        for phone in phones:
            shards = assign_shards(tests, total, phone=phone)
            seen: list[str] = []
            for idx, items in enumerate(shards, 1):
                if not items:
                    print(f"ui-shard.py: {phone} shard {idx}/{total} is empty", file=sys.stderr)
                    return 1
                seen.extend(items)
            if len(seen) != len(set(seen)) or set(seen) != set(tests):
                print(f"ui-shard.py: {phone} shard partition does not match discovered tests", file=sys.stderr)
                return 1
            summary = ", ".join(
                f"shard {i}/{total}: {len(items)} tests ({sum(weight_for(t, phone) for t in items):.1f}s)"
                for i, items in enumerate(shards, 1)
            )
            print(f"Verified {len(tests)} UI tests for {phone} across {total} shards ({summary}).")
        return 0

    if args.spec is None:
        parser.print_usage(sys.stderr)
        return 2

    try:
        index, total = parse_shard_spec(args.spec)
    except ValueError as exc:
        print(f"ui-shard.py: {exc}", file=sys.stderr)
        return 2

    shards = assign_shards(tests, total, phone=args.phone)
    chosen = shards[index - 1]
    if not chosen:
        print(f"ui-shard.py: shard {index}/{total} has no tests", file=sys.stderr)
        return 1

    for test_id in chosen:
        print(f"-only-testing:{TARGET_NAME}/{test_id}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
