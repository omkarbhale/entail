import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { ChangeDeduplicator } from "../src/changes.ts";
import { CursorStore } from "../src/cursors.ts";
import {
  checksByName,
  ForgeRequestError,
  type Actor,
  type FileUpdate,
  type Reopen,
  type Blocker,
  type IssueRef,
  type Change,
  type ChangedFile,
  type Check,
  type CheckReport,
  type ForgeComment,
  type Issue,
  type IssueComment,
  type MergeMethod,
  type MergeOutcome,
  type PostedComment,
  type Project,
  type PullRequest,
  type PullRequestState,
  type RepoAccess,
} from "../src/forge/forge.ts";
import type { Verdict } from "../src/judgment.ts";
import { JUDGMENT_KIND } from "../src/judgment.ts";
import { LANDING_KIND, type LandingAnswer } from "../src/landing.ts";
import { VISION_GROWTH_KIND, type VisionGrowthAnswer } from "../src/vision-growth.ts";
import { appendEntry, type GlobalSettings } from "../src/records.ts";
import { ScriptedRunner } from "../src/scripted-runner.ts";
import { runPass, type PassOptions, type PassReport, type WatchForge } from "../src/watch.ts";

export const REPO = "acme/tally";
/** The same project on GitLab, as entail names it. */
export const GITLAB_REPO = "gitlab:acme/tally";
export const OWNER = "Omkar";
export const VISION = "# Vision\n\ntally counts words offline.\nNew features are opt-in.\n";
export const SHA = "a".repeat(40);
/** The default branch's head a PR is diffed against. */
export const BASE = "b".repeat(40);
export const ENROLLED_AT = "2026-11-12T09:00:00.000Z";

const person = (id: number, username: string): Actor => ({ forge: "github", host: "github.com", id, username });
export const REPORTER = person(2002, "reporter");
export const OWNER_ACCOUNT = person(1001, "omkarbhale");

/**
 * A forge in memory that reports changes the way GitHub does: everything
 * after the cursor, an issue again whenever it is updated (a comment on it
 * included), and entail's own comments among them. Made for GitLab, it is
 * gitlab.com's `acme/tally`, with GitLab's words, links and merge rule: the
 * project's own merge method, so it names none.
 */
export class FakeForge implements WatchForge {
  readonly kind: "github" | "gitlab";
  readonly setting: WatchForge["setting"];
  readonly wording: WatchForge["wording"];
  /** The base branch the owner set; null works against `main`, the default branch. */
  baseBranch: string | null = null;
  /** The repo as entail names it. */
  readonly repo: string;
  readonly #web: string;
  readonly issues = new Map<number, Issue>();
  readonly commentsOn = new Map<number, ForgeComment[]>();
  readonly posted: { issue: number; body: string; id: number }[] = [];
  readonly closed: number[] = [];
  readonly reopened: number[] = [];
  readonly #changes: Change[] = [];
  #clock = Date.parse("2026-11-12T10:00:00Z");
  #nextId = 7000;
  readonly pulls = new Map<number, PullRequest>();
  /** The issues each PR closes by the forge's link data. */
  readonly links = new Map<number, number[]>();
  /** The checks reported at each sha; a sha with none reported has finished with no checks. */
  readonly checksAt = new Map<string, Check[]>();
  readonly required: string[] = [];
  readonly filesOf = new Map<number, ChangedFile[]>();
  readonly merges: { pr: number; sha: string; method: MergeMethod | undefined }[] = [];
  readonly closedPulls: number[] = [];
  /** The merge methods the repo allows. */
  methods: MergeMethod[] = ["squash", "merge", "rebase"];
  /** Set to make the forge refuse the next merge with this reason. */
  refuseMerge: string | null = null;
  /** Set to make every read fail, as a forge outage would. */
  down = false;
  /** What the logged-in account may do; set `cannotLabelAndComment` for an account without triage access. */
  repoAccess: RepoAccess = { cannotLabelAndComment: null, mayLackMerge: null };
  /** Set to make every label write fail with this message. */
  refuseLabels: string | null = null;
  /** Each label write, in order: `+entail:go #12` adds, `-entail:ask #12` removes. */
  readonly labelWrites: string[] = [];
  /** The forge's own "blocked by" links of each issue. */
  readonly blocks = new Map<number, IssueRef[]>();
  /** Issues in other repos, by `owner/name#N`, with their state. */
  readonly elsewhere = new Map<string, "open" | "closed">();
  /** Set when the forge keeps no blocking links, as an API without them would. */
  noBlockingLinks = false;
  /** Every blocker-state read, `owner/name#N`, in order. */
  readonly stateReads: string[] = [];

