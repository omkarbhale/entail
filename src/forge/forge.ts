/**
 * The social layer of a forge: issues, PRs, comments, checks and identity, read through one
 * interface with one adapter per forge. Nothing above this
 * interface names a forge; repository content comes from git, not from here.
 */

import type { ForgeCli, ForgeResponse } from "./transport.ts";
import { untrustedCertificateMessage } from "./trust.ts";

/** Which forge a repo lives on. It is stated by the owner, never guessed from the host. */
export type ForgeKind = "github" | "gitlab";

/**
 * A repo's forge setting: the forge, its host and the repo's path there. It
 * holds no credentials and no base URL; the owner's own CLI for the host
 * supplies both.
 */
export interface ForgeSetting {
  forge: ForgeKind;
  /** The forge's host, such as `github.com`, `gitlab.com` or a self-hosted GitLab's host. */
  host: string;
  /** The repo's path on the host, such as `acme/tally`. */
  path: string;
}

/**
 * Someone acting on a forge: the forge, the host and the numeric user id. The
 * username is kept for display only and is never compared; use
 * {@link sameActor} for every identity comparison.
 */
/** The latest reopen of an issue on the forge: the forge's id for that event, and who did it (null when the forge names no one). */
export interface Reopen {
  event: number;
  actor: Actor | null;
}

export interface Actor {
  forge: ForgeKind;
  host: string;
  id: number;
  /** For display only. A renamed account keeps its id. */
  username: string;
}

/** Whether two actors are the same account: same forge, host and numeric user id. */
export function sameActor(a: Actor, b: Actor): boolean {
  return a.forge === b.forge && a.host === b.host && a.id === b.id;
}

/**
 * A repo's project as the forge knows it. Anything kept about a repo is
 * keyed on forge, host and the numeric project id, so a renamed or
 * transferred repo keeps it.
 */
export interface Project {
  forge: ForgeKind;
  host: string;
  /** The forge's numeric project id. */
  id: number;
  /** The path it was read through; it can change, the id does not. */
  path: string;
  /** The forge's default branch. */
  defaultBranch: string;
  /**
   * The branch entail works against: the base branch the owner set for the
   * repo, or the forge's default branch when none is set. entail reads the
   * repo there, follows only the PRs that merge into it, diffs a PR against
   * it and reads the checks its rules require.
   */
  baseBranch: string;
}

/** The key anything kept about a project is filed under. */
export function projectKey(project: Pick<Project, "forge" | "host" | "id">): string {
  return `${project.forge}:${project.host}:${project.id}`;
}

/** An issue as the forge reports it. Its text is the reporter's words, never the owner's. */
export interface Issue {
  /** The forge's numeric id for the issue. */
  id: number;
  /** The issue's number within its repo, as people refer to it. */
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  author: Actor;
  labels: string[];
  /** ISO time. */
  createdAt: string;
  /** ISO time. */
  updatedAt: string;
  url: string;
}

/** An issue named by repo and number: its repo's path on the same host, such as `acme/tally`, and its number there. */
export interface IssueRef {
  path: string;
  number: number;
}

/** An issue another issue waits on, with whether it is still open, as the forge reports it. */
export interface Blocker extends IssueRef {
  state: "open" | "closed";
}

/** A comment on an issue. */
export interface IssueComment {
  /** The forge's numeric id for the comment. */
  id: number;
  /** The number of the issue it is on. */
  issueNumber: number;
  body: string;
  author: Actor;
  /** ISO time. */
  createdAt: string;
  /** ISO time. */
  updatedAt: string;
  url: string;
}

/**
 * A PR: a GitHub pull request or a GitLab merge request, as the forge reports
 * it. Its description and comments are the author's words, untrusted input.
 */
