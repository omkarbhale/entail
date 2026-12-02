import { readFileSync } from "node:fs";
import type {
  ActionView,
  BlockedView,
  CallView,
  RulingView,
  FailingView,
  HeldView,
  LogFilter,
  LogPage,
  LogRow,
  PullRequestView,
  RepoView,
  StalledView,
  DriftCheckView,
  SuggestingView,
  SuggestionRunView,
  TrailStep,
  WaitingResponse,
} from "./api-types.ts";
import { caseSlug, LANDING_CALLS, landingCaseSlug, OWNER_CALLS, type Case, type LandingCase, type LandingOwnerCall, type OwnerCall } from "./case-book.ts";
import { refsText, refText } from "./blockers.ts";
import { ciGreen } from "./landing.ts";
import { outcomeWords, scopeOf, type Ruling } from "./judgment.ts";
import { DEFAULT_DRIFT_EVERY_DAYS, driftDueAt, MAX_DRIFT_EVERY_DAYS } from "./drift.ts";
import { isBranchName } from "./git.ts";
import { EFFORTS, type Effort } from "./model-runner.ts";
import { issueParts, pickParts, type AnswerParts } from "./parts.ts";
import { addPin, normalizePin, parsePins, pinsFile, removePin } from "./pins.ts";
import {
  appendEntry,
  callStatuses,
  criteriaOf,
  goScope,
  heldActions,
  isOwnerAction,
  heldIssues,
  labelProblem,
  landingStatuses,
  latestCalls,
  latestLandings,
  stalledLandings,
  loggedRepos,
  sameName,
  byCollaborator,
  readLog,
  repoState,
  standingActions,
  type AnsweredEntry,
  type CallEntry,
  type LandingEntry,
  type PrActedEntry,
  type CallStatus,
  type ConfirmedEntry,
  type Entry,
  type GlobalSettings,
  type OverriddenEntry,
  type OwnerAction,
  type RecheckedEntry,
  type ReopenedEntry,
  type RepoState,
  type UndoneEntry,
  type VisionConsideredEntry,
  type VisionGrownEntry,
  type VisionSeenEntry,
} from "./records.ts";
import { blobUrl, canonicalRepo, forgeTitle, issueUrl, repoSetting } from "./repo-ref.ts";
import { collapseWhitespace, splitVisionLines } from "./vision.ts";

export type { CallView, PullRequestView } from "./api-types.ts";

/**
 * The owner's side: what waits on them, the log, the repos and their
 * settings, and the owner's three answers to a call (confirm it, override it
 * with a reason, answer its question). Both the board's API and the CLI come
 * through here. Every owner action is appended to the repo's log under the
 * owner's name at once. On the board it is held for a short window in which
 * the owner can undo it; once the window closes, entail writes it to the
 * owner's case book and acts on the forge for it (see `src/watch.ts`).
 */

/** How long an action taken on the board can be undone before entail acts on it. */
export const HOLD_MS = 10_000;

/** An owner's request entail cannot carry out, with the HTTP status it answers to. */
export class OwnerError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 502;
  /** More for the board to read than the message, sent with it in the answer. */
  readonly extra: Record<string, unknown>;
  constructor(status: 400 | 403 | 404 | 409 | 502, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "OwnerError";
    this.status = status;
    this.extra = extra;
  }
}

/** The repo as the owner named it, checked and lower-cased the way its log is kept. */
export function repoName(text: string): string {
  const repo = canonicalRepo(text);
  if (repo === null) throw new OwnerError(400, `not a repo: ${text} (expected owner/name, or github://host/owner/name for a GitHub Enterprise Server, or gitlab:group/name for GitLab, or gitlab://host/group/name for a self-hosted GitLab; for a self-hosted GitLab or GitHub Enterprise Server, put gitlab: or github: before its address)`);
  return repo;
}

// Repos and settings.

export interface EnrollOptions {
  /** Whether the repo starts in confirm mode; it does unless the owner says otherwise. */
  confirm?: boolean;
  /** Judge issues filed from this time on; now by default. */
  since?: Date;
}

export function enroll(dataDirectory: string, repoText: string, by: string, options: EnrollOptions = {}, now = new Date()): RepoState {
  const repo = repoName(repoText);
  if (repoState(repo, readLog(dataDirectory, repo)).enrolled) throw new OwnerError(409, `${repo} is already enrolled`);
  appendEntry(dataDirectory, repo, { type: "enrolled", by, since: (options.since ?? now).toISOString(), confirm: options.confirm ?? true }, now);
  return repoState(repo, readLog(dataDirectory, repo));
}

export function unenroll(dataDirectory: string, repoText: string, by: string, now = new Date()): RepoState {
  const repo = repoName(repoText);
  if (!repoState(repo, readLog(dataDirectory, repo)).enrolled) throw new OwnerError(404, `${repo} is not enrolled`);
  appendEntry(dataDirectory, repo, { type: "unenrolled", by }, now);
  return repoState(repo, readLog(dataDirectory, repo));
}

/**
 * Asks entail to judge the issues that were open when the repo was enrolled,
 * which it otherwise judges only once they are edited or mentioned.
 */
export function askBacklog(dataDirectory: string, repoText: string, by: string, issues: readonly number[], now = new Date()): number[] {
  const repo = repoName(repoText);
  const entries = readLog(dataDirectory, repo);
  if (!repoState(repo, entries).enrolled) throw new OwnerError(404, `${repo} is not enrolled`);
  const judged = latestCalls(entries);
  const wanted = [...new Set(issues)].filter((issue) => Number.isSafeInteger(issue) && issue > 0 && !judged.has(issue)).sort((a, b) => a - b);
  appendEntry(dataDirectory, repo, { type: "backlog", by, issues: wanted }, now);
  return wanted;
}

export interface RepoSettingsChange {
  confirm?: boolean;
  /** A model name, or null for the default. */
  model?: string | null;
  /** An effort level, or null for the default. */
  effort?: Effort | null;
  /** A branch name, or null for the forge's default branch. */
  baseBranch?: string | null;
  /** A topic to add to the repo's pins, and one to take out; the pins file itself is the setting. */
  pin?: string;
  unpin?: string;
  /** Whether merged work is checked against the vision on a schedule. */
  drift?: boolean;
  /** How often that check runs, in whole days, or null for the default. */
  driftEveryDays?: number | null;
  /** Whether an outsider's issue waits for the owner's confirmation and an outsider's `/entail` comment is ignored. */
  outsiderGate?: boolean;
  /** The generic criteria every PR in the repo must meet; empty or null clears them. */
  genericCriteria?: string[];
  /** A collaborator to allow to answer board items for the repo, and one to take the permission from, by name. Only the owner changes these. */
  allow?: string;
  disallow?: string;
}

