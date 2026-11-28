import assert from "node:assert/strict";
import test from "node:test";
import { runClean, type CleanPrompts, type CleanRepository } from "../src/commands/clean.js";
import { GitClient, nativeGitRunner, type GitRunner } from "../src/git/client.js";
import { Repository } from "../src/git/repository.js";
import type { RepositoryAnalysis, Revalidation } from "../src/types.js";
import { assertExit, branch, commit, git, makeEmptyDirectory, makeRepo, refs, runCliInteractive } from "./helpers.js";

function analysis(candidates = ["alpha", "beta"]): RepositoryAnalysis {
  return {
    repositoryName: "repo", baseBranch: "main", currentBranch: "main",
    branches: ["main", ...candidates].map((name) => ({ name, commitTimestamp: new Date(0), ageDays: 100, author: "A", upstream: undefined, isCurrent: name === "main", isMerged: true, isStale: true, isProtected: name === "main", isCandidate: name !== "main" }))
  };
}

function setup(overrides: Partial<CleanRepository> = {}, candidateNames = ["alpha", "beta"]) {
  const calls: string[] = [];
  const repository: CleanRepository = {
    analyze: async () => analysis(candidateNames),
    revalidate: async (name) => ({ eligible: true } as Revalidation),
    deleteBranch: async (name) => { calls.push(`delete:${name}`); },
    ...overrides
  };
  const lines: string[] = [];
  return { repository, calls, lines, output: { out: (line: string) => lines.push(line), err: (line: string) => lines.push(`ERR:${line}`) } };
}

test("interactive candidates are eligible and initially selected", async () => {
  const fixture = setup(); let observed: unknown; let confirmationCalls = 0;
  const prompts: CleanPrompts = { select: async (options) => { observed = options; return []; }, confirm: async () => { confirmationCalls += 1; return false; } };
  const code = await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.deepEqual(observed, [{ name: "alpha", value: "alpha", checked: true }, { name: "beta", value: "beta", checked: true }]);
  assert.equal(code, 0);
  assert.equal(confirmationCalls, 0);
  assert.deepEqual(fixture.calls, []);
  assert.deepEqual(fixture.lines, ["No branches were removed."]);
});

test("local older-than interactive selection matches dry-run", async () => {
  const fixture = setup();
  fixture.repository.analyze = async () => {
    const value = analysis();
    value.branches.find(({ name }) => name === "beta")!.ageDays = 29;
    return value;
  };
  let choices: unknown;
  const prompts: CleanPrompts = {
    select: async (value) => { choices = value; return ["alpha"]; },
    confirm: async (value) => { assert.deepEqual(value, { message: "Delete 1 branch?", default: false }); return false; }
  };
  assert.equal(await runClean({ ...fixture, prompts, dryRun: false, interactive: true, olderThanDays: 30 }), 0);
  assert.deepEqual(choices, [{ name: "alpha", value: "alpha", checked: true }]);
  assert.equal(fixture.lines[0], "Older than: 30d");
});

test("selection summary precedes confirmation", async () => {
  const fixture = setup(); const events: string[] = [];
  const prompts: CleanPrompts = { select: async () => ["beta", "alpha"], confirm: async () => { events.push(...fixture.lines, "CONFIRM"); return false; } };
  await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.deepEqual(events.slice(-4), ["Selected branches:", "alpha", "beta", "Total: 2", "CONFIRM"].slice(-4));
});

test("cleanup does not mutate before confirmation", async () => {
  const fixture = setup();
  const prompts: CleanPrompts = { select: async () => ["alpha"], confirm: async () => { assert.deepEqual(fixture.calls, []); return false; } };
  await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.deepEqual(fixture.calls, []);
});

test("confirmation defaults to no", async () => {
  const fixture = setup(); let options: unknown;
  const prompts: CleanPrompts = { select: async () => ["alpha"], confirm: async (value) => { options = value; return false; } };
  await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.deepEqual(options, { message: "Delete 1 branch?", default: false });
});

