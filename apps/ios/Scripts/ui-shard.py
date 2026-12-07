#!/usr/bin/env python3
"""Partition SottoUITests journeys into duration-balanced xcodebuild shards.

Discovers every XCTestCase test method under Tests/SottoUITests/ (excluding the
opt-in Duo and benchmark suites skipped by verify-ui.sh) from the Swift sources
and distributes them greedily by measured CI duration so each shard runs in
roughly the same wall-clock time. Any newly added test method is discovered
automatically and assigned a default weight, so no test can be silently dropped.

Usage:
  python3 Scripts/ui-shard.py <shard>/<total>
  python3 Scripts/ui-shard.py --verify [total]
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

TARGET_NAME = "SottoUITests"
SKIPPED_CLASSES = frozenset({
    "PerformanceJourneyTests",
    "DuoCaptureTests",
    "DuoJourneyTests",
})

# Measured average durations (seconds) across small and large iPhone runs on
# macos-26 (CI run 47694992348, December 6, 2026). Newly added methods not
# listed here get DEFAULT_WEIGHT seconds until refreshed.
DEFAULT_WEIGHT = 40.0
TEST_WEIGHTS: dict[str, float] = {
    "FocusJourneyTests/testALongThreadShowsItsEndWithoutAScroll": 29.5,
    "FocusJourneyTests/testANeedsYouRowOpensItsThreadOnTheQuestion": 19.8,
    "FocusJourneyTests/testAPhoneThatCantAnswerCanOnlyKeepWatcherAskingFirst": 36.4,
    "FocusJourneyTests/testAPictureThreadStaysStillUnderItsReader": 126.4,
    "FocusJourneyTests/testAReceiptRowOpensItsThread": 51.1,
    "FocusJourneyTests/testAReplyWhereWatcherChangedFilesItselfSaysSo": 58.7,
    "FocusJourneyTests/testARequestSheetLeadsWithWhatItAsks": 17.6,
    "FocusJourneyTests/testARowsLongPressOffersSettle": 16.9,
    "FocusJourneyTests/testARunOfStepsOpensInPlaceAndFoldsAgain": 23.6,
    "FocusJourneyTests/testASettledRowsLongPressOffersRestore": 24.4,
    "FocusJourneyTests/testASharedFileAndLinkLandInWatchersBox": 16.9,
    "FocusJourneyTests/testAThreadStaysInsideTheScreenAtTheLargestTextSizes": 58.8,
    "FocusJourneyTests/testAThreadStaysOnScreenWhileItsComputerReconnects": 13.9,
    "FocusJourneyTests/testAThreadWithPicturesStaysAtItsEnd": 95.2,
    "FocusJourneyTests/testAThreadWithPicturesStaysAtItsEndWhileAReplyStreams": 98.8,
    "FocusJourneyTests/testAThreadsSettingsChangeFromItsReplyBox": 100.2,
    "FocusJourneyTests/testAWaitingCardStaysAboveTheBoxWhileWatcherKeepsWriting": 38.9,
    "FocusJourneyTests/testAWholeCardStaysAnswerableOverALowerOneWhileWatcherWrites": 37.9,
    "FocusJourneyTests/testAWorkersCardIsAnsweredInWatchersPage": 45.4,
    "FocusJourneyTests/testAgentsOpensADelegatedThreadAndBackReturnsToTheSheet": 56.2,
    "FocusJourneyTests/testAnsweringAQuestionKeepsTheConversationAtItsEnd": 46.0,
    "FocusJourneyTests/testAppearanceAndLargerTextPersist": 32.1,
    "FocusJourneyTests/testAttachmentListAboveTheDraftOpensFiles": 34.3,
    "FocusJourneyTests/testComputerScopePreservesSearchAndLandscape": 36.9,
    "FocusJourneyTests/testCreateThreadByBrowsingANewFolder": 31.6,
    "FocusJourneyTests/testCreateThreadInAKnownProject": 28.9,
    "FocusJourneyTests/testFocusSearchAndNavigation": 105.9,
    "FocusJourneyTests/testFolderReadTimeoutInBothAppearances": 29.4,
    "FocusJourneyTests/testIdleCPUInAThread": 0.2,
    "FocusJourneyTests/testIdleCPUInAThreadWithTheKeyboardOpen": 0.2,
    "FocusJourneyTests/testIdleCPUInAThreadWithoutLoopingAnimations": 0.2,
    "FocusJourneyTests/testIdleCPUOnThreads": 0.2,
    "FocusJourneyTests/testIdleCPUOnThreadsWithoutLoopingAnimations": 0.2,
    "FocusJourneyTests/testLaunchPerformance": 0.2,
    "FocusJourneyTests/testNewThreadFieldsOpenFromTheirWholeBox": 27.6,
    "FocusJourneyTests/testPastingACopiedFileAttachesItAndWordsStayWords": 31.4,
    "FocusJourneyTests/testPressingTheChosenTabAgainScrollsItsPageToTheTop": 22.9,
    "FocusJourneyTests/testRecoveryAndNeutralDeliveryFeedbackInBothAppearances": 51.0,
    "FocusJourneyTests/testScrollingCPUOnThreads": 0.2,
    "FocusJourneyTests/testSearchClosesOnReturn": 15.5,
    "FocusJourneyTests/testSendMediumThreadConfirmFirst": 32.5,
    "FocusJourneyTests/testSendMediumThreadMessageFirst": 32.5,
    "FocusJourneyTests/testSendMediumThreadNoKeyboard": 24.7,
    "FocusJourneyTests/testSendMediumThreadThreeLines": 33.8,
    "FocusJourneyTests/testSendMediumThreadTogether": 30.8,
    "FocusJourneyTests/testSendWatcherIdle": 32.3,
    "FocusJourneyTests/testSendWatcherNoKeyboard": 27.5,
    "FocusJourneyTests/testSendWatcherWorking": 31.7,
    "FocusJourneyTests/testSettingsThemeAppearanceDensityAndAlerts": 65.7,
    "FocusJourneyTests/testSheetHeadersAndDefaultsStackAtTheLargestTextSizes": 27.2,
    "FocusJourneyTests/testShowEarlierMessagesShowsWhatItBrings": 80.5,
    "FocusJourneyTests/testStopAllAsksFirst": 47.1,
    "FocusJourneyTests/testStreamingCPUInTheThread": 0.2,
    "FocusJourneyTests/testStreamingCPUInTheThreadPublishingEverything": 0.2,
    "FocusJourneyTests/testStreamingCPUOnThreads": 0.2,
    "FocusJourneyTests/testStreamingCPUOnThreadsPublishingEverything": 0.2,
    "FocusJourneyTests/testStreamingCPUOnWatcher": 0.2,
    "FocusJourneyTests/testTheOwletsTabListsOwletsEditsOneAndMakesOne": 49.3,
    "FocusJourneyTests/testThePullRequestChipOpensItsSheetAndBabysitsIt": 58.4,
    "FocusJourneyTests/testTheReplyBoxGoesSmallInAThreadAndComesBackToWrite": 29.4,
    "FocusJourneyTests/testTheSettingsSheetOpensAtTheTopWithEveryProviderClosed": 64.8,
    "FocusJourneyTests/testTheSmallReplyBoxOffersStopAndANewEmptyThreadStaysFull": 73.1,
    "FocusJourneyTests/testTheWatcherTabOpensAndTakesAMessage": 63.8,
    "FocusJourneyTests/testThreadPageKeepsItsPlaceAndReadsMarkdown": 88.0,
    "FocusJourneyTests/testThreadsAndComputersInTheGlowLook": 23.2,
    "FocusJourneyTests/testTypingCPUInAReply": 0.2,
    "FocusJourneyTests/testTypingCPUInAReplyPublishingEverything": 0.2,
    "FocusJourneyTests/testTypingCPUInWatcher": 0.2,
    "FocusJourneyTests/testWatchAThreadFromItsPageAndStopWatchingFromItsPage": 82.2,
    "FocusJourneyTests/testWatcherIsWorkingStaysAboveATallBox": 27.0,
    "FocusJourneyTests/testWatchersBoxChangesItsModelAndStartsANewWatcher": 59.4,
    "FocusJourneyTests/testWatchersBoxGoesSmallAndComesBackToWrite": 28.6,
    "FocusJourneyTests/testWatchersHeroScrollsAwayAndTheWatcherTabBringsItBack": 46.6,
    "FocusJourneyTests/testWatchersNewWordsLeaveAReaderOfEarlierMessagesWhereTheyAre": 47.7,
    "FocusJourneyTests/testWatchersOwnTurnStopsFromItsBox": 26.8,
    "FocusJourneyTests/testWatchersPermissionsChangeFromItsBox": 129.0,
    "FocusJourneyTests/testWordsSelectedInAReplyAreAddedToThePrompt": 56.1,
}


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


def _raw_string_hashes(source: str, pos: int) -> int:
    """Return the count of leading `#` characters if `source[pos:]` starts a raw string literal."""
    j = pos
    n = len(source)
    while j < n and source[j] == "#":
        j += 1
    if j > pos and j < n and source[j] == '"':
        return j - pos
    return 0


def strip_swift_comments_and_strings(source: str) -> str:
    """Replace Swift comments and string literals with spaces while keeping newlines."""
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
        raw_hashes = _raw_string_hashes(source, i) if ch == "#" else 0
        if ch == '"' or raw_hashes > 0:
            i = _consume_string_literal(source, i, raw_hashes, out)
            continue
        out.append(ch)
        i += 1
    return "".join(out)


CLASS_RE = re.compile(r"\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^{]+)")
EXTENSION_RE = re.compile(r"\bextension\s+([A-Za-z_][A-Za-z0-9_]*)\b")
TEST_FUNC_RE = re.compile(
    r"^(?!.*\b(?:private|fileprivate)\b).*\bfunc\s+(test[A-Za-z0-9_]*)\s*\(\s*\)(?:\s*(?:async|throws))*\s*(?:\{|$)"
)


def discover_tests(tests_dir: Path) -> list[str]:
    """Return sorted SottoUITests/<Class>/<method> identifiers for all active UI tests."""
    cleaned_files: list[tuple[Path, str]] = []
    xctest_classes: set[str] = set()

    for path in sorted(tests_dir.glob("*.swift")):
        cleaned = strip_swift_comments_and_strings(path.read_text(encoding="utf-8"))
        cleaned_files.append((path, cleaned))
        for match in CLASS_RE.finditer(cleaned):
            class_name, bases = match.group(1), match.group(2)
            if re.search(r"\bXCTestCase\b", bases):
                xctest_classes.add(class_name)

    discovered: set[str] = set()
    for _path, cleaned in cleaned_files:
        brace_depth = 0
        current_type: str | None = None
        type_depth: int | None = None
        pending_type: str | None = None

        for line in cleaned.splitlines():
            stripped = line.strip()
            if brace_depth == 0:
                class_match = CLASS_RE.search(stripped)
                ext_match = EXTENSION_RE.search(stripped) if not class_match else None
                if class_match:
                    name = class_match.group(1)
                    pending_type = name if name in xctest_classes else None
                elif ext_match:
                    name = ext_match.group(1)
                    pending_type = name if name in xctest_classes else None
            elif current_type is not None and brace_depth == type_depth:
                if current_type not in SKIPPED_CLASSES:
                    func_match = TEST_FUNC_RE.match(stripped)
                    if func_match:
                        discovered.add(f"{current_type}/{func_match.group(1)}")

            for ch in line:
                if ch == "{":
                    brace_depth += 1
                    if pending_type is not None and current_type is None:
                        current_type = pending_type
                        type_depth = brace_depth
                        pending_type = None
                elif ch == "}":
                    brace_depth = max(0, brace_depth - 1)
                    if type_depth is not None and brace_depth < type_depth:
                        current_type = None
                        type_depth = None

    return sorted(discovered)


def assign_shards(tests: list[str], total: int) -> list[list[str]]:
    """Assign tests to `total` shards using longest-processing-time-first balancing."""
    weighted = sorted(tests, key=lambda name: (-TEST_WEIGHTS.get(name, DEFAULT_WEIGHT), name))
    loads = [0.0] * total
    shards: list[list[str]] = [[] for _ in range(total)]
    for name in weighted:
        target = min(range(total), key=lambda idx: (loads[idx], idx))
        shards[target].append(name)
        loads[target] += TEST_WEIGHTS.get(name, DEFAULT_WEIGHT)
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
    ios_root = Path(__file__).resolve().parent.parent
    tests_dir = ios_root / "Tests" / "SottoUITests"
    tests = discover_tests(tests_dir)
    if not tests:
        print(f"ui-shard.py: found no XCTestCase methods under {tests_dir}", file=sys.stderr)
        return 1

    if len(argv) >= 2 and argv[1] == "--verify":
        total = int(argv[2]) if len(argv) >= 3 else 2
        if total < 1:
            print("ui-shard.py: shard count must be at least 1", file=sys.stderr)
            return 2
        shards = assign_shards(tests, total)
        seen: list[str] = []
        for idx, items in enumerate(shards, 1):
            if not items:
                print(f"ui-shard.py: shard {idx}/{total} is empty", file=sys.stderr)
                return 1
            seen.extend(items)
        if len(seen) != len(set(seen)) or set(seen) != set(tests):
            print("ui-shard.py: shard partition does not match discovered tests", file=sys.stderr)
            return 1
        summary = ", ".join(
            f"shard {i}/{total}: {len(items)} tests ({sum(TEST_WEIGHTS.get(t, DEFAULT_WEIGHT) for t in items):.1f}s)"
            for i, items in enumerate(shards, 1)
        )
        print(f"Verified {len(tests)} UI tests across {total} shards ({summary}).")
        return 0

    if len(argv) != 2:
        print("Usage: ui-shard.py <index>/<total> | --verify [total]", file=sys.stderr)
        return 2

    try:
        index, total = parse_shard_spec(argv[1])
    except ValueError as exc:
        print(f"ui-shard.py: {exc}", file=sys.stderr)
        return 2

    shards = assign_shards(tests, total)
    chosen = shards[index - 1]
    if not chosen:
        print(f"ui-shard.py: shard {index}/{total} has no tests", file=sys.stderr)
        return 1

    for test_id in chosen:
        print(f"-only-testing:{TARGET_NAME}/{test_id}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
