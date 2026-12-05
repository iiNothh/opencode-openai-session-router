import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createComponent, createSignal } from "solid-js";
import { testRender } from "@opentui/solid";
import { assertPackagePolicy, packedFilename } from "./package-policy";

const root = fileURLToPath(new URL("../", import.meta.url));
const base = process.platform === "win32" ? join(tmpdir(), "opencode") : tmpdir();
await mkdir(base, { recursive: true });
const temporary = await mkdtemp(join(base, "router-package-"));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--out-dir")) throw new Error("Usage: verify-package.ts [--out-dir directory]");
const destination = args.length ? resolve(args[1]!) : temporary;
await mkdir(destination, { recursive: true });

async function run(command: string[], cwd = root): Promise<string> {
  const proc = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (exit !== 0) throw new Error(`${command[0]} exited ${exit}: ${stderr}`);
  return stdout;
}

try {
  // Explicit prior build; ignore scripts prevents unexpected lifecycle execution.
  const sourceManifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const packed = JSON.parse(await run(["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", destination]));
  const artifact = join(destination, packedFilename(packed, sourceManifest.name, sourceManifest.version));
  const list = (await run(["tar", "-tzf", artifact])).trim().split(/\r?\n/).filter(Boolean);
  const extracted = join(temporary, "extracted");
  await mkdir(extracted);
  // Check paths before extracting, not after trusting a tar header.
  assertPackagePolicy(sourceManifest, list);
  await run(["tar", "-xzf", artifact, "-C", extracted]);
  const packageRoot = join(extracted, "package");
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  assertPackagePolicy(manifest, list);
  if (manifest.version !== sourceManifest.version) throw new Error("Packed version changed.");
  if (!Buffer.from(await Bun.file(join(packageRoot, "dist/bun.lock.txt")).arrayBuffer())
    .equals(Buffer.from(await Bun.file(join(root, "bun.lock")).arrayBuffer()))) {
    throw new Error("Packed reproducible lock copy differs from source lock.");
  }
  // Offline entrypoint proof with existing pinned deps, not a fresh registry install.
  await symlink(join(root, "node_modules"), join(packageRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const imported: string[] = [];
  for (const [target, kind] of [
    ["src/index.ts", "server"], ["src/tui.tsx", "tui"], ["src/rpc.ts", "rpc"],
    ["dist/index.js", "server"], ["dist/tui.js", "tui"], ["dist/rpc.js", "rpc"],
  ]) {
    const module = await import(pathToFileURL(join(packageRoot, target!)).href);
    const definition = kind === "rpc" ? module.RouterRpc : module.default;
    if (definition?.id !== manifest.name ||
        (kind === "server" && typeof definition.effect !== "function") ||
        (kind === "tui" && typeof definition.setup !== "function")) throw new Error(`Invalid ${target} definition.`);
    imported.push(target!); // never invoke server effect or TUI plugin setup
  }
  let compiled = "";
  async function inspect(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = join(directory, entry.name);
      if (entry.isDirectory()) await inspect(filename);
      else {
        const text = await readFile(filename, "utf8");
        if (/[A-Z]:\\(?:Users|Projects)\\|\/home\/runner\/work\//.test(text)) throw new Error("Absolute machine path in distribution.");
        if (entry.name.endsWith(".js")) compiled += text;
      }
    }
  }
  await inspect(join(packageRoot, "dist"));
  for (const external of ["@opencode/plugin/effect", "@opencode/plugin/tui", "@opencode/ai/", "solid-js", '"effect"']) {
    if (!compiled.includes(external)) throw new Error(`Expected external host boundary: ${external}`);
  }
  if (compiled.includes("react/jsx-runtime")) throw new Error("Wrong JSX compiler.");
  const { SidebarView } = await import(pathToFileURL(join(packageRoot, "dist/sidebar.js")).href);
  const [enabled, setEnabled] = createSignal(true);
  const [rows, setRows] = createSignal([
    { sessionID: "fixture-root", agent: "Fixture agent", title: "Fixture agent", accountIndex: 7, orchestrator: true },
  ]);
  const render = await testRender(() => createComponent(SidebarView, {
    getRows: rows, totalChildren: 0, visibleChildren: 9, collapsed: false, get enabled() { return enabled(); },
    togglePending: false, treeError: false, rpcError: false, toggleError: false,
    accent: "#54b8d4", muted: "#7f8da3", hoverBackground: "#202020", rowColor: () => "#168a58",
    onCollapse() {}, onToggle() {}, onNavigate() {}, onMore() {}, onLess() {},
  }), { width: 70, height: 14 });
  try {
    await render.renderOnce();
    const first = render.captureCharFrame();
    if (!first.includes("ACCOUNT ROUTER") || !first.includes("Fixture agent") || !first.includes("ON")) throw new Error("Compiled Solid view did not render.");
    setEnabled(false);
    setRows([{ sessionID: "fixture-root", agent: "Updated fixture", title: "Updated fixture", accountIndex: 8, orchestrator: true }]);
    await render.renderOnce();
    const second = render.captureCharFrame();
    if (!second.includes("Updated fixture") || !second.includes("OFF") || second === first) throw new Error("Compiled Solid view is not reactive.");
  } finally { render.renderer.destroy(); }
  console.log(JSON.stringify({ version: manifest.version, files: list.sort(), imported, compiledSolidReactive: true,
    dependencyResolution: "existing pinned node_modules (offline)", artifact: args.length ? artifact : "temporary, removed after verification" }, null, 2));
} finally {
  // Only the newly generated private verification directory is removed.
  await rm(temporary, { recursive: true, force: true });
}
