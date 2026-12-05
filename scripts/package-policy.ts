export function allowedPackedPath(path: string): boolean {
  if (!path.startsWith("package/") || path.includes("\\") || path.split("/").some((part) => part === "..")) return false;
  const relative = path.slice("package/".length);
  return /^(package\.json|README\.md|LICENSE|tsconfig(?:\.build)?\.json|scripts\/build\.ts|dist\/bun\.lock\.txt)$/.test(relative) ||
    /^src\/[a-zA-Z0-9_-]+\.tsx?$/.test(relative) ||
    /^dist\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.d\.ts|\.js)$/.test(relative);
}

export function assertPackagePolicy(manifest: Record<string, any>, paths: readonly string[]): void {
  if (manifest.name !== "opencode-openai-session-router" || manifest.private ||
      manifest.license !== "GPL-3.0-only" ||
      manifest.repository?.url !== "git+https://github.com/iiNothh/opencode-openai-session-router.git") {
    throw new Error("Unexpected public package identity/license/repository.");
  }
  // Native Git installs suppress lifecycle scripts; raw source exports are
  // deliberately identical for Git and registry installs.
  const expected = { ".": "./src/index.ts", "./tui": "./src/tui.tsx", "./rpc": "./src/rpc.ts" };
  if (JSON.stringify(manifest.exports) !== JSON.stringify(expected) || manifest.scripts?.prepare) {
    throw new Error("Package must retain source exports without requiring Git prepare.");
  }
  for (const path of paths) if (!allowedPackedPath(path)) throw new Error(`Unexpected packed file: ${path}`);
  for (const required of [
    "package.json", "README.md", "LICENSE", "dist/bun.lock.txt", "tsconfig.json", "tsconfig.build.json", "scripts/build.ts",
    "src/index.ts", "src/tui.tsx", "src/rpc.ts", "dist/index.js", "dist/tui.js", "dist/rpc.js",
    "dist/index.d.ts", "dist/tui.d.ts", "dist/rpc.d.ts", "dist/sidebar.js",
  ]) if (!paths.includes(`package/${required}`)) throw new Error(`Missing packed file: ${required}`);
}
/** npm 11 emits an array; npm 12 emits a name-keyed map. Neither is executable input. */
export function packedFilename(result: unknown, name: string, version: string): string {
  const entries = Array.isArray(result) ? result :
    result && typeof result === "object" ? Object.values(result) : [];
  const entry = entries[0] as Record<string, unknown> | undefined;
  const filename = `${name}-${version}.tgz`;
  if (entries.length !== 1 || entry?.name !== name || entry.version !== version || entry.filename !== filename) {
    throw new Error("Expected exactly one matching package artifact.");
  }
  return filename;
}
