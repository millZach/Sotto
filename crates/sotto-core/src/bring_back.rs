//! Bringing a thread's commits back to the branch of the thread it began from (#1030, ADR-0027 October 23, 2026
//! amendment), matching `src/shared/bringChangesBack.ts`, `src/main/agents/git/gitActions.ts` (`bringBack`), and
//! `src/main/agents/workspace.ts` (`bringChangesBack` / `bringChangesArrived`).
//!
//! Git fast-forwards the target when it has nothing the branch lacks; otherwise the first press only asks, and on yes
//! the merge commit is created from `git merge-tree --write-tree` + `git commit-tree` before advancing the target
//! checkout via compare-and-swap `update-ref` + two-tree `read-tree -m -u` (with rollback on failure). Uncommitted work,
//! ignored-file collisions, conflicts, snapshots, detached HEADs, and moved branches are refused without altering any
//! branch or working tree.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::checkout_mutations::ChangeRefused;
use crate::git_local::Exclusive;
use crate::ops::{
    run_action_git as git, run_action_git_detailed as git_detailed, run_action_git_with as git_with,
    run_worktree_git, ActionGitExtras,
};
use crate::workspace::{clip_utf16, AgentThread, AgentThreadWorktree};
use crate::worktree_reclaim::checkout_key;

/// Node's default deadline for bring-back Git commands.
const COMMAND_DEADLINE: Duration = Duration::from_secs(30);
/// Node's `PULL_TIMEOUT_MS`, used for `read-tree -m -u`.
const READ_TREE_DEADLINE: Duration = Duration::from_secs(30);

/// The most of Git's own words a refusal carries (`BRING_BACK_GIT_SAID_MAX`).
pub const BRING_BACK_GIT_SAID_MAX: usize = 2_000;

/// A test-run snapshot's author and committer (#1033): never brought back as a commit.
pub const SNAPSHOT_AUTHOR_NAME: &str = "Sotto";
pub const SNAPSHOT_AUTHOR_EMAIL: &str = "sotto@localhost";

/// Fallback identity for a merge commit when Git has no author/committer configured.
pub const MERGE_FALLBACK_AUTHOR_NAME: &str = "Sotto";
pub const MERGE_FALLBACK_AUTHOR_EMAIL: &str = "sotto-merge@localhost";

/// Exact Node refusal sentences (`src/shared/bringChangesBack.ts`, `src/main/agents/workspace.ts`).
pub const BRING_BACK_NO_TARGET: &str =
    "This thread’s worktree wasn’t made from the branch of the thread it began from, or that thread is on another branch now, so there is nothing to bring back. Nothing changed.";
pub const BRING_BACK_QUESTION_GONE: &str =
    "That question is out of date, so Sotto made no merge commit. Press Bring changes again to be asked again.";
pub const BRING_BACK_FROM_DESKTOP: &str =
    "This thread began from a thread on another machine, so its changes are brought back from Sotto on your desktop. Nothing changed.";
pub const BRING_BACK_NOT_ARRIVED: &str =
    "The branch didn’t arrive here, so nothing was brought back. Try again. Nothing changed.";
pub const NOTHING_BROUGHT_BACK: &str = "Nothing was brought back.";

/// Second half of bringing changes back from a child on another machine (`bringBackAwaySchema`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BringBackAway {
    pub move_id: String,
    pub from: String,
    pub target: String,
}

/// Strictly validated `bring-changes-back` command (`agentCommandSchema` in `src/shared/agents.ts:1746-1751`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BringBackCommand {
    pub thread_id: String,
    pub action_id: String,
    pub merge_commit: Option<String>,
    pub away: Option<BringBackAway>,
}

/// Canonical 36-character hyphenated UUID, matching Zod `z.uuid()` and `remote_commands::is_uuid`.
fn is_uuid(raw: &str) -> bool {
    raw.len() == 36
        && raw.as_bytes()[8] == b'-'
        && raw.as_bytes()[13] == b'-'
        && raw.as_bytes()[18] == b'-'
        && raw.as_bytes()[23] == b'-'
        && Uuid::parse_str(raw).is_ok()
}

fn bounded_utf16(raw: &str, max: usize) -> bool {
    let count = raw.encode_utf16().count();
    count >= 1 && count <= max
}

impl BringBackCommand {
    /// Strict shape validation matching `agentCommandSchema` + `bringBackAwaySchema` before any receipt is kept.
    pub fn from_command(command: &Map<String, Value>) -> Option<Self> {
        if command.get("type").and_then(Value::as_str) != Some("bring-changes-back") {
            return None;
        }
        if command
            .keys()
            .any(|k| !matches!(k.as_str(), "type" | "threadId" | "actionId" | "mergeCommit" | "away"))
        {
            return None;
        }
        let thread_id = command
            .get("threadId")
            .and_then(Value::as_str)
            .filter(|s| bounded_utf16(s, 512))?
            .to_string();
        let action_id = command
            .get("actionId")
            .and_then(Value::as_str)
            .filter(|s| is_uuid(s))?
            .to_string();
        let merge_commit = match command.get("mergeCommit") {
            None => None,
            Some(Value::String(s)) if is_uuid(s) => Some(s.clone()),
            Some(_) => return None,
        };
        let away = match command.get("away") {
            None => None,
            Some(Value::Object(obj)) => {
                if obj
                    .keys()
                    .any(|k| !matches!(k.as_str(), "moveId" | "from" | "target"))
                {
                    return None;
                }
                let move_id = obj
                    .get("moveId")
                    .and_then(Value::as_str)
                    .filter(|s| is_uuid(s))?
                    .to_string();
                let from = obj
                    .get("from")
                    .and_then(Value::as_str)
                    .filter(|s| bounded_utf16(s, 600))?
                    .to_string();
                let target = obj
                    .get("target")
                    .and_then(Value::as_str)
                    .filter(|s| bounded_utf16(s, 512))?
                    .to_string();
                Some(BringBackAway { move_id, from, target })
            }
            Some(_) => return None,
        };
        Some(Self {
            thread_id,
            action_id,
            merge_commit,
            away,
        })
    }
}

/// Merge-commit question held in memory on the host (never persisted to `workspace.json`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BringBackQuestion {
    pub action_id: String,
    pub target_head: String,
    pub branch_head: String,
}

/// Wire record placed on a thread's `bringBack` or `broughtBack` field (`bringBackSchema`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BringBackRecord {
    pub action_id: String,
    pub status: String,
    pub target: String,
    pub branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub how: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commits: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_commits: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_out: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub held_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_said: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    pub at: String,
}

/// Where a local thread's commits would go (`bringBackTarget` in `src/shared/bringChangesBack.ts:147-167`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BringBackTarget {
    pub parent_id: String,
    pub target: String,
    pub branch: String,
}

/// The branch a move landed in an incoming ref, `refs/sotto/incoming/<move>/<branch>`.
pub fn incoming_ref_branch(reference: Option<&str>) -> Option<&str> {
    let reference = reference?;
    let rest = reference.strip_prefix("refs/sotto/incoming/")?;
    let (move_id, branch) = rest.split_once('/')?;
    if move_id.len() == 36
        && move_id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
        && !branch.is_empty()
    {
        Some(branch)
    } else {
        None
    }
}

/// Whether `thread` was created from a parent on another machine (`worktree.madeFrom.host !== undefined`).
pub fn has_remote_parent(thread: &AgentThread) -> bool {
    thread
        .worktree
        .as_ref()
        .and_then(|wt| wt.extra.get("madeFrom"))
        .and_then(Value::as_object)
        .and_then(|made| made.get("host"))
        .and_then(Value::as_str)
        .is_some()
}

