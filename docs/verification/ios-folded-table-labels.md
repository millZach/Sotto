# Folded table cards name every field

PR #2963, December 1, 2026. The iPhone Duo simulator, folded, from the Duo capture lane (`apps/ios/Scripts/duo-captures.sh`).

Watcher sent a four-column table, Surface, Nov 25 Baseline, Remaining (once PR #2960 lands) and Progress, and the folded Duo's card read "53 of 67 missing · 0 missing", with neither middle column named. To show it in the real app, two throwaway branches put that table in the demo thread's review reply in place of its findings table and ran only the folded thread capture: `duo-captures/table-labels-before` on `main` (run 46799422797) and `duo-captures/table-labels-after` on this pull request's commit (run 46799833868). Neither branch is merged.

- Before (`artifacts/ios-folded-table-labels/folded-before-dark.png`): each card shows its Surface, then "53 of 67 missing · 0 missing" with no names, then Progress under its own name. The bug as Zach saw it.
- After (`artifacts/ios-folded-table-labels/folded-after-dark.png`): each card's quiet line reads "Nov 25 Baseline: 53 of 67 missing", the name in the heavier weight. Remaining (once PR #2960 lands) doesn't fit on one line with its name in every row ("12 missing (+ 2 unseen)" doesn't), so in every card it stands under its own small name at full width, as Progress does. Every card has the same shape.

Not shown here: light mode and the other text sizes use the same view and only the theme's colours and the scaled fonts change; the rule's cases (two to five columns, empty cells, line breaks) are in `DuoRulesTests.testAFoldedTableCardsQuietLineTakesWholeColumnsThatFitNamed`. Zach's check on his Duo, folded, is still owed.
