import { appendFileSync } from "node:fs";
import { sweep } from "./sweep.mts";

/**
 * An input of the action. GitHub passes each one as an environment variable.
 * @throws when a required input is empty.
 */
function input(name: string): string {
  const value = process.env[`INPUT_${name.toUpperCase()}`]?.trim();
  if (value === undefined || value === "") {
    throw new Error(`the ${name} input is empty`);
  }
  return value;
}

function environment(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set`);
  return value;
}

const mergeMethods = ["rebase", "squash", "merge"];

const mergeMethod = input("merge-method");
if (!mergeMethods.includes(mergeMethod)) {
  throw new Error(`merge-method is ${mergeMethod}`);
}
const minimumAgeDays = Number(input("minimum-age-days"));
/** The least any caller may ask for. An urgent update is merged by hand instead. */
const shortestAgeDays = 7;
if (!Number.isFinite(minimumAgeDays) || minimumAgeDays < shortestAgeDays) {
  throw new Error(
    `minimum-age-days is not a number of at least ${String(shortestAgeDays)}`,
  );
}

const dryRun = input("dry-run") !== "false";
const outcomes = await sweep(
  {
    repository: environment("GITHUB_REPOSITORY"),
    apiUrl: environment("GITHUB_API_URL"),
    readToken: input("read-token"),
    mergeToken: input("merge-token"),
    requiredCheck: input("required-check"),
    minimumAgeDays,
    mergeMethod,
    dryRun,
    now: new Date(),
    fetcher: fetch,
  },
  input("base"),
);

for (const { number, verdict, reason } of outcomes) {
  console.log(
    `${verdict === "failed" ? "::error::" : ""}Pull request ${String(number)}, ${verdict}: ${reason}`,
  );
}
if (outcomes.length === 0) console.log("No open Dependabot pull request.");
const merged = dryRun
  ? []
  : outcomes.filter(({ verdict }) => verdict === "merged");
appendFileSync(
  environment("GITHUB_OUTPUT"),
  `merged=${merged.map(({ number }) => String(number)).join(" ")}\n`,
);
if (outcomes.some(({ verdict }) => verdict === "failed")) process.exitCode = 1;