/// The host-local thread this thread began from (`bringBackParentId` in `src/shared/bringChangesBack.ts:124-132`).
pub fn bring_back_parent_id(thread: &AgentThread) -> Option<&str> {
    if let Some(made) = thread
        .worktree
        .as_ref()
        .and_then(|wt| wt.extra.get("madeFrom"))
        .and_then(Value::as_object)
    {
        if made.get("host").is_some_and(|v| !v.is_null()) {
            return None;
        }
        return made.get("thread").and_then(Value::as_str).filter(|s| !s.is_empty());
    }
    if let Some(ref delegated) = thread.delegated_by {
        if !delegated.is_empty() {
            return Some(delegated.as_str());
        }
    }
    if let Some(continued) = thread
        .extra
        .get("continuedFrom")
        .and_then(|v| v.get("threadId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Some(continued);
    }
    thread
        .extra
        .get("startedFrom")
        .and_then(|v| v.get("threadId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// A worktree record's branch: what Git last read, else `worktree.branch`. `None` for detached HEAD.
fn branch_of(worktree: Option<&AgentThreadWorktree>) -> Option<&str> {
    let wt = worktree?;
    if let Some(git_val) = wt.git.as_ref() {
        return git_val.get("branch").and_then(Value::as_str).filter(|s| !s.is_empty());
    }
    wt.branch.as_deref().filter(|s| !s.is_empty())
}

/// Resolves where a local thread's commits would go from workspace records alone (`bringBackTarget`).
pub fn bring_back_target(thread: &AgentThread, threads: &[AgentThread]) -> Option<BringBackTarget> {
    let wt = thread.worktree.as_ref()?;
    if wt.mode != "independent"
        || wt.status != "ready"
        || wt.path.as_deref().is_none_or(str::is_empty)
        || wt.reclaimed()
        || wt.reused == Some(true)
        || wt.existing_worktree_path.as_deref().is_some_and(|s| !s.is_empty())
        || wt.extra.get("checkoutBranch") == Some(&Value::Bool(true))
    {
        return None;
    }
    let made = wt
        .base_branch
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| incoming_ref_branch(wt.extra.get("incomingRef").and_then(Value::as_str)))?;
    let parent_id = bring_back_parent_id(thread)?;
    if parent_id == thread.id {
        return None;
    }
    let parent = threads.iter().find(|t| t.id == parent_id)?;
    let target = branch_of(parent.worktree.as_ref())?;
    if target != made {
        return None;
    }
    let branch = branch_of(Some(wt))?;
    if branch == target {
        return None;
    }
    Some(BringBackTarget {
        parent_id: parent_id.to_string(),
        target: target.to_string(),
        branch: branch.to_string(),
    })
}

/// Finds the single incoming ref landed by a branch move (`movedBranchRef` in `threadWorktrees.ts:27-33`).
pub fn moved_branch_ref(project_path: &str, move_id: &str) -> Option<String> {
    if !is_uuid(move_id) {
        return None;
    }
    let folder = crate::worktree_reclaim::existing_folder(project_path).ok()?;
    let prefix = format!("refs/sotto/incoming/{move_id}/");
    let out = run_worktree_git(
        &folder,
        &["for-each-ref", "--format=%(refname)", &prefix],
        Some(COMMAND_DEADLINE),
    )
    .ok()?;
    let refs: Vec<&str> = out.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if refs.len() == 1 && incoming_ref_branch(Some(refs[0])).is_some() {
        Some(refs[0].to_string())
    } else {
        None
    }
}

/// Deletes an incoming branch-move ref once an `away` bring-back finishes or refuses.
pub fn delete_incoming_ref(repository: &str, reference: &str) {
    if let Ok(folder) = crate::worktree_reclaim::existing_folder(repository) {
        let _ = run_worktree_git(
            &folder,
            &["update-ref", "-d", "--no-deref", reference],
            Some(COMMAND_DEADLINE),
        );
    }
}

/// Closure that releases a held target checkout when dropped or called.
pub(crate) type ReleaseCheckout = Box<dyn FnOnce() + Send>;
/// Closure that acquires a coordinator hold on the target branch's checkout folder.
pub(crate) type HoldTargetCheckout = Box<dyn FnOnce(&str) -> Result<ReleaseCheckout, ChangeRefused> + Send>;

/// Input to the pure Git bring-back runner (`BringBackInput` in `gitActions.ts`).
pub(crate) struct BringBackRunInput<'a> {
    pub action_id: &'a str,
    pub cwd: &'a str,
    pub target: &'a str,
    pub fallback_branch: &'a str,
    pub arrived: Option<(&'a str, &'a str)>,
    pub from: Option<&'a str>,
    pub merge_commit: Option<(&'a str, &'a str)>,
    pub parent_folder: &'a str,
    pub project_path: Option<&'a str>,
    pub at: String,
    pub hold_target_checkout: Option<HoldTargetCheckout>,
}

/// Result of running bring-back once admitted: the wire record, any merge-commit question to keep, and the
/// target checkout path (if any) whose threads should refresh their Git status.
pub struct BringBackRunResult {
    pub record: BringBackRecord,
    pub question: Option<BringBackQuestion>,
    pub target_checkout: Option<String>,
}

struct BringBackRefusal {
    reason: &'static str,
    message: String,
    files: Option<u32>,
    git_said: Option<String>,
    /// `None` means `checkedOut` is omitted; `Some(None)` means `"none"`; `Some(Some(p))` resolves `"project"`/`"worktree"`.
    checkout: Option<Option<String>>,
    held_by: Option<String>,
}

impl BringBackRefusal {
    fn simple(reason: &'static str, message: impl Into<String>) -> Self {
        Self {
            reason,
            message: message.into(),
            files: None,
            git_said: None,
            checkout: None,
            held_by: None,
        }
    }
}

enum BringBackOutcome {
    Nothing {
        branch: String,
        checkout: String,
    },
    Asks {
        branch: String,
        commits: u32,
        target_commits: u32,
        target_head: String,
        branch_head: String,
        checkout: String,
    },
    FastForward {
        branch: String,
        commits: u32,
        head: String,
        checkout: String,
    },
    MergeCommit {
        branch: String,
        commits: u32,
        target_commits: u32,
        head: String,
        subject: String,
        checkout: String,
    },
}

/// Runs the Git bring-back operation and builds the wire `BringBackRecord` + optional `BringBackQuestion`.
pub(crate) fn run_bring_back(input: BringBackRunInput<'_>) -> BringBackRunResult {
    let project_path = input.project_path;
    let action_id = input.action_id.to_string();
    let target = input.target.to_string();
    let fallback_branch = input.fallback_branch.to_string();
    let from = input.from.map(ToString::to_string);
    let at = input.at;

    match run_bring_back_inner(
        input.cwd,
        input.target,
        input.arrived,
        input.merge_commit,
        input.parent_folder,
        input.hold_target_checkout,
    ) {
        Ok(outcome) => match outcome {
            BringBackOutcome::Nothing { branch, checkout } => {
                let place = checkout_place(Some(&checkout), project_path);
                BringBackRunResult {
                    record: BringBackRecord {
                        action_id,
                        status: "done".into(),
                        target,
                        branch,
                        how: Some("nothing".into()),
                        commits: Some(0),
                        target_commits: None,
                        head: None,
                        subject: None,
                        checked_out: Some(place.into()),
                        refusal: None,
                        files: None,
                        message: None,
                        held_by: None,
                        git_said: None,
                        from,
                        at,
                    },
                    question: None,
                    target_checkout: Some(checkout),
                }
            }
            BringBackOutcome::Asks {
                branch,
                commits,
                target_commits,
                target_head,
                branch_head,
                checkout,
            } => {
                let place = checkout_place(Some(&checkout), project_path);
                let q = BringBackQuestion {
                    action_id: action_id.clone(),
                    target_head,
                    branch_head,
                };
                BringBackRunResult {
                    record: BringBackRecord {
                        action_id,
                        status: "asks".into(),
                        target,
                        branch,
                        how: None,
                        commits: Some(commits),
                        target_commits: Some(target_commits),
                        head: None,
                        subject: None,
                        checked_out: Some(place.into()),
                        refusal: None,
                        files: None,
                        message: None,
                        held_by: None,
                        git_said: None,
                        from,
                        at,
                    },
                    question: Some(q),
                    target_checkout: Some(checkout),
                }
            }
            BringBackOutcome::FastForward {
                branch,
                commits,
                head,
                checkout,
            } => {
                let place = checkout_place(Some(&checkout), project_path);
                BringBackRunResult {
                    record: BringBackRecord {
                        action_id,
                        status: "done".into(),
                        target,
                        branch,
                        how: Some("fast-forward".into()),
                        commits: Some(commits),
                        target_commits: None,
                        head: Some(head),
                        subject: None,
                        checked_out: Some(place.into()),
                        refusal: None,
                        files: None,
                        message: None,
                        held_by: None,
                        git_said: None,
                        from,
                        at,
                    },
                    question: None,
                    target_checkout: Some(checkout),
                }
            }
            BringBackOutcome::MergeCommit {
                branch,
                commits,
                target_commits,
                head,
                subject,
                checkout,
            } => {
                let place = checkout_place(Some(&checkout), project_path);
                BringBackRunResult {
                    record: BringBackRecord {
                        action_id,
                        status: "done".into(),
                        target,
                        branch,
                        how: Some("merge-commit".into()),
                        commits: Some(commits),
                        target_commits: Some(target_commits),
                        head: Some(head),
                        subject: Some(subject),
                        checked_out: Some(place.into()),
                        refusal: None,
                        files: None,
                        message: None,
                        held_by: None,
                        git_said: None,
                        from,
                        at,
                    },
                    question: None,
                    target_checkout: Some(checkout),
                }
            }
        },
        Err(refusal) => {
            let checked_out = refusal
                .checkout
                .as_ref()
                .map(|opt| checkout_place(opt.as_deref(), project_path).to_string());
            let target_checkout = refusal.checkout.flatten();
            let include_message = matches!(refusal.reason, "busy" | "git" | "ignored");
            let message = include_message.then(|| {
                let raw = if refusal.reason == "git" {
                    safe_remote(&refusal.message)
                } else {
                    refusal.message.clone()
                };
                clip_utf16(&raw, 1_000).to_string()
            });
            let git_said = refusal.git_said.filter(|s| !s.is_empty());
            BringBackRunResult {
                record: BringBackRecord {
                    action_id,
                    status: "refused".into(),
                    target,
                    branch: fallback_branch,
                    how: None,
                    commits: None,
                    target_commits: None,
                    head: None,
                    subject: None,
                    checked_out,
                    refusal: Some(refusal.reason.into()),
                    files: refusal.files,
                    message,
                    held_by: refusal.held_by,
                    git_said,
                    from,
                    at,
                },
                question: None,
                target_checkout,
            }
        }
    }
}

fn run_bring_back_inner(
    cwd: &str,
    target: &str,
    arrived: Option<(&str, &str)>,
    merge_commit: Option<(&str, &str)>,
    parent_folder: &str,
    hold_target_checkout: Option<HoldTargetCheckout>,
) -> Result<BringBackOutcome, BringBackRefusal> {
    let _cwd_guard = Exclusive::hold(cwd).map_err(|msg| BringBackRefusal::simple("git", msg))?;

    let (branch, branch_ref) = if let Some((arrived_ref, arrived_branch)) = arrived {
        (arrived_branch.to_string(), arrived_ref.to_string())
    } else {
        let here = git(
            cwd,
            &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"],
            COMMAND_DEADLINE,
        )
        .map_err(|e| BringBackRefusal::simple("git", e))?;
        let branch = branch_head_of(&here);
        if branch.is_empty() {
            return Err(BringBackRefusal::simple(
                "detached",
                format!("This worktree isn’t on a branch, so nothing was brought to {target}. Switch it back to its branch, then try again."),
            ));
        }
        let changed = count_changed_records(&here);
        if changed > 0 {
            return Err(BringBackRefusal {
                reason: "uncommitted",
                message: format!(
                    "Nothing was brought to {target}. {branch} has uncommitted changes in {}, and Sotto won’t bring back uncommitted work. Commit them first, then try again.",
                    files_label(changed)
                ),
                files: Some(changed),
                git_said: None,
                checkout: None,
                held_by: None,
            });
        }
        let branch_ref = format!("refs/heads/{branch}");
        (branch, branch_ref)
    };

    let target_ref = format!("refs/heads/{target}");
    let tips_raw = git(
        cwd,
        &["for-each-ref", "--format=%(refname)%00%(objectname)", &branch_ref, &target_ref],
        COMMAND_DEADLINE,
    )
    .map_err(|e| BringBackRefusal::simple("git", e))?;
    let mut tips: HashMap<&str, &str> = HashMap::new();
    for line in tips_raw.lines() {
        if let Some((refname, oid)) = line.split_once('\0') {
            if !refname.is_empty() && !oid.is_empty() {
                tips.insert(refname, oid);
            }
        }
    }
    let target_head = tips.get(target_ref.as_str()).copied().unwrap_or("");
    let branch_head = tips.get(branch_ref.as_str()).copied().unwrap_or("");
    if target_head.is_empty() {
        return Err(BringBackRefusal::simple(
            "gone",
            format!("Git has no branch named {target} any more, so nothing was brought back."),
        ));
    }
    if branch_head.is_empty() {
        return Err(if arrived.is_some() {
            BringBackRefusal::simple(
                "git",
                format!("{branch} didn’t arrive, so nothing was brought to {target}. Try again."),
            )
        } else {
            BringBackRefusal::simple(
                "detached",
                format!("Git has no branch named {branch} any more, so nothing was brought to {target}."),
            )
        });
    }
    if let Some((expected_target, expected_branch)) = merge_commit {
        if expected_target != target_head || expected_branch != branch_head {
            return Err(BringBackRefusal::simple(
                "moved",
                format!(
                    "{target} or {branch} moved since Sotto asked, so it made no merge commit and nothing changed. Press Bring changes to {target} again."
                ),
            ));
        }
    }

    let range = format!("{target_head}...{branch_head}");
    let counts_raw = git(cwd, &["rev-list", "--left-right", "--count", &range], COMMAND_DEADLINE)
        .map_err(|e| BringBackRefusal::simple("git", e))?;
    let mut nums = counts_raw.split_whitespace();
    let target_commits = nums.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let commits = nums.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);

    let checkout = match checkout_of(cwd, target).map_err(|e| BringBackRefusal::simple("git", e))? {
        Some(folder) if same_checkout(&folder, parent_folder) => {
            crate::worktree_reclaim::existing_folder(&folder).unwrap_or(folder)
        }
        other => {
            return Err(BringBackRefusal {
                reason: "parent-moved",
                message: format!(
                    "Nothing was brought to {target}. The thread this one began from isn’t on {target} any more, and Sotto doesn’t switch branches. Switch it back to {target}, then try again."
                ),
                files: None,
                git_said: None,
                checkout: Some(other),
                held_by: None,
            });
        }
    };

    if commits == 0 {
        return Ok(BringBackOutcome::Nothing { branch, checkout });
    }

    if snapshot_in(cwd, target_head, branch_head).map_err(|e| BringBackRefusal::simple("git", e))? {
        return Err(BringBackRefusal::simple(
            "snapshot",
            format!(
                "Nothing was brought to {target}. {branch} starts from a check’s snapshot of uncommitted changes, and Sotto won’t bring that back as a commit. Ask this thread to put its own commits on a branch made from {target}, then try again."
            ),
        ));
    }

    // Hold the target checkout (local mode only; in arrived mode `cwd` IS the target checkout and already held).
    struct ReleaseOnDrop(Option<Box<dyn FnOnce() + Send>>);
    impl Drop for ReleaseOnDrop {
        fn drop(&mut self) {
            if let Some(f) = self.0.take() {
                f();
            }
        }
    }
    let _target_coord_hold: Option<ReleaseOnDrop>;
    let _target_git_hold: Option<Exclusive>;
    if let Some(hold_fn) = hold_target_checkout {
        // Check `Exclusive::is_busy` first, then acquire the coordinator hold, then insert into `Exclusive`,
        // matching `gitActions.ts:651-661` without holding the global mutex across the actor round-trip.
        let busy_refusal = || BringBackRefusal {
            reason: "busy",
            message: format!(
                "A Git action is running where {target} is checked out, so nothing was brought back. Try again when it finishes."
            ),
            files: None,
            git_said: None,
            checkout: Some(Some(checkout.clone())),
            held_by: None,
        };
        if Exclusive::is_busy(&checkout) {
            return Err(busy_refusal());
        }
        let release = match hold_fn(&checkout) {
            Ok(release) => ReleaseOnDrop(Some(release)),
            Err(refused) => {
                let held_by = refused.held_thread_id().map(ToString::to_string);
                let message = if held_by.is_some() {
                    refused.with_outcome(NOTHING_BROUGHT_BACK).words
                } else {
                    refused.words
                };
                return Err(BringBackRefusal {
                    reason: "busy",
                    message,
                    files: None,
                    git_said: None,
                    checkout: Some(Some(checkout.clone())),
                    held_by,
                });
            }
        };
        let git_hold = match Exclusive::hold(&checkout) {
            Ok(h) => h,
            Err(_) => {
                drop(release);
                return Err(busy_refusal());
            }
        };
        _target_coord_hold = Some(release);
        _target_git_hold = Some(git_hold);
    } else {
        _target_coord_hold = None;
        _target_git_hold = None;
    }

    // The folder that has the target checked out must be clean and have no merge/rebase in progress.
    let target_status = git(
        &checkout,
        &["status", "--porcelain=v2", "-z", "--untracked-files=normal"],
        COMMAND_DEADLINE,
    )
    .map_err(|e| BringBackRefusal::simple("git", e))?;
    let dirty = count_changed_records(&target_status);
    if dirty > 0 {
        return Err(BringBackRefusal {
            reason: "target-uncommitted",
            message: format!(
                "Nothing was brought to {target}. {target} is checked out in a folder with uncommitted changes in {}, so Sotto didn’t touch it.",
                files_label(dirty)
            ),
            files: Some(dirty),
            git_said: None,
            checkout: Some(Some(checkout)),
            held_by: None,
        });
    }
    if operation_in_progress(&checkout).map_err(|e| BringBackRefusal::simple("git", e))? {
        return Err(BringBackRefusal {
            reason: "target-uncommitted",
            message: format!(
                "Nothing was brought to {target}. A merge or rebase is in progress where {target} is checked out, so Sotto didn’t touch it."
            ),
            files: None,
            git_said: None,
            checkout: Some(Some(checkout)),
            held_by: None,
        });
    }

    if target_commits == 0 {
        refuse_ignored_collisions(cwd, &checkout, target, target_head, branch_head)?;
        advance(target, target_head, branch_head, &checkout)?;
        return Ok(BringBackOutcome::FastForward {
            branch,
            commits,
            head: branch_head.to_string(),
            checkout,
        });
    }

    // Diverged: check conflicts and ignored collisions before asking or creating the merge commit.
    let tree = merge_tree(cwd, target, target_head, branch_head)?;
    refuse_ignored_collisions(cwd, &checkout, target, target_head, &tree)?;
    if merge_commit.is_none() {
        return Ok(BringBackOutcome::Asks {
            branch,
            commits,
            target_commits,
            target_head: target_head.to_string(),
            branch_head: branch_head.to_string(),
            checkout,
        });
    }

    let subject = format!("Merge branch '{branch}' into {target}");
    let fallback_env = if has_identity(cwd) {
        Vec::new()
    } else {
        vec![
            ("GIT_AUTHOR_NAME".into(), MERGE_FALLBACK_AUTHOR_NAME.into()),
            ("GIT_AUTHOR_EMAIL".into(), MERGE_FALLBACK_AUTHOR_EMAIL.into()),
            ("GIT_COMMITTER_NAME".into(), MERGE_FALLBACK_AUTHOR_NAME.into()),
            ("GIT_COMMITTER_EMAIL".into(), MERGE_FALLBACK_AUTHOR_EMAIL.into()),
        ]
    };
    let stdin_msg = format!("{subject}\n");
    let head = git_with(
        cwd,
        &["commit-tree", &tree, "-p", target_head, "-p", branch_head, "-F", "-"],
        COMMAND_DEADLINE,
        ActionGitExtras {
            env: &fallback_env,
            stdin: Some(stdin_msg.as_bytes()),
            ..ActionGitExtras::default()
        },
    )
    .map_err(|e| BringBackRefusal {
        reason: "git",
        message: "Git couldn’t make the merge commit.".into(),
        files: None,
        git_said: Some(cut_git_words(&e)),
        checkout: None,
        held_by: None,
    })?
    .trim()
    .to_string();

    advance(target, target_head, &head, &checkout)?;
    Ok(BringBackOutcome::MergeCommit {
        branch,
        commits,
        target_commits,
        head,
        subject,
        checkout,
    })
}

fn refuse_ignored_collisions(
    cwd: &str,
    checkout: &str,
    target: &str,
    from: &str,
    to: &str,
) -> Result<(), BringBackRefusal> {
    let raw = git(
        cwd,
        &["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", from, to],
        COMMAND_DEADLINE,
    )
    .map_err(|e| BringBackRefusal::simple("git", e))?;
    let mut collisions: Vec<&str> = Vec::new();
    for rel in raw.split('\0').filter(|s| !s.is_empty()) {
        if occupied_by_ignored(checkout, rel)? {
            collisions.push(rel);
        }
    }
    if collisions.is_empty() {
        return Ok(());
    }
    let first = collisions[0];
    let count = collisions.len();
    let words = if count == 1 {
        format!(
            "These commits add {first}, and the folder where {target} is checked out already has an ignored file there, so Sotto didn’t touch it. Move that file aside, then try again."
        )
    } else {
        let more = count - 1;
        let noun = if count == 2 { "path" } else { "paths" };
        format!(
            "These commits add {first} and {more} more {noun} where the folder that has {target} checked out already has ignored files, so Sotto didn’t touch it. Move those files aside, then try again."
        )
    };
    Err(BringBackRefusal {
        reason: "ignored",
        message: words,
        files: Some(count as u32),
        git_said: None,
        checkout: Some(Some(checkout.to_string())),
        held_by: None,
    })
}

fn occupied_by_ignored(checkout: &str, rel_path: &str) -> Result<bool, BringBackRefusal> {
    let parts: Vec<&str> = rel_path.split('/').collect();
    let mut disk = PathBuf::from(checkout);
    for (idx, part) in parts.iter().enumerate() {
        disk.push(part);
        let Ok(meta) = fs::symlink_metadata(&disk) else {
            return Ok(false);
        };
        if idx + 1 == parts.len() || !meta.is_dir() {
            let here = parts[..=idx].join("/");
            let ignored = git(
                checkout,
                &[
                    "--literal-pathspecs",
                    "ls-files",
                    "--others",
                    "--ignored",
                    "--exclude-standard",
                    "-z",
                    "--",
                    &here,
                ],
                COMMAND_DEADLINE,
            )
            .map_err(|e| BringBackRefusal::simple("git", e))?;
            return Ok(ignored.split('\0').any(|s| !s.is_empty()));
        }
    }
    Ok(false)
}

fn snapshot_in(cwd: &str, target_head: &str, head: &str) -> Result<bool, String> {
    let range = format!("{target_head}..{head}");
    let people = git(cwd, &["log", "--format=%an%x00%ae%x00%cn%x00%ce", &range], COMMAND_DEADLINE)?;
    Ok(people.lines().any(|line| {
        let mut parts = line.split('\0');
        let an = parts.next().unwrap_or("");
        let ae = parts.next().unwrap_or("");
        let cn = parts.next().unwrap_or("");
        let ce = parts.next().unwrap_or("");
        (an == SNAPSHOT_AUTHOR_NAME && ae == SNAPSHOT_AUTHOR_EMAIL)
            || (cn == SNAPSHOT_AUTHOR_NAME && ce == SNAPSHOT_AUTHOR_EMAIL)
    }))
}

fn has_identity(cwd: &str) -> bool {
    git(cwd, &["var", "GIT_AUTHOR_IDENT"], COMMAND_DEADLINE).is_ok()
        && git(cwd, &["var", "GIT_COMMITTER_IDENT"], COMMAND_DEADLINE).is_ok()
}

fn operation_in_progress(folder: &str) -> Result<bool, String> {
    let out = git(
        folder,
        &[
            "rev-parse",
            "--git-path",
            "MERGE_HEAD",
            "--git-path",
            "CHERRY_PICK_HEAD",
            "--git-path",
            "REVERT_HEAD",
            "--git-path",
            "REBASE_HEAD",
            "--git-path",
            "rebase-merge",
            "--git-path",
            "rebase-apply",
        ],
        COMMAND_DEADLINE,
    )?;
    for line in out.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let p = Path::new(line);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            Path::new(folder).join(p)
        };
        if fs::metadata(&full).is_ok() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn checkout_of(cwd: &str, branch: &str) -> Result<Option<String>, String> {
    let listed = git(cwd, &["worktree", "list", "--porcelain", "-z"], COMMAND_DEADLINE)?;
    let want_branch = format!("branch refs/heads/{branch}");
    for record in listed.split("\0\0") {
        let fields: Vec<&str> = record.split('\0').collect();
        if fields.iter().any(|&f| f == want_branch) && !fields.contains(&"bare") {
            if let Some(wt) = fields
                .iter()
                .find_map(|f| f.strip_prefix("worktree "))
            {
                return Ok(Some(wt.to_string()));
            }
        }
    }
    Ok(None)
}

fn merge_tree(
    cwd: &str,
    target: &str,
    target_head: &str,
    branch_head: &str,
) -> Result<String, BringBackRefusal> {
    match git_detailed(
        cwd,
        &["merge-tree", "--write-tree", "--name-only", target_head, branch_head],
        COMMAND_DEADLINE,
        ActionGitExtras::default(),
    ) {
        Ok(out) => {
            let tree = out.lines().next().map(str::trim).unwrap_or("");
            if (40..=64).contains(&tree.len()) && tree.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
                Ok(tree.to_string())
            } else {
                Err(BringBackRefusal {
                    reason: "git",
                    message: "Git couldn’t work out the merge. Bringing changes back needs Git 2.38 or later.".into(),
                    files: None,
                    git_said: Some(cut_git_words(&out)),
                    checkout: None,
                    held_by: None,
                })
            }
        }
        Err(err) => {
            if err.exit_code == Some(1) {
                let conflict_lines: Vec<&str> = err
                    .stdout
                    .lines()
                    .filter(|l| {
                        l.strip_prefix("CONFLICT").is_some_and(|rest| {
                            rest.bytes()
                                .next()
                                .is_none_or(|b| !(b.is_ascii_alphanumeric() || b == b'_'))
                        })
                    })
                    .collect();
                let said = if !conflict_lines.is_empty() {
                    conflict_lines.join("\n")
                } else {
                    err.stdout
                        .split("\n\n")
                        .skip(1)
                        .collect::<Vec<_>>()
                        .join("\n\n")
                };
                return Err(BringBackRefusal {
                    reason: "conflict",
                    message: format!(
                        "Nothing was brought to {target}, and {target} is unchanged. Git found a conflict, and Sotto doesn’t resolve conflicts. Ask this thread to merge {target} into its branch and resolve it, then try again."
                    ),
                    files: None,
                    git_said: Some(cut_git_words(&said)),
                    checkout: None,
                    held_by: None,
                });
            }
            Err(BringBackRefusal {
                reason: "git",
                message: "Git couldn’t work out the merge. Bringing changes back needs Git 2.38 or later.".into(),
                files: None,
                git_said: Some(cut_git_words(&err.message)),
                checkout: None,
                held_by: None,
            })
        }
    }
}

