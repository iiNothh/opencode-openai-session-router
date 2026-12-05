import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin";
import { copyFile, lstat, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const outdir = join(root, "dist");
// Sidebar is an internal compiled entry used by the artifact's reactive-render
// check, not an additional public package export.
const entrypoints = ["index.ts", "tui.tsx", "rpc.ts", "sidebar.tsx"].map((name) => join(root, "src", name));
if (process.argv.includes("--dry-run")) {
  console.log(JSON.stringify({ generatedDirectory: outdir, entrypoints, packages: "external", solidCompiler: true }));
} else {
  const previous = await lstat(outdir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (previous && (!previous.isDirectory() || previous.isSymbolicLink())) {
    throw new Error("Refusing to replace a non-directory or linked dist target.");
  }
  // Only the fixed generated child directory above can be removed.
  await rm(outdir, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints, root: join(root, "src"), outdir,
    target: "bun", format: "esm", packages: "external", splitting: true,
    naming: { entry: "[dir]/[name].[ext]", chunk: "chunks/[name]-[hash].[ext]" },
    sourcemap: "none", minify: false,
    plugins: [createSolidTransformPlugin()],
  });
  if (!result.success) throw new AggregateError(result.logs, "Distribution build failed.");
  // npm always excludes bun.lock, even an explicit files entry. Ship an exact
  // Corresponding Source copy under a non-reserved name; restore to bun.lock
  // before installing dependencies when reproducing a build from the tarball.
  await copyFile(join(root, "bun.lock"), join(outdir, "bun.lock.txt"));
  const declarations = Bun.spawn([process.execPath, join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], {
    cwd: root, stdout: "inherit", stderr: "inherit",
  });
  if (await declarations.exited !== 0) throw new Error("Declaration build failed.");
  console.log(`Built ${result.outputs.length} externalized JS outputs and source declarations.`);
}