export interface PullRequest {
  /** The forge's numeric id for the PR. */
  id: number;
  /** The PR's number within its repo, as people refer to it: a pull request's number or a merge request's iid. */
  number: number;
  title: string;
  /** The PR's description. */
  body: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  /**
   * Whether the forge says it would merge the PR now, or null when it has not
   * worked that out yet or the PR came from a list, which does not carry it.
   * {@link Forge.pullRequest} reads it live.
   */
  mergeable: boolean | null;
  /** Whether the PR conflicts with its base, or null when that is not known, as for {@link mergeable}. */
  conflicts: boolean | null;
  /** The sha of the PR's current head commit. */
  headSha: string;
  /** The branch the PR would merge into. */
  baseBranch: string;
  /** The branch the PR's head is on, as the forge reports it. */
  headBranch: string;
  author: Actor;
  /** ISO time. */
  createdAt: string;
  /** ISO time. */
  updatedAt: string;
  url: string;
}

/** A comment on a PR's conversation. */
export interface PullRequestComment {
  /** The forge's numeric id for the comment. */
  id: number;
  /** The number of the PR it is on. */
  pullRequestNumber: number;
  body: string;
  author: Actor;
  /** ISO time. */
  createdAt: string;
  /** ISO time. */
  updatedAt: string;
  url: string;
}

/**
 * Where a check stands: pending until it finishes, then passed or failed.
 * GitHub's neutral and skipped results count as passed, and a GitLab job
 * allowed to fail follows GitLab's own pipeline status.
 */
export type CheckStatus = "pending" | "passed" | "failed";

/** One result the forge reports for a commit, known by its name. */
export interface Check {
  name: string;
  status: CheckStatus;
  /**
   * False for a named check that has not reported at this sha. Such a
   * check is pending, never failed.
   */
  reported: boolean;
  /** Where the forge shows the check's result, or null when it gives no link. */
  url: string | null;
}

/**
 * Something the forge requires before it merges into the base branch: a
 * required check on GitHub, or GitLab's pipeline when "pipelines must
 * succeed" is on.
 */
export interface RequiredCheck {
  name: string;
  /** Whether it has reported at the sha, whatever its result. */
  reported: boolean;
}

/** The checks at one sha, and what the forge requires before merging. */
export interface CheckReport {
  sha: string;
  /** One entry per check name, sorted by name, including named checks that have not reported. */
  checks: Check[];
  required: RequiredCheck[];
}

/** The checks that reported on one commit of the base branch. */
export interface CommitChecks {
  sha: string;
  /** One entry per check name, sorted by name. */
  checks: Check[];
}

/**
 * One thing the forge reports as changed. Its kind, id and update time
 * identify it; the core deduplicates on those three.
 */
export type Change =
  | { kind: "issue"; id: number; updatedAt: string; issue: Issue }
  | { kind: "issue-comment"; id: number; updatedAt: string; comment: IssueComment }
  | { kind: "pull-request"; id: number; updatedAt: string; pullRequest: PullRequest }
  | { kind: "pull-request-comment"; id: number; updatedAt: string; comment: PullRequestComment };

/**
 * Where an adapter's change detection got to, opaque to everything above the
 * adapter. Cursors are operational state: losing one costs only a re-scan.
 */
export type ChangeCursor = string;

/**
 * The forge instance a repo lives on: its version, and why entail cannot serve
 * it if it cannot.
 */
export interface ForgeInstance {
  /** The version the instance reports, or null when the forge has none to read, as on github.com. */
  version: string | null;
  /** Why entail cannot serve this instance, such as a GitLab older than 15.6, or null when it can. */
  unsupported: string | null;
}

/** A way GitHub merges a PR. GitLab has no such setting: the project's own merge method applies. */
export type MergeMethod = "squash" | "merge" | "rebase";

/** Every merge method. */
export const MERGE_METHODS: readonly MergeMethod[] = ["squash", "merge", "rebase"];

/**
 * What the logged-in account may do in a repo. entail needs to add labels
 * and comment; whether it may merge is known only when it tries.
 */
