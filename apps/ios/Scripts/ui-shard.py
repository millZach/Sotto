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

# Measured (small, large) durations in seconds on macos-26 (CI run 48044136368,
# December 8, 2026). Tests that skip on the large phone or require opt-in flags
# carry 0.2 s. Newly added methods get DEFAULT_WEIGHT seconds until refreshed.
DEFAULT_WEIGHT = 40.0
TEST_WEIGHTS: dict[str, tuple[float, float]] = {
    "FocusJourneyTests/testALongThreadShowsItsEndWithoutAScroll": (58.5, 46.9),
    "FocusJourneyTests/testANeedsYouRowOpensItsThreadOnTheQuestion": (56.4, 29.1),
    "FocusJourneyTests/testAPhoneThatCantAnswerCanOnlyKeepWatcherAskingFirst": (33.1, 39.1),
    "FocusJourneyTests/testAPictureThreadStaysStillUnderItsReader": (127.3, 147.4),
    "FocusJourneyTests/testAReceiptRowOpensItsThread": (45.6, 53.7),
    "FocusJourneyTests/testAReplyWhereWatcherChangedFilesItselfSaysSo": (55.8, 56.9),
    "FocusJourneyTests/testARequestSheetLeadsWithWhatItAsks": (12.1, 13.9),
    "FocusJourneyTests/testARowsLongPressOffersSettle": (13.8, 20.4),
    "FocusJourneyTests/testARunOfStepsOpensInPlaceAndFoldsAgain": (21.6, 18.4),
    "FocusJourneyTests/testASettledRowsLongPressOffersRestore": (18.9, 27.8),
    "FocusJourneyTests/testASharedFileAndLinkLandInWatchersBox": (12.7, 15.5),
    "FocusJourneyTests/testAThreadStaysInsideTheScreenAtTheLargestTextSizes": (41.6, 0.2),
    "FocusJourneyTests/testAThreadStaysOnScreenWhileItsComputerReconnects": (10.1, 11.7),
    "FocusJourneyTests/testAThreadWithPicturesStaysAtItsEnd": (104.1, 87.6),
    "FocusJourneyTests/testAThreadWithPicturesStaysAtItsEndWhileAReplyStreams": (82.9, 99.9),
    "FocusJourneyTests/testAThreadsSettingsChangeFromItsReplyBox": (89.1, 114.6),
    "FocusJourneyTests/testAWaitingCardStaysAboveTheBoxWhileWatcherKeepsWriting": (31.8, 36.3),
    "FocusJourneyTests/testAWholeCardStaysAnswerableOverALowerOneWhileWatcherWrites": (37.0, 37.2),
    "FocusJourneyTests/testAWorkersCardIsAnsweredInWatchersPage": (53.3, 43.3),
    "FocusJourneyTests/testAgentsOpensADelegatedThreadAndBackReturnsToTheSheet": (45.6, 60.6),
    "FocusJourneyTests/testAnsweringAQuestionKeepsTheConversationAtItsEnd": (41.1, 47.0),
    "FocusJourneyTests/testAppearanceAndLargerTextPersist": (42.8, 30.1),
    "FocusJourneyTests/testAttachmentListAboveTheDraftOpensFiles": (42.2, 56.0),
    "FocusJourneyTests/testComputerScopePreservesSearchAndLandscape": (30.9, 34.5),
    "FocusJourneyTests/testCreateThreadByBrowsingANewFolder": (24.7, 34.3),
    "FocusJourneyTests/testCreateThreadInAKnownProject": (22.0, 30.3),
    "FocusJourneyTests/testFocusSearchAndNavigation": (80.2, 120.7),
    "FocusJourneyTests/testFolderReadTimeoutInBothAppearances": (23.8, 24.5),
    "FocusJourneyTests/testIdleCPUInAThread": (0.2, 0.2),
    "FocusJourneyTests/testIdleCPUInAThreadWithTheKeyboardOpen": (0.2, 0.2),
    "FocusJourneyTests/testIdleCPUInAThreadWithoutLoopingAnimations": (0.2, 0.2),
    "FocusJourneyTests/testIdleCPUOnThreads": (0.2, 0.2),
    "FocusJourneyTests/testIdleCPUOnThreadsWithoutLoopingAnimations": (0.2, 0.2),
    "FocusJourneyTests/testLaunchPerformance": (0.2, 0.2),
    "FocusJourneyTests/testNewThreadFieldsOpenFromTheirWholeBox": (27.1, 27.2),
    "FocusJourneyTests/testPastingACopiedFileAttachesItAndWordsStayWords": (26.9, 27.0),
    "FocusJourneyTests/testPressingTheChosenTabAgainScrollsItsPageToTheTop": (17.7, 20.4),
    "FocusJourneyTests/testRecoveryAndNeutralDeliveryFeedbackInBothAppearances": (50.1, 46.6),
    "FocusJourneyTests/testScrollingCPUOnThreads": (0.2, 0.2),
    "FocusJourneyTests/testSearchClosesOnReturn": (15.4, 16.6),
    "FocusJourneyTests/testSendMediumThreadConfirmFirst": (25.8, 30.2),
    "FocusJourneyTests/testSendMediumThreadMessageFirst": (28.7, 29.0),
    "FocusJourneyTests/testSendMediumThreadNoKeyboard": (22.8, 24.1),
    "FocusJourneyTests/testSendMediumThreadThreeLines": (28.2, 37.8),
    "FocusJourneyTests/testSendMediumThreadTogether": (32.9, 31.7),
    "FocusJourneyTests/testSendWatcherIdle": (31.1, 30.4),
    "FocusJourneyTests/testSendWatcherNoKeyboard": (23.0, 24.4),
    "FocusJourneyTests/testSendWatcherWorking": (30.9, 33.7),
    "FocusJourneyTests/testSettingsThemeAppearanceDensityAndAlerts": (65.3, 75.3),
    "FocusJourneyTests/testSheetHeadersAndDefaultsStackAtTheLargestTextSizes": (23.4, 0.2),
    "FocusJourneyTests/testShowEarlierMessagesShowsWhatItBrings": (52.4, 113.7),
    "FocusJourneyTests/testStopAllAsksFirst": (47.3, 44.0),
    "FocusJourneyTests/testStreamingCPUInTheThread": (0.2, 0.2),
    "FocusJourneyTests/testStreamingCPUInTheThreadPublishingEverything": (0.2, 0.2),
    "FocusJourneyTests/testStreamingCPUOnThreads": (0.2, 0.2),
    "FocusJourneyTests/testStreamingCPUOnThreadsPublishingEverything": (0.2, 0.2),
    "FocusJourneyTests/testStreamingCPUOnWatcher": (0.2, 0.2),
    "FocusJourneyTests/testTheOwletsTabListsOwletsEditsOneAndMakesOne": (42.5, 42.1),
    "FocusJourneyTests/testThePullRequestChipOpensItsSheetAndBabysitsIt": (47.8, 57.0),
    "FocusJourneyTests/testTheReplyBoxGoesSmallInAThreadAndComesBackToWrite": (37.8, 15.4),
    "FocusJourneyTests/testTheSettingsSheetOpensAtTheTopWithEveryProviderClosed": (51.2, 52.5),
    "FocusJourneyTests/testTheSmallReplyBoxOffersStopAndANewEmptyThreadStaysFull": (54.5, 0.2),
    "FocusJourneyTests/testTheWatcherTabOpensAndTakesAMessage": (48.5, 53.5),
    "FocusJourneyTests/testThreadPageKeepsItsPlaceAndReadsMarkdown": (61.3, 80.9),
    "FocusJourneyTests/testThreadsAndComputersInTheGlowLook": (22.3, 20.6),
    "FocusJourneyTests/testTypingCPUInAReply": (0.2, 0.2),
    "FocusJourneyTests/testTypingCPUInAReplyPublishingEverything": (0.2, 0.2),
    "FocusJourneyTests/testTypingCPUInWatcher": (0.2, 0.2),
    "FocusJourneyTests/testWatchAThreadFromItsPageAndStopWatchingFromItsPage": (70.1, 90.6),
    "FocusJourneyTests/testWatcherIsWorkingStaysAboveATallBox": (25.8, 25.1),
    "FocusJourneyTests/testWatchersBoxChangesItsModelAndStartsANewWatcher": (54.9, 55.8),
    "FocusJourneyTests/testWatchersBoxGoesSmallAndComesBackToWrite": (20.3, 0.2),
    "FocusJourneyTests/testWatchersHeroScrollsAwayAndTheWatcherTabBringsItBack": (40.1, 48.2),
    "FocusJourneyTests/testWatchersNewWordsLeaveAReaderOfEarlierMessagesWhereTheyAre": (36.7, 46.7),
    "FocusJourneyTests/testWatchersOwnTurnStopsFromItsBox": (23.8, 26.0),
    "FocusJourneyTests/testWatchersPermissionsChangeFromItsBox": (107.6, 106.1),
    "FocusJourneyTests/testWordsSelectedInAReplyAreAddedToThePrompt": (48.0, 50.3),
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