/** A collaborator's name as it is kept and shown: one line of words, trimmed, with runs of whitespace as single spaces. */
export function collaboratorName(text: unknown, key = "a collaborator"): string {
  const name = typeof text === "string" ? text.trim().replace(/\s+/gu, " ") : "";
  if (name === "" || name.length > 80 || /[\p{Cc}]/u.test(name) || /^[/#]/u.test(name)) throw new OwnerError(400, `${key} is a name on one line, at most 80 characters, not starting with / or #`);
  return name;
}

/** The most generic criteria a repo can have, and the longest one. */
export const GENERIC_CRITERIA_LIMIT = { count: 20, length: 500 } as const;

/** Checks a settings change as it arrives from the board or the command line. */
export function checkSettingsChange(change: Record<string, unknown>): RepoSettingsChange {
  const checked: RepoSettingsChange = {};
  for (const key of Object.keys(change)) {
    if (!["confirm", "model", "effort", "baseBranch", "pin", "unpin", "drift", "driftEveryDays", "outsiderGate", "genericCriteria", "allow", "disallow"].includes(key)) throw new OwnerError(400, `no setting named ${key}`);
  }
  if (change.confirm !== undefined) {
    if (typeof change.confirm !== "boolean") throw new OwnerError(400, "confirm is true or false");
    checked.confirm = change.confirm;
  }
  if (change.model !== undefined) {
    if (change.model !== null && (typeof change.model !== "string" || !/^[\w.:-]+$/u.test(change.model))) throw new OwnerError(400, "model is a model name, or null for the default");
    checked.model = change.model as string | null;
  }
  if (change.effort !== undefined) {
    if (change.effort !== null && !(EFFORTS as readonly unknown[]).includes(change.effort)) throw new OwnerError(400, `effort is one of ${EFFORTS.join(", ")}, or null for the default`);
    checked.effort = change.effort as Effort | null;
  }
  if (change.baseBranch !== undefined) {
    const branch = typeof change.baseBranch === "string" ? change.baseBranch.trim() : change.baseBranch;
    if (branch !== null && (typeof branch !== "string" || !isBranchName(branch))) throw new OwnerError(400, "baseBranch is a branch name, or null for the forge's default branch");
    checked.baseBranch = branch as string | null;
  }
  for (const key of ["pin", "unpin"] as const) {
    if (change[key] === undefined) continue;
    const topic = typeof change[key] === "string" ? normalizePin(change[key]) : null;
    if (topic === null) throw new OwnerError(400, `${key} is one topic on one line, not starting with #`);
    checked[key] = topic;
  }
  if (change.drift !== undefined) {
    if (typeof change.drift !== "boolean") throw new OwnerError(400, "drift is true or false");
    checked.drift = change.drift;
  }
  if (change.outsiderGate !== undefined) {
    if (typeof change.outsiderGate !== "boolean") throw new OwnerError(400, "outsiderGate is true or false");
    checked.outsiderGate = change.outsiderGate;
  }
  if (change.driftEveryDays !== undefined) {
    const days = change.driftEveryDays;
    if (days !== null && (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1 || days > MAX_DRIFT_EVERY_DAYS)) {
      throw new OwnerError(400, `driftEveryDays is a whole number of days from 1 to ${MAX_DRIFT_EVERY_DAYS}, or null for the default (${DEFAULT_DRIFT_EVERY_DAYS})`);
    }
    checked.driftEveryDays = days;
  }
  if (change.genericCriteria !== undefined) {
    const list = change.genericCriteria === null ? [] : change.genericCriteria;
    const problem = `genericCriteria is a list of up to ${GENERIC_CRITERIA_LIMIT.count} criteria of up to ${GENERIC_CRITERIA_LIMIT.length} characters each, or null for none`;
    if (!Array.isArray(list) || list.length > GENERIC_CRITERIA_LIMIT.count || list.some((item) => typeof item !== "string")) throw new OwnerError(400, problem);
    const texts = (list as string[]).map((item) => item.replace(/\s+/gu, " ").trim());
    if (texts.some((item) => item === "" || item.length > GENERIC_CRITERIA_LIMIT.length)) throw new OwnerError(400, problem);
    checked.genericCriteria = [...new Set(texts)];
  }
  for (const key of ["allow", "disallow"] as const) {
    if (change[key] !== undefined) checked[key] = collaboratorName(change[key], key);
  }
  return checked;
}

export function changeRepoSettings(dataDirectory: string, repoText: string, by: string, change: RepoSettingsChange, now = new Date()): RepoState {
  const repo = repoName(repoText);
  const state = repoState(repo, readLog(dataDirectory, repo));
  if (!state.enrolled) throw new OwnerError(404, `${repo} is not enrolled`);
  const changed: RepoSettingsChange = {};
  if (change.confirm !== undefined && change.confirm !== state.confirm) changed.confirm = change.confirm;
  if (change.model !== undefined && change.model !== state.model) changed.model = change.model;
  if (change.effort !== undefined && change.effort !== state.effort) changed.effort = change.effort;
  if (change.baseBranch !== undefined && change.baseBranch !== state.baseBranch) changed.baseBranch = change.baseBranch;
  if (change.drift !== undefined && change.drift !== state.drift) changed.drift = change.drift;
  if (change.driftEveryDays !== undefined && change.driftEveryDays !== state.driftEveryDays) changed.driftEveryDays = change.driftEveryDays;
  if (change.outsiderGate !== undefined && change.outsiderGate !== state.outsiderGate) changed.outsiderGate = change.outsiderGate;
  // The pins file is the one record of the pins, edited by hand as well; a topic
  // already (or no longer) in it changes nothing and is not logged.
  const pins: { pinned?: string; unpinned?: string } = {};
  const setting = repoSetting(repo);
  if (change.unpin !== undefined && removePin(dataDirectory, setting, change.unpin)) pins.unpinned = change.unpin;
  if (change.pin !== undefined && addPin(dataDirectory, setting, change.pin)) pins.pinned = change.pin;
  if (change.genericCriteria !== undefined) {
    const criteria = change.genericCriteria;
    if (criteria.length !== state.genericCriteria.length || criteria.some((item, index) => item !== state.genericCriteria[index])) changed.genericCriteria = criteria;
  }
  // Only the owner allows a collaborator or takes the permission back: `by` is the owner's name here, and a collaborator never reaches this.
  const access: { allowed?: string; disallowed?: string } = {};
  if (change.disallow !== undefined) {
    const held = state.collaborators.find((name) => sameName(name, change.disallow!));
    if (held !== undefined) access.disallowed = held;
  }
  if (change.allow !== undefined) {
    if (sameName(change.allow, by)) throw new OwnerError(400, `${change.allow} is the owner's own name: a collaborator's answers are kept apart from the owner's, so a collaborator needs a name of their own`);
    if (!state.collaborators.some((name) => sameName(name, change.allow!)) || access.disallowed !== undefined) access.allowed = change.allow;
  }
  if (Object.keys(changed).length + Object.keys(pins).length + Object.keys(access).length > 0) appendEntry(dataDirectory, repo, { type: "settings", by, ...changed, ...pins, ...access }, now);
  if (access.disallowed !== undefined && access.allowed === undefined) {
    const log = readLog(dataDirectory, repo);
    for (const action of standingActions(log).values()) {
      if (byCollaborator(action) && sameName(action.by, access.disallowed) && !actedOn(log, action)) {
        appendEntry(dataDirectory, repo, { type: "undone", by, action: action.id, reason: `${action.by} is no longer allowed to answer board items for ${repo}` }, now);
      }
    }
  }
  return repoState(repo, readLog(dataDirectory, repo));
}

/** The model and effort a repo's calls are made with. */
export function runSettings(state: RepoState, settings: GlobalSettings): { model: string; effort: Effort } {
  return { model: state.model ?? settings.model, effort: state.effort ?? settings.effort };
}

/** How many calls the owner must have checked, and how many of them confirmed, before the board suggests confirm mode off. */
export const CONFIRM_OFF_AFTER = { checked: 5, agreement: 0.8 } as const;

export interface RepoViewOptions {
  /** Every repo with a log, enrolled or not. */
  all?: boolean;
  /** When each repo was last checked in this run. */
  checkedAt?: (repo: string) => string | null;
  /** Whether each repo's checks are failing in this run, and why. */
  failing?: (repo: string) => FailingView | null;
  /** The suggestion run in flight for each repo in this process, if one is. */
  suggesting?: (repo: string) => { since: string; model: string; effort: Effort; resuming?: true } | null;
}

/** A repo's suggestion run as its card shows it: the one in flight, else how the last one in the log ended. */
export function suggestingView(entries: readonly Entry[], running: { since: string; model: string; effort: Effort; resuming?: true } | null): SuggestingView | null {
  if (running !== null) return { state: "running", since: running.since, model: running.model, effort: running.effort, resuming: running.resuming === true };
  const last = entries.findLast((entry) => entry.type === "suggested" || entry.type === "suggest-failed");
  if (last === undefined) return null;
  if (last.type === "suggest-failed") return { state: "failed", at: last.at, reason: last.reason };
  if (last.type !== "suggested") return null;
  const filed = new Set(entries.flatMap((entry) => (entry.type === "suggestion-filed" && entry.for === last.id ? [entry.index] : [])));
  return { state: "done", at: last.at, run: last.id, suggested: last.suggestions.length, filed: filed.size };
}

/** A repo's drift check as its card shows it: when the next one is due, and how the last one ended; null while the check is off and none was ever made. */
export function driftView(entries: readonly Entry[]): DriftCheckView | null {
  const state = repoState("", entries);
  const last = entries.findLast((entry) => entry.type === "drift-checked" || entry.type === "drift-failed");
  if (last === undefined) return state.drift ? { nextAt: driftDueAt(entries)?.toISOString() ?? null, last: null } : null;
  const nextAt = driftDueAt(entries)?.toISOString() ?? null;
  if (last.type === "drift-failed") return { nextAt, last: { state: "failed", at: last.at, reason: last.reason } };
  if (last.type !== "drift-checked") return null;
  const filed = new Set(entries.flatMap((entry) => (entry.type === "drift-filed" && entry.for === last.id ? [entry.index] : [])));
  return { nextAt, last: { state: "done", at: last.at, commits: last.commits, found: last.findings.length, filed: filed.size, skipped: last.skipped } };
}

/** Every suggestion run in a repo's log, oldest first, with the issues its suggestions were filed as. */
export function suggestionRunViews(repo: string, entries: readonly Entry[], dayOf: (iso: string) => string = (iso) => iso.slice(0, 10)): SuggestionRunView[] {
  const issues = new Map<string, { number: number; url: string }>();
  for (const entry of entries) if (entry.type === "suggestion-filed") issues.set(`${entry.for}.${entry.index}`, entry.issue);
  return entries.flatMap((entry): SuggestionRunView[] => {
    const base = { id: entry.id, repo, day: dayOf(entry.at), at: entry.at };
    if (entry.type === "suggest-failed") {
      return [{ ...base, by: entry.by, model: entry.model, effort: entry.effort, costUsd: null, sha: null, suggestions: [], leftOut: [], failed: entry.reason }];
    }
    if (entry.type !== "suggested") return [];
    return [
      {
        ...base,
        by: entry.by,
        model: entry.model,
        effort: entry.effort,
        costUsd: entry.costUsd,
        sha: entry.sha,
        suggestions: entry.suggestions.map((suggestion, index) => ({ title: suggestion.title, size: suggestion.size, visionLines: suggestion.visionLines, issue: issues.get(`${entry.id}.${index}`) ?? null })),
        leftOut: entry.leftOut,
        failed: null,
      },
    ];
  });
}

export function stalledViews(entries: readonly Entry[]): StalledView[] {
  return stalledLandings(entries).map((stalled) => ({
    ...stalled,
    line: `PR #${stalled.pr} judged ${stalled.attempts} times without an answer: ${stalled.reason}; judged again on the next push`,
  }));
}

/** The issues entail holds back in a repo, each on its open blockers. */
export function blockedViews(repo: string, entries: readonly Entry[]): BlockedView[] {
  return [...heldIssues(entries).values()]
    .sort((a, b) => a.issue.number - b.issue.number)
    .map((hold) => ({ issue: hold.issue.number, url: hold.issue.url, title: hold.issue.title, blockers: hold.blockers.map((ref) => refText(ref, repo)), since: hold.at }));
}

export function repoViews(dataDirectory: string, settings: GlobalSettings, options: RepoViewOptions = {}): RepoView[] {
  return loggedRepos(dataDirectory).flatMap((repo) => {
    const entries = readLog(dataDirectory, repo);
    const state = repoState(repo, entries);
    if (!state.enrolled && options.all !== true) return [];
    const statuses = [...callStatuses(entries).values(), ...landingStatuses(entries).values()];
    // Only confirmations and overrides count toward agreement; answers to questions do not.
    const checked = statuses.filter((status) => status.status === "confirmed" || status.status === "overridden").length;
    const agreed = statuses.filter((status) => status.status === "confirmed").length;
    const lastVision = entries.findLast((entry): entry is CallEntry | LandingEntry => (entry.type === "call" || entry.type === "landing") && entry.vision !== null)?.vision ?? null;
    const file = pinsFile(dataDirectory, repoSetting(repo));
    return [
      {
        ...state,
        uses: runSettings(state, settings),
        calls: entries.filter((entry) => (entry.type === "call" && entry.owner === null && entry.trigger !== "landing" && entry.trigger !== "owner-reopen") || entry.type === "landing").length,
        waiting: statuses.filter((status) => status.status === "waiting").length,
        checked,
        agreed,
        suggestConfirmOff: state.confirm && checked >= CONFIRM_OFF_AFTER.checked && agreed / checked >= CONFIRM_OFF_AFTER.agreement,
        vision: lastVision === null ? null : { commit: lastVision.commit, url: blobUrl(repo, lastVision.commit, "VISION.md") },
        pins: { file, topics: readPinsNow(file) },
        checkedAt: options.checkedAt?.(repo) ?? null,
        failing: options.failing?.(repo) ?? null,
        stalled: stalledViews(entries),
        blocked: blockedViews(repo, entries),
        backlogAsked: entries.some((entry) => entry.type === "backlog" && entry.at >= (state.since ?? "")),
        cannotLabel: labelProblem(entries),
        suggesting: suggestingView(entries, options.suggesting?.(repo) ?? null),
        driftCheck: driftView(entries),
      },
    ];
  });
}

// What a call rests on, with links.

function readPinsNow(file: string): string[] {
  try {
    return parsePins(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

// A call as the owner reads it.

/** A call as the owner reads it, with links to the issue, the vision lines and the past cases it rests on. */
export function callView(repo: string, entry: CallEntry, status: CallStatus, entries: readonly Entry[], book: readonly Case[]): CallView {
  const acted = entries.find((other) => other.type === "acted" && other.for === entry.id);
  const chain = waitingChain(entry, entries);
  return {
    id: entry.id,
    kind: "issue",
    repo,
    issue: entry.issue,
    issueText: entry.issueText,
    body: issueBody(entry.issueText),
    parts: issueParts(issueBody(entry.issueText)).map((part) => part.title),
    visionCommit: entry.vision?.commit ?? null,
    call: entry.call.call,
    ...(entry.call.call === "go" && scopeOf(entry.call) === "plan" ? { scope: "plan" as const } : {}),
    reason: entry.call.reason,
    criteria: criteriaOf(entry.call),
    question: entry.call.call === "ask" ? { question: entry.call.question, why: entry.call.why, large: entry.call.large } : null,
    restsOn: {
      visionLines: entry.call.restsOn.visionLines.map((text) => ({ text, ...visionLineLink(repo, entry, text) })),
      cases: entry.call.restsOn.cases.map((slug) => {
        const past = book.find((candidate) => candidate.slug === slug);
        return {
          slug,
          title: past === undefined ? slug : `${past.repo}#${past.issue}`,
          url: past === undefined ? null : issueUrl(past.repo, past.issue),
        };
      }),
    },
    ruling: entry.call.call !== "ask" && entry.call.ruling !== undefined ? rulingView(entry.call.ruling) : null,
    judgedAt: entry.at,
    trigger: entry.trigger,
    owner: entry.owner,
    model: entry.model,
    effort: entry.effort,
    costUsd: entry.costUsd,
    confirmMode: entry.confirm && entry.outsider !== true,
    outsider: entry.outsider === true,
    status: status.status,
    settledBy: "action" in status ? status.action : null,
    posted: acted?.type === "acted" ? { url: acted.comment.url, closed: acted.closed } : null,
    pr: null,
    rejudged: chain.length > 1,
    recheck:
      entry.recheck === undefined
        ? null
        : {
            previousCall: entry.recheck.previousCall,
            previousId: entry.recheck.previous,
            passage: entry.recheck.passage,
            passageKind: entry.recheck.passageKind ?? null,
            removed: entry.recheck.removed,
            added: entry.recheck.added,
            pullRequests: entry.recheck.pullRequests.map((pr) => ({ number: pr.number, title: pr.title, url: pr.url })),
          },
    waitingSince: chain.at(-1)!.at,
  };
}

function rulingView(ruling: Ruling): RulingView {
  return {
    kind: ruling.kind,
    outcome: ruling.outcome,
    answers: ruling.answers.map((answer) => ({ id: answer.action, by: answer.by, at: answer.at, outcome: answer.outcome, words: answer.words, issue: answer.issue })),
    asked: { question: ruling.asked.question, why: ruling.asked.why },
  };
}

/** A PR's call as the owner reads it. */
export function landingView(repo: string, entry: LandingEntry, status: CallStatus, entries: readonly Entry[], book: readonly Case[]): CallView {
  const settledBy = "action" in status ? status.action : null;
  // What entail did for this call, or for the owner's action on it.
  const acted = entries.findLast((other): other is PrActedEntry => other.type === "pr-acted" && (other.for === entry.id || other.for === settledBy?.id));
  const firstHead = entries.find((other): other is LandingEntry => other.type === "landing" && other.pr.number === entry.pr.number);
  const chain = landingChain(entry, entries);
  const { call } = entry;
  return {
    id: entry.id,
    kind: "pr",
    repo,
    issue: entry.issue === null ? null : { ...entry.issue, author: "" },
    issueText: entry.issueText,
    body: issueBody(entry.prText),
    parts: [],
    visionCommit: entry.vision?.commit ?? null,
    call: call.call,
    reason: call.reason,
    criteria: entry.criteria,
    question: call.question === null ? null : { ...call.question, large: false },
    restsOn: restsOnView(repo, entry.vision, call.restsOn, book),
    ruling: null,
    judgedAt: entry.at,
    trigger: firstHead?.id === entry.id ? "opened" : "push",
    owner: null,
    model: entry.model,
    effort: entry.effort,
    costUsd: entry.costUsd,
    confirmMode: entry.confirm,
    outsider: false,
    status: status.status,
    settledBy,
    posted: acted === undefined ? null : { url: acted.comment.url, closed: acted.closed },
    rejudged: chain.length > 1,
    recheck: null,
    waitingSince: chain.at(-1)!.at,
    pr: {
      ...entry.pr,
      head: entry.head,
      base: entry.base,
      solves: call.solves,
      checklist: call.criteria,
      beyond: call.beyond,
      needsToChange: call.needsToChange,
      productCall: call.productCall,
      guard: call.guard,
      facts: { ...entry.facts, ciGreen: ciGreen(entry.facts), touched: entry.touched },
      sendBacks: entry.sendBacks,
      cancel: entry.cancel,
      outcome: acted === undefined ? null : { merged: acted.merged, refused: acted.refused, closed: acted.closed },
    },
  };
}

function restsOnView(repo: string, vision: LandingEntry["vision"], restsOn: { visionLines: string[]; cases: string[] }, book: readonly Case[]): CallView["restsOn"] {
  return {
    visionLines: restsOn.visionLines.map((text) => ({ text, ...visionLineAt(repo, vision, text) })),
    cases: restsOn.cases.map((slug) => {
      const past = book.find((candidate) => candidate.slug === slug);
      return { slug, title: past === undefined ? slug : `${past.repo}#${past.issue}`, url: past === undefined ? null : issueUrl(past.repo, past.issue) };
    }),
  };
}

/** One call of either kind by its id, as the owner reads it. */
export function itemView(dataDirectory: string, id: number, book: readonly Case[]): CallView {
  const found = findItem(dataDirectory, id);
  if (found.entry.type === "call") return callView(found.repo, found.entry, callStatuses(found.entries).get(id)!, found.entries, book);
  return landingView(found.repo, found.entry, landingStatuses(found.entries).get(id)!, found.entries, book);
}

/**
 * The call and the calls on the same issue it replaced while they waited on
 * the owner, newest first: an issue edited while its item waits is judged
 * again and its item replaced in place, keeping its place in the order.
 */
function waitingChain(entry: CallEntry, entries: readonly Entry[]): CallEntry[] {
  const chain = [entry];
  if (entry.owner !== null) return chain;
  const { actions, callsByIssue } = indexOf(entries);
  const calls = callsByIssue.get(entry.issue.number) ?? [];
  const earlier = calls.slice(0, calls.indexOf(entry));
  for (let index = earlier.length - 1; index >= 0; index--) {
    const previous = earlier[index]!;
    const waited = previous.owner === null && !actions.has(previous.id) && (previous.call.call === "ask" || previous.confirm);
    if (!waited) break;
    chain.push(previous);
  }
  return chain;
}

/** The same for a PR: its call and the calls on earlier heads it replaced while they waited. */
function landingChain(entry: LandingEntry, entries: readonly Entry[]): LandingEntry[] {
  const chain = [entry];
  const { actions, landingsByPr } = indexOf(entries);
  const landings = landingsByPr.get(entry.pr.number) ?? [];
  const earlier = landings.slice(0, landings.indexOf(entry));
  for (let index = earlier.length - 1; index >= 0; index--) {
    const previous = earlier[index]!;
    if (actions.has(previous.id) || !(previous.call.call === "ask" || previous.confirm)) break;
    chain.push(previous);
  }
  return chain;
}

const indexes = new WeakMap<readonly Entry[], { actions: Map<number, OwnerAction>; callsByIssue: Map<number, CallEntry[]>; landingsByPr: Map<number, LandingEntry[]> }>();

/** What a log's views look up again and again, worked out once per log read. */
function indexOf(entries: readonly Entry[]) {
  let index = indexes.get(entries);
  if (index === undefined) {
    const callsByIssue = new Map<number, CallEntry[]>();
    const landingsByPr = new Map<number, LandingEntry[]>();
    for (const entry of entries) {
      if (entry.type === "call") callsByIssue.set(entry.issue.number, [...(callsByIssue.get(entry.issue.number) ?? []), entry]);
      if (entry.type === "landing") landingsByPr.set(entry.pr.number, [...(landingsByPr.get(entry.pr.number) ?? []), entry]);
    }
    index = { actions: standingActions(entries), callsByIssue, landingsByPr };
    indexes.set(entries, index);
  }
  return index;
}

/** The issue's body as judged: the issue text without its title line and its comments. */
export function issueBody(issueText: string): string {
  const withoutTitle = issueText.replace(/^# .*\n?/u, "");
  const comments = withoutTitle.search(/^## Comments$/mu);
  const body = (comments === -1 ? withoutTitle : withoutTitle.slice(0, comments)).trim();
  return body === "(no description)" ? "" : body;
}

/** A link to a vision line at the commit the call read it at, to the line when it is found. */
function visionLineLink(repo: string, entry: CallEntry, text: string): { url: string | null; line: number | null } {
  return visionLineAt(repo, entry.vision, text);
}

function visionLineAt(repo: string, vision: { commit: string; text: string } | null, text: string): { url: string | null; line: number | null } {
  if (vision === null) return { url: null, line: null };
  const entry = { vision };
  const base = blobUrl(repo, entry.vision.commit, "VISION.md");
  const wanted = collapseWhitespace(text.replace(/^>\s*/u, ""));
  const line = wanted === "" ? undefined : splitVisionLines(entry.vision.text).find((candidate) => candidate.identity.includes(wanted));
  return line === undefined ? { url: base, line: null } : { url: `${base}#L${line.lineNumber}`, line: line.lineNumber };
}

// What waits on the owner.

/** Everything waiting on the owner across enrolled repos, on issues and PRs: questions first, then calls to confirm, oldest first within each. */
export function waitingItems(dataDirectory: string, book: readonly Case[], repoFilter?: string): CallView[] {
  const items: { view: CallView; position: number }[] = [];
  for (const repo of loggedRepos(dataDirectory)) {
    if (repoFilter !== undefined && repo !== repoFilter) continue;
    const entries = readLog(dataDirectory, repo);
    if (!repoState(repo, entries).enrolled) continue;
    const statuses = callStatuses(entries);
    const landings = landingStatuses(entries);
    for (const entry of entries) {
      if (entry.type === "call") {
        const status = statuses.get(entry.id)!;
        // Calls made in the same moment keep the order they were logged in, counted from the first call of the item.
        if (status.status === "waiting") items.push({ view: callView(repo, entry, status, entries, book), position: entries.indexOf(waitingChain(entry, entries).at(-1)!) });
      } else if (entry.type === "landing") {
        const status = landings.get(entry.id)!;
        if (status.status === "waiting") items.push({ view: landingView(repo, entry, status, entries, book), position: entries.indexOf(landingChain(entry, entries).at(-1)!) });
      }
    }
  }
  const rank = (item: CallView) => (item.call === "ask" ? 0 : 1);
  return items
    .sort((a, b) => rank(a.view) - rank(b.view) || a.view.waitingSince.localeCompare(b.view.waitingSince) || a.position - b.position)
    .map((item) => item.view);
}

/**
 * What the board's Waiting page reads: the items waiting, the owner's actions
 * still in their undo window (so a reload or a second tab shows the receipt),
 * and how many calls entail acted on alone since `since`.
 */
export function waitingResponse(dataDirectory: string, book: readonly Case[], options: { repo?: string; since?: string; now: Date }): WaitingResponse {
  const held: HeldView[] = [];
  let count = 0;
  const repos = new Set<string>();
  for (const repo of loggedRepos(dataDirectory)) {
    if (options.repo !== undefined && repo !== options.repo) continue;
    const entries = readLog(dataDirectory, repo);
    if (!repoState(repo, entries).enrolled) continue;
    const statuses = callStatuses(entries);
    const landings = landingStatuses(entries);
    for (const action of heldActions(entries, options.now)) {
      const call = entries.find((entry): entry is CallEntry | LandingEntry => (entry.type === "call" || entry.type === "landing") && entry.id === action.call);
      if (call?.type === "call") held.push({ item: callView(repo, call, statuses.get(call.id)!, entries, book), action, holdUntil: action.holdUntil! });
      else if (call?.type === "landing") held.push({ item: landingView(repo, call, landings.get(call.id)!, entries, book), action, holdUntil: action.holdUntil! });
    }
    if (options.since !== undefined) {
      for (const entry of entries) {
        if ((entry.type === "call" || entry.type === "landing") && entry.at > options.since && (entry.type === "call" ? statuses : landings).get(entry.id)?.status === "auto") {
          count++;
          repos.add(repo);
        }
      }
    }
  }
  return { items: waitingItems(dataDirectory, book, options.repo), held, actedAlone: { count, repos: [...repos] } };
}

// The log, as the board pages it.

export interface LogPageOptions {
  repo?: string;
  filter?: LogFilter;
  /** Only days before this one, `YYYY-MM-DD`. */
  before?: string;
  /** The owner's time zone, which days are counted in. */
  timeZone?: string;
  /** A page holds whole days, and at least this many calls unless the log runs out. */
  rows?: number;
}

/**
 * One page of the log, newest first, in whole days: every call entail made,
 * with the owner's action on it, the call run again on the owner's word, and
 * the trail of what happened. Nothing is ever trimmed; older days are a
 * `before=` away.
 */
export function logPage(dataDirectory: string, book: readonly Case[], options: LogPageOptions = {}): LogPage {
  const dayOf = dayFormatter(options.timeZone);
  const all: LogRow[] = [];
  const runs: SuggestionRunView[] = [];
  for (const repo of loggedRepos(dataDirectory)) {
    if (options.repo !== undefined && repo !== options.repo) continue;
    const entries = readLog(dataDirectory, repo);
    runs.push(...suggestionRunViews(repo, entries, dayOf));
    const statuses = callStatuses(entries);
    const landings = landingStatuses(entries);
    for (const entry of entries) {
      if (entry.type === "call" && entry.owner === null) all.push(logRow(repo, entry, statuses, entries, book, dayOf));
      else if (entry.type === "landing") all.push(landingRow(repo, entry, landings, entries, book, dayOf));
    }
  }
  const matches: Record<LogFilter, (row: LogRow) => boolean> = {
    all: () => true,
    waiting: (row) => row.call.status === "waiting",
    overridden: (row) => row.call.status === "overridden",
    questions: (row) => row.call.call === "ask",
    prs: (row) => row.call.kind === "pr",
  };
  const counts = Object.fromEntries((Object.keys(matches) as LogFilter[]).map((key) => [key, all.filter(matches[key]).length])) as Record<LogFilter, number>;
  const wanted = all
    .filter(matches[options.filter ?? "all"])
    .filter((row) => options.before === undefined || row.day < options.before)
    .sort((a, b) => b.call.judgedAt.localeCompare(a.call.judgedAt));
  const size = options.rows ?? 30;
  const rows: LogRow[] = [];
  let index = 0;
  while (index < wanted.length && (rows.length < size || wanted[index]!.day === rows.at(-1)!.day)) rows.push(wanted[index++]!);
  // `before` is exclusive: the next page starts on the day before this page's last.
  const next = index < wanted.length ? rows.at(-1)!.day : null;
  // The suggestion runs on the days this page covers: from its last day (or the start, on the last page) up to `before`.
  const suggestions =
    (options.filter ?? "all") !== "all"
      ? []
      : runs
          .filter((run) => (options.before === undefined || run.day < options.before) && (next === null || run.day >= next))
          .sort((a, b) => b.at.localeCompare(a.at));
  return { rows, suggestions, next, counts };
}

function dayFormatter(timeZone: string | undefined): (iso: string) => string {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-CA", { timeZone: timeZone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    format = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit" });
  }
  return (iso) => format.format(new Date(iso));
}

/** Who the forge says reopened an issue, as words after the fact of it: the owner is named as such, and no one else's reopen reads as theirs. */
function reopenedBy(entry: ReopenedEntry): string {
  if (entry.by === undefined || entry.by === null) return "";
  return entry.by.owner ? ` by the owner (${entry.by.username})` : ` by ${entry.by.username}, who is not the owner`;
}

const TRIGGER_WORDS: Record<CallEntry["trigger"], string> = {
  landing: " after a PR was cancelled",
  new: "",
  edit: " after an edit",
  mention: " on an /entail comment",
  owner: " on the owner's word",
  backlog: " from the open backlog",
  vision: " after a vision change",
  reopen: " after someone reopened the issue",
  "owner-reopen": " after the owner reopened the issue",
};

function logRow(repo: string, entry: CallEntry, statuses: Map<number, CallStatus>, entries: readonly Entry[], book: readonly Case[], dayOf: (iso: string) => string): LogRow {
  const call = callView(repo, entry, statuses.get(entry.id)!, entries, book);
  const trail: TrailStep[] = [{ at: entry.at, text: entry.trigger === "owner-reopen" ? "Asked the owner after they reopened the issue entail closed" : `Judged: ${entry.call.call}${entry.trigger === "owner" && entry.owner?.collaborator !== undefined ? ` on ${entry.owner.collaborator}'s answer, a collaborator's` : TRIGGER_WORDS[entry.trigger]} · ${entry.model}, ${entry.effort}` }];
  const actedFor = (id: number) => entries.find((other) => other.type === "acted" && other.for === id);
  // The holds that kept this issue waiting on its blockers before this call: those since its previous call.
  const index = entries.indexOf(entry);
  const previous = entries.findLastIndex((other, at) => at < index && other.type === "call" && other.issue.number === entry.issue.number);
  for (const hold of entries.slice(previous + 1, index)) {
    if (hold.type !== "blocked" || hold.issue.number !== entry.issue.number) continue;
    const note = actedFor(hold.id);
    trail.push({ at: hold.at, text: `Held: blocked by ${refsText(hold.blockers, repo)}${note?.type === "acted" ? "; posted a note on the issue" : ""}`, ...(note?.type === "acted" ? { url: note.comment.url } : {}) });
  }
  const posted = actedFor(entry.id);
  if (posted?.type === "acted") {
    trail.push({ at: posted.at, text: entry.call.call === "ask" ? "Posted a note on the issue that a question is waiting on the board" : posted.closed ? "Posted the call on the issue and closed it" : "Posted the call on the issue", url: posted.comment.url });
    for (const flag of posted.flagged ?? []) trail.push({ at: posted.at, text: `Told PR #${flag.pr} that it relied on the old vision`, url: flag.comment.url });
  }
  for (const recheck of entries) {
    if (recheck.type !== "rechecked" || recheck.call !== entry.id) continue;
    const text = recheck.outcome === "held" ? `Re-checked after a vision change: the call holds (${recheck.judged?.call ?? entry.call.call})` : recheck.outcome === "closed" ? "Not re-checked after a vision change: the issue is closed" : `Re-checking after a vision change gave no call: ${recheck.reason ?? "the run failed"}`;
    trail.push({ at: recheck.at, text });
  }
  const undone = new Map(entries.filter((other): other is UndoneEntry => other.type === "undone").map((other) => [other.action, other]));
  let ownerCall: CallView | null = null;
  for (const action of entries.filter((other): other is OwnerAction => isOwnerAction(other) && other.call === entry.id)) {
    trail.push({ at: action.at, text: actionWords(action) });
    const undo = undone.get(action.id);
    if (undo !== undefined) {
      trail.push({ at: undo.at, text: `${undo.by} undid it; nothing was sent to ${forgeTitle(repo)}` });
      continue;
    }
    const rerun = entries.find((other): other is CallEntry => other.type === "call" && other.owner?.action === action.id);
    if (rerun !== undefined) {
      ownerCall = callView(repo, rerun, statuses.get(rerun.id)!, entries, book);
      trail.push({ at: rerun.at, text: `Added to the case book; judged again on ${named(action)}'s word, for the criteria` });
      const rerunPosted = actedFor(rerun.id);
      if (rerunPosted?.type === "acted") trail.push({ at: rerunPosted.at, text: `Posted ${named(action)}'s go on the issue`, url: rerunPosted.comment.url });
    }
    const carried = actedFor(action.id);
    if (carried?.type === "acted") {
      trail.push({ at: carried.at, text: `Added to the case book; posted on the issue${carried.closed ? " and closed it" : ""}`, url: carried.comment.url });
    }
  }
  const status = statuses.get(entry.id)!;
  if (status.status === "superseded") {
    const by = entries.find((other) => other.id === status.by);
    if (by !== undefined) trail.push({ at: by.at, text: by.type === "call" && by.trigger === "vision" ? "Judged again after a vision change, which moved the call" : "Judged again after an edit" });
  }
  // Work started for this call: for entail's go, the owner's action on it, or the go run again on the owner's word.
  const ours = (id: number) => id === entry.id || isActionOn(entries, id, entry.id) || entries.some((other) => other.type === "call" && other.id === id && other.owner !== null && isActionOn(entries, other.owner.action, entry.id));
  for (const started of entries) {
    if (started.type !== "started") continue;
    const acted = entries.find((other) => other.type === "acted" && other.id === started.for);
    if (acted?.type !== "acted" || !ours(acted.for)) continue;
    trail.push({ at: started.at, text: started.exit === 0 ? `Started work: ${started.command}` : started.interrupted === true ? `The start was interrupted and not run again: ${started.command}` : `The start command failed (${started.error ?? `exit ${started.exit}`}): ${started.command}` });
  }
  const reopened = entries.filter((other) => other.type === "reopened" && entries.some((act) => act.type === "acted" && act.id === other.after && act.issue === entry.issue.number && (act.for === entry.id || isActionOn(entries, act.for, entry.id))));
  for (const reopen of reopened) trail.push({ at: reopen.at, text: `Reopened on ${forgeTitle(repo)} after entail closed it${reopenedBy(reopen as ReopenedEntry)}` });
  trail.sort((a, b) => a.at.localeCompare(b.at));
  return { day: dayOf(entry.at), call, ownerCall, reopened: reopened.length > 0, trail };
}

/** A PR's call in the log, with what followed it. */
function landingRow(repo: string, entry: LandingEntry, statuses: Map<number, CallStatus>, entries: readonly Entry[], book: readonly Case[], dayOf: (iso: string) => string): LogRow {
  const call = landingView(repo, entry, statuses.get(entry.id)!, entries, book);
  const trail: TrailStep[] = [{ at: entry.at, text: `Judged PR #${entry.pr.number}: ${entry.call.call} · ${entry.model}, ${entry.effort}` }];
  const actedFor = (id: number) => entries.find((other): other is PrActedEntry => other.type === "pr-acted" && other.for === id);
  const posted = actedFor(entry.id);
  if (posted !== undefined) trail.push({ at: posted.at, text: prActedWords(posted, entry.call.call), url: posted.comment.url });
  const undone = new Map(entries.filter((other): other is UndoneEntry => other.type === "undone").map((other) => [other.action, other]));
  for (const action of entries.filter((other): other is OwnerAction => isOwnerAction(other) && other.call === entry.id)) {
    trail.push({ at: action.at, text: actionWords(action) });
    const undo = undone.get(action.id);
    if (undo !== undefined) {
      trail.push({ at: undo.at, text: `${undo.by} undid it; nothing was sent to ${forgeTitle(repo)}` });
      continue;
    }
    const carried = actedFor(action.id);
    if (carried !== undefined) trail.push({ at: carried.at, text: `Added to the case book; ${prActedWords(carried, action.type === "confirmed" ? entry.call.call : (action.to as LandingOwnerCall)).toLowerCase()}`, url: carried.comment.url });
  }
  const status = statuses.get(entry.id)!;
  if (status.status === "superseded") {
    const by = entries.find((other) => other.id === status.by);
    if (by !== undefined) trail.push({ at: by.at, text: "Judged again after a push" });
  }
  trail.sort((a, b) => a.at.localeCompare(b.at));
  return { day: dayOf(entry.at), call, ownerCall: null, reopened: false, trail };
}

function prActedWords(acted: PrActedEntry, call: string): string {
  if (acted.merged !== null) return "Merged the PR and commented on it";
  if (acted.closed) return "Closed the PR with the reason";
  if (acted.refused !== null) return `Did not merge: ${acted.refused}`;
  return acted.sentBack || call === "send-back" ? "Sent the PR back with a comment" : "Commented on the PR";
}

function isActionOn(entries: readonly Entry[], actionId: number, callId: number): boolean {
  return entries.some((entry) => isOwnerAction(entry) && entry.id === actionId && entry.call === callId);
}

function actionWords(action: OwnerAction): string {
  if (action.type === "confirmed") return `${action.by} confirmed`;
  if (action.type === "overridden") return `${action.by} overrode: ${action.differently === true ? "go, differently" : toWords(action)}`;
  return `${named(action)} answered: ${toWords(action)}`;
}

/** Who gave an answer, as every view names them: a collaborator is named as one, so their answer never reads as the owner's. */
function named(action: Pick<OwnerAction, "by"> & { collaborator?: true }): string {
  return action.collaborator === true ? `${action.by} (a collaborator)` : action.by;
}

/** The call an owner's override or answer made, with a go for planning as such. */
function toWords(action: OverriddenEntry | AnsweredEntry): string {
  return action.to === "go" && action.scope === "plan" ? "go, for planning" : action.to;
}

/** The log of one repo, or of every repo, oldest first, every entry: for `entail calls`. */
export type LogItem =
  | ({ kind: "call" } & Omit<CallView, "kind"> & { callKind: CallView["kind"] })
  | { kind: "owner"; repo: string; at: string; action: OwnerAction; issue: CallEntry["issue"] | null; pr: LandingEntry["pr"] | null }
  | { kind: "acted"; repo: string; at: string; for: number; issue: number; url: string; closed: boolean }
  /** entail ran the start command for a go that acted. */
  | { kind: "started"; repo: string; at: string; issue: number; command: string; exit: number | null; error: string | null }
  /** entail ran the send-back command for a PR it sent back or cancelled. */
  | { kind: "handed-back"; repo: string; at: string; pr: number; command: string; exit: number | null; error: string | null }
  /** entail acted on a PR: posted, and merged or closed it if it was to. */
  | { kind: "pr-acted"; repo: string; at: string; for: number; pr: number; url: string; merged: PrActedEntry["merged"]; refused: string | null; sentBack: boolean; closed: boolean }
  /** entail started or stopped following a PR. */
  | { kind: "pr"; repo: string; at: string; entry: Extract<Entry, { type: "followed" | "unfollowed" | "landing-failed" }> }
  | { kind: "repo"; repo: string; at: string; entry: Extract<Entry, { type: "enrolled" | "unenrolled" | "settings" | "undone" | "backlog" | "reopened" | "base-branch-seen" }> }
  /** VISION.md changed, an issue was re-checked after it changed and nothing was posted, or a board answer was weighed for the vision and a line was added or not. */
  | { kind: "vision"; repo: string; at: string; entry: VisionSeenEntry | RecheckedEntry | VisionConsideredEntry | VisionGrownEntry }
  /** A suggestion run the owner asked for: what it suggested and left out, or why it gave nothing. */
  | { kind: "suggestion"; repo: string; at: string; run: SuggestionRunView }
  /** One suggestion filed as an issue. */
  | { kind: "suggestion-filed"; repo: string; at: string; for: number; index: number; issue: { number: number; url: string }; already: boolean }
  /** A scheduled (or `entail drift`) check of merged work against the vision: what it found and left out, or why it was not made. */
  | { kind: "drift"; repo: string; at: string; entry: Extract<Entry, { type: "drift-checked" | "drift-failed" }> }
  /** One drift finding filed as an issue. */
  | { kind: "drift-filed"; repo: string; at: string; for: number; index: number; issue: { number: number; url: string }; already: boolean }
  /** entail held an issue on its open blockers, or let a held issue go when it closed. */
  | { kind: "held"; repo: string; at: string; entry: Extract<Entry, { type: "blocked" | "unblocked" }> };

/**
 * The log of one repo, or of every repo, oldest first: each repo's in the
 * order it was written, and the repos merged by time.
 */
export function logItems(dataDirectory: string, book: readonly Case[], repoFilter?: string): LogItem[] {
  const perRepo: LogItem[][] = [];
  for (const repo of loggedRepos(dataDirectory)) {
    if (repoFilter !== undefined && repo !== repoFilter) continue;
    const items: LogItem[] = [];
    perRepo.push(items);
    const entries = readLog(dataDirectory, repo);
    const statuses = callStatuses(entries);
    const landings = landingStatuses(entries);
    const calls = new Map(entries.flatMap((entry) => (entry.type === "call" ? [[entry.id, entry] as const] : [])));
    const prCalls = new Map(entries.flatMap((entry) => (entry.type === "landing" ? [[entry.id, entry] as const] : [])));
    const asItem = (view: CallView): LogItem => {
      const { kind, ...rest } = view;
      return { kind: "call", callKind: kind, ...rest };
    };
    const runs = new Map(suggestionRunViews(repo, entries).map((run) => [run.id, run]));
    for (const entry of entries) {
      switch (entry.type) {
        case "suggested":
        case "suggest-failed":
          items.push({ kind: "suggestion", repo, at: entry.at, run: runs.get(entry.id)! });
          break;
        case "drift-checked":
        case "drift-failed":
          items.push({ kind: "drift", repo, at: entry.at, entry });
          break;
        case "drift-filed":
          items.push({ kind: "drift-filed", repo, at: entry.at, for: entry.for, index: entry.index, issue: entry.issue, already: entry.already });
          break;
        case "suggestion-filed":
          items.push({ kind: "suggestion-filed", repo, at: entry.at, for: entry.for, index: entry.index, issue: entry.issue, already: entry.already });
          break;
        case "call":
          items.push(asItem(callView(repo, entry, statuses.get(entry.id)!, entries, book)));
          break;
        case "landing":
          items.push(asItem(landingView(repo, entry, landings.get(entry.id)!, entries, book)));
          break;
        case "confirmed":
        case "overridden":
        case "answered": {
          const landing = prCalls.get(entry.call);
          items.push({ kind: "owner", repo, at: entry.at, action: entry, issue: calls.get(entry.call)?.issue ?? (landing?.issue ? { ...landing.issue, author: "" } : null), pr: landing?.pr ?? null });
          break;
        }
        case "acted":
          items.push({ kind: "acted", repo, at: entry.at, for: entry.for, issue: entry.issue, url: entry.comment.url, closed: entry.closed });
          break;
        case "starting":
        case "handing-back":
          break;
        case "started":
          items.push({ kind: "started", repo, at: entry.at, issue: entry.issue, command: entry.command, exit: entry.exit, error: entry.error ?? null });
          break;
        case "handed-back":
          items.push({ kind: "handed-back", repo, at: entry.at, pr: entry.pr, command: entry.command, exit: entry.exit, error: entry.error ?? null });
          break;
        case "pr-acted":
          items.push({ kind: "pr-acted", repo, at: entry.at, for: entry.for, pr: entry.pr, url: entry.comment.url, merged: entry.merged, refused: entry.refused, sentBack: entry.sentBack, closed: entry.closed });
          break;
        case "followed":
        case "unfollowed":
        case "landing-failed":
          items.push({ kind: "pr", repo, at: entry.at, entry });
          break;
        case "blocked":
        case "unblocked":
          items.push({ kind: "held", repo, at: entry.at, entry });
          break;
        case "vision-seen":
        case "rechecked":
        case "vision-considered":
        case "vision-grown":
          items.push({ kind: "vision", repo, at: entry.at, entry });
          break;
        default:
          items.push({ kind: "repo", repo, at: entry.at, entry });
      }
    }
  }
  const timeOf = (item: LogItem) => ("judgedAt" in item ? item.judgedAt : item.at);
  const merged: LogItem[] = [];
  const heads = perRepo.map(() => 0);
  for (;;) {
    let next = -1;
    perRepo.forEach((items, index) => {
      const item = items[heads[index]!];
      if (item !== undefined && (next === -1 || timeOf(item) < timeOf(perRepo[next]![heads[next]!]!))) next = index;
    });
    if (next === -1) return merged;
    merged.push(perRepo[next]![heads[next]!++]!);
  }
}

// The owner's answers to a call.

/** Finds a call by its id in any repo's log. */
export function findCall(dataDirectory: string, id: number): { repo: string; entries: Entry[]; call: CallEntry } {
  const found = findItem(dataDirectory, id);
  if (found.entry.type !== "call") throw new OwnerError(404, `no call ${id} on an issue`);
  return { repo: found.repo, entries: found.entries, call: found.entry };
}

/** Finds a call on an issue or a PR by its id in any repo's log. */
export function findItem(dataDirectory: string, id: number): { repo: string; entries: Entry[]; entry: CallEntry | LandingEntry } {
  for (const repo of loggedRepos(dataDirectory)) {
    const entries = readLog(dataDirectory, repo);
    const entry = entries.find((candidate): candidate is CallEntry | LandingEntry => (candidate.type === "call" || candidate.type === "landing") && candidate.id === id);
    if (entry) return { repo, entries, entry };
  }
  throw new OwnerError(404, `no call ${id}`);
}

/** The latest call on an issue, as `entail confirm owner/repo#n` names it. */
export function latestCallOn(dataDirectory: string, repoText: string, issue: number): number {
  const repo = repoName(repoText);
  const call = latestCalls(readLog(dataDirectory, repo)).get(issue);
  if (call === undefined) throw new OwnerError(404, `entail has made no call on ${repo}#${issue}`);
  return call.id;
}

/** The latest call on a PR, as `entail confirm owner/repo#n` names it when n is a PR entail judged. */
export function latestLandingOn(dataDirectory: string, repoText: string, pr: number): number | null {
  return latestLandings(readLog(dataDirectory, repoName(repoText))).get(pr)?.id ?? null;
}

/** The latest call on an issue or a PR by its number: a PR's when entail judged a PR by that number. */
export function latestItemOn(dataDirectory: string, repoText: string, number: number): number {
  return latestLandingOn(dataDirectory, repoText, number) ?? latestCallOn(dataDirectory, repoText, number);
}

function statusOf(entries: readonly Entry[], call: CallEntry): CallStatus {
  return callStatuses(entries).get(call.id)!;
}

/**
 * The owner's call on an issue: go, no, or plan, a go that clears the ticket
 * for planning. A go stays a go to implement unless the owner picks plan.
 */
function ownerCall(text: unknown): { call: OwnerCall; scope?: "plan" } {
  if (text === "plan") return { call: "go", scope: "plan" };
  if (!(OWNER_CALLS as readonly unknown[]).includes(text)) throw new OwnerError(400, "the call is go, plan or no");
  return { call: text as OwnerCall };
}

/** The call an issue's entry stands at, with a go for planning as plan. */
function effectiveCall(call: CallEntry): OwnerCall | "plan" | "ask" {
  const effective = call.owner?.call ?? call.call.call;
  return effective === "go" && goScope(call) === "plan" ? "plan" : effective;
}

function landingOwnerCall(text: unknown): LandingOwnerCall {
  if (!(LANDING_CALLS as readonly unknown[]).includes(text)) throw new OwnerError(400, "the call on a PR is merge or send-back");
  return text as LandingOwnerCall;
}

function ownerWords(text: unknown, what: string): string {
  if (typeof text !== "string" || text.trim() === "") throw new OwnerError(400, `${what} is required`);
  return text.trim();
}

/** How an owner's action is taken: on the board it is held for {@link HOLD_MS} so it can be undone. */
export interface ActOptions {
  /** How long the action can be undone before entail acts on it; 0, the default, acts on the next pass. */
  holdMs?: number;
  /**
   * `by` is a collaborator, not the owner. Only an answer is a collaborator's to
   * give, and only when the owner allowed them for the repo; the answer is
   * recorded under their name with `collaborator` set, by the same path as the owner's.
   */
  collaborator?: boolean;
}

/**
 * Confirms a call waiting in confirm mode, on an issue (go or no) or a PR
 * (merge or send-back): entail then acts on it as it stands.
 */
export async function confirmCall(dataDirectory: string, id: number, by: string, now = new Date(), options: ActOptions = {}): Promise<ConfirmedEntry> {
  const found = findItem(dataDirectory, id);
  if (found.entry.type === "landing") {
    const status = landingStatuses(found.entries).get(id)!;
    if (found.entry.call.call === "ask") throw new OwnerError(409, `call ${id} is a question: answer it`);
    if (status.status !== "waiting") throw new OwnerError(409, `call ${id} is not waiting to be confirmed (${status.status})`);
    return record(dataDirectory, found.repo, { type: "confirmed", by, call: id }, now, options);
  }
  const { repo, entries, entry: call } = found;
  const status = statusOf(entries, call);
  if (call.call.call === "ask") throw new OwnerError(409, `call ${id} is a question: answer it`);
  if (status.status === "superseded") throw new OwnerError(409, `the issue was edited and entail judged it again: read the new call`);
  if (status.status !== "waiting") throw new OwnerError(409, `call ${id} is not waiting to be confirmed (${status.status})`);
  return record(dataDirectory, repo, { type: "confirmed", by, call: id }, now, options);
}

export interface OverrideOptions extends ActOptions {
  /** Keep entail's go, but with the owner's line as its one criterion instead of entail's. */
  differently?: boolean;
}

/**
/**
 * Replaces a call with the owner's own call and reason: go or no on an
 * issue, merge or send-back on a PR. A call that entail already acted on can
 * be overridden too; one judged again since cannot, and neither can a
 * question, which is answered. A go can be overridden with a go made
 * differently: the owner's line becomes, word for word, the criterion the PR
 * must meet. That is for an issue's go only.
 */
export async function overrideCall(dataDirectory: string, id: number, by: string, to: unknown, reason: unknown, now = new Date(), options: OverrideOptions = {}): Promise<OverriddenEntry> {
  const found = findItem(dataDirectory, id);
  if (found.entry.type === "landing") {
    const landing = found.entry;
    if (options.differently === true) throw new OwnerError(409, `only a go on an issue can be made differently`);
    const owner = landingOwnerCall(to);
    const words = ownerWords(reason, "a reason");
    const status = landingStatuses(found.entries).get(id)!;
    if (landing.call.call === "ask") throw new OwnerError(409, `call ${id} is a question: answer it`);
    if (status.status === "superseded") throw new OwnerError(409, `call ${id} was replaced by a newer call on the PR`);
    if (status.status === "closed") throw new OwnerError(409, `the PR of call ${id} is merged or closed`);
    if (status.status === "overridden" || status.status === "answered") throw new OwnerError(409, `call ${id} is already the owner's (${status.status})`);
    if (status.status === "confirmed") throw new OwnerError(409, `call ${id} was confirmed`);
    if (owner === landing.call.call) throw new OwnerError(409, `call ${id} is already ${owner}; confirm it instead`);
    return record(dataDirectory, found.repo, { type: "overridden", by, call: id, to: owner, reason: words }, now, options);
  }
  const { repo, entries, entry: call } = found;
  const { call: owner, scope } = ownerCall(to);
  const picked = scope === "plan" ? "plan" : owner;
  const words = ownerWords(reason, options.differently === true ? "the line that becomes the criterion" : "a reason");
  const status = statusOf(entries, call);
  if (call.call.call === "ask" && call.owner === null) throw new OwnerError(409, `call ${id} is a question: answer it`);
  if (status.status === "superseded") throw new OwnerError(409, `the issue was edited and entail judged it again: read the new call`);
  if (status.status === "overridden" || status.status === "answered") throw new OwnerError(409, `call ${id} is already the owner's (${status.status})`);
  if (status.status === "confirmed") throw new OwnerError(409, `call ${id} was confirmed`);
  const effective = effectiveCall(call);
  if (options.differently === true) {
    // A go made differently keeps entail's go as it is, to implement or for planning.
    if (picked !== "go" || (effective !== "go" && effective !== "plan")) throw new OwnerError(409, `only a go can be overridden with a go made differently`);
    return record(dataDirectory, repo, { type: "overridden", by, call: id, to: "go", reason: words, differently: true }, now, options);
  }
  if (picked === effective) throw new OwnerError(409, `call ${id} is already ${picked}; confirm it instead`);
  return record(dataDirectory, repo, { type: "overridden", by, call: id, to: owner, ...(scope === undefined ? {} : { scope }), reason: words }, now, options);
}

export interface AnswerOptions extends ActOptions {
  /**
   * The parts of the issue the owner accepts, by position among its parts, instead of a whole yes or no: entail
   * then files one new issue for each and closes the issue. For a question on an issue that lists several
   * suggestions, answered no; the rest of the parts are turned down.
   */
  accept?: unknown;
}

/**
 * Who an answer is recorded under. The owner's name for the owner; for a
 * collaborator, the name the owner allowed them under, and only when the
 * owner allowed them for this repo. A collaborator's answer is flagged so that
 * it never reads as the owner's, anywhere it is shown, posted or counted.
 */
function answerer(dataDirectory: string, repo: string, by: string, options: ActOptions): { by: string; collaborator?: true } {
  if (options.collaborator !== true) return { by };
  const allowed = repoState(repo, readLog(dataDirectory, repo)).collaborators.find((name) => sameName(name, by));
  if (allowed === undefined) throw new OwnerError(403, `${by} is not allowed to answer board items for ${repo}: only the owner can allow a collaborator`);
  return { by: allowed, collaborator: true };
}

/**
 * Answers a call's question with the owner's call and words: go or no on an
 * issue, where a go runs the judgment again with the answer; merge or
 * send-back on a PR. On an issue that lists several suggestions the owner can
 * instead accept some of its parts: that is a no on the issue itself, with the
 * accepted parts to be filed as issues of their own, recorded here like any
 * other answer.
 */
export async function answerCall(dataDirectory: string, id: number, by: string, to: unknown, answer: unknown, now = new Date(), options: AnswerOptions = {}): Promise<AnsweredEntry> {
  const found = findItem(dataDirectory, id);
  if (found.entry.type === "landing") {
    const owner = landingOwnerCall(to);
    const words = ownerWords(answer, "an answer");
    const status = landingStatuses(found.entries).get(id)!;
    if (found.entry.call.call !== "ask") throw new OwnerError(409, `call ${id} is a ${found.entry.call.call}, not a question: confirm or override it`);
    if (status.status !== "waiting") throw new OwnerError(409, `call ${id} is not waiting for an answer (${status.status})`);
    if (options.accept !== undefined) throw new OwnerError(400, "parts are taken from an issue, not a PR");
    const who = answerer(dataDirectory, found.repo, by, options);
    // A change to the vision or a pinned path is merged only on the owner's word.
    if (who.collaborator === true && (found.entry.touched.vision || found.entry.touched.pins.length > 0)) {
      throw new OwnerError(403, `this PR changes the vision or a pinned path, which only the owner lets merge: ${by} cannot answer it`);
    }
    return record(dataDirectory, found.repo, { type: "answered", ...who, call: id, to: owner, answer: words }, now, options);
  }
  const { repo, entries, entry: call } = found;
  const { call: owner, scope } = ownerCall(to);
  const words = ownerWords(answer, "an answer");
  const status = statusOf(entries, call);
  if (call.call.call !== "ask") throw new OwnerError(409, `call ${id} is a ${call.call.call}, not a question: confirm or override it`);
  if (status.status === "superseded") throw new OwnerError(409, `the issue was edited and entail judged it again: read the new question`);
  if (status.status !== "waiting") throw new OwnerError(409, `call ${id} is not waiting for an answer (${status.status})`);
  const who = answerer(dataDirectory, repo, by, options);
  let parts: AnswerParts | undefined;
  if (options.accept !== undefined) {
    if (owner !== "no" || scope !== undefined) throw new OwnerError(400, "taking some parts of an issue answers no to the issue itself: the call is no");
    try {
      parts = pickParts(issueParts(issueBody(call.issueText)), options.accept);
    } catch (error) {
      throw new OwnerError(400, error instanceof Error ? error.message : String(error));
    }
  }
  return record(dataDirectory, repo, { type: "answered", ...who, call: id, to: owner, ...(scope === undefined ? {} : { scope }), answer: words, ...(parts === undefined ? {} : { parts }) }, now, options);
}

function actedOn(entries: readonly Entry[], action: OwnerAction): boolean {
  return entries.some(
    (other) => ((other.type === "acted" || other.type === "pr-acted") && other.for === action.id) || (other.type === "call" && other.owner?.action === action.id),
  );
}

/**
 * Undoes the owner's action on a call while it is still held. Once the
 * window has closed entail is acting on it, and it can no longer be undone
 * here; it can be overridden instead.
 */
export function undoAction(dataDirectory: string, id: number, by: string, now = new Date(), options: Pick<ActOptions, "collaborator"> = {}): { undone: ActionView; call: CallView } {
  const { repo, entries, entry } = findItem(dataDirectory, id);
  const action = standingActions(entries).get(entry.id);
  if (action === undefined) throw new OwnerError(409, `nothing on call ${id} to undo`);
  // A collaborator takes back only their own answer; the owner can undo any.
  if (options.collaborator === true && !(byCollaborator(action) && sameName(action.by, by))) throw new OwnerError(403, `only the owner can undo ${action.by}'s ${action.type === "answered" ? "answer" : "action"}`);
  if (actedOn(entries, action) || action.holdUntil === undefined || Date.parse(action.holdUntil) <= now.getTime()) {
    throw new OwnerError(409, "too late to undo: entail is already acting on it; override the call instead");
  }
  appendEntry(dataDirectory, repo, { type: "undone", by: options.collaborator === true ? action.by : by, action: action.id }, now);
  const after = readLog(dataDirectory, repo);
  const view = entry.type === "call" ? callView(repo, entry, statusOf(after, entry), after, []) : landingView(repo, entry, landingStatuses(after).get(entry.id)!, after, []);
  return { undone: action, call: view };
}

type NewOwnerAction = Omit<ConfirmedEntry, "id" | "at"> | Omit<OverriddenEntry, "id" | "at"> | Omit<AnsweredEntry, "id" | "at">;

function record<E extends NewOwnerAction>(dataDirectory: string, repo: string, entry: E, now: Date, options: ActOptions): E & { id: number; at: string } {
  const holdMs = options.holdMs ?? 0;
  const held = holdMs > 0 ? { ...entry, holdUntil: new Date(now.getTime() + holdMs).toISOString() } : entry;
  return appendEntry(dataDirectory, repo, held, now) as E & { id: number; at: string };
}

/** The case an owner's action makes: the issue as judged, the vision it was judged under, and the owner's call with its reason. */
export function caseFor(repo: string, call: CallEntry, action: OwnerAction): Case {
  const asCalled = call.owner?.call ?? call.call.call;
  const base = {
    slug: caseSlug(repo, call.issue.number),
    repo,
    issue: call.issue.number,
    issueText: call.issueText,
    vision: call.vision?.text ?? "",
    visionCommit: call.vision?.commit ?? call.sha,
    date: action.at.slice(0, 10),
  };
  if (action.type === "confirmed") {
    const criteria = criteriaOf(call.call);
    return {
      ...base,
      call: asCalled as OwnerCall,
      reason: oneLine(call.owner?.words ?? call.call.reason),
      reasonFrom: `entail's reason, confirmed by ${action.by} on the board`,
      notes: criteria.length === 0 ? "" : `## The criteria ${action.by} confirmed\n\n${criteria.map((criterion) => `- ${criterion.criterion}`).join("\n")}`,
    };
  }
  const words = action.type === "overridden" ? action.reason : action.answer;
  const notes = [`## ${action.by}'s words\n\n${quote(words)}`];
  if (action.type === "answered" && action.parts !== undefined) {
    const accepted = action.parts.accepted.map((part) => `- ${part.title}`).join("\n");
    const declined = action.parts.declined.length === 0 ? "" : `\n\nTurned down:\n\n${action.parts.declined.map((title) => `- ${title}`).join("\n")}`;
    notes.push(`## The parts ${action.by} took\n\n${action.by} took only some of the issue's parts: entail files one issue for each and closes this one.\n\nAccepted:\n\n${accepted}${declined}`);
  }
  if (action.to === "go" && action.scope === "plan") notes.push(`## A go for planning\n\n${action.by} cleared the ticket for planning: their workflow writes the plan, files the smaller tickets and closes this issue.`);
  if (action.type === "overridden" && action.differently === true) {
    notes.push(`## entail's go, made differently\n\nentail called go: ${call.call.reason}\n\n${action.by} kept the go and replaced its criteria with their line above, word for word.`);
  } else if (action.type === "overridden") {
    notes.push(`## entail's call, overridden\n\nentail called ${asCalled}: ${call.call.reason}`);
  } else if (call.call.call === "ask") {
    notes.push(`## entail's question\n\n${quote(call.call.question)}\n\nWhy it was a question: ${call.call.why}`);
  }
  return {
    ...base,
    call: action.to as OwnerCall,
    reason: oneLine(words),
    reasonFrom:
      action.type === "overridden"
        ? action.differently === true
          ? `${action.by}'s go made differently on the board, quoted below; their line is the criterion`
          : `${action.by}'s override on the board, quoted below; the one-line reason is its first paragraph`
        : `${action.by}'s answer on the board to entail's question, quoted below; the one-line reason is its first paragraph`,
    notes: notes.join("\n\n"),
  };
}

/** The landing case an owner's action on a PR's call makes: the PR as judged, and the owner's call with its reason. */
export function landingCaseFor(repo: string, landing: LandingEntry, action: OwnerAction): LandingCase {
  const { call } = landing;
  const base = {
    kind: "landing" as const,
    slug: landingCaseSlug(repo, landing.pr.number),
    repo,
    issue: landing.issue?.number ?? null,
    pr: landing.pr.number,
    head: landing.head,
    base: landing.base,
    issueText: landing.issueText,
    vision: landing.vision?.text ?? "",
    visionCommit: landing.vision?.commit ?? landing.base,
    criteria: landing.criteria.map((criterion) => ({ criterion: criterion.criterion, basis: criterion.basis })),
    prText: landing.prText,
    facts: landing.facts,
    date: action.at.slice(0, 10),
  };
  if (action.type === "confirmed") {
    return {
      ...base,
      call: call.call as LandingOwnerCall,
      reason: oneLine(call.reason),
      reasonFrom: `entail's reason, confirmed by ${action.by} on the board`,
      notes: call.needsToChange.length === 0 ? "" : `## What needs to change, as ${action.by} confirmed\n\n${call.needsToChange.map((item) => `- ${item}`).join("\n")}`,
    };
  }
  const words = action.type === "overridden" ? action.reason : action.answer;
  const notes = [`## ${action.by}'s words\n\n${quote(words)}`];
  if (action.type === "overridden") notes.push(`## entail's call, overridden\n\nentail called ${call.call}: ${call.reason}`);
  else if (call.question !== null) notes.push(`## entail's question\n\n${quote(call.question.question)}\n\nWhy it was a question: ${call.question.why}`);
  return {
    ...base,
    call: action.to as LandingOwnerCall,
    reason: oneLine(words),
    reasonFrom:
      action.type === "overridden"
        ? `${action.by}'s override on the board, quoted below; the one-line reason is its first paragraph`
        : `${action.by}'s answer on the board to entail's question, quoted below; the one-line reason is its first paragraph`,
    notes: notes.join("\n\n"),
  };
}

function oneLine(text: string): string {
  return text.trim().split(/\n\s*\n/u)[0]!.replace(/\s+/gu, " ").trim();
}

function quote(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
    .join("\n");
}

// The log as text, for `entail calls`.

export function formatLog(items: readonly LogItem[], options: { repoColumn: boolean }): string {
  if (items.length === 0) return "No calls yet.";
  const lines: string[] = [];
  for (const item of items) {
    const at = ("judgedAt" in item ? item.judgedAt : item.at).slice(0, 16).replace("T", " ");
    const where = (issue: number | null) => `${options.repoColumn ? item.repo : ""}${issue === null ? "" : `#${issue}`}`;
    switch (item.kind) {
      case "call": {
        if (item.pr !== null) {
          lines.push(`${at}  ${where(item.pr.number)}  ${item.call.toUpperCase()} by entail at ${item.pr.head.slice(0, 7)}: ${item.pr.title} (${item.issue === null ? "no ticket" : `closes #${item.issue.number}`})`, `      ${item.reason}`);
          lines.push(...prLines(item.pr, "      "));
          if (item.question !== null) lines.push(`      question: ${item.question.question}`);
          lines.push(`      ${statusLine(item)} · ${item.model} at ${item.effort} effort · call ${item.id}`);
          break;
        }
        const whose = item.owner === null ? "entail" : (item.owner.collaborator === undefined
              ? `entail, on ${item.owner.kind === "answer" ? "the owner's answer" : "the owner's override"} (the owner's call: ${item.owner.call})`
              : `entail, on ${item.owner.collaborator}'s answer, a collaborator's, not the owner's (call: ${item.owner.call})`);
        const issue = item.issue!;
        lines.push(`${at}  ${where(issue.number)}  ${item.call.toUpperCase()} by ${whose}: ${issue.title}`, `      ${item.reason}`);
        lines.push(...recheckLines(item.recheck, "      "));
        for (const line of item.restsOn.visionLines) lines.push(`      rests on the vision: > ${line.text}`);
        for (const past of item.restsOn.cases) lines.push(`      rests on case ${past.slug}`);
        if (item.ruling !== null) lines.push(...rulingViewLines(item.ruling, "      "));
        if (item.question !== null) lines.push(`      question: ${item.question.question}`);
        for (const criterion of item.criteria) lines.push(`      criterion [${criterion.source}]: ${criterion.criterion}`);
        lines.push(`      ${statusLine(item)} · ${item.model} at ${item.effort} effort · call ${item.id}`);
        break;
      }
      case "owner": {
        const { action } = item;
        const issue = item.pr?.number ?? item.issue?.number ?? null;
        if (action.type === "confirmed") lines.push(`${at}  ${where(issue)}  CONFIRMED by ${action.by} (call ${action.call})`);
        if (action.type === "overridden") lines.push(`${at}  ${where(issue)}  OVERRIDDEN by ${action.by} to ${action.differently === true ? "go, differently" : toWords(action)} (call ${action.call})`, `      ${oneLine(action.reason)}`);
        if (action.type === "answered") {
          lines.push(`${at}  ${where(issue)}  ANSWERED by ${named(action)}: ${action.parts === undefined ? toWords(action) : `took ${action.parts.accepted.length} of ${action.parts.accepted.length + action.parts.declined.length} parts`} (call ${action.call})`, `      ${oneLine(action.answer)}`);
          if (action.parts !== undefined) {
            for (const part of action.parts.accepted) lines.push(`      accepted: ${part.title}`);
            for (const title of action.parts.declined) lines.push(`      turned down: ${title}`);
          }
        }
        break;
      }
      case "acted":
        lines.push(`${at}  ${where(item.issue)}  posted ${item.url}${item.closed ? " and closed the issue" : ""}`);
        break;
      case "started":
        lines.push(`${at}  ${where(item.issue)}  ${item.exit === 0 ? "started work with" : item.exit === null && item.error?.startsWith("entail stopped while") === true ? "the start was interrupted" : "the start command failed"}: ${item.command}${item.exit === 0 ? "" : ` (${item.error ?? `exit ${item.exit}`})`}`);
        break;
      case "handed-back":
        lines.push(`${at}  ${where(item.pr)}  ${item.exit === 0 ? "handed the PR to" : item.exit === null && item.error?.startsWith("entail stopped while") === true ? "the send-back was interrupted" : "the send-back command failed"}: ${item.command}${item.exit === 0 ? "" : ` (${item.error ?? `exit ${item.exit}`})`}`);
        break;
      case "pr-acted": {
        const did = item.merged !== null ? ` and merged at ${item.merged.sha.slice(0, 7)}` : item.closed ? " and closed the PR unmerged" : item.refused !== null ? `; the merge did not happen: ${item.refused}` : "";
        lines.push(`${at}  ${where(item.pr)}  posted ${item.url}${did}`);
        break;
      }
      case "pr":
        if (item.entry.type === "followed") {
          const behind = item.entry.issue === null ? "which has no cleared ticket behind it: judged on the vision alone" : `which closes #${item.entry.issue}`;
          lines.push(`${at}  ${where(item.entry.pr.number)}  following PR "${item.entry.pr.title}", ${behind}`);
        }
        else if (item.entry.type === "landing-failed") lines.push(`${at}  ${where(item.entry.pr)}  the landing judgment at ${item.entry.head.slice(0, 7)} gave no call: ${item.entry.reason}`);
        else if (item.entry.state === "open") lines.push(`${at}  ${where(item.entry.pr)}  stopped following the PR: it merges into ${item.entry.base ?? "another branch"}, not the base branch`);
        else lines.push(`${at}  ${where(item.entry.pr)}  stopped following the PR: it is ${item.entry.state}`);
        break;
      case "suggestion": {
        const { run } = item;
        if (run.failed !== null) {
          lines.push(`${at}  ${where(null) || item.repo}  ${run.by} asked entail to suggest work; ${run.failed}`);
          break;
        }
        lines.push(`${at}  ${where(null) || item.repo}  ${run.by} asked entail to suggest work: ${run.suggestions.length} suggestion${run.suggestions.length === 1 ? "" : "s"} · ${run.model} at ${run.effort} effort · run ${run.id}`);
        for (const suggestion of run.suggestions) lines.push(`      suggested${suggestion.size === "larger than one PR" ? " (larger than one PR)" : ""}: ${suggestion.title}`);
        for (const one of run.leftOut) lines.push(`      left out: ${one.item}: ${one.reason}`);
        break;
      }
      case "drift": {
        const { entry } = item;
        const who = where(null) || item.repo;
        if (entry.type === "drift-failed") {
          lines.push(`${at}  ${who}  drift check${entry.trigger === "owner" ? " asked for" : ""} gave no answer: ${entry.reason}`);
          break;
        }
        if (entry.skipped !== null) {
          lines.push(`${at}  ${who}  drift check skipped: ${entry.skipped}`);
          break;
        }
        lines.push(`${at}  ${who}  drift check of ${entry.commits} merged commit${entry.commits === 1 ? "" : "s"} against the vision: ${entry.findings.length === 0 ? "no drift" : `${entry.findings.length} finding${entry.findings.length === 1 ? "" : "s"}`} · ${entry.model} at ${entry.effort} effort · check ${entry.id}`);
        for (const finding of entry.findings) lines.push(`      drift: ${finding.title}`, `        from the vision: > ${finding.visionLine}`);
        for (const one of entry.leftOut) lines.push(`      left out: ${one.item}: ${one.reason}`);
        break;
      }
      case "drift-filed":
        lines.push(`${at}  ${where(item.issue.number)}  ${item.already ? "found already filed" : "filed"} drift finding ${item.index + 1} of check ${item.for}: ${item.issue.url}`);
        break;
      case "vision": {
        const { entry } = item;
        if (entry.type === "vision-grown") {
          lines.push(`${at}  ${where(entry.about.number)}  added to VISION.md${entry.heading === null ? "" : ` under "${entry.heading}"`} automatically, from ${named(entry)}'s answer on the board (call ${entry.on}, answer ${entry.answer}), at ${entry.commit.slice(0, 7)}`, `      ${entry.line}`, `      ${oneLine(entry.reason)}`);
        } else if (entry.type === "vision-considered") {
          if (entry.decision.add) lines.push(`${at}  ${where(null) || item.repo}  an answer (${entry.answer}) is a general statement: its line is to be added to VISION.md`, `      ${entry.decision.line}`);
          else lines.push(`${at}  ${where(null) || item.repo}  an answer (${entry.answer}) settles its own ticket and adds nothing to the vision: ${oneLine(entry.decision.reason)}`);
        } else if (entry.type === "vision-seen") {
          lines.push(`${at}  ${where(null) || item.repo}  VISION.md changed${entry.from === null ? "" : ` since ${entry.from.slice(0, 7)}`}${entry.commit === null ? "; it was removed" : ` at ${entry.commit.slice(0, 7)}`}: open calls made under the earlier text are re-checked`);
        } else if (entry.outcome === "held") {
          lines.push(`${at}  ${where(entry.issue)}  re-checked after the vision change: the call holds (${entry.judged?.call ?? "unchanged"}); nothing posted (call ${entry.call})`);
          if (entry.judged !== undefined) lines.push(`      ${oneLine(entry.judged.reason)}`);
        } else if (entry.outcome === "closed") {
          lines.push(`${at}  ${where(entry.issue)}  not re-checked after the vision change: the issue is closed (call ${entry.call})`);
        } else {
          lines.push(`${at}  ${where(entry.issue)}  re-checking after the vision change gave no call: ${entry.reason ?? "the run failed"} (call ${entry.call})`);
        }
        break;
      }
      case "suggestion-filed":
        lines.push(`${at}  ${where(item.issue.number)}  ${item.already ? "found already filed" : "filed"} suggestion ${item.index + 1} of run ${item.for}: ${item.issue.url}`);
        break;
      case "held": {
        const { entry } = item;
        if (entry.type === "blocked") lines.push(`${at}  ${where(entry.issue.number)}  HELD: ${entry.issue.title}`, `      blocked by ${refsText(entry.blockers, item.repo)}, still open; no call until none is${entry.forgeLinks ? "" : " (only the issue's text was checked: the forge's blocked-by links could not be read)"} · hold ${entry.id}`);
        else lines.push(`${at}  ${where(entry.issue)}  ${entry.why === "reopen-closed" ? "closed again after it was reopened, with nothing to answer" : "no longer held: the issue was closed"}`);
        break;
      }
      case "repo": {
        const { entry } = item;
        if (entry.type === "enrolled") lines.push(`${at}  ${where(null) || item.repo}  enrolled by ${entry.by}, judging issues filed from ${entry.since.slice(0, 16).replace("T", " ")}, confirm mode ${entry.confirm ? "on" : "off"}`);
        if (entry.type === "unenrolled") lines.push(`${at}  ${where(null) || item.repo}  unenrolled by ${entry.by}`);
        if (entry.type === "settings") {
          const changes = [
            entry.confirm === undefined ? null : `confirm mode ${entry.confirm ? "on" : "off"}`,
            entry.model === undefined ? null : `model ${entry.model ?? "the default"}`,
            entry.effort === undefined ? null : `effort ${entry.effort ?? "the default"}`,
            entry.baseBranch === undefined ? null : `base branch ${entry.baseBranch ?? `the default (${forgeTitle(item.repo)}'s)`}`,
            entry.drift === undefined ? null : `drift check ${entry.drift ? "on" : "off"}`,
            entry.driftEveryDays === undefined ? null : `drift check every ${entry.driftEveryDays === null ? `the default ${DEFAULT_DRIFT_EVERY_DAYS}` : entry.driftEveryDays} days`,
            entry.outsiderGate === undefined ? null : `outsider gate ${entry.outsiderGate ? "on" : "off"}`,
            entry.genericCriteria === undefined ? null : entry.genericCriteria.length === 0 ? "no generic criteria" : `generic criteria: ${entry.genericCriteria.map((text) => `"${text}"`).join("; ")}`,
          ].filter((change) => change !== null);
          if (changes.length > 0) lines.push(`${at}  ${where(null) || item.repo}  ${entry.by} set ${changes.join(", ")}`);
          if (entry.disallowed !== undefined) lines.push(`${at}  ${where(null) || item.repo}  ${entry.by} took away ${entry.disallowed}'s permission to answer board items`);
          if (entry.allowed !== undefined) lines.push(`${at}  ${where(null) || item.repo}  ${entry.by} allowed ${entry.allowed} to answer board items as a collaborator`);
          if (entry.unpinned !== undefined) lines.push(`${at}  ${where(null) || item.repo}  ${entry.by} took the pin "${entry.unpinned}" off`);
          if (entry.pinned !== undefined) lines.push(`${at}  ${where(null) || item.repo}  ${entry.by} pinned "${entry.pinned}"`);
        }
        if (entry.type === "undone") lines.push(`${at}  ${where(null) || item.repo}  ${entry.by} undid their action ${entry.action}; nothing was sent to ${forgeTitle(item.repo)}`);
        if (entry.type === "backlog") lines.push(`${at}  ${where(null) || item.repo}  ${entry.by} asked entail to judge the open backlog: ${entry.issues.length === 0 ? "nothing left to judge" : entry.issues.map((issue) => `#${issue}`).join(", ")}`);
        if (entry.type === "reopened") lines.push(`${at}  ${where(entry.issue)}  reopened on ${forgeTitle(item.repo)} after entail closed it${reopenedBy(entry)}`);
        if (entry.type === "base-branch-seen") {
          const picked = entry.picked.length === 0 ? "no open pull request into it to pick up" : `picked up the open pull requests into it: ${entry.picked.map((pr) => `#${pr}`).join(", ")}`;
          lines.push(`${at}  ${where(null) || item.repo}  now working against ${entry.branch}; ${picked}`);
        }
        break;
      }
    }
  }
  return lines.join("\n");
}

/** A call a vision change moved, as text: the call before → this one, the passage that moved it and the PRs that relied on the old text. */
function recheckLines(recheck: CallView["recheck"], indent: string): string[] {
  if (recheck === null) return [];
  const lines = [`${indent}the vision changed; the call was ${recheck.previousCall} (call ${recheck.previousId})`];
  const what = recheck.passageKind === null ? "moved by" : `moved by the line it ${recheck.passageKind}`;
  for (const [index, line] of recheck.passage.split("\n").entries()) lines.push(`${indent}${index === 0 ? what : " ".repeat(what.length)}: > ${line}`);
  for (const pr of recheck.pullRequests) lines.push(`${indent}in-flight work that relied on the old text: ${pr.url}`);
  return lines;
}

function prLines(pr: PullRequestView, indent: string): string[] {
  const lines = [`${indent}solves the problem: ${pr.solves.solved ? "yes" : "NO"}; CI ${pr.facts.ciGreen ? "green" : "NOT green"}; ${pr.facts.files.length} files changed`];
  for (const check of pr.checklist) lines.push(`${indent}criterion ${check.met ? "met" : "UNMET"}: ${check.criterion}`);
  for (const item of pr.beyond) lines.push(`${indent}beyond the criteria, ${item.sort}: ${item.change}`);
  for (const item of pr.needsToChange) lines.push(`${indent}needs to change: ${item}`);
  if (pr.guard !== null) lines.push(`${indent}the model said ${pr.guard.from}; ${pr.guard.detail}`);
  if (pr.cancel) lines.push(`${indent}cancels the PR after ${pr.sendBacks} send-backs`);
  return lines;
}

function statusLine(item: Pick<CallView, "status" | "call" | "settledBy" | "owner">): string {
  switch (item.status) {
    case "waiting":
      return item.call === "ask" ? "waiting for the owner's answer" : "waiting for the owner to confirm";
    case "auto":
      return "acted on at once (confirm mode off)";
    case "owner":
      return item.owner?.collaborator === undefined ? "the owner's call" : `${item.owner.collaborator}'s call, a collaborator's answer`;
    case "superseded":
      return "judged again before the owner settled it";
    case "closed":
      return "the PR was merged or closed before the owner settled it";
    default:
      return `${item.status} by ${item.settledBy === null ? "the owner" : named(item.settledBy)}`;
  }
}

/** A ruling-settled call's answers as lines, each under the name of whoever gave it, with a link to the ticket it settled. */
function rulingViewLines(ruling: RulingView, indent: string): string[] {
  return [
    `${indent}settled by a ruling: ${ruling.answers.length} board answers to "${ruling.kind}" questions, all ${outcomeWords(ruling.outcome)}`,
    ...ruling.answers.map((answer) => `${indent}  - ${answer.by} answered ${outcomeWords(answer.outcome)} on ${answer.issue.url} (${answer.at.slice(0, 10)}): ${answer.words.replace(/\s+/gu, " ").trim()}`),
  ];
}

/** What waits on the owner, as text. */
export function formatWaiting(items: readonly CallView[]): string {
  if (items.length === 0) return "Nothing is waiting on you.";
  const blocks = items.map((item) => {
    const lines =
      item.pr === null
        ? [`${item.repo}#${item.issue!.number}: ${item.issue!.title}`, `  ${item.issue!.url}`]
        : [`${item.repo}#${item.pr.number} (PR, ${item.issue === null ? "no ticket" : `closes #${item.issue.number}`}): ${item.pr.title}`, `  ${item.pr.url}`];
    if (item.call === "ask") {
      lines.push(`  QUESTION (call ${item.id}): ${item.question!.question}`, `  Why it is a question: ${item.question!.why}`, `  entail's reasoning: ${item.reason}`);
    } else {
      lines.push(`  ${item.call.toUpperCase()}, to confirm (call ${item.id}): ${item.reason}`);
    }
    lines.push(...recheckLines(item.recheck, "  "));
    for (const line of item.restsOn.visionLines) lines.push(`  rests on the vision: > ${line.text}`);
    for (const past of item.restsOn.cases) lines.push(`  rests on case ${past.slug}${past.url === null ? "" : ` (${past.url})`}`);
    if (item.ruling !== null) lines.push(...rulingViewLines(item.ruling, "  "));
    if (item.pr !== null) lines.push(...prLines(item.pr, "  "));
    else for (const criterion of item.criteria) lines.push(`  criterion [${criterion.source}]: ${criterion.criterion}`);
    if (item.call === "ask" && item.parts.length > 0) {
      lines.push(`  parts you can take some of (entail answer ${item.repo}#${item.issue!.number} no "<words>" --accept 1,3):`);
      item.parts.forEach((title, index) => lines.push(`    ${index + 1}. ${title}`));
    }
    return lines.join("\n");
  });
  return blocks.join("\n\n");
}