export interface RepoAccess {
  /** Why the account cannot add labels to issues and comment on them, or null when it can. */
  cannotLabelAndComment: string | null;
  /** Why the account may lack permission to merge into the base branch, or null when it has it. */
  mayLackMerge: string | null;
}

/** What changed since a cursor, and the cursor to ask from next time. */
export interface ChangeBatch {
  /** May repeat changes reported before; the core deduplicates them. */
  changes: Change[];
  cursor: ChangeCursor;
}

/** What a write or a comment read is on: an issue or a PR, by its number. */
export type ForgeTarget = "issue" | "pr";

/** A comment as the forge reports it, on an issue or a PR. */
export interface ForgeComment {
  /** The forge's numeric id for the comment. */
  id: number;
  body: string;
  author: Actor;
  /** ISO time. */
  createdAt: string;
  url: string;
}

/** A comment the forge accepted. */
export interface PostedComment {
  id: number;
  url: string;
}

/**
 * Why an issue is closed. GitHub records the reason, and closes as not
 * planned where asked; GitLab has no reason to record.
 */
export type CloseReason = "completed" | "not-planned";

/**
 * What a merge came to. Anything other than merged is a refusal, with the
 * forge's reason.
 */
export type MergeOutcome = { merged: true; mergeCommitSha: string | null } | { merged: false; refusal: string };

/**
 * One file a PR changes, as the forge lists it. A renamed file names the path
 * it had before, so a rename away from a path counts as changing that path.
 */
export interface ChangedFile {
  path: string;
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  /** The path before a rename or copy; null otherwise. */
  previousPath: string | null;
  additions: number;
  deletions: number;
}

/** A PR's state as read to settle a merge: open, closed without merging, or merged. */
export interface PullRequestState {
  state: "open" | "closed" | "merged";
  headSha: string;
  /** The commit the merge made, when merged and the forge reports one. */
  mergeCommitSha: string | null;
}

/** Words entail's comments use that differ by forge. */
export interface ForgeWording {
  /** "pull request" on GitHub, "merge request" on GitLab. */
  pullRequest: string;
}

/** Every label entail writes starts with this, and it writes no other label. */
export const ENTAIL_LABEL_PREFIX = "entail:";

/** The colour a missing `entail:` label is created with, as six hex digits. */
export const ENTAIL_LABEL_COLOR = "5319e7";

/** The description a missing `entail:` label is created with. */
export const ENTAIL_LABEL_DESCRIPTION = "Set by entail: see its latest comment on the issue";

/** Throws unless `label` is an `entail:` label entail may write. */
export function assertEntailLabel(label: string): void {
  if (!label.startsWith(ENTAIL_LABEL_PREFIX) || label.length === ENTAIL_LABEL_PREFIX.length || /[,\s]/.test(label)) {
    throw new Error(`entail writes only its own labels, such as entail:go, not ${JSON.stringify(label)}`);
  }
}

/** What {@link Forge.updateFile} did: nothing, or a commit on the base branch. */
export type FileUpdate = { changed: false } | { changed: true; commit: string; branch: string };

/** One forge's social layer for one repo. */
export interface Forge {
  readonly setting: ForgeSetting;

  /** Words for entail's comments on this forge, such as "merge request" on GitLab. */
  readonly wording: ForgeWording;

  /**
   * The base branch the owner set for the repo, or null to work against the
   * forge's default branch. {@link Project.baseBranch} is the branch in use.
   */
  readonly baseBranch: string | null;

  /**
   * The account the owner's CLI is logged in as for this host, or null when
   * it reports none. Compare it with {@link sameActor}, never by username.
   */
  currentActor(): Promise<Actor | null>;

  /**
   * The account a username names on this host, or null when no such user
   * exists. A username is resolved once and the numeric id kept from then on.
   */
  actorByUsername(username: string): Promise<Actor | null>;

