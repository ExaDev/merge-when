/** The package registries whose lockfiles this action can read. */
export type Ecosystem = "npm" | "cargo";

/** One exact package version, as a lockfile names it. */
export interface PackageVersion {
  readonly ecosystem: Ecosystem;
  readonly name: string;
  readonly version: string;
}

/** Thrown when a file says something this action cannot judge, so that a person has to look. */
export class UnjudgeableError extends Error {
  override readonly name = "UnjudgeableError";
}

const exactVersion = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

/** Whether a value is an object with string keys, rather than an array or a primitive. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unquote(text: string): string {
  return text.replace(/^(['"])(.*)\1$/, "$2");
}

/**
 * The packages of a pnpm lockfile. Every document of the file is read, because pnpm writes one for its own version beside the project's.
 * @throws an UnjudgeableError when the file is not a version 9 lockfile.
 */
function pnpmVersions(text: string): PackageVersion[] {
  if (!/^lockfileVersion: '?9\./m.test(text)) {
    throw new UnjudgeableError("pnpm-lock.yaml is not lockfile version 9");
  }
  const found: PackageVersion[] = [];
  let section = "";
  for (const line of text.split("\n")) {
    const heading = /^([A-Za-z]+):/.exec(line)?.[1];
    if (heading !== undefined) section = heading;
    const key = /^ {2}(\S.*?):(?: \{\})?$/.exec(line)?.[1];
    if (section !== "packages" || key === undefined) continue;
    const entry = unquote(key).replace(/\(.*$/, "");
    const at = entry.indexOf("@", 1);
    found.push({
      ecosystem: "npm",
      name: entry.slice(0, at),
      version: entry.slice(at + 1),
    });
  }
  return found;
}

/**
 * The packages of an npm lockfile. Workspace members and links are the repository's own code, and a bundled package is part of the package that carries it, so none of them is listed.
 * @throws an UnjudgeableError when the file is not a version 2 or 3 lockfile.
 */
function npmVersions(text: string): PackageVersion[] {
  const lockfile: unknown = JSON.parse(text);
  if (!isRecord(lockfile) || !isRecord(lockfile.packages)) {
    throw new UnjudgeableError("package-lock.json has no packages map");
  }
  const found: PackageVersion[] = [];
  const folder = "node_modules/";
  for (const [path, entry] of Object.entries(lockfile.packages)) {
    if (!path.includes(folder) || !isRecord(entry)) continue;
    if (entry.link === true || entry.inBundle === true) continue;
    const { name, resolved, version } = entry;
    const fromRegistry =
      typeof resolved === "string" &&
      resolved.startsWith("https://registry.npmjs.org/");
    found.push({
      ecosystem: "npm",
      name:
        typeof name === "string"
          ? name
          : path.slice(path.lastIndexOf(folder) + folder.length),
      version: fromRegistry ? String(version) : String(resolved),
    });
  }
  return found;
}

/** The packages of a Cargo lockfile. A package without a source is a member of the workspace, so it is not listed. */
function cargoVersions(text: string): PackageVersion[] {
  const field = (block: string, name: string): string | undefined =>
    new RegExp(`^${name} = "(.*)"$`, "m").exec(block)?.[1];
  return text
    .split("[[package]]")
    .slice(1)
    .flatMap((block): PackageVersion[] => {
      const name = field(block, "name");
      const source = field(block, "source");
      const version = field(block, "version");
      if (name === undefined || version === undefined) {
        throw new UnjudgeableError("Cargo.lock has a package without a name");
      }
      if (source === undefined) return [];
      const fromRegistry =
        source === "registry+https://github.com/rust-lang/crates.io-index";
      return [
        { ecosystem: "cargo", name, version: fromRegistry ? version : source },
      ];
    });
}

const lockfileReaders: ReadonlyMap<string, (text: string) => PackageVersion[]> =
  new Map([
    ["pnpm-lock.yaml", pnpmVersions],
    ["package-lock.json", npmVersions],
    ["Cargo.lock", cargoVersions],
  ]);

const manifestLockfiles: ReadonlyMap<string, readonly string[]> = new Map([
  ["package.json", ["pnpm-lock.yaml", "package-lock.json"]],
  ["pnpm-workspace.yaml", ["pnpm-lock.yaml"]],
  ["Cargo.toml", ["Cargo.lock"]],
]);

/** A changed file of a pull request, before and after. */
export interface ChangedFile {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Whether this action can judge a change to the file at a path. */
export function isJudgeable(path: string): boolean {
  const name = basename(path);
  return lockfileReaders.has(name) || manifestLockfiles.has(name);
}

/**
 * Every package version the changed lockfiles name that they did not name before, indirect ones included.
 * @throws an UnjudgeableError when a version is not one a registry can date, such as a git commit, or when a manifest changed without its lockfile.
 */
export function introducedVersions(
  files: readonly ChangedFile[],
): PackageVersion[] {
  const names = new Set(files.map(({ path }) => basename(path)));
  for (const name of names) {
    const lockfiles = manifestLockfiles.get(name);
    if (lockfiles !== undefined && !lockfiles.some((file) => names.has(file))) {
      throw new UnjudgeableError(`${name} changed without its lockfile`);
    }
  }
  const introduced = new Map<string, PackageVersion>();
  for (const { path, before, after } of files) {
    const read = lockfileReaders.get(basename(path));
    if (read === undefined) continue;
    const key = (item: PackageVersion): string =>
      `${item.ecosystem} ${item.name} ${item.version}`;
    const known = new Set(read(before).map(key));
    for (const item of read(after)) {
      if (known.has(key(item))) continue;
      if (item.name === "" || !exactVersion.test(item.version)) {
        throw new UnjudgeableError(
          `${path} takes ${item.name} from ${item.version}, which has no publication date`,
        );
      }
      introduced.set(key(item), item);
    }
  }
  return [...introduced.values()];
}

const dependencySections = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

function packageJsonRanges(text: string): {
  ranges: [string, string][];
  rest: string;
} {
  const manifest: unknown = JSON.parse(text);
  if (!isRecord(manifest)) {
    throw new UnjudgeableError("package.json is not an object");
  }
  const ranges = dependencySections.flatMap((section) => {
    const entries = manifest[section];
    return isRecord(entries)
      ? Object.entries(entries).map(([name, range]): [string, string] => [
          `${section} ${name}`,
          String(range),
        ])
      : [];
  });
  const rest = Object.entries(manifest).filter(
    ([key]) => !dependencySections.includes(key),
  );
  return { ranges, rest: JSON.stringify(rest) };
}

/** The `name: range` and `name = "range"` lines of one side that the other side does not have. */
function changedLines(text: string, other: string): [string, string][] {
  const unchanged = new Set(other.split("\n"));
  return text
    .split("\n")
    .filter((line) => line.trim() !== "" && !unchanged.has(line))
    .map((line) => {
      const match = /^\s*(\S+)\s*[:=]\s*(.+)$/.exec(line);
      if (match?.[1] === undefined || match[2] === undefined) {
        throw new UnjudgeableError(`a manifest line is not a version: ${line}`);
      }
      const inline = /\bversion\s*=\s*"([^"]*)"/.exec(match[2])?.[1];
      return [unquote(match[1]), inline ?? match[2]];
    });
}