fn advance(target: &str, from: &str, next: &str, checkout: &str) -> Result<(), BringBackRefusal> {
    let ref_name = format!("refs/heads/{target}");
    let on_target = || {
        git(checkout, &["symbolic-ref", "--quiet", "HEAD"], COMMAND_DEADLINE)
            .map(|s| s.trim() == ref_name)
            .unwrap_or(false)
    };
    let switched = || BringBackRefusal {
        reason: "parent-moved",
        message: format!(
            "Nothing was brought to {target}. The folder that had {target} checked out moved to another branch, and Sotto doesn’t switch branches."
        ),
        files: None,
        git_said: None,
        checkout: Some(Some(checkout.to_string())),
        held_by: None,
    };
    if !on_target() {
        return Err(switched());
    }
    let reflog_msg = format!("Sotto: bring changes to {target}");
    if let Err(err) = git(
        checkout,
        &["update-ref", "-m", &reflog_msg, &ref_name, next, from],
        COMMAND_DEADLINE,
    ) {
        return Err(BringBackRefusal {
            reason: "moved",
            message: format!(
                "Nothing was brought to {target}, and nothing changed: Git couldn’t move {target} from where Sotto read it. Press Bring changes to {target} again."
            ),
            files: None,
            git_said: Some(cut_git_words(&err)),
            checkout: Some(Some(checkout.to_string())),
            held_by: None,
        });
    }
    if !on_target() {
        let put_msg = format!("Sotto: put {target} back");
        let _ = git(checkout, &["update-ref", "-m", &put_msg, &ref_name, from, next], COMMAND_DEADLINE);
        return Err(switched());
    }
    if let Err(err) = git(checkout, &["read-tree", "-m", "-u", from, next], READ_TREE_DEADLINE) {
        let restored = put_back(checkout, target, from, next);
        let msg = if restored {
            format!(
                "Nothing was brought to {target}. Git stopped while updating the folder where {target} is checked out, so Sotto put {target} and that folder back as they were."
            )
        } else {
            format!(
                "Nothing was brought to {target}. Git stopped part way through updating the folder where {target} is checked out, and Sotto couldn’t put all of it back. {target} may have moved and that folder may have changed: check it with git status there before you go on."
            )
        };
        return Err(BringBackRefusal {
            reason: "git",
            message: msg,
            files: None,
            git_said: Some(cut_git_words(&err)),
            checkout: Some(Some(checkout.to_string())),
            held_by: None,
        });
    }
    Ok(())
}

