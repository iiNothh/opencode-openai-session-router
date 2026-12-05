import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export function nextPatch(version: string): string {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error("Automatic releases require a stable major.minor.patch version.");
  }
  const [major, minor, patch] = version.split(".").map(Number) as [number, number, number];
  if (![major, minor, patch, patch + 1].every(Number.isSafeInteger)) throw new Error("Version exceeds safe integer range.");
  return `${major}.${minor}.${patch + 1}`;
}

export function assertReleaseTag(tag: string, version: string): void {
  nextPatch(version); // validate, without changing it
  if (tag !== `v${version}`) throw new Error("Release tag does not match the package version.");
}

export async function bumpManifest(filename: string): Promise<string> {
  const manifest = JSON.parse(await readFile(filename, "utf8"));
  manifest.version = nextPatch(manifest.version);
  await writeFile(filename, JSON.stringify(manifest, null, 2) + "\n");
  return manifest.version;
}

if (import.meta.main) {
  const filename = fileURLToPath(new URL("../package.json", import.meta.url));
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--write") console.log(await bumpManifest(filename));
  else {
    const manifest = JSON.parse(await readFile(filename, "utf8"));
    if (args.length === 2 && args[0] === "--check-tag") {
      assertReleaseTag(args[1]!, manifest.version);
      console.log(manifest.version);
    } else if (!args.length) console.log(nextPatch(manifest.version)); // read-only default
    else throw new Error("Usage: version.ts [--write | --check-tag vX.Y.Z]");
  }
}