/** The major number of every range, by name and in file order. A range without a number stands for itself. */
function majors(
  ranges: readonly (readonly [string, string])[],
): Map<string, string> {
  const found = new Map<string, string>();
  for (const [name, range] of ranges) {
    const major = /\d+/.exec(range)?.[0] ?? range;
    found.set(name, [found.get(name), major].join(" "));
  }
  return found;
}

function sameMajors(
  before: readonly (readonly [string, string])[],
  after: readonly (readonly [string, string])[],
): string | undefined {
  const old = majors(before);
  const updated = majors(after);
  for (const name of new Set([...old.keys(), ...updated.keys()])) {
    if (old.get(name) !== updated.get(name)) return name;
  }
  return undefined;
}

/**
 * The first dependency a pull request moves to another major version, or undefined when there is none. An added or removed dependency counts, since it is not an update.
 *
 * Two sources are read: the manifests, for every dependency the repository asks for by name, and the list Dependabot writes in its commit messages, which also names the indirect packages it set out to update. An indirect package that changes major because its parent did is not a major update of the pull request.
 * @throws an UnjudgeableError when a manifest changes anything other than versions.
 */
export function majorUpdate(
  files: readonly ChangedFile[],
  commitMessages: readonly string[],
): string | undefined {
  const locked = files.flatMap(
    ({ path, before }) => lockfileReaders.get(basename(path))?.(before) ?? [],
  );
  for (const message of commitMessages) {
    const listed = message.split(/^- dependency-name: /m).slice(1);
    for (const entry of listed) {
      const name = unquote(entry.split("\n")[0]?.trim() ?? "");
      if (/^\s*update-type: version-update:semver-major$/m.test(entry)) {
        return name;
      }
      const target = /^\s*dependency-version: ['"]?(\d+)\./m.exec(entry)?.[1];
      const held = locked.filter((item) => item.name === name);
      if (
        target !== undefined &&
        held.length > 0 &&
        !held.some(({ version }) => version.startsWith(`${target}.`))
      ) {
        return name;
      }
    }
  }
  for (const { path, before, after } of files) {
    const name = basename(path);
    if (!manifestLockfiles.has(name)) continue;
    if (name === "package.json") {
      const old = packageJsonRanges(before);
      const updated = packageJsonRanges(after);
      if (old.rest !== updated.rest) {
        throw new UnjudgeableError(`${path} changes more than its versions`);
      }
      const moved = sameMajors(old.ranges, updated.ranges);
      if (moved !== undefined) return moved;
      continue;
    }
    const moved = sameMajors(
      changedLines(before, after),
      changedLines(after, before),
    );
    if (moved !== undefined) return moved;
  }
  return undefined;
}