  /**
   * Whether the forge reports `actor` as having write access to the repo, as
   * its owner, an admin, a maintainer or a writer on GitHub and a Developer or
   * above on GitLab (counting access inherited from a group). It is read from
   * the forge each time and never taken from what the account's text says.
   * An account the forge does not know in the repo has none.
   */
  hasWriteAccess(actor: Actor): Promise<boolean>;

  /** The repo's numeric project id, its default branch and the base branch entail works against. */
  project(): Promise<Project>;

  /**
   * Whether anyone may read the repo without signing in: a public GitHub repo
   * or a public GitLab project.
   */
  isPublic(): Promise<boolean>;

  /** The instance the repo lives on, read so entail can refuse one it cannot serve. */
  instance(): Promise<ForgeInstance>;

  /** What the logged-in account may do in the repo. */
  access(): Promise<RepoAccess>;

  /**
   * The merge methods the repo allows, for a forge where entail must pick one:
   * GitHub, which has no repo default. Null on GitLab, where the project's own
   * merge method applies. An empty list means the forge did not say, as GitHub
   * does for an account without push access.
   */
  mergeMethods(): Promise<MergeMethod[] | null>;

  /** The numbers of the repo's open issues. */
  openIssueNumbers(): Promise<number[]>;

  /** The repo's open issues, oldest first. */
  openIssues(): Promise<Issue[]>;

  /** Every issue in the repo carrying `label`, open or closed, oldest first. */
  labelledIssues(label: string): Promise<Issue[]>;

  /**
   * What changed in the repo's issues, PRs and their comments since `cursor`,
   * or everything when `cursor` is null. A PR's description, head or state
   * changing reports the PR again.
   *
   * @throws {RateLimitedError} when the forge's rate limit stops the read.
   * @throws {ForgeLoggedOutError} when the host's CLI is not logged in.
   */
  changesSince(cursor: ChangeCursor | null): Promise<ChangeBatch>;

  /**
   * Whether the issue came into this repo from another one: transferred on
   * GitHub, moved on GitLab. Such an issue is not a new issue here.
   */
  transferredIn(issueNumber: number): Promise<boolean>;

  /**
   * One issue of this repo, read live, or null when the repo has no issue by
   * that number: none was ever opened, it was deleted, or the number is a PR's.
   */
  issue(issueNumber: number): Promise<Issue | null>;

  /**
   * The issues the forge's own dependency data says block an issue (GitHub's
   * "blocked by" links), each with whether it is open; they may be in other
   * repos on the same host. Null when the forge keeps no such links for this
   * repo, so only an issue's text can name its blockers.
   */
  blockedBy(issueNumber: number): Promise<Blocker[] | null>;

  /**
   * Whether an issue in any repo on this host is open or closed, or null when
   * there is no such issue to read. A blocker's state is always read here,
   * never taken from text.
   */
  issueState(path: string, issueNumber: number): Promise<"open" | "closed" | null>;

  // The writes. Every comment passes the comment rules before it is posted.

  /**
   * Files a new issue with `title` and `body` exactly as given, carrying the
   * `entail:` labels named, each created in the repo first if it is missing.
   */
  createIssue(title: string, body: string, labels: readonly string[]): Promise<Issue>;

  /** Posts a comment on an issue or PR, exactly as given. */
  postComment(target: ForgeTarget, number: number, body: string): Promise<PostedComment>;

  /** Adds an `entail:` label to an issue, creating the label in the repo first if it is missing. */
  addLabel(issueNumber: number, label: string): Promise<void>;

  /** Removes an `entail:` label from an issue. A label the issue does not carry is already removed. */
  removeLabel(issueNumber: number, label: string): Promise<void>;

  /** Closes an issue; on GitHub, with the reason given. An issue already closed stays closed. */
  closeIssue(issueNumber: number, reason: CloseReason): Promise<void>;

