import {
  isRecord,
  type PackageVersion,
  UnjudgeableError,
} from "./lockfiles.mts";
import { type ChangedFile, isJudgeable, readChanges } from "./versions.mts";

/** The part of `fetch` this action uses, so that tests can answer in its place. */
export type Fetcher = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  text: () => Promise<string>;
}>;

/** What one sweep needs to know. */
export interface SweepOptions {
  readonly repository: string;
  readonly apiUrl: string;
  readonly readToken: string;
  readonly mergeToken: string;
  readonly requiredCheck: string;
  readonly minimumAgeDays: number;
  readonly mergeMethod: string;
  readonly dryRun: boolean;
  readonly now: Date;
  readonly fetcher: Fetcher;
}

/**
 * What became of one pull request. `merged` was merged, or would have been in a dry run. `waiting` is looked at again by the next sweep. `person` needs somebody to read it. `failed` could not be judged because a lookup failed, and is looked at again too.
 */
export interface Outcome {
  readonly number: number;
  readonly verdict: "merged" | "waiting" | "person" | "failed";
  readonly reason: string;
}

const dependabot = "dependabot[bot]";
/** The account GitHub itself commits with, and signs for, when an app such as Dependabot writes through its API. */
const githubCommitter = "web-flow";
/** The app that reports the check runs of workflows. */
const workflowApp = "github-actions";
/** GitHub's comparison lists no more files than this, and does not say when it left some out. */
const comparisonFileLimit = 300;
const pageSize = 100;
const requestTimeout = 30_000;
const millisecondsPerDay = 86_400_000;
/** A date with its time, in UTC. JavaScript would read less than that as the start of a year or a day. */
const fullTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/;
/** crates.io refuses requests that do not say what sends them. */
const userAgent = "merge-when (https://github.com/ExaDev/merge-when)";

const notFound = 404;
/** GitHub's answer to merging a pull request that is not mergeable. */
const notMergeable = 405;
/** GitHub's answer to merging at a commit that is no longer the head. */
const headMoved = 409;
const mergeRefusals: ReadonlySet<number> = new Set([notMergeable, headMoved]);

/** Thrown when a pull request has to wait for something that time or CI settles. */
class NotYetError extends Error {
  override readonly name = "NotYetError";
}

/** Thrown when an address has nothing behind it. */
class MissingError extends Error {
  override readonly name = "MissingError";
}

function at(value: unknown, ...path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    current = isRecord(current) ? current[key] : undefined;
  }
  return current;
}

function textAt(value: unknown, ...path: readonly string[]): string {
  const found = at(value, ...path);
  if (typeof found !== "string") {
    throw new TypeError(`the answer has no text at ${path.join(".")}`);
  }
  return found;
}

function listAt(value: unknown, ...path: readonly string[]): unknown[] {
  const found = at(value, ...path);
  if (!Array.isArray(found)) {
    throw new TypeError(`the answer has no list at ${path.join(".")}`);
  }
  return found;
}

/** Sends one request and answers with its body. Anything but a success is an error, a missing page included. */
async function request(
  options: SweepOptions,
  url: string,
  headers: Readonly<Record<string, string>>,
  method = "GET",
  body?: string,
): Promise<string> {
  const response = await options.fetcher(url, {
    method,
    headers: { "user-agent": userAgent, ...headers },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(requestTimeout),
  });
  if (method === "PUT" && mergeRefusals.has(response.status)) {
    throw new NotYetError("GitHub would not merge it, for a conflict say");
  }
  if (!response.ok) {
    const answer = `${url} answered ${String(response.status)}`;
    throw response.status === notFound
      ? new MissingError(answer)
      : new Error(answer);
  }
  return response.text();
}

