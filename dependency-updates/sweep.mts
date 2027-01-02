import {
  type ChangedFile,
  type PackageVersion,
  introducedVersions,
  isJudgeable,
  isRecord,
  majorUpdate,
  UnjudgeableError,
} from "./versions.mts";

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
const pageSize = 100;
const requestTimeout = 30_000;
const millisecondsPerDay = 86_400_000;
/** crates.io refuses requests that do not say what sends them. */
const userAgent = "merge-when (https://github.com/ExaDev/merge-when)";

/** GitHub's answer to merging a pull request that is not mergeable. */
const notMergeable = 405;
/** GitHub's answer to merging at a commit that is no longer the head. */
const headMoved = 409;
const mergeRefusals: ReadonlySet<number> = new Set([notMergeable, headMoved]);

/** Thrown when a pull request has to wait for something that time or CI settles. */
class NotYetError extends Error {
  override readonly name = "NotYetError";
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
    throw new Error(`${url} answered ${String(response.status)}`);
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
 * When a registry says a version was published.
 * @throws when the registry does not answer, does not know the version, or has withdrawn it.
 */
async function publishedAt(
  options: SweepOptions,
  { ecosystem, name, version }: PackageVersion,
): Promise<Date> {
  const npm = ecosystem === "npm";
  const url = npm
    ? `https://registry.npmjs.org/${name.replaceAll("/", "%2f")}`
    : `https://crates.io/api/v1/crates/${name}/${version}`;
  const answer: unknown = JSON.parse(
    await request(options, url, { accept: "application/json" }),
  );
  if (!npm && at(answer, "version", "yanked") !== false) {
    throw new UnjudgeableError(`${name} ${version} was withdrawn`);
  }
  const published = new Date(
    npm
      ? textAt(answer, "time", version)
      : textAt(answer, "version", "created_at"),
  );
  if (Number.isNaN(published.getTime())) {
    throw new TypeError(`${url} gives no date for ${version}`);
  }
  return published;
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
      at(run, "conclusion") === "success",
  );
  if (!required) {
    throw new NotYetError(`${options.requiredCheck} has not run`);
  }
  const combined = await github(options, `commits/${commit}/status`);
  if (
    listAt(combined, "statuses").length > 0 &&
    at(combined, "state") !== "success"
  ) {
    throw new NotYetError("a commit status has not passed");
  }
}

/** The messages of a pull request's commits, once every one is known to be Dependabot's own. */
async function dependabotMessages(
  options: SweepOptions,
  path: string,
): Promise<string[]> {
  const commits = await pages(options, `${path}/commits`);
  return commits.map((commit) => {
    if (
      at(commit, "author", "login") !== dependabot ||
      at(commit, "commit", "verification", "verified") !== true
    ) {
      throw new UnjudgeableError("a commit is not Dependabot's own");
    }
    return textAt(commit, "commit", "message");
  });
}

async function changedFiles(
  options: SweepOptions,
  path: string,
  base: string,
  head: string,
): Promise<ChangedFile[]> {
  const listed = await pages(options, `${path}/files`);
  const comparison = await github(options, `compare/${base}...${head}`);
  const ancestor = textAt(comparison, "merge_base_commit", "sha");
  const changed: ChangedFile[] = [];
  for (const file of listed) {
    const name = textAt(file, "filename");
    if (at(file, "status") !== "modified" || !isJudgeable(name)) {
      throw new UnjudgeableError(`it changes ${name}`);
    }
    changed.push({
      path: name,
      before: await fileAt(options, name, ancestor),
      after: await fileAt(options, name, head),
    });
  }
  if (changed.length === 0) throw new UnjudgeableError("it changes no file");
  return changed;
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

async function judgeAndMerge(
  options: SweepOptions,
  pullRequest: unknown,
  number: number,
): Promise<string> {
  const path = `pulls/${String(number)}`;
  const head = textAt(pullRequest, "head", "sha");
  if (at(pullRequest, "draft") !== false)
    throw new NotYetError("it is a draft");
  if (at(pullRequest, "head", "repo", "full_name") !== options.repository) {
    throw new UnjudgeableError("it comes from another repository");
  }
  await checksPassed(options, head);
  const messages = await dependabotMessages(options, path);
  const base = textAt(pullRequest, "base", "ref");
  const files = await changedFiles(options, path, base, head);
  const major = majorUpdate(files, messages);
  if (major !== undefined) {
    throw new UnjudgeableError(`${major} moves to another major version`);
  }
  const versions = introducedVersions(files);
  await oldEnough(options, versions);
  const summary = `${String(versions.length)} new versions, all at least ${String(options.minimumAgeDays)} days old`;
  if (options.dryRun) return `dry run, not merged: ${summary}`;
  // GitHub refuses the merge when the head has moved, so what is merged is what was judged.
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
      const reason = await judgeAndMerge(options, pullRequest, number);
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