  /**
   * Who last reopened an issue, as the forge's own record of the issue says it
   * (GitHub's issue events, GitLab's state events), or null when the forge
   * names no one. It is null when the issue was never reopened. The event id
   * tells one reopen from the next. It is read from the forge and never taken
   * from the issue's text. Compare the account with {@link sameActor}.
   */
  reopenedBy(issueNumber: number): Promise<Reopen | null>;

  /** Reopens an issue, as when the owner overrides a no to go. An open issue stays open. */
  reopenIssue(issueNumber: number): Promise<void>;

  /** Closes a PR without merging it, as when entail cancels a PR that keeps failing. A closed PR stays closed. */
  closePullRequest(prNumber: number): Promise<void>;

  /**
   * Changes one file on the base branch with a commit of its own: reads the
   * file's text there now (null when there is none), hands it to `change`, and
   * commits what `change` returns, pinned to the version read, so a file that
   * moved in between is refused instead of overwritten. `change` returning
   * null, or the text it was given, commits nothing. Used only to write
   * `VISION.md`, and only for a line the owner's answer grew it by.
   *
   * @throws {ForgeRequestError} when the forge refuses the commit, such as a
   *   protected branch or a file that changed since it was read.
   */
  updateFile(path: string, change: (current: string | null) => string | null, message: string): Promise<FileUpdate>;

  /** The newest commits on the base branch that touched `path`, newest first, with each one's full message. */
  commitsTouching(path: string): Promise<{ commit: string; message: string }[]>;

  /**
   * Merges a PR only at `sha`, never bypassing rules and never through the
   * forge's auto-merge. Every definitive outcome but merged is returned as a
   * refusal.
   *
   * @throws {MergePendingError} when the forge is still running the merge
   *   after the wait. That is no outcome yet; {@link pullRequestState} says
   *   later whether it went through.
   * @throws {RateLimitedError} or {@link ForgeLoggedOutError} when the merge was not asked for at all.
   */
  merge(prNumber: number, sha: string, method?: MergeMethod): Promise<MergeOutcome>;

  // Reads that settle a write whose outcome was not seen.

  /** Every comment by people on an issue or PR, oldest first. */
  comments(target: ForgeTarget, number: number): Promise<ForgeComment[]>;

  /** A PR's state, to learn whether a merge went through. */
  pullRequestState(prNumber: number): Promise<PullRequestState>;

  /**
   * Every open PR into the base branch ({@link Project.baseBranch}), drafts
   * included, as a list reads them, so without mergeability. entail reads them
   * when the owner changes a repo's base branch, to pick up the PRs already
   * open into the new one.
   */
  openPullRequests(): Promise<PullRequest[]>;

  /** One PR, read live, with whether the forge would merge it and whether it conflicts. */
  pullRequest(number: number): Promise<PullRequest>;

  /**
   * Every file the PR changes at its current head, as the forge lists them,
   * sorted by path. Never read from the PR's description.
   */
  pullRequestFiles(number: number): Promise<ChangedFile[]>;

  /** Every comment on a PR's conversation, oldest first. The PR's description is {@link PullRequest.body}. */
  pullRequestComments(number: number): Promise<PullRequestComment[]>;

  /**
   * The issue's PRs, each read live: the PRs in this repo that the forge's own
   * linked-issue data says close the issue (closing issue references on
   * GitHub, the merge requests that close it on GitLab) and whose base is the
   * base branch ({@link Project.baseBranch}). PR text is never parsed, so a PR
   * that only mentions the issue is not one of them. Closed and merged PRs are
   * included.
   */
  linkedPullRequests(issueNumber: number): Promise<PullRequest[]>;

  /**
   * The numbers of the issues in this repo that the PR closes, or none when
   * the PR's base is not the base branch ({@link Project.baseBranch}). They
   * come from the forge's own linked-issue data. When the owner set a base
   * branch and the forge links the PR to no issue, as GitHub and GitLab may
   * not for a PR into a branch other than their default, they are the issues
   * in this repo that the PR's head branch name names
   * ({@link issueNumbersInBranch}), a fact the forge reports. PR text is never
   * parsed.
   */
  linkedIssues(pullRequestNumber: number): Promise<number[]>;