async function github(options: SweepOptions, path: string): Promise<unknown> {
  const text = await request(
    options,
    `${options.apiUrl}/repos/${options.repository}/${path}`,
    {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${options.readToken}`,
    },
  );
  const answer: unknown = JSON.parse(text);
  return answer;
}

/** Every item of a paged GitHub list, which is the answer itself or the list under a key of it. */
async function pages(
  options: SweepOptions,
  path: string,
  ...key: readonly string[]
): Promise<unknown[]> {
  const items: unknown[] = [];
  const separator = path.includes("?") ? "&" : "?";
  for (let page = 1; ; page += 1) {
    const answer = await github(
      options,
      `${path}${separator}per_page=${String(pageSize)}&page=${String(page)}`,
    );
    const found = listAt(answer, ...key);
    items.push(...found);
    if (found.length < pageSize) return items;
  }
}

async function fileAt(
  options: SweepOptions,
  path: string,
  commit: string,
): Promise<string> {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return request(
    options,
    `${options.apiUrl}/repos/${options.repository}/contents/${encoded}?ref=${commit}`,
    {
      accept: "application/vnd.github.raw+json",
      authorization: `Bearer ${options.readToken}`,
    },
  );
}

/**
 * When a registry says a version was published, once the registry's checksum is known to be the lockfile's, so that the date belongs to the file that will be installed.
 * @throws when the registry does not answer in full, does not know the version, or has withdrawn it.
 */
async function publishedAt(
  options: SweepOptions,
  { ecosystem, name, version, checksum }: PackageVersion,
): Promise<Date> {
  const npm = ecosystem === "npm";
  const url = npm
    ? `https://registry.npmjs.org/${name.replaceAll("/", "%2f")}`
    : `https://crates.io/api/v1/crates/${name}/${version}`;
  const answer: unknown = JSON.parse(
    await request(options, url, { accept: "application/json" }),
  );
  const record = npm ? at(answer, "versions", version) : at(answer, "version");
  if (
    at(record, npm ? "name" : "crate") !== name ||
    at(record, npm ? "version" : "num") !== version
  ) {
    throw new Error(`${url} does not describe ${version}`);
  }
  const expected = npm
    ? textAt(record, "dist", "integrity")
    : textAt(record, "checksum");
  if (checksum !== undefined && expected !== checksum) {
    throw new UnjudgeableError(
      `the lockfile's checksum for ${name} ${version} is not the registry's`,
    );
  }
  if (!npm && at(record, "yanked") !== false) {
    throw new UnjudgeableError(`${name} ${version} was withdrawn`);
  }
  const time = npm
    ? textAt(answer, "time", version)
    : textAt(record, "created_at");
  const date = new Date(time);
  // JavaScript moves a day that does not exist into the next month, so the date has to come back as it was.
  if (
    !fullTime.test(time) ||
    Number.isNaN(date.getTime()) ||
    !date.toISOString().startsWith(time.slice(0, "2026-01-01T00:00:00".length))
  ) {
    throw new TypeError(`${url} gives no full date for ${version}`);
  }
  return date;
}

/** Refuses a pull request whose head commit has not passed every check, the required one among them. */
async function checksPassed(
  options: SweepOptions,
  commit: string,
): Promise<void> {
  const runs = await pages(
    options,
    `commits/${commit}/check-runs`,
    "check_runs",
  );
  const summary = await github(options, `commits/${commit}/check-runs`);
  // A run that starts between two pages can push another onto both.
  const distinct = new Set(runs.map((run) => at(run, "id")));
  if (
    at(summary, "total_count") !== runs.length ||
    distinct.size !== runs.length
  ) {
    throw new Error("GitHub did not list every check run");
  }
  const passed = new Set(["success", "skipped", "neutral"]);
  const unfinished = runs.find((run) => at(run, "status") !== "completed");
  if (unfinished !== undefined) {
    throw new NotYetError(`${textAt(unfinished, "name")} has not finished`);
  }
  const failed = runs.find((run) => !passed.has(textAt(run, "conclusion")));
  if (failed !== undefined) {
    throw new NotYetError(`${textAt(failed, "name")} did not pass`);
  }
  const required = runs.some(
    (run) =>
      at(run, "name") === options.requiredCheck &&
      at(run, "app", "slug") === workflowApp &&
      at(run, "conclusion") === "success",
  );
  if (!required) {
    throw new NotYetError(`${options.requiredCheck} has not run`);
  }
  const combined = await github(options, `commits/${commit}/status`);
  const statuses = await pages(options, `commits/${commit}/status`, "statuses");
  if (at(combined, "total_count") !== statuses.length) {
    throw new Error("GitHub did not list every commit status");
  }
  if (statuses.length > 0 && at(combined, "state") !== "success") {
    throw new NotYetError("a commit status has not passed");
  }
}

/** Everything between the base branch and one commit, as GitHub compares the two, which a later push cannot alter. */
interface Comparison {
  readonly messages: readonly string[];
  readonly files: readonly ChangedFile[];
}

/** Refuses a commit that GitHub did not sign for Dependabot. GitHub signs what an app commits through its API as that app, and nobody else can commit so as Dependabot. */
function dependabotMessage(commit: unknown): string {
  if (
    at(commit, "author", "login") !== dependabot ||
    at(commit, "committer", "login") !== githubCommitter ||
    at(commit, "commit", "verification", "verified") !== true
  ) {
    throw new UnjudgeableError("a commit is not Dependabot's own");
  }
  return textAt(commit, "commit", "message");
}

async function compare(
  options: SweepOptions,
  base: string,
  head: string,
): Promise<Comparison> {
  const comparison = await github(
    options,
    `compare/${encodeURIComponent(base)}...${head}`,
  );
  const commits = listAt(comparison, "commits");
  if (
    commits.length === 0 ||
    at(comparison, "total_commits") !== commits.length
  ) {
    throw new UnjudgeableError("GitHub did not list every commit");
  }
  const messages = commits.map(dependabotMessage);
  const listed = listAt(comparison, "files");
  if (listed.length === 0 || listed.length >= comparisonFileLimit) {
    throw new UnjudgeableError("GitHub did not list every file");
  }
  const ancestor = textAt(comparison, "merge_base_commit", "sha");
  const files: ChangedFile[] = [];
  for (const file of listed) {
    const name = textAt(file, "filename");
    if (at(file, "status") !== "modified" || !isJudgeable(name)) {
      throw new UnjudgeableError(`it changes ${name}`);
    }
    files.push({
      path: name,
      before: await fileAt(options, name, ancestor),
      after: await fileAt(options, name, head),
    });
  }
  return { messages, files };
}

/** Matches a setting of Cargo's configuration that can make it install something else than crates.io's release. */
const cargoRedirect =
  /^\s*\[?\s*["']?(?:source|patch|paths|registry|include)\b/m;

/** Refuses a Cargo lockfile whose repository tells Cargo to install from somewhere else. The lockfile itself goes on naming crates.io then. */
async function cargoSourcesKept(
  options: SweepOptions,
  files: readonly ChangedFile[],
  commit: string,
): Promise<void> {
  const folders = new Set<string>();
  for (const { path } of files) {
    if (path !== "Cargo.lock" && !path.endsWith("/Cargo.lock")) continue;
    // Cargo reads the configuration of every folder above the one it runs in.
    const parents = path.split("/").slice(0, -1);
    for (let depth = 0; depth <= parents.length; depth += 1) {
      folders.add([...parents.slice(0, depth), ".cargo"].join("/"));
    }
  }
  for (const folder of folders) {
    for (const name of [`${folder}/config.toml`, `${folder}/config`]) {
      try {
        if (cargoRedirect.test(await fileAt(options, name, commit))) {
          throw new UnjudgeableError(
            `${name} changes where Cargo installs from`,
          );
        }
      } catch (error) {
        if (!(error instanceof MissingError)) throw error;
      }
    }
  }
}

/** Refuses a pull request that brings in a version younger than the minimum age, however it comes in. */
async function oldEnough(
  options: SweepOptions,
  versions: readonly PackageVersion[],
): Promise<void> {
  for (const version of versions) {
    const published = await publishedAt(options, version);
    const age =
      (options.now.getTime() - published.getTime()) / millisecondsPerDay;
    if (age < options.minimumAgeDays) {
      throw new NotYetError(
        `${version.name} ${version.version} is ${age.toFixed(1)} days old`,
      );
    }
  }
}

/** Refuses a pull request that is not an open one of this repository, at one commit, into one branch. */
function assertSame(
  options: SweepOptions,
  pullRequest: unknown,
  head: string,
  base: string,
): void {
  if (at(pullRequest, "draft") !== false)
    throw new NotYetError("it is a draft");
  if (at(pullRequest, "head", "repo", "full_name") !== options.repository) {
    throw new UnjudgeableError("it comes from another repository");
  }
  if (
    at(pullRequest, "state") !== "open" ||
    at(pullRequest, "head", "sha") !== head ||
    at(pullRequest, "base", "ref") !== base
  ) {
    throw new NotYetError("it changed while it was being judged");
  }
}

async function judgeAndMerge(
  options: SweepOptions,
  pullRequest: unknown,
  number: number,
  base: string,
): Promise<string> {
  const path = `pulls/${String(number)}`;
  const head = textAt(pullRequest, "head", "sha");
  assertSame(options, pullRequest, head, base);
  await checksPassed(options, head);
  const { files, messages } = await compare(options, base, head);
  const { major, versions } = readChanges(files, messages);
  if (major !== undefined) {
    throw new UnjudgeableError(`${major} moves to another major version`);
  }
  await cargoSourcesKept(options, files, head);
  await oldEnough(options, versions);
  const summary = `${String(versions.length)} versions, all at least ${String(options.minimumAgeDays)} days old`;
  if (options.dryRun) return `dry run, not merged: ${summary}`;
  // The lookups above take time, in which a check can be started again.
  await checksPassed(options, head);
  // The merge request names the commit, so GitHub refuses it when the head has moved. It cannot name the base branch, so that is read again just before, and only somebody who may merge anyway could still change it.
  assertSame(options, await github(options, path), head, base);
  await request(
    options,
    `${options.apiUrl}/repos/${options.repository}/${path}/merge`,
    {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${options.mergeToken}`,
    },
    "PUT",
    JSON.stringify({ sha: head, merge_method: options.mergeMethod }),
  );
  return summary;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function verdictOf(error: unknown): Outcome["verdict"] {
  if (error instanceof NotYetError) return "waiting";
  return error instanceof UnjudgeableError ? "person" : "failed";
}

/** Looks at every open Dependabot pull request into the default branch and merges the ones that may be. One that cannot be judged never stops the others. */
export async function sweep(
  options: SweepOptions,
  baseBranch: string,
): Promise<Outcome[]> {
  const open = await pages(
    options,
    `pulls?state=open&sort=created&direction=asc&base=${encodeURIComponent(baseBranch)}`,
  );
  const outcomes: Outcome[] = [];
  for (const pullRequest of open) {
    if (at(pullRequest, "user", "login") !== dependabot) continue;
    const number = Number(at(pullRequest, "number"));
    try {
      const reason = await judgeAndMerge(
        options,
        pullRequest,
        number,
        baseBranch,
      );
      outcomes.push({ number, verdict: "merged", reason });
    } catch (error) {
      outcomes.push({
        number,
        verdict: verdictOf(error),
        reason: reasonOf(error),
      });
    }
  }
  return outcomes;
}