fn put_back(checkout: &str, target: &str, from: &str, next: &str) -> bool {
    let ref_name = format!("refs/heads/{target}");
    let put_msg = format!("Sotto: put {target} back");
    let _ = git(checkout, &["update-ref", "-m", &put_msg, &ref_name, from, next], COMMAND_DEADLINE);
    let Ok(sym) = git(checkout, &["symbolic-ref", "--quiet", "HEAD"], COMMAND_DEADLINE) else {
        return false;
    };
    if sym.trim() != ref_name {
        return false;
    }
    let verify_arg = format!("{ref_name}^{{commit}}");
    let Ok(head) = git(checkout, &["rev-parse", "--verify", &verify_arg], COMMAND_DEADLINE) else {
        return false;
    };
    if head.trim() != from {
        return false;
    }
    // `git read-tree -m -u` validates before writing: when the index still matches `from`, it refused
    // without committing index/worktree changes (for example because the user edited files after the
    // clean check). Leave working-tree files untouched rather than running `reset --hard`.
    if git(checkout, &["diff-index", "--cached", "--quiet", from], COMMAND_DEADLINE).is_ok() {
        return true;
    }
    if git(checkout, &["read-tree", "-m", "-u", next, from], READ_TREE_DEADLINE).is_err() {
        return false;
    }
    if !remove_identical_next_strays(checkout, from, next) {
        return false;
    }
    git(
        checkout,
        &["status", "--porcelain=v2", "-z", "--untracked-files=normal"],
        COMMAND_DEADLINE,
    )
    .map(|s| count_changed_records(&s) == 0)
    .unwrap_or(false)
}