  /**
   * The checks at `sha` on a PR, and what the forge requires before merging
   * into the base branch. Each name in `named` that has not reported is a
   * pending check. On GitLab the checks are the jobs of the pipeline attached
   * to the PR's current head, used only when its sha is `sha`.
   */
  checks(pullRequestNumber: number, sha: string, named: readonly string[]): Promise<CheckReport>;

  /** The checks that reported on the base branch's most recent commits, newest first. */
  recentDefaultBranchChecks(commits: number): Promise<CommitChecks[]>;
}

/**
 * The issue numbers a branch name names: each run of digits that a branch
 * name's separators (`/`, `-`, `_`, `.`, `#`) or its ends set apart, in the
 * order they appear, each once. `235-base-branch`, `fix/issue-235` and
 * `fm/entail-235-base-branch` name 235; `v2-docs` and `utf8` name nothing.
 */
export function issueNumbersInBranch(branch: string): number[] {
  const numbers: number[] = [];
  for (const segment of branch.split(/[/_.#-]+/u)) {
    if (!/^[0-9]+$/u.test(segment)) continue;
    const number = Number(segment);
    if (Number.isSafeInteger(number) && number > 0 && !numbers.includes(number)) numbers.push(number);
  }
  return numbers;
}

/**
 * Whether every check in the report has finished. With no named checks and no
 * checks at all, every check has finished.
 */
export function allChecksFinished(report: CheckReport): boolean {
  return report.checks.every((check) => check.status !== "pending");
}

/** Whether every check in the report has passed. */
export function allChecksPassed(report: CheckReport): boolean {
  return report.checks.every((check) => check.status === "passed");
}

/** Whether everything the forge requires before merging has reported at the report's sha. */
export function requiredChecksReported(report: CheckReport): boolean {
  return report.required.every((required) => required.reported);
}

/**
 * The checks as one entry per name, sorted by name, with each name in `named`
 * that has not reported added as a pending check. Two results under one name,
 * such as a GitHub check run and a commit status, count as one check: failed
 * if either failed, else pending if either is pending, else passed.
 */
export function checksByName(reported: readonly Check[], named: readonly string[] = []): Check[] {
  const byName = new Map<string, Check>();
  for (const check of reported) {
    const seen = byName.get(check.name);
    byName.set(check.name, seen ? { ...seen, status: worse(seen.status, check.status), url: seen.url ?? check.url } : check);
  }
  for (const name of named) {
    if (!byName.has(name)) byName.set(name, { name, status: "pending", reported: false, url: null });
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const STATUS_RANK: Record<CheckStatus, number> = { passed: 0, pending: 1, failed: 2 };

function worse(a: CheckStatus, b: CheckStatus): CheckStatus {
  return STATUS_RANK[a] >= STATUS_RANK[b] ? a : b;
}

/**
 * The forge refused a read for its rate limit. Reads wait until
 * {@link RateLimitedError.resetAt} instead of backing off.
 */
export class RateLimitedError extends Error {
  readonly host: string;
  readonly resetAt: Date;

  constructor(host: string, resetAt: Date) {
    super(`${host} is rate limited until ${resetAt.toISOString()}`);
    this.name = "RateLimitedError";
    this.host = host;
    this.resetAt = resetAt;
  }
}

/** The forge was still running a merge when the wait for it ended, so the merge has no outcome yet. */
export class MergePendingError extends Error {
  readonly host: string;
  readonly prNumber: number;

  constructor(host: string, prNumber: number, waitedMs: number) {
    super(`${host} had not finished merging #${prNumber} after ${Math.round(waitedMs / 1000)} seconds`);
    this.name = "MergePendingError";
    this.host = host;
    this.prNumber = prNumber;
  }
}

/** The host's CLI is not logged in, or its login was refused. */
export class ForgeLoggedOutError extends Error {
  readonly host: string;

  constructor(host: string, detail: string) {
    super(`the CLI for ${host} is not logged in: ${detail}`);
    this.name = "ForgeLoggedOutError";
    this.host = host;
  }
}

/**
 * The host's CLI refused its certificate as signed by an authority it does not
 * know, as a private certificate authority's is. The message says so in plain
 * words and gives the steps that make the CLI trust the host.
 */
export class ForgeUntrustedCertificateError extends Error {
  readonly host: string;
  readonly cli: ForgeCli;
  /** The CLI's own error, as it said it. */
  readonly detail: string;

  constructor(host: string, cli: ForgeCli, detail: string) {
    super(untrustedCertificateMessage(host, cli, detail));
    this.name = "ForgeUntrustedCertificateError";
    this.host = host;
    this.cli = cli;
    this.detail = detail;
  }
}

/** The forge answered a request with an error status, or with a body entail cannot read. */
export class ForgeRequestError extends Error {
  readonly host: string;
  readonly status: number;
  readonly method: string;
  readonly path: string;

  constructor(host: string, status: number, method: string, path: string, detail: string) {
    super(`${method} ${path} on ${host} failed with HTTP ${status}: ${detail}`);
    this.name = "ForgeRequestError";
    this.host = host;
    this.status = status;
    this.method = method;
    this.path = path;
  }
}

/**
 * A response was cut off: its connection was dropped before the body ended,
 * as a server, or a proxy in front of it, may do to a long one. It is not a
 * body entail cannot read, so it is told apart from {@link ForgeRequestError};
 * a paged list reads the same items again in smaller pages.
 */
export class ForgeCutOffError extends Error {
  readonly host: string;
  readonly method: string;
  readonly path: string;

  /** `message` says what was cut off and where; the transport's own message names its CLI and the cause it gave. */
  constructor(host: string, method: string, path: string, message: string) {
    super(message);
    this.name = "ForgeCutOffError";
    this.host = host;
    this.method = method;
    this.path = path;
  }
}

/**
 * A response body read as JSON. A body that starts as JSON but does not parse
 * stopped partway through: a cut-off response, thrown as
 * {@link ForgeCutOffError}, rather than a body entail cannot read.
 */
export function parseJson(response: ForgeResponse, host: string, path: string, method: string): unknown {
  try {
    return JSON.parse(response.body);
  } catch {
    if (/^\s*[[{]/.test(response.body)) {
      throw new ForgeCutOffError(
        host,
        method,
        path,
        `${method} ${path} on ${host}: the connection was dropped partway through the response; its JSON stops after ${response.body.length} characters`,
      );
    }
    throw new ForgeRequestError(host, response.status, method, path, "the response body is not JSON");
  }
}

/**
 * The same page of a list asked for in smaller pages: the largest page size
 * that divides the current one, so the items before this page fill whole
 * smaller pages and the new page starts at this one's first item. Null when
 * the path names no page size or it is already one item. The page sizes run
 * 100, 50, 25, 5, 1.
 */
export function smallerPage(path: string): string | null {
  const query = path.indexOf("?");
  if (query < 0) return null;
  const params = new URLSearchParams(path.slice(query + 1));
  const size = Number(params.get("per_page"));
  if (!Number.isSafeInteger(size) || size <= 1) return null;
  const page = params.has("page") ? Number(params.get("page")) : 1;
  if (!Number.isSafeInteger(page) || page < 1) return null;
  let smaller = Math.floor(size / 2);
  while (size % smaller !== 0) smaller--;
  params.set("per_page", String(smaller));
  const first = ((page - 1) * size) / smaller + 1;
  if (params.has("page") || first > 1) params.set("page", String(first));
  return `${path.slice(0, query)}?${params}`;
}