  /** Links `blocker` as blocking `issue`, as GitHub's sidebar does; changes neither issue's update time. */
  block(issue: number, blocker: number | IssueRef): void {
    const ref = typeof blocker === "number" ? { path: REPO, number: blocker } : blocker;
    this.blocks.set(issue, [...(this.blocks.get(issue) ?? []), ref]);
  }

  async blockedBy(number: number): Promise<Blocker[] | null> {
    this.#check();
    if (this.noBlockingLinks) return null;
    const blockers: Blocker[] = [];
    for (const ref of this.blocks.get(number) ?? []) {
      const state = this.#stateOf(ref.path, ref.number);
      if (state !== null) blockers.push({ ...ref, state });
    }
    return blockers;
  }

  async issueState(path: string, number: number): Promise<"open" | "closed" | null> {
    this.#check();
    this.stateReads.push(`${path}#${number}`);
    return this.#stateOf(path, number);
  }

  #stateOf(path: string, number: number): "open" | "closed" | null {
    if (path.toLowerCase() === REPO) return this.issues.get(number)?.state ?? null;
    return this.elsewhere.get(`${path}#${number}`) ?? null;
  }

  constructor(kind: "github" | "gitlab" = "github") {
    this.kind = kind;
    const host = kind === "github" ? "github.com" : "gitlab.com";
    this.setting = { forge: kind, host, path: REPO };
    this.wording = { pullRequest: kind === "github" ? "pull request" : "merge request" };
    this.repo = kind === "github" ? REPO : GITLAB_REPO;
    this.#web = `https://${host}/${REPO}${kind === "github" ? "" : "/-"}`;
  }

  tick(): string {
    this.#clock += 60_000;
    return new Date(this.#clock).toISOString();
  }

  /** Files an issue; `createdAt` before the enrollment makes it an old issue. */
  file(number: number, title: string, body = "", options: { createdAt?: string; author?: Actor } = {}): Issue {
    const at = this.tick();
    const issue: Issue = {
      id: 9000 + number,
      number,
      title,
      body,
      state: "open",
      author: options.author ?? REPORTER,
      labels: [],
      createdAt: options.createdAt ?? at,
      updatedAt: at,
      url: `${this.#web}/issues/${number}`,
    };
    this.issues.set(number, issue);
    this.#changes.push({ kind: "issue", id: issue.id, updatedAt: at, issue: { ...issue } });
    return issue;
  }

  edit(number: number, change: { title?: string; body?: string; state?: "open" | "closed" }): void {
    const issue = this.issues.get(number)!;
    Object.assign(issue, change, { updatedAt: this.tick() });
    this.#changes.push({ kind: "issue", id: issue.id, updatedAt: issue.updatedAt, issue: { ...issue } });
  }

  comment(number: number, body: string, author: Actor = REPORTER): IssueComment {
    const at = this.tick();
    const id = this.#nextId++;
    const comment: IssueComment = { id, issueNumber: number, body, author, createdAt: at, updatedAt: at, url: this.kind === "github" ? `${this.#web}/issues/${number}#issuecomment-${id}` : `${this.#web}/issues/${number}#note_${id}` };
    this.commentsOn.set(number, [...(this.commentsOn.get(number) ?? []), { id, body, author, createdAt: at, url: comment.url }]);
    this.#changes.push({ kind: "issue-comment", id, updatedAt: at, comment });
    const issue = this.issues.get(number);
    if (issue) {
      issue.updatedAt = at;
      this.#changes.push({ kind: "issue", id: issue.id, updatedAt: at, issue: { ...issue } });
    }
    return comment;
  }

  /** Opens a PR from `head` that closes `closes` by the forge's link data. */
  openPull(number: number, title: string, options: { head: string; closes?: number[]; body?: string; draft?: boolean; files?: ChangedFile[]; base?: string; branch?: string } ): PullRequest {
    const at = this.tick();
    const pull: PullRequest = {
      id: 8000 + number,
      number,
      title,
      body: options.body ?? "",
      state: "open",
      draft: options.draft ?? false,
      mergeable: null,
      conflicts: null,
      headSha: options.head,
      baseBranch: options.base ?? "main",
      headBranch: options.branch ?? `topic-${number}`,
      author: REPORTER,
      createdAt: at,
      updatedAt: at,
      url: `${this.#web}/${this.kind === "github" ? "pull" : "merge_requests"}/${number}`,
    };
    this.pulls.set(number, pull);
    this.links.set(number, options.closes ?? []);
    this.filesOf.set(number, options.files ?? [{ path: "src/count.ts", status: "modified", previousPath: null, additions: 10, deletions: 2 }]);
    this.#changes.push({ kind: "pull-request", id: pull.id, updatedAt: at, pullRequest: { ...pull } });
    return pull;
  }

  /** Changes a PR: a push moves its head; a state closes or merges it outside entail. */
  editPull(number: number, change: Partial<Pick<PullRequest, "headSha" | "state" | "draft" | "title">>): void {
    const pull = this.pulls.get(number)!;
    Object.assign(pull, change, { updatedAt: this.tick() });
    this.#changes.push({ kind: "pull-request", id: pull.id, updatedAt: pull.updatedAt, pullRequest: { ...pull } });
  }

  /** Reports checks at a sha. */
  report(sha: string, ...checks: [name: string, status: Check["status"]][]): void {
    this.checksAt.set(sha, checks.map(([name, status]) => ({ name, status, reported: true, url: null })));
  }

  async pullRequest(number: number): Promise<PullRequest> {
    this.#check();
    const pull = this.pulls.get(number);
    if (pull === undefined) throw new Error(`no PR #${number}`);
    return { ...pull };
  }

  async openPullRequests(): Promise<PullRequest[]> {
    this.#check();
    const base = this.baseBranch ?? "main";
    return [...this.pulls.values()].filter((pull) => pull.state === "open" && pull.baseBranch === base).map((pull) => ({ ...pull }));
  }

  async linkedIssues(number: number): Promise<number[]> {
    this.#check();
    return [...(this.links.get(number) ?? [])];
  }

  async checks(_number: number, sha: string, named: readonly string[]): Promise<CheckReport> {
    this.#check();
    const reported = this.checksAt.get(sha) ?? [];
    return { sha, checks: checksByName(reported, named), required: this.required.map((name) => ({ name, reported: reported.some((check) => check.name === name) })) };
  }

  async pullRequestFiles(number: number): Promise<ChangedFile[]> {
    this.#check();
    return [...(this.filesOf.get(number) ?? [])];
  }

  async mergeMethods(): Promise<MergeMethod[] | null> {
    this.#check();
    return this.kind === "github" ? [...this.methods] : null;
  }

  async merge(number: number, sha: string, method?: MergeMethod): Promise<MergeOutcome> {
    this.#check();
    const pull = this.pulls.get(number)!;
    if (this.refuseMerge !== null) {
      const refusal = this.refuseMerge;
      this.refuseMerge = null;
      return { merged: false, refusal };
    }
    if (pull.headSha !== sha) return { merged: false, refusal: "Head branch was modified" };
    this.merges.push({ pr: number, sha, method });
    this.editPull(number, { state: "merged" });
    return { merged: true, mergeCommitSha: "f".repeat(40) };
  }

  async pullRequestState(number: number): Promise<PullRequestState> {
    this.#check();
    const pull = this.pulls.get(number)!;
    return { state: pull.state, headSha: pull.headSha, mergeCommitSha: pull.state === "merged" ? "f".repeat(40) : null };
  }

  async closePullRequest(number: number): Promise<void> {
    this.#check();
    this.closedPulls.push(number);
    this.editPull(number, { state: "closed" });
  }

  /** VISION.md on the base branch as the forge holds it; null when the repo has none. */
  visionFile: string | null = VISION;
  /** Every commit entail made to a file on the base branch, in order. */
  readonly fileCommits: { path: string; content: string; message: string; commit: string }[] = [];
  /** Set to make the forge refuse the next file commit with this message, as a protected branch does. */
  refuseFileCommit: string | null = null;
  /** Set to make the next file commit land and then fail, as when entail stops before it records the commit. */
  failAfterFileCommit = false;

  async updateFile(path: string, change: (current: string | null) => string | null, message: string): Promise<FileUpdate> {
    this.#check();
    const next = change(this.visionFile);
    if (next === null || next === this.visionFile) return { changed: false };
    if (this.refuseFileCommit !== null) {
      const refusal = this.refuseFileCommit;
      this.refuseFileCommit = null;
      throw new ForgeRequestError(this.setting.host, 403, "PUT", path, refusal);
    }
    const commit = (this.fileCommits.length + 1).toString(16).padStart(40, "c");
    this.visionFile = next;
    this.fileCommits.push({ path, content: next, message, commit });
    if (this.failAfterFileCommit) {
      this.failAfterFileCommit = false;
      throw new ForgeRequestError(this.setting.host, 500, "PUT", path, "the connection dropped after the commit");
    }
    return { changed: true, commit, branch: this.baseBranch ?? "main" };
  }

  async commitsTouching(_path: string): Promise<{ commit: string; message: string }[]> {
    this.#check();
    return this.fileCommits.map(({ commit, message }) => ({ commit, message })).reverse();
  }

  async project(): Promise<Project> {
    this.#check();
    return { forge: this.kind, host: this.setting.host, id: 77, path: REPO, defaultBranch: "main", baseBranch: this.baseBranch ?? "main" };
  }

  async changesSince(cursor: string | null) {
    this.#check();
    const from = cursor === null ? 0 : Number(cursor);
    return { changes: this.#changes.slice(from), cursor: String(this.#changes.length) };
  }

  async issue(number: number): Promise<Issue | null> {
    this.#check();
    const issue = this.issues.get(number);
    return issue === undefined ? null : { ...issue };
  }

  async comments(_target: "issue" | "pr", number: number): Promise<ForgeComment[]> {
    this.#check();
    return [...(this.commentsOn.get(number) ?? [])];
  }

  async postComment(_target: "issue" | "pr", number: number, body: string): Promise<PostedComment> {
    this.#check();
    const comment = this.comment(number, body, OWNER_ACCOUNT);
    this.posted.push({ issue: number, body, id: comment.id });
    return { id: comment.id, url: comment.url };
  }

  async access(): Promise<RepoAccess> {
    this.#check();
    return { ...this.repoAccess };
  }

  async addLabel(number: number, label: string): Promise<void> {
    this.#check();
    if (this.refuseLabels !== null) throw new Error(this.refuseLabels);
    const issue = this.issues.get(number)!;
    this.labelWrites.push(`+${label} #${number}`);
    if (!issue.labels.includes(label)) issue.labels = [...issue.labels, label];
  }

  async removeLabel(number: number, label: string): Promise<void> {
    this.#check();
    if (this.refuseLabels !== null) throw new Error(this.refuseLabels);
    const issue = this.issues.get(number)!;
    this.labelWrites.push(`-${label} #${number}`);
    issue.labels = issue.labels.filter((one) => one !== label);
  }

  /** The labels an issue carries now. */
  labelsOn(number: number): string[] {
    return [...this.issues.get(number)!.labels];
  }

  /** Every issue entail filed, in order: title, body and labels. */
  readonly createdIssues: { number: number; title: string; body: string; labels: readonly string[] }[] = [];
  /** Set to make the next issue filing fail with this message. */
  refuseCreate: string | null = null;

  async createIssue(title: string, body: string, labels: readonly string[]): Promise<Issue> {
    this.#check();
    if (this.refuseCreate !== null) {
      const refusal = this.refuseCreate;
      this.refuseCreate = null;
      throw new Error(refusal);
    }
    const number = Math.max(0, ...this.issues.keys()) + 1;
    const issue = this.file(number, title, body, { author: OWNER_ACCOUNT });
    issue.labels = [...labels];
    this.createdIssues.push({ number, title, body, labels });
    return { ...issue };
  }

  async openIssues(): Promise<Issue[]> {
    this.#check();
    return [...this.issues.values()].filter((issue) => issue.state === "open").map((issue) => ({ ...issue }));
  }

  async closeIssue(number: number): Promise<void> {
    this.#check();
    this.closed.push(number);
    this.edit(number, { state: "closed" });
  }

  /** Who the forge says reopened each issue last. */
  readonly reopeners = new Map<number, { event: number; actor: Actor | null }>();
  #reopenEvents = 0;

  /** Someone reopens an issue on the forge, as the forge's own record names them (`null`: it names no one). */
  reopen(number: number, by: Actor | null): void {
    this.reopeners.set(number, { event: ++this.#reopenEvents, actor: by });
    this.edit(number, { state: "open" });
  }

  async reopenedBy(number: number): Promise<Reopen | null> {
    this.#check();
    return this.reopeners.get(number) ?? null;
  }

  /** The accounts, by id, the forge reports as having no write access; every other account has it. */
  readonly outsiders = new Set<number>();

  async hasWriteAccess(actor: Actor): Promise<boolean> {
    this.#check();
    return !this.outsiders.has(actor.id);
  }

  /** The account the owner's CLI is logged in as. */
  async currentActor(): Promise<Actor | null> {
    return this.account(OWNER_ACCOUNT.id, OWNER_ACCOUNT.username);
  }

  /** An account on this forge. */
  account(id: number, username: string): Actor {
    return { forge: this.kind, host: this.setting.host, id, username };
  }

  async reopenIssue(number: number): Promise<void> {
    this.#check();
    this.reopened.push(number);
    this.edit(number, { state: "open" });
  }

  #check(): void {
    if (this.down) throw new Error("the forge is down");
  }
}

export function verdict(overrides: Partial<Verdict> = {}): Verdict {
  return {
    call: "go",
    reason: "Counting words in more places makes tally more useful.",
    rests_on: { vision_lines: [], cases: [] },
    hard_to_undo: false,
    too_large_for_one_pr: false,
    large_because: "",
    criteria: [],
    question: null,
    question_kind: "",
    ...overrides,
  };
}

/** A landing answer that merges: the problem solved, every criterion met, nothing beyond. */
export function landingAnswer(overrides: Partial<LandingAnswer> = {}): LandingAnswer {
  return {
    call: "merge",
    reason: "It reads standard input as the issue asks, and meets its criterion.",
    solves: { solved: true, evidence: "src/count.ts reads stdin when no file is given." },
    criteria: [],
    beyond: [],
    needs_to_change: [],
    product_call: false,
    question: null,
    rests_on: { vision_lines: [], cases: [] },
    ...overrides,
  };
}

/** The weighing of an answer that settles its own ticket and adds nothing to the vision. */
export const NO_GROWTH: VisionGrowthAnswer = { general: false, line: "", heading: null, reason: "The answer rules on this ticket only." };

export interface Harness {
  dataDirectory: string;
  /** The repo as entail names it: `acme/tally`, or `gitlab:acme/tally` on GitLab. */
  repo: string;
  forge: FakeForge;
  runner: ScriptedRunner;
  printed: string[];
  /** Scripts the next judgment on an issue. */
  script(issue: number, ...verdicts: (Verdict | "fail")[]): void;
  /** Scripts the next landing judgment on a PR. */
  scriptLanding(pr: number, ...answers: (LandingAnswer | "fail")[]): void;
  /** Scripts the next weighing of a board answer on an issue or PR for the vision. Unscripted, an answer adds nothing. */
  scriptGrowth(number: number, ...answers: (VisionGrowthAnswer | "fail")[]): void;
  /** The PR heads the landing judgment read, in order. */
  prReads: { pr: number; head: string }[];
  pass(overrides?: Partial<PassOptions>): Promise<PassReport>;
  options(overrides?: Partial<PassOptions>): PassOptions;
}

export function harness(t: TestContext, options: { confirm?: boolean; settings?: Partial<GlobalSettings>; pins?: string[]; definesCI?: boolean; noVision?: boolean; forge?: "github" | "gitlab" } = {}): Harness {
  const dataDirectory = mkdtempSync(join(tmpdir(), "entail-watch-"));
  t.after(() => rmSync(dataDirectory, { recursive: true, force: true }));
  const forge = new FakeForge(options.forge);
  const { repo } = forge;
  appendEntry(dataDirectory, repo, { type: "enrolled", by: OWNER, since: ENROLLED_AT, confirm: options.confirm ?? true }, new Date(ENROLLED_AT));
  const runner = new ScriptedRunner().fallback(VISION_GROWTH_KIND, { output: NO_GROWTH, facts: { estimatedCostUsd: 0.01 } });
  const printed: string[] = [];
  const cursors = new CursorStore(dataDirectory);
  const seen = new Map<string, ChangeDeduplicator>();
  const settings: GlobalSettings = { owner: OWNER, model: "claude-opus-5-5", effort: "low", ...options.settings };
  const prReads: { pr: number; head: string }[] = [];
  const build = (overrides: Partial<PassOptions> = {}): PassOptions => ({
    dataDirectory,
    owner: OWNER,
    settings,
    forgeFor: () => forge,
    reader: async () => ({ checkout: "/checkout", sha: SHA, vision: { text: VISION, commit: SHA }, pins: [] }),
    prReader: async (_repo, _forge, pr, head) => {
      prReads.push({ pr, head });
      return { checkout: `/checkouts/${head}`, head, base: BASE, diff: `diff --git a/src/count.ts b/src/count.ts\n+// head ${head}\n`, vision: options.noVision ? null : { text: VISION, commit: BASE }, pins: options.pins ?? [], committedAt: forge.pulls.get(pr)?.updatedAt ?? ENROLLED_AT, definesCI: options.definesCI ?? false, release: async () => {} };
    },
    runner,
    cursors,
    seen,
    book: async () => [],
    landingBook: async () => [],
    log: null,
    dryRun: false,
    print: (text) => printed.push(text),
    ...overrides,
  });
  return {
    dataDirectory,
    repo,
    forge,
    runner,
    printed,
    prReads,
    scriptLanding(pr, ...answers) {
      runner.script(
        LANDING_KIND,
        `${repo}#${pr}`,
        ...answers.map((a) => (a === "fail" ? { failure: { kind: "error" as const, message: "the run broke" } } : { output: a, facts: { estimatedCostUsd: 0.07 } })),
      );
    },
    scriptGrowth(number, ...answers) {
      runner.script(
        VISION_GROWTH_KIND,
        `${repo}#${number}`,
        ...answers.map((a) => (a === "fail" ? { failure: { kind: "error" as const, message: "the run broke" } } : { output: a, facts: { estimatedCostUsd: 0.02 } })),
      );
    },
    script(issue, ...verdicts) {
      runner.script(
        JUDGMENT_KIND,
        `${repo}#${issue}`,
        ...verdicts.map((v) => (v === "fail" ? { failure: { kind: "error" as const, message: "the run broke" } } : { output: v, facts: { estimatedCostUsd: 0.05 } })),
      );
    },
    pass: (overrides) => runPass(build(overrides)),
    options: build,
  };
}