/// Removes untracked files at paths added between `from` and `next` ONLY when each file is byte-identical
/// to the blob `next` would have written (never touching user-created files with different contents).
fn remove_identical_next_strays(checkout: &str, from: &str, next: &str) -> bool {
    let Ok(added_raw) = git(
        checkout,
        &["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", from, next],
        COMMAND_DEADLINE,
    ) else {
        return false;
    };
    let added: Vec<&str> = added_raw.split('\0').filter(|s| !s.is_empty()).collect();
    if added.is_empty() {
        return true;
    }
    let mut args = vec![
        "--literal-pathspecs",
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
    ];
    args.extend_from_slice(&added);
    let Ok(strays_raw) = git(checkout, &args, COMMAND_DEADLINE) else {
        return false;
    };
    let strays: Vec<&str> = strays_raw.split('\0').filter(|s| !s.is_empty()).collect();
    if strays.is_empty() {
        return true;
    }
    let Ok(next_blobs) = blobs_in_tree(checkout, next, &strays) else {
        return false;
    };
    for stray in strays {
        let Some(expected_oid) = next_blobs.get(stray) else {
            continue;
        };
        let Ok(actual_oid) = git(checkout, &["hash-object", "--", stray], COMMAND_DEADLINE) else {
            return false;
        };
        if actual_oid.trim() != expected_oid {
            continue;
        }
        let mut path = PathBuf::from(checkout);
        for part in stray.split('/') {
            path.push(part);
        }
        if let Err(err) = fs::remove_file(&path) {
            if err.kind() != std::io::ErrorKind::NotFound {
                return false;
            }
        }
    }
    true
}

