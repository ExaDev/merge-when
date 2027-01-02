/** The package registries whose lockfiles this action can read. */
export type Ecosystem = "npm" | "cargo";

/** One exact package version, as a lockfile names it. */
export interface PackageVersion {
  readonly ecosystem: Ecosystem;
  readonly name: string;
  readonly version: string;
  /** The checksum the lockfile holds for the package file, in the form the registry gives it, or undefined for a version that only Dependabot's list names. */
  readonly checksum: string | undefined;
}

/** One place in a lockfile that uses a dependency, such as a manifest's entry or a package's own dependency. */
export interface Use {
  readonly name: string;
  /** What is used there: an exact version, `name@version` under an alias, or the text of anything else, such as a link. */
  readonly target: string;
  /** Whether one of the repository's own manifests asks for it. */
  readonly direct: boolean;
}

/** A setting a lockfile repeats from a manifest. */
export interface Setting {
  readonly value: string;
  /** The manifest that holds it, relative to the lockfile. */
  readonly manifest: string;
}

/** What a lockfile installs, and where. */
export interface Lockfile {
  /** Every package with a registry's checksum, by `name@version`. */
  readonly packages: ReadonlyMap<string, PackageVersion>;
  /** Every place that uses a dependency. The same place keeps its key from one lockfile to the next. */
  readonly uses: ReadonlyMap<string, Use>;
  /** The text of everything else that decides what is installed, to be compared as it stands. */
  readonly local: ReadonlySet<string>;
  /** The settings the lockfile repeats from a manifest, such as a dependency's range, by place. */
  readonly settings: ReadonlyMap<string, Setting>;
  /** The folders whose manifests the lockfile covers, relative to its own, or undefined when it does not say. */
  readonly members: ReadonlySet<string> | undefined;
}

/** Thrown when a pull request holds something this action cannot judge, so that a person has to look. */
export class UnjudgeableError extends Error {
  override readonly name = "UnjudgeableError";
}

/** Matches a version that names exactly one release. */
export const exactVersion = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

/** Whether a value is an object with string keys, rather than an array or a primitive. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Takes one pair of matching quotes off a text that has them. */
export function unquote(text: string): string {
  return text.replace(/^(['"])(.*)\1$/, "$2");
}

/** Joins the parts of a place into one key. No name in a lockfile holds this character. */
const separator = "\t";
const indentWidth = 2;

/**
 * Reads the lines pnpm itself writes, and refuses any other form of the same YAML rather than skipping it. Every document of the file is read, because pnpm writes one for its own version beside the project's.
 */
function readPnpm(text: string, path: string): Lockfile {
  const unknownLine = new UnjudgeableError(
    `${path} has a line pnpm does not write`,
  );
  const packages = new Map<string, PackageVersion>();
  const uses = new Map<string, Use>();
  const local = new Set<string>();
  const settings = new Map<string, Setting>();
  const members = new Set<string>();
  let document = 0;
  let parents: string[] = [];
  for (const line of text.split("\n")) {
    if (line === "---") document += 1;
    if (line === "---" || line.trim() === "") continue;
    const [, indent = "", quoted, doubled, plain, raw = ""] =
      /^( *)(?:(?:'([^']+)'|"([^"]+)")|([^\s'"-].*?)):(?: (.*))?$/.exec(line) ??
      [];
    const key = quoted ?? doubled ?? plain;
    const value = unquote(raw);
    const depth = indent.length / indentWidth;
    if (
      key === undefined ||
      !Number.isInteger(depth) ||
      depth > parents.length
    ) {
      // Lists and longer texts describe a package or name its peers. Neither decides what is installed.
      const described = parents[0] === "packages" && /^ {4}/.test(line);
      const peers = parents[0] === "snapshots" && /^ {6}- /.test(line);
      if (described || peers) continue;
      throw unknownLine;
    }
    parents = [...parents.slice(0, depth), key];
    const [top = "", owner = "", group = "", name = ""] = parents;
    const place = [String(document), ...parents].join(separator);
    switch (top) {
      case "lockfileVersion":
        if (!/^9\.\d+$/.test(value)) {
          throw new UnjudgeableError(`${path} is not lockfile version 9`);
        }
        break;
      case "importers":
        if (depth === 1) members.add(owner);
        if (key === "version") {
          uses.set(place, { name, target: value, direct: true });
        } else if (key === "specifier") {
          const folder = owner === "." ? "" : `${owner}/`;
          settings.set(place, { value, manifest: `${folder}package.json` });
        } else if (!["", "{}"].includes(value)) {
          local.add(`${place} ${value}`);
        }
        break;
      case "packages": {
        if (depth === 1 && value !== "") throw unknownLine;
        if (group !== "resolution") break;
        const at = owner.indexOf("@", 1);
        const version = owner.slice(at + 1);
        const checksum = /^\{integrity: (sha512-[\w+/=]+)\}$/.exec(value)?.[1];
        if (checksum === undefined || !exactVersion.test(version)) {
          local.add(`${owner} ${value}`);
          break;
        }
        packages.set(owner, {
          ecosystem: "npm",
          name: owner.slice(0, at),
          version,
          checksum,
        });
        break;
      }
      case "snapshots":
        if (/^(?:optionalD|d)ependencies$/.test(group) && name !== "") {
          uses.set(place, { name, target: value, direct: false });
        }
        break;
      case "catalogs":
      case "overrides":
        if (value !== "" && key !== "version") {
          settings.set(place, { value, manifest: "pnpm-workspace.yaml" });
        }
        break;
      default:
        if (value !== "") local.add(`${place} ${value}`);
    }
  }
  return { packages, uses, local, settings, members };
}

/** The lockfile version npm 7 and later write, without the older map beside it. */
const npmLockfileVersion = 3;

/** Reads a version 3 lockfile, in which every installed folder is a place of its own. */
function readNpm(text: string, path: string): Lockfile {
  const lockfile: unknown = JSON.parse(text);
  if (
    !isRecord(lockfile) ||
    lockfile.lockfileVersion !== npmLockfileVersion ||
    !isRecord(lockfile.packages)
  ) {
    throw new UnjudgeableError(`${path} is not lockfile version 3`);
  }
  const packages = new Map<string, PackageVersion>();
  const uses = new Map<string, Use>();
  const local = new Set<string>();
  const members = new Set<string>();
  const folder = "node_modules/";
  for (const [place, entry] of Object.entries(lockfile.packages)) {
    if (!isRecord(entry)) {
      throw new UnjudgeableError(`${path} has an entry that is no package`);
    }
    if (!place.includes(folder)) {
      members.add(place === "" ? "." : place);
      continue;
    }
    const name =
      typeof entry.name === "string"
        ? entry.name
        : place.slice(place.lastIndexOf(folder) + folder.length);
    const version = String(entry.version);
    const file = name.slice(name.indexOf("/") + 1);
    const address = `https://registry.npmjs.org/${name}/-/${file}-${version}.tgz`;
    if (
      entry.inBundle === true ||
      typeof entry.integrity !== "string" ||
      !exactVersion.test(version) ||
      (entry.resolved !== undefined && entry.resolved !== address)
    ) {
      // A link, another source, or a copy bundled inside its parent, which no registry dates.
      local.add(`${place} ${JSON.stringify(entry)}`);
      continue;
    }
    packages.set(`${name}@${version}`, {
      ecosystem: "npm",
      name,
      version,
      checksum: entry.integrity,
    });
    uses.set(place, { name, target: version, direct: false });
  }
  return { packages, uses, local, settings: new Map(), members };
}

const cratesIo = "registry+https://github.com/rust-lang/crates.io-index";
const cargoPackage =
  /^name = "([^"]+)"\nversion = "([^"]+)"\n(?:source = "([^"]+)"\n)?(?:checksum = "([0-9a-f]{64})"\n)?(?:dependencies = \[\n((?: "[^"]+",\n)*)\]\n)?\n*$/;

