/** The package registries whose lockfiles this action can read. */
export type Ecosystem = "npm" | "cargo";

/** One exact package version, as a lockfile names it. */
export interface PackageVersion {
  readonly ecosystem: Ecosystem;
  readonly name: string;
  readonly version: string;
  /** The checksum the lockfile holds for the package file, in the form the registry gives it, or undefined for a version that only a commit message names. */
  readonly checksum: string | undefined;
}

/** A changed file of a pull request, before and after. */
export interface ChangedFile {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

/** What a pull request does to the repository's dependencies. */
export interface Changes {
  /** Every version the lockfiles did not hold before with the same checksum, and every version Dependabot says it updated to. */
  readonly versions: readonly PackageVersion[];
  /** The first dependency that moves to another major version, or undefined when none does. */
  readonly major: string | undefined;
}

/** Thrown when a pull request holds something this action cannot judge, so that a person has to look. */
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

function majorOf(version: string): string {
  return version.slice(0, version.indexOf("."));
}

/** The packages a lockfile holds, and the text of everything in it that comes from somewhere other than a registry. */
interface Lockfile {
  readonly packages: readonly PackageVersion[];
  /** Compared as it stands: a change here is never a version update. */
  readonly local: readonly string[];
}

function exactPackage(item: PackageVersion, path: string): PackageVersion {
  if (item.name === "" || !exactVersion.test(item.version)) {
    throw new UnjudgeableError(
      `${path} takes ${item.name} from ${item.version}, which has no publication date`,
    );
  }
  return item;
}

/**
 * Reads the lines pnpm itself writes, and refuses any other form of the same YAML rather than skipping it. Every document of the file is read, because pnpm writes one for its own version beside the project's.
 */
function readPnpm(text: string, path: string): Lockfile {
  const packages: PackageVersion[] = [];
  const local: string[] = [];
  let section = "";
  let pending: string | undefined;
  for (const line of text.split("\n")) {
    const heading = /^([A-Za-z]+):(.*)$/.exec(line);
    if (heading?.[1] !== undefined) {
      section = heading[1];
      if (
        section === "lockfileVersion" &&
        !/^ (['"]?)9\.\d+\1$/.test(heading[2] ?? "")
      ) {
        throw new UnjudgeableError(`${path} is not lockfile version 9`);
      }
    }
    if (
      /(?:^|[\s'"(@])(?:link|file|git|git\+\w+|https?):\S/.test(line) &&
      !/^\s+deprecated: /.test(line)
    ) {
      local.push(line);
    }
    if (/^patchedDependencies:|patch_hash=/.test(line)) local.push(line);
    if (section !== "packages" || line.trim() === "") continue;
    if (pending !== undefined) {
      const checksum =
        /^ {4}resolution: \{integrity: (sha512-[\w+/=]+)\}$/.exec(line)?.[1];
      const at = pending.indexOf("@", 1);
      const item = {
        ecosystem: "npm" as const,
        name: pending.slice(0, at),
        version: pending.slice(at + 1),
        checksum,
      };
      if (checksum === undefined) {
        // Not a registry package with a strong checksum. One that was there before is not this pull request's doing, so it is compared as text.
        local.push(`${pending} ${line}`);
      } else {
        packages.push(exactPackage(item, path));
      }
      pending = undefined;
      continue;
    }
    const key = /^ {2}(\S.*):$/.exec(line)?.[1];
    if (key !== undefined) {
      pending = unquote(key);
    } else if (!/^(?:packages:$| {4})/.test(line)) {
      throw new UnjudgeableError(`${path} has a line pnpm does not write`);
    }
  }
  return { packages, local };
}

/** The lockfile version npm 7 and later write, without the older map beside it. */
const npmLockfileVersion = 3;

/** Reads a version 3 lockfile. A bundled package is part of the package that carries it, whose checksum covers it. */
function readNpm(text: string, path: string): Lockfile {
  const lockfile: unknown = JSON.parse(text);
  if (!isRecord(lockfile) || lockfile.lockfileVersion !== npmLockfileVersion) {
    throw new UnjudgeableError(`${path} is not lockfile version 3`);
  }
  if (!isRecord(lockfile.packages)) {
    throw new UnjudgeableError(`${path} has no packages`);
  }
  const packages: PackageVersion[] = [];
  const local: string[] = [];
  const folder = "node_modules/";
  for (const [place, entry] of Object.entries(lockfile.packages)) {
    if (!isRecord(entry)) {
      throw new UnjudgeableError(`${path} has an entry that is no package`);
    }
    if (!place.includes(folder)) continue;
    if (entry.inBundle === true) continue;
    const { integrity, name, resolved, version } = entry;
    const registry =
      resolved === undefined ||
      (typeof resolved === "string" &&
        resolved.startsWith("https://registry.npmjs.org/"));
    if (
      !registry ||
      typeof integrity !== "string" ||
      typeof version !== "string"
    ) {
      local.push(`${place} ${JSON.stringify(entry)}`);
      continue;
    }
    packages.push(
      exactPackage(
        {
          ecosystem: "npm",
          name:
            typeof name === "string"
              ? name
              : place.slice(place.lastIndexOf(folder) + folder.length),
          version,
          checksum: integrity,
        },
        path,
      ),
    );
  }
  return { packages, local };
}

const cratesIo = "registry+https://github.com/rust-lang/crates.io-index";

/** Reads the lines Cargo itself writes, and refuses any other form of the same TOML rather than skipping it. */
function readCargo(text: string, path: string): Lockfile {
  const packages: PackageVersion[] = [];
  const local: string[] = [];
  const [header = "", ...blocks] = text.split("[[package]]\n");
  if (!/^(?:#.*\n|\n)*version = [34]\n\s*$/.test(header)) {
    throw new UnjudgeableError(`${path} is not lockfile version 3 or 4`);
  }
  for (const block of blocks) {
    const match =
      /^name = "([^"]+)"\nversion = "([^"]+)"\n(?:source = "([^"]+)"\n)?(?:checksum = "([0-9a-f]{64})"\n)?(?:dependencies = \[\n(?: "[^"]+",\n)*\]\n)?\n*$/.exec(
        block,
      );
    const [, name = "", version = "", source, checksum] = match ?? [];
    if (match === null) {
      throw new UnjudgeableError(`${path} has a package Cargo does not write`);
    }
    if (source === cratesIo && checksum !== undefined) {
      packages.push(
        exactPackage({ ecosystem: "cargo", name, version, checksum }, path),
      );
    } else {
      local.push(`${name} ${version} ${String(source)} ${String(checksum)}`);
    }
  }
  return { packages, local };
}

const lockfileReaders: ReadonlyMap<
  string,
  (text: string, path: string) => Lockfile
> = new Map([
  ["pnpm-lock.yaml", readPnpm],
  ["package-lock.json", readNpm],
  ["Cargo.lock", readCargo],
]);

interface ManifestKind {
  readonly lockfiles: readonly string[];
  /** Matches a line that holds one version and nothing else that may change: what comes before the range, the range, and what comes after. */
  readonly line: RegExp;
}

const range = String.raw`[~^=v]*\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?`;

const manifests: ReadonlyMap<string, ManifestKind> = new Map([
  [
    "package.json",
    {
      lockfiles: ["pnpm-lock.yaml", "package-lock.json"],
      line: new RegExp(String.raw`^(\s*"[^"]+": ")(${range})(",?)$`),
    },
  ],
  [
    "pnpm-workspace.yaml",
    {
      lockfiles: ["pnpm-lock.yaml"],
      line: new RegExp(
        String.raw`^(\s+['"]?[^\s'"]+['"]?: ['"]?)(${range})(['"]?)$`,
      ),
    },
  ],
  [
    "Cargo.toml",
    {
      lockfiles: ["Cargo.lock"],
      line: new RegExp(
        String.raw`^([\w-]+ = "|[\w-]+ = \{.*\bversion = "|version = ")(${range})(".*)$`,
      ),
    },
  ],
]);

function split(path: string): { folder: string; name: string } {
  const at = path.lastIndexOf("/") + 1;
  return { folder: path.slice(0, at), name: path.slice(at) };
}

/** Whether this action can judge a change to the file at a path. */
export function isJudgeable(path: string): boolean {
  const { name } = split(path);
  return lockfileReaders.has(name) || manifests.has(name);
}

/**
 * Checks that a manifest differs only in plain versions, line by line, and that its lockfile changed with it.
 * @returns the first dependency that moves to another major version.
 */
function manifestMajor(
  file: ChangedFile,
  kind: ManifestKind,
  paths: ReadonlySet<string>,
): string | undefined {
  let { folder } = split(file.path);
  while (!kind.lockfiles.some((lockfile) => paths.has(folder + lockfile))) {
    if (folder === "") {
      throw new UnjudgeableError(`${file.path} changed without its lockfile`);
    }
    folder = split(folder.slice(0, -1)).folder;
  }
  const before = file.before.split("\n");
  const after = file.after.split("\n");
  if (before.length !== after.length) {
    throw new UnjudgeableError(`${file.path} changes more than its versions`);
  }
  let major: string | undefined;
  for (const [index, line] of after.entries()) {
    const old = before[index];
    if (old === line) continue;
    const from = kind.line.exec(old ?? "");
    const to = kind.line.exec(line);
    if (from === null || to?.[1] !== from[1] || to?.[3] !== from[3]) {
      throw new UnjudgeableError(`${file.path} changes more than its versions`);
    }
    const number = /\d+/;
    if (number.exec(from[2] ?? "")?.[0] !== number.exec(to?.[2] ?? "")?.[0]) {
      major ??= /[@\w/.-]+/.exec(line)?.[0];
    }
  }
  return major;
}

interface Listed {
  readonly name: string;
  readonly version: string;
  readonly major: boolean;
}

/** The updates Dependabot lists in its commit messages. */
function listedUpdates(messages: readonly string[]): Listed[] {
  const listed = messages.flatMap((message) => {
    const block = /^updated-dependencies:\n((?:[- ] .*\n)+)\.\.\.$/m.exec(
      message,
    )?.[1];
    if (block === undefined) {
      throw new UnjudgeableError("a commit does not list what it updates");
    }
    return block
      .split(/^- /m)
      .slice(1)
      .map((entry): Listed => {
        const field = (key: string): string | undefined => {
          const value = new RegExp(`^ *${key}: (.*)$`, "m").exec(entry)?.[1];
          return value === undefined ? undefined : unquote(value.trim());
        };
        const name = field("dependency-name");
        const version = field("dependency-version");
        if (name === undefined || !exactVersion.test(version ?? "")) {
          throw new UnjudgeableError(
            "a commit lists an update without version",
          );
        }
        return {
          name,
          version: version ?? "",
          major: field("update-type") === "version-update:semver-major",
        };
      });
  });
  if (listed.length === 0) {
    throw new UnjudgeableError("no commit lists what it updates");
  }
  return listed;
}

/**
 * Reads what a pull request changes.
 *
 * A major version is looked for in the manifests, which name what the repository asks for, and in Dependabot's own list, which also names the indirect packages it set out to update. An indirect package that changes major only because its parent was updated is not counted.
 * @throws an UnjudgeableError when anything other than registry versions changes.
 */
export function readChanges(
  files: readonly ChangedFile[],
  commitMessages: readonly string[],
): Changes {
  const paths = new Set(files.map(({ path }) => path));
  const versions = new Map<string, PackageVersion>();
  const held: PackageVersion[] = [];
  const now: PackageVersion[] = [];
  let major: string | undefined;
  const key = (item: PackageVersion): string =>
    [item.ecosystem, item.name, item.version, item.checksum].join(" ");
  for (const file of files) {
    const { name } = split(file.path);
    const manifest = manifests.get(name);
    const read = lockfileReaders.get(name);
    if (manifest !== undefined) major ??= manifestMajor(file, manifest, paths);
    if (read === undefined) continue;
    const before = read(file.before, file.path);
    const after = read(file.after, file.path);
    const known = new Set(before.packages.map(key));
    const local = new Set(before.local);
    const moved = after.local.find((entry) => !local.has(entry));
    if (moved !== undefined) {
      throw new UnjudgeableError(
        `${file.path} changes something that is not from a registry: ${moved.trim()}`,
      );
    }
    for (const item of after.packages) {
      if (!known.has(key(item))) versions.set(key(item), item);
    }
    held.push(...before.packages);
    now.push(...after.packages);
  }
  const introduced = [...versions.values()];
  for (const { name, version, major: marked } of listedUpdates(
    commitMessages,
  )) {
    const named = (item: PackageVersion): boolean => item.name === name;
    const present = now.filter(named);
    if (present.length === 0) {
      throw new UnjudgeableError(`no lockfile holds ${name}`);
    }
    // The list can name an older version than the lockfile took, so without an exact match every version held is dated.
    const exact = present.filter((item) => item.version === version);
    for (const item of exact.length > 0 ? exact : present) {
      versions.set(key(item), item);
    }
    const known = new Set(
      held.filter(named).map((item) => majorOf(item.version)),
    );
    const targets = [
      version,
      ...introduced.filter(named).map((item) => item.version),
    ];
    const leaves = targets.some((target) => !known.has(majorOf(target)));
    if (marked || (known.size > 0 && leaves)) major ??= name;
  }
  return { versions: [...versions.values()], major };
}