/// Reads the blob object IDs in `tree` for the requested slash-separated paths (`ls-tree -r -z`).
fn blobs_in_tree(checkout: &str, tree: &str, wanted: &[&str]) -> Result<HashMap<String, String>, String> {
    let wanted_set: std::collections::HashSet<&str> = wanted.iter().copied().collect();
    let out = git(
        checkout,
        &["ls-tree", "-r", "-z", "--full-tree", "--end-of-options", tree],
        COMMAND_DEADLINE,
    )?;
    let mut blobs = HashMap::new();
    for entry in out.split('\0') {
        let Some((meta, path)) = entry.split_once('\t') else {
            continue;
        };
        if !wanted_set.contains(path) {
            continue;
        }
        let mut parts = meta.split_whitespace();
        let _mode = parts.next();
        if parts.next() == Some("blob") {
            if let Some(oid) = parts.next() {
                blobs.insert(path.to_string(), oid.to_string());
            }
        }
    }
    Ok(blobs)
}

/// Pure non-blocking folder equality matching Node's `sameFolder` (used on the actor loop in
/// `followBroughtChanges` without spawning Git or calling `fs::canonicalize`).
pub fn same_folder(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let norm = |s: &str| {
        let slashed = s.replace('\\', "/");
        let trimmed = slashed.trim_end_matches('/');
        if cfg!(windows) || cfg!(target_os = "macos") {
            trimmed.to_lowercase()
        } else {
            trimmed.to_string()
        }
    };
    norm(a) == norm(b)
}

pub fn same_checkout(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    match (checkout_key(a), checkout_key(b)) {
        (Ok(ka), Ok(kb)) => ka == kb,
        _ => false,
    }
}

fn checkout_place(folder: Option<&str>, project_path: Option<&str>) -> &'static str {
    let Some(folder) = folder else {
        return "none";
    };
    let Some(project_path) = project_path.filter(|s| !s.is_empty()) else {
        return "worktree";
    };
    if same_checkout(folder, project_path) {
        "project"
    } else {
        "worktree"
    }
}

/// Parses `# branch.head <name>` from `git status --porcelain=v2 --branch -z`, empty for detached HEAD.
fn branch_head_of(output: &str) -> String {
    for record in output.split('\0') {
        if let Some(head) = record.strip_prefix("# branch.head ") {
            return if head == "(detached)" {
                String::new()
            } else {
                head.to_string()
            };
        }
    }
    String::new()
}

/// Counts changed records from `git status --porcelain=v2 -z` (`parseChangedRecords` in `gitStatus.ts:835-861`).
fn count_changed_records(output: &str) -> u32 {
    let records: Vec<&str> = output.split('\0').collect();
    let mut count = 0u32;
    let mut i = 0;
    while i < records.len() {
        let rec = records[i];
        i += 1;
        if rec.is_empty() || rec.starts_with("# ") {
            continue;
        }
        match rec.as_bytes()[0] {
            b'?' | b'1' | b'u' => count += 1,
            b'2' => {
                // Rename/copy: original path follows as its own NUL-terminated record.
                i += 1;
                count += 1;
            }
            b'!' => {}
            _ => {}
        }
    }
    count
}

fn files_label(count: u32) -> String {
    format!("{count} {}", if count == 1 { "file" } else { "files" })
}

/// Strips credentials from `http://`, `https://`, and `ssh://` URLs (`safeRemote`) in a single O(n) pass.
fn safe_remote(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut pos = 0;
    while pos < text.len() {
        let Some((scheme_start, scheme_end)) = find_scheme(&lower[pos..]) else {
            out.push_str(&text[pos..]);
            break;
        };
        let abs_end = pos + scheme_end;
        out.push_str(&text[pos..abs_end]);
        let _ = scheme_start;
        let after = &text[abs_end..];
        if let Some(at_idx) = after.find('@') {
            let candidate = &after[..at_idx];
            if !candidate.is_empty()
                && !candidate.contains('/')
                && !candidate.chars().any(char::is_whitespace)
            {
                pos = abs_end + at_idx + 1;
                continue;
            }
        }
        pos = abs_end;
    }
    out
}

fn find_scheme(lower: &str) -> Option<(usize, usize)> {
    let mut best: Option<(usize, usize)> = None;
    for scheme in ["https://", "http://", "ssh://"] {
        if let Some(idx) = lower.find(scheme) {
            let end = idx + scheme.len();
            if best.is_none_or(|(best_start, _)| idx < best_start) {
                best = Some((idx, end));
            }
        }
    }
    best
}