/** Reads the lines Cargo itself writes, and refuses any other form of the same TOML rather than skipping it. */
function readCargo(text: string, path: string): Lockfile {
  const packages = new Map<string, PackageVersion>();
  const uses = new Map<string, Use>();
  const local = new Set<string>();
  const unused = text.indexOf("[[patch.unused]]");
  if (unused >= 0) local.add(text.slice(unused));
  const [header = "", ...blocks] = text
    .slice(0, unused < 0 ? undefined : unused)
    .split("[[package]]\n");
  if (!/^(?:#.*\n|\n)*version = [34]\n\s*$/.test(header)) {
    throw new UnjudgeableError(`${path} is not lockfile version 3 or 4`);
  }
  const versions = new Map<string, string[]>();
  const needs: { user: string; direct: boolean; need: string }[] = [];
  for (const block of blocks) {
    const match = cargoPackage.exec(block);
    if (match === null) {
      throw new UnjudgeableError(`${path} has a package Cargo does not write`);
    }
    const [, name = "", version = "", source, checksum, list = ""] = match;
    versions.set(name, [...(versions.get(name) ?? []), version]);
    const direct = source === undefined;
    const user = direct ? name : `${name} ${version}`;
    for (const line of list.split("\n").slice(0, -1)) {
      needs.push({ user, direct, need: line.replace(/^ "|",$/g, "") });
    }
    if (source === cratesIo && checksum !== undefined) {
      packages.set(`${name}@${version}`, {
        ecosystem: "cargo",
        name,
        version,
        checksum,
      });
    } else {
      // A member of the workspace may change its own version. Anything else here is another source.
      local.add(direct ? name : `${name} ${version} ${source}`);
    }
  }
  const counts = new Map<string, number>();
  for (const { user, direct, need } of needs) {
    // Cargo writes a version only where several are present, and a source only where the version is not enough either. The same dependency can so be written in two ways, and is counted rather than named.
    const [name = "", version, source] = need.split(" ");
    const [only = ""] = versions.get(name) ?? [];
    const slot = [user, name].join(separator);
    const count = counts.get(slot) ?? 0;
    counts.set(slot, count + 1);
    uses.set([slot, count].join(separator), {
      name,
      target: source === undefined ? (version ?? only) : need,
      direct,
    });
  }
  return { packages, uses, local, settings: new Map(), members: undefined };
}

/** The reader for each lockfile, by file name. A reader throws an UnjudgeableError for a form it does not know. */
export const lockfileReaders: ReadonlyMap<
  string,
  (text: string, path: string) => Lockfile
> = new Map([
  ["pnpm-lock.yaml", readPnpm],
  ["package-lock.json", readNpm],
  ["Cargo.lock", readCargo],
]);