test("confirmation triggers per-branch safety revalidation", async (t) => {
  const checked: string[] = []; const fixture = setup({ revalidate: async (name) => { checked.push(name); return { eligible: true }; } });
  const prompts: CleanPrompts = { select: async () => ["alpha", "beta"], confirm: async () => true };
  await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.deepEqual(checked, ["alpha", "beta"]);
  assert.deepEqual(fixture.calls, ["delete:alpha", "delete:beta"]);

  const realFixture = makeRepo(); t.after(realFixture.cleanup);
  branch(realFixture.dir, "alpha");
  branch(realFixture.dir, "release/1");
  const gitCalls: string[][] = [];
  const runner: GitRunner = async (cwd, args) => {
    gitCalls.push([...args]);
    return nativeGitRunner(cwd, args);
  };
  const repository = new Repository(new GitClient(realFixture.dir, runner));
  assert.deepEqual(await repository.revalidate("alpha"), { eligible: true });
  const currentRead = gitCalls.findIndex((args) => args.join("\0") === ["symbolic-ref", "--quiet", "HEAD"].join("\0"));
  const existenceRead = gitCalls.findIndex((args) => args[0] === "for-each-ref" && args.at(-1) === "refs/heads/");
  const baseRead = gitCalls.findIndex((args) => args.join("\0") === ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"].join("\0"));
  const ancestryRead = gitCalls.findIndex((args) => args.join("\0") === ["merge-base", "--is-ancestor", "refs/heads/alpha", "refs/heads/main"].join("\0"));
  assert.ok(currentRead >= 0, "current branch was re-read");
  assert.ok(existenceRead > currentRead, "local refs were re-read for existence and protection");
  assert.ok(baseRead > existenceRead, "base sources were re-read");
  assert.ok(ancestryRead > baseRead, "ancestry was re-read after identity safety facts");
  assert.deepEqual(await repository.revalidate("release/1"), { eligible: false, reason: "is protected" });
  assert.equal(gitCalls.some((args) => args[0] === "branch" && args[1] === "-d"), false);
  await assert.rejects(repository.deleteBranch("alpha", "0".repeat(40)), /changed after revalidation/);
  assert.equal(gitCalls.some((args) => args[0] === "branch" && args[1] === "-D"), false);
  await repository.deleteBranch("alpha", git(realFixture.dir, "rev-parse", "alpha"));
  assert.deepEqual(gitCalls.at(-1), ["branch", "-D", "--", "alpha"]);
});

test("revalidation skips all five ineligible states", async () => {
  const reasons: Record<string, Revalidation | Error> = {
    current: { eligible: false, reason: "is now the current branch" }, protected: { eligible: false, reason: "is protected" }, unmerged: { eligible: false, reason: "is no longer merged" }, missing: { eligible: false, reason: "no longer exists" }, unreadable: new Error("could not be read")
  };
  const fixture = setup({ revalidate: async (name) => { const value = reasons[name]; if (value instanceof Error) throw value; return value; } }, Object.keys(reasons));
  const prompts: CleanPrompts = { select: async () => Object.keys(reasons), confirm: async () => true };
  const code = await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.equal(code, 1); assert.deepEqual(fixture.calls, []);
  for (const name of Object.keys(reasons)) assert.match(fixture.lines.join("\n"), new RegExp(`Skipped ${name}:`));
});

test("local revalidation enforces older-than before deletion", async (t) => {
  const observed: Array<number | undefined> = [];
  const fixture = setup({ revalidate: async (_name, _base, olderThanDays) => {
    observed.push(olderThanDays);
    return { eligible: false, reason: "is newer than the 30d age filter" };
  } }, ["alpha"]);
  const prompts: CleanPrompts = { select: async () => ["alpha"], confirm: async () => true };
  assert.equal(await runClean({ ...fixture, prompts, dryRun: false, interactive: true, olderThanDays: 30 }), 1);
  assert.deepEqual(observed, [30]);
  assert.deepEqual(fixture.calls, []);
  assert.match(fixture.lines.join("\n"), /Skipped alpha: is newer than the 30d age filter/);

  const real = makeRepo(); t.after(real.cleanup);
  git(real.dir, "checkout", "-q", "-b", "old");
  commit(real.dir, "old.txt", "old\n", "old", new Date(Date.now() - 31 * 86_400_000).toISOString());
  git(real.dir, "checkout", "-q", "main"); git(real.dir, "merge", "-q", "--no-ff", "-m", "merge old", "old");
  git(real.dir, "checkout", "-q", "-b", "young");
  commit(real.dir, "young.txt", "young\n", "young");
  git(real.dir, "checkout", "-q", "main"); git(real.dir, "merge", "-q", "--no-ff", "-m", "merge young", "young");
  const repository = new Repository(new GitClient(real.dir));
  assert.deepEqual(await repository.revalidate("old", undefined, 30), { eligible: true });
  assert.deepEqual(await repository.revalidate("young", undefined, 30), { eligible: false, reason: "is newer than the 30d age filter" });
});

test("eligible branch uses one safe delete invocation", async () => {
  const fixture = setup({}, ["-topic with spaces"]);
  const prompts: CleanPrompts = { select: async () => ["-topic with spaces"], confirm: async () => true };
  await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.deepEqual(fixture.calls, ["delete:-topic with spaces"]);

  const gitCalls: string[][] = [];
  const runner: GitRunner = async (_cwd, args) => { gitCalls.push([...args]); return { stdout: "", stderr: "" }; };
  await new GitClient("/tmp/repository", runner).deleteBranch("-topic with spaces");
  assert.deepEqual(gitCalls, [["branch", "-D", "--", "-topic with spaces"]]);
});

test("partial deletion continues and exits one", async (t) => {
  const evaluated: string[] = [];
  const fixture = setup({
    revalidate: async (name) => { evaluated.push(name); return { eligible: true }; },
    deleteBranch: async (name) => { if (name === "alpha") throw new Error("Git refused"); fixture.calls.push(`delete:${name}`); }
  });
  const prompts: CleanPrompts = { select: async () => ["alpha", "beta"], confirm: async () => true };
  const code = await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.equal(code, 1); assert.deepEqual(evaluated, ["alpha", "beta"]); assert.deepEqual(fixture.calls, ["delete:beta"]);
  assert.match(fixture.lines.join("\n"), /Failed alpha: Git refused/);

  const processFixture = makeRepo();
  branch(processFixture.dir, "alpha");
  branch(processFixture.dir, "beta");
  const linkedWorktree = makeEmptyDirectory("branch-care-worktree-");
  git(processFixture.dir, "worktree", "add", "-q", linkedWorktree.dir, "alpha");
  t.after(() => {
    try { git(processFixture.dir, "worktree", "remove", "--force", linkedWorktree.dir); } catch {}
    linkedWorktree.cleanup();
    processFixture.cleanup();
  });
  const before = refs(processFixture.dir);
  const result = await runCliInteractive(processFixture.dir, ["clean"], [
    { waitFor: "Branches safe to delete:", input: "\r" },
    { waitFor: "Delete 2 branches?", input: "y\r" }
  ]);
  assertExit(result, 1);
  assert.match(result.stdout, /Failed alpha:/);
  assert.match(result.stdout, /used by worktree at/);
  assert.match(result.stdout, /Deleted beta/);
  assert.match(before, /refs\/heads\/alpha/);
  assert.match(refs(processFixture.dir), /refs\/heads\/alpha/);
  assert.doesNotMatch(refs(processFixture.dir), /refs\/heads\/beta/);
});

test("empty cleanup skips prompts", async (t) => {
  const fixture = setup({}, []); let count = 0;
  const prompts: CleanPrompts = { select: async () => { count++; return []; }, confirm: async () => { count++; return false; } };
  const code = await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.equal(code, 0); assert.equal(count, 0); assert.deepEqual(fixture.lines, ["No branches are safe to delete."]);

  const processFixture = makeRepo(); t.after(processFixture.cleanup);
  const result = await runCliInteractive(processFixture.dir, ["clean"], []);
  assertExit(result, 0);
  assert.match(result.stdout, /No branches are safe to delete\./);
});

test("deselected branch is not evaluated or deleted after confirmation", async () => {
  const evaluated: string[] = [];
  const fixture = setup({ revalidate: async (name) => { evaluated.push(name); return { eligible: true }; } });
  const prompts: CleanPrompts = { select: async () => ["alpha"], confirm: async () => true };
  const code = await runClean({ ...fixture, prompts, dryRun: false, interactive: true });
  assert.equal(code, 0);
  assert.deepEqual(evaluated, ["alpha"]);
  assert.deepEqual(fixture.calls, ["delete:alpha"]);
  assert.doesNotMatch(fixture.lines.join("\n"), /beta/);
});

test("cleanup deletes a branch merged into base while a different unmerged branch is checked out", async (t) => {
  const fixture = makeRepo(); t.after(fixture.cleanup);
  git(fixture.dir, "checkout", "-q", "-b", "old");
  commit(fixture.dir, "old.txt", "old\n", "old work");
  git(fixture.dir, "checkout", "-q", "main");
  git(fixture.dir, "merge", "-q", "--ff-only", "old");
  git(fixture.dir, "checkout", "-q", "-b", "feature", "HEAD~1");
  commit(fixture.dir, "feature.txt", "feature\n", "feature work");
  const result = await runCliInteractive(fixture.dir, ["clean"], [
    { waitFor: "Branches safe to delete:", input: "\r" },
    { waitFor: "Delete 1 branch?", input: "y\r" }
  ]);
  assertExit(result, 0);
  assert.match(result.stdout, /Deleted old/);
  assert.doesNotMatch(refs(fixture.dir), /refs\/heads\/old /);
  assert.match(refs(fixture.dir), /refs\/heads\/feature /);
});