/// Keeps the last 12 non-empty lines of Git output, then redacts credentials and caps at `BRING_BACK_GIT_SAID_MAX`.
fn cut_git_words(text: &str) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.is_empty())
        .collect();
    let start = lines.len().saturating_sub(12);
    let kept = safe_remote(&lines[start..].join("\n"));
    if kept.len() <= BRING_BACK_GIT_SAID_MAX {
        return kept;
    }
    let mut cut_idx = kept.len() - BRING_BACK_GIT_SAID_MAX;
    while !kept.is_char_boundary(cut_idx) {
        cut_idx += 1;
    }
    kept[cut_idx..].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    fn run_git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Test User")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test User")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .expect("git should run");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn setup_repo_with_worktree() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let tmp = tempdir().unwrap();
        let main_repo = tmp.path().join("repo");
        let child_wt = tmp.path().join("child");
        fs::create_dir_all(&main_repo).unwrap();
        run_git(&main_repo, &["init", "-b", "main"]);
        fs::write(main_repo.join("base.txt"), "base\n").unwrap();
        run_git(&main_repo, &["add", "base.txt"]);
        run_git(&main_repo, &["commit", "-m", "Initial"]);
        run_git(
            &main_repo,
            &["worktree", "add", "-b", "sotto/child", child_wt.to_str().unwrap(), "main"],
        );
        (tmp, main_repo, child_wt)
    }

    #[test]
    fn validates_bring_changes_back_command_shape_strictly() {
        let action_id = "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a6b";
        let move_id = "4b5c6d7e-8f90-4a1b-8c2d-3e4f5a6b7c8d";
        let ok = json!({
            "type": "bring-changes-back",
            "threadId": "child",
            "actionId": action_id,
            "mergeCommit": action_id
        });
        assert!(BringBackCommand::from_command(ok.as_object().unwrap()).is_some());

        let with_away = json!({
            "type": "bring-changes-back",
            "threadId": "parent",
            "actionId": action_id,
            "away": { "moveId": move_id, "from": "Forge / Task", "target": "main" }
        });
        assert!(BringBackCommand::from_command(with_away.as_object().unwrap()).is_some());

        // Rejects extra keys, non-UUID / non-36-char actionId/mergeCommit, and bad away keys.
        for bad in [
            json!({ "type": "bring-changes-back", "threadId": "child", "actionId": "not-a-uuid" }),
            json!({ "type": "bring-changes-back", "threadId": "child", "actionId": "7a4c2e1f0b3d4e5f8a9b1c2d3e4f5a6b" }),
            json!({ "type": "bring-changes-back", "threadId": "child", "actionId": "{7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a6b}" }),
            json!({ "type": "bring-changes-back", "threadId": "child", "actionId": action_id, "force": true }),
            json!({ "type": "bring-changes-back", "threadId": "child", "actionId": action_id, "away": { "moveId": move_id, "from": "x", "target": "main", "extra": 1 } }),
        ] {
            assert!(BringBackCommand::from_command(bad.as_object().unwrap()).is_none(), "{bad}");
        }

        // `same_folder` normalizes slashes and trailing separators without spawning Git.
        assert!(same_folder("/repo/a/", "/repo/a"));
        assert!(same_folder("C:\\repo\\a\\", "C:/repo/a"));
    }

    #[test]
    fn fast_forward_diverged_merge_and_refusals_match_node_git_behaviour() {
        let (_tmp, main_repo, child_wt) = setup_repo_with_worktree();
        let main_str = main_repo.to_string_lossy().into_owned();
        let child_str = child_wt.to_string_lossy().into_owned();
        let action1 = "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a61";

        // 1. Nothing to bring when child has 0 commits ahead.
        let r0 = run_bring_back(BringBackRunInput {
            action_id: action1,
            cwd: &child_str,
            target: "main",
            fallback_branch: "sotto/child",
            arrived: None,
            from: None,
            merge_commit: None,
            parent_folder: &main_str,
            project_path: Some(&main_str),
            at: "2026-11-28T00:00:00.000Z".into(),
            hold_target_checkout: None,
        });
        assert_eq!(r0.record.status, "done");
        assert_eq!(r0.record.how.as_deref(), Some("nothing"));
        assert_eq!(r0.record.commits, Some(0));
        assert_eq!(r0.record.checked_out.as_deref(), Some("project"));

        // 2. Uncommitted change in child is refused with file count.
        fs::write(child_wt.join("dirty.txt"), "wip\n").unwrap();
        let r_dirty = run_bring_back(BringBackRunInput {
            action_id: action1,
            cwd: &child_str,
            target: "main",
            fallback_branch: "sotto/child",
            arrived: None,
            from: None,
            merge_commit: None,
            parent_folder: &main_str,
            project_path: Some(&main_str),
            at: "2026-11-28T00:00:00.000Z".into(),
            hold_target_checkout: None,
        });
        assert_eq!(r_dirty.record.status, "refused");
        assert_eq!(r_dirty.record.refusal.as_deref(), Some("uncommitted"));
        assert_eq!(r_dirty.record.files, Some(1));

        // 3. Commit in child -> fast-forwards main and updates main's working tree.
        run_git(&child_wt, &["add", "dirty.txt"]);
        run_git(&child_wt, &["commit", "-m", "Add dirty.txt"]);
        let child_tip = run_git(&child_wt, &["rev-parse", "HEAD"]).trim().to_string();
        let r_ff = run_bring_back(BringBackRunInput {
            action_id: action1,
            cwd: &child_str,
            target: "main",
            fallback_branch: "sotto/child",
            arrived: None,
            from: None,
            merge_commit: None,
            parent_folder: &main_str,
            project_path: Some(&main_str),
            at: "2026-11-28T00:00:00.000Z".into(),
            hold_target_checkout: None,
        });
        assert_eq!(r_ff.record.status, "done");
        assert_eq!(r_ff.record.how.as_deref(), Some("fast-forward"));
        assert_eq!(r_ff.record.commits, Some(1));
        assert_eq!(r_ff.record.head.as_deref(), Some(child_tip.as_str()));
        assert!(main_repo.join("dirty.txt").is_file());

        // 4. Diverge cleanly -> first press asks, second press with matching mergeCommit creates merge commit.
        fs::write(main_repo.join("main-side.txt"), "main\n").unwrap();
        run_git(&main_repo, &["add", "main-side.txt"]);
        run_git(&main_repo, &["commit", "-m", "Main commit"]);

        fs::write(child_wt.join("child-side.txt"), "child\n").unwrap();
        run_git(&child_wt, &["add", "child-side.txt"]);
        run_git(&child_wt, &["commit", "-m", "Child commit"]);

        let action2 = "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a62";
        let r_asks = run_bring_back(BringBackRunInput {
            action_id: action2,
            cwd: &child_str,
            target: "main",
            fallback_branch: "sotto/child",
            arrived: None,
            from: None,
            merge_commit: None,
            parent_folder: &main_str,
            project_path: Some(&main_str),
            at: "2026-11-28T00:00:00.000Z".into(),
            hold_target_checkout: None,
        });
        assert_eq!(r_asks.record.status, "asks");
        assert_eq!(r_asks.record.commits, Some(1));
        assert_eq!(r_asks.record.target_commits, Some(1));
        let q = r_asks.question.expect("asks must return question tips");

        let action3 = "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a63";
        let r_merge = run_bring_back(BringBackRunInput {
            action_id: action3,
            cwd: &child_str,
            target: "main",
            fallback_branch: "sotto/child",
            arrived: None,
            from: None,
            merge_commit: Some((&q.target_head, &q.branch_head)),
            parent_folder: &main_str,
            project_path: Some(&main_str),
            at: "2026-11-28T00:00:00.000Z".into(),
            hold_target_checkout: None,
        });
        assert_eq!(r_merge.record.status, "done");
        assert_eq!(r_merge.record.how.as_deref(), Some("merge-commit"));
        assert_eq!(
            r_merge.record.subject.as_deref(),
            Some("Merge branch 'sotto/child' into main")
        );
        assert!(main_repo.join("child-side.txt").is_file());
        assert!(main_repo.join("main-side.txt").is_file());
    }

    #[test]
    fn refuses_conflicts_snapshots_and_ignored_file_collisions() {
        let (_tmp, main_repo, child_wt) = setup_repo_with_worktree();
        let main_str = main_repo.to_string_lossy().into_owned();
        let child_str = child_wt.to_string_lossy().into_owned();
        let action_id = "7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a64";

        // 1. Ignored file collision on target checkout refuses before touching main.
        fs::write(main_repo.join(".gitignore"), "secret.env\n").unwrap();
        run_git(&main_repo, &["add", ".gitignore"]);
        run_git(&main_repo, &["commit", "-m", "Add gitignore"]);
        run_git(&child_wt, &["merge", "--ff-only", "main"]);
        fs::write(main_repo.join("secret.env"), "local-secret\n").unwrap();
        fs::write(child_wt.join("secret.env"), "tracked-secret\n").unwrap();
        run_git(&child_wt, &["add", "-f", "secret.env"]);
        run_git(&child_wt, &["commit", "-m", "Track secret.env"]);

        let r_ign = run_bring_back(BringBackRunInput {
            action_id,
            cwd: &child_str,
            target: "main",
            fallback_branch: "sotto/child",
            arrived: None,
            from: None,
            merge_commit: None,
            parent_folder: &main_str,
            project_path: Some(&main_str),
            at: "2026-11-28T00:00:00.000Z".into(),
            hold_target_checkout: None,
        });
        assert_eq!(r_ign.record.status, "refused");
        assert_eq!(r_ign.record.refusal.as_deref(), Some("ignored"));
        assert_eq!(r_ign.record.files, Some(1));
        assert!(r_ign.record.message.as_deref().is_some_and(|m| m.contains("secret.env")));
        assert_eq!(fs::read_to_string(main_repo.join("secret.env")).unwrap(), "local-secret\n");
        fs::remove_file(main_repo.join("secret.env")).unwrap();

        // 2. Conflict on base.txt refuses with `conflict` and `gitSaid`.
        fs::write(main_repo.join("base.txt"), "main-conflict\n").unwrap();
        run_git(&main_repo, &["add", "base.txt"]);
        run_git(&main_repo, &["commit", "-m", "Edit base on main"]);
        fs::write(child_wt.join("base.txt"), "child-conflict\n").unwrap();
        run_git(&child_wt, &["add", "base.txt"]);
        run_git(&child_wt, &["commit", "-m", "Edit base on child"]);

        let r_conf = run_bring_back(BringBackRunInput {
            action_id,
            cwd: &child_str,
            target: "main",
            fallback_branch: "sotto/child",
            arrived: None,
            from: None,
            merge_commit: None,
            parent_folder: &main_str,
            project_path: Some(&main_str),
            at: "2026-11-28T00:00:00.000Z".into(),
            hold_target_checkout: None,
        });
        assert_eq!(r_conf.record.status, "refused");
        assert_eq!(r_conf.record.refusal.as_deref(), Some("conflict"));
        assert!(r_conf.record.git_said.as_deref().is_some_and(|s| s.contains("CONFLICT")));

        // 3. Check snapshot commit refuses with `snapshot`.
        let snap_wt = _tmp.path().join("snap");
        run_git(&main_repo, &["worktree", "add", "-b", "sotto/snap", snap_wt.to_str().unwrap(), "main"]);
        fs::write(snap_wt.join("snap.txt"), "snap\n").unwrap();
        let out = std::process::Command::new("git")
            .args(["add", "snap.txt"])
            .current_dir(&snap_wt)
            .output()
            .unwrap();
        assert!(out.status.success());
        let out = std::process::Command::new("git")
            .args(["commit", "-m", "Snapshot"])
            .current_dir(&snap_wt)
            .env("GIT_AUTHOR_NAME", SNAPSHOT_AUTHOR_NAME)
            .env("GIT_AUTHOR_EMAIL", SNAPSHOT_AUTHOR_EMAIL)
            .env("GIT_COMMITTER_NAME", SNAPSHOT_AUTHOR_NAME)
            .env("GIT_COMMITTER_EMAIL", SNAPSHOT_AUTHOR_EMAIL)
            .output()
            .unwrap();
        assert!(out.status.success());

        let r_snap = run_bring_back(BringBackRunInput {
            action_id,
            cwd: snap_wt.to_str().unwrap(),
            target: "main",
            fallback_branch: "sotto/snap",
            arrived: None,
            from: None,
            merge_commit: None,
            parent_folder: &main_str,
            project_path: Some(&main_str),
            at: "2026-11-28T00:00:00.000Z".into(),
            hold_target_checkout: None,
        });
        assert_eq!(r_snap.record.status, "refused");
        assert_eq!(r_snap.record.refusal.as_deref(), Some("snapshot"));
    }

    #[test]
    fn redacts_remote_credentials_in_git_said() {
        let redacted = cut_git_words("fatal: unable to access 'https://user:secret@example.com/repo.git/': 403");
        assert!(!redacted.contains("secret"));
        assert!(redacted.contains("https://example.com/repo.git/"));
    }

    #[test]
    fn refused_read_tree_restores_ref_without_wiping_user_edits_or_new_files() {
        let (_tmp, main_repo, child_wt) = setup_repo_with_worktree();
        let main_str = main_repo.to_string_lossy().into_owned();

        // Commit both a modification to base.txt and an added file new.txt on the child branch.
        fs::write(child_wt.join("base.txt"), "branch-base\n").unwrap();
        fs::write(child_wt.join("new.txt"), "branch-new\n").unwrap();
        run_git(&child_wt, &["add", "base.txt", "new.txt"]);
        run_git(&child_wt, &["commit", "-m", "Edit base and add new"]);

        let from = run_git(&main_repo, &["rev-parse", "refs/heads/main"]).trim().to_string();
        let next = run_git(&child_wt, &["rev-parse", "refs/heads/sotto/child"]).trim().to_string();

        // Simulate a user saving base.txt and creating new.txt after the clean check, before `advance` runs `read-tree`.
        fs::write(main_repo.join("base.txt"), "user-edit\n").unwrap();
        fs::write(main_repo.join("new.txt"), "user-new\n").unwrap();

        let err = advance("main", &from, &next, &main_str).unwrap_err();
        assert_eq!(err.reason, "git");
        // Ref must be restored to `from`, and neither user edit nor user-created file may be discarded.
        assert_eq!(run_git(&main_repo, &["rev-parse", "refs/heads/main"]).trim(), from);
        assert_eq!(fs::read_to_string(main_repo.join("base.txt")).unwrap(), "user-edit\n");
        assert_eq!(fs::read_to_string(main_repo.join("new.txt")).unwrap(), "user-new\n");
    }

    #[test]
    fn put_back_reverts_committed_index_via_read_tree_and_keeps_non_identical_strays() {
        let (_tmp, main_repo, child_wt) = setup_repo_with_worktree();
        let main_str = main_repo.to_string_lossy().into_owned();

        fs::write(child_wt.join("base.txt"), "branch-base\n").unwrap();
        fs::write(child_wt.join("stray-match.txt"), "branch-stray\n").unwrap();
        fs::write(child_wt.join("stray-user.txt"), "branch-other\n").unwrap();
        run_git(&child_wt, &["add", "base.txt", "stray-match.txt", "stray-user.txt"]);
        run_git(&child_wt, &["commit", "-m", "Branch changes"]);

        let from = run_git(&main_repo, &["rev-parse", "refs/heads/main"]).trim().to_string();
        let next = run_git(&child_wt, &["rev-parse", "refs/heads/sotto/child"]).trim().to_string();

        // 1. Advance ref + index to `next`, with an unrelated untracked user file present:
        //    `put_back` reverts tracked changes via reverse `read-tree -m -u` and keeps the user's file.
        run_git(&main_repo, &["update-ref", "refs/heads/main", &next, &from]);
        run_git(&main_repo, &["read-tree", "-m", "-u", &from, &next]);
        fs::write(main_repo.join("user-notes.txt"), "keep-me\n").unwrap();

        let _ = put_back(&main_str, "main", &from, &next);
        assert_eq!(run_git(&main_repo, &["rev-parse", "refs/heads/main"]).trim(), from);
        assert_eq!(
            fs::read_to_string(main_repo.join("base.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "base\n"
        );
        assert!(!main_repo.join("stray-match.txt").exists());
        assert_eq!(
            fs::read_to_string(main_repo.join("user-notes.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "keep-me\n"
        );

        // 2. `remove_identical_next_strays` removes only untracked strays byte-identical to `next`'s blobs.
        fs::write(main_repo.join("stray-match.txt"), "branch-stray\n").unwrap();
        fs::write(main_repo.join("stray-user.txt"), "my-own-file\n").unwrap();
        assert!(remove_identical_next_strays(&main_str, &from, &next));
        assert!(!main_repo.join("stray-match.txt").exists(), "byte-identical stray from next should be removed");
        assert_eq!(
            fs::read_to_string(main_repo.join("stray-user.txt")).unwrap(),
            "my-own-file\n",
            "user-modified untracked file must never be removed"
        );
    }
}
