import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { changeRepoSettings, checkSettingsChange, confirmCall, formatLog, latestCallOn, logItems, repoViews, waitingItems } from "../src/owner.ts";
import { OperationalLog } from "../src/operational-log.ts";
import { readLog, repoState, type CallEntry } from "../src/records.ts";
import { standingReader } from "../src/watch.ts";
import { harness, OWNER, OWNER_ACCOUNT, REPO, REPORTER, verdict, type Harness } from "./watch-fixture.ts";

const STRANGER_ID = 4004;

/** A harness whose forge reports the stranger as having no write access, with a log a test can read. */
function gated(t: TestContext, options: { confirm?: boolean } = {}): { h: Harness; events: () => { event: string; [field: string]: unknown }[]; stranger: ReturnType<Harness["forge"]["account"]> } {
  const h = harness(t, { confirm: options.confirm ?? false });
  const directory = mkdtempSync(join(tmpdir(), "entail-outsider-log-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const lines: string[] = [];
  const log = new OperationalLog(directory, { echo: (line) => lines.push(line) });
  const stranger = h.forge.account(STRANGER_ID, "stranger");
  h.forge.outsiders.add(STRANGER_ID);
  const pass = h.pass;
  h.pass = (overrides) => pass({ log, ...overrides });
  return { h, events: () => lines.map((line) => JSON.parse(line) as { event: string }), stranger };
}

const callOn = (h: Harness, number: number): CallEntry => readLog(h.dataDirectory, h.repo).findLast((entry): entry is CallEntry => entry.type === "call" && entry.issue.number === number)!;

test("the outsider gate is on by default and the owner turns it off per repo, logged under their name", (t) => {
  const h = harness(t);
  assert.equal(repoState(REPO, readLog(h.dataDirectory, REPO)).outsiderGate, true);
  assert.equal(repoViews(h.dataDirectory, { owner: OWNER, model: "claude-opus-5-5", effort: "low" })[0]!.outsiderGate, true);
  assert.deepEqual(checkSettingsChange({ outsiderGate: false }), { outsiderGate: false });
  assert.throws(() => checkSettingsChange({ outsiderGate: "off" }), /outsiderGate is true or false/u);
  assert.equal(changeRepoSettings(h.dataDirectory, REPO, OWNER, { outsiderGate: false }).outsiderGate, false);
  changeRepoSettings(h.dataDirectory, REPO, OWNER, { outsiderGate: false });
  assert.equal(readLog(h.dataDirectory, REPO).filter((entry) => entry.type === "settings").length, 1, "only a real change is logged");
  assert.match(formatLog(logItems(h.dataDirectory, [], REPO), { repoColumn: false }), /set outsider gate off/u);
  assert.equal(changeRepoSettings(h.dataDirectory, REPO, OWNER, { outsiderGate: true }).outsiderGate, true);
});

test("with confirm mode off, an outsider's go waits for the owner and is logged with the reason; the owner's own issue is acted on at once", async (t) => {
  const { h, events, stranger } = gated(t);
  h.forge.file(21, "Count words in markdown", "", { author: stranger });
  h.forge.file(22, "Count words in rst", "", { author: REPORTER });
  h.script(21, verdict());
  h.script(22, verdict());
  await h.pass();
  const held = callOn(h, 21);
  assert.equal(held.confirm, true);
  assert.equal(held.outsider, true);
  assert.deepEqual(waitingItems(h.dataDirectory, []).map((item) => item.issue!.number), [21]);
  assert.equal(h.forge.labelWrites.includes("+entail:go #21"), false, "no label until the owner confirms");
  const open = callOn(h, 22);
  assert.equal(open.confirm, false);
  assert.equal("outsider" in open, false);
  assert.ok(h.forge.labelWrites.includes("+entail:go #22"), "the writer's issue goes ahead as before");
  const hold = events().find((event) => event.event === "outsider-issue-held");
  assert.ok(hold);
  assert.equal(hold.issue, 21);
  assert.match(String(hold.reason), /no write access for stranger/u);
  assert.ok(h.printed.some((line) => /#21: held for the owner's confirmation though confirm mode is off: the author is an outsider/u.test(line)));
  // The owner's confirmation lets it go ahead.
  await confirmCall(h.dataDirectory, latestCallOn(h.dataDirectory, REPO, 21), OWNER, new Date(Date.now() - 60_000));
  await h.pass();
  assert.ok(h.forge.labelWrites.includes("+entail:go #21"));
});

test("with the gate off, an outsider's issue is acted on as before", async (t) => {
  const { h, events, stranger } = gated(t);
  changeRepoSettings(h.dataDirectory, REPO, OWNER, { outsiderGate: false });
  h.forge.file(21, "Count words in markdown", "", { author: stranger });
  h.script(21, verdict());
  await h.pass();
  assert.equal(callOn(h, 21).confirm, false);
  assert.ok(h.forge.labelWrites.includes("+entail:go #21"));
  assert.equal(events().some((event) => event.event === "outsider-issue-held"), false);
});

test("the owner's account, a collaborator the owner allowed, and a writer are insiders, whoever is asked first", async (t) => {
  const { h, stranger } = gated(t);
  const insiderNamed = h.forge.account(5005, "Sam");
  h.forge.outsiders.add(5005);
  changeRepoSettings(h.dataDirectory, REPO, OWNER, { allow: "sam" });
  h.forge.outsiders.add(OWNER_ACCOUNT.id);
  const standing = standingReader(repoState(REPO, readLog(h.dataDirectory, REPO)), h.forge);
  assert.equal((await standing(OWNER_ACCOUNT)).insider, true, "the account entail runs as");
  assert.equal((await standing(insiderNamed)).insider, true, "a collaborator the owner allowed, by name");
  assert.equal((await standing(stranger)).insider, false);
  assert.equal((await standing(REPORTER)).insider, true, "the forge reports write access");
  assert.match((await standing(stranger)).why, /not the owner or a collaborator the owner allowed/u);
});

test("an outsider's /entail comment triggers no run and is logged with the reason; a writer's does", async (t) => {
  const { h, events, stranger } = gated(t);
  h.forge.file(3, "An old request", "", { createdAt: "2026-11-01T00:00:00Z", author: REPORTER });
  h.forge.comment(3, "/entail please take a look", stranger);
  const report = await h.pass();
  assert.equal(report.judged, 0);
  assert.deepEqual(readLog(h.dataDirectory, REPO).filter((entry) => entry.type === "call"), []);
  const ignored = events().find((event) => event.event === "outsider-mention-ignored");
  assert.ok(ignored);
  assert.equal(ignored.issue, 3);
  assert.equal(ignored.author, "stranger");
  assert.match(String(ignored.reason), /no write access/u);
  h.script(3, verdict());
  h.forge.comment(3, "/entail please take a look", REPORTER);
  assert.equal((await h.pass()).judged, 1);
  assert.equal(callOn(h, 3).trigger, "mention");
});

test("with the gate off, an outsider's /entail comment triggers a run", async (t) => {
  const { h, stranger } = gated(t);
  changeRepoSettings(h.dataDirectory, REPO, OWNER, { outsiderGate: false });
  h.forge.file(3, "An old request", "", { createdAt: "2026-11-01T00:00:00Z", author: REPORTER });
  h.forge.comment(3, "/entail please take a look", stranger);
  h.script(3, verdict());
  assert.equal((await h.pass()).judged, 1);
});

test("an outsider's /entail comment on an issue that changed is ignored, and the issue is judged on its own", async (t) => {
  const { h, stranger } = gated(t);
  h.forge.file(4, "Count words in markdown", "", { author: REPORTER });
  h.forge.comment(4, "/entail go", stranger);
  h.script(4, verdict());
  await h.pass();
  assert.equal(callOn(h, 4).trigger, "new");
  assert.deepEqual(callOn(h, 4).mentions, []);
});

test("the gate reads the same on GitLab", async (t) => {
  const h = harness(t, { confirm: false, forge: "gitlab" });
  const stranger = h.forge.account(STRANGER_ID, "stranger");
  h.forge.outsiders.add(STRANGER_ID);
  h.forge.file(21, "Count words in markdown", "", { author: stranger });
  h.script(21, verdict());
  await h.pass();
  assert.equal(callOn(h, 21).confirm, true);
  assert.equal(callOn(h, 21).outsider, true);
});

test("a held outsider call keeps waiting on the next pass", async (t) => {
  const { h, stranger } = gated(t);
  h.forge.file(21, "Count words in markdown", "", { author: stranger });
  h.script(21, verdict());
  await h.pass();
  assert.equal(callOn(h, 21).outsider, true);
  await h.pass();
  assert.equal(callOn(h, 21).confirm, true);
});
