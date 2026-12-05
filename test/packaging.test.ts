import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextPatch, bumpManifest, assertReleaseTag } from "../scripts/version";
import { allowedPackedPath, assertPackagePolicy, packedFilename } from "../scripts/package-policy";

test("stable patch versions and existing-tag recovery validate without touching the project manifest", async () => {
  expect(nextPatch("0.1.0")).toBe("0.1.1");
  expect(nextPatch("12.99.999")).toBe("12.99.1000");
  for (const version of ["v1.2.3", "1.2", "1.02.3", "1.2.3-beta.1", "1.2.3+build", "1.2.-1", "1.2.9007199254740991"]) {
    expect(() => nextPatch(version)).toThrow();
  }
  expect(() => assertReleaseTag("v0.1.0", "0.1.0")).not.toThrow();
  expect(() => assertReleaseTag("v0.1.1", "0.1.0")).toThrow("does not match");
  const directory = await mkdtemp(join(process.platform === "win32" ? join(tmpdir(), "opencode") : tmpdir(), "router-version-"));
  const original = await Bun.file("package.json").text();
  try {
    const filename = join(directory, "package.json");
    await writeFile(filename, JSON.stringify({ name: "fixture", version: "0.1.0", other: { keep: true } }));
    expect(await bumpManifest(filename)).toBe("0.1.1");
    expect(JSON.parse(await readFile(filename, "utf8"))).toEqual({ name: "fixture", version: "0.1.1", other: { keep: true } });
    await writeFile(filename, '{"version":"invalid"}');
    await expect(bumpManifest(filename)).rejects.toThrow();
    expect(await readFile(filename, "utf8")).toBe('{"version":"invalid"}');
    expect(await Bun.file("package.json").text()).toBe(original);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("package policy retains ignored-lifecycle Git source exports and excludes unintended files", async () => {
  const manifest = await Bun.file("package.json").json();
  for (const path of ["package/src/index.ts", "package/dist/index.js", "package/dist/chunks/chunk-abc.js", "package/dist/bun.lock.txt", "package/LICENSE"]) {
    expect(allowedPackedPath(path)).toBe(true);
  }
  for (const path of ["package/.env", "package/test/test.ts", "package/node_modules/x.js", "package/src/.secret.ts",
    "package/../../secret", "C:\\Users\\x", "package/dist/file.js.map", "package/scripts/release.ts", "package/.git/config"]) {
    expect(allowedPackedPath(path)).toBe(false);
  }
  expect(() => assertPackagePolicy({ ...manifest, private: true }, [])).toThrow("identity");
  expect(() => assertPackagePolicy({ ...manifest, exports: { ".": "./dist/index.js" } }, [])).toThrow("source exports");
});

test("npm 11 array and npm 12 keyed pack JSON both identify exactly the intended artifact", () => {
  const entry = { name: "fixture", version: "0.1.0", filename: "fixture-0.1.0.tgz" };
  expect(packedFilename([entry], "fixture", "0.1.0")).toBe(entry.filename);
  expect(packedFilename({ fixture: entry }, "fixture", "0.1.0")).toBe(entry.filename);
  for (const value of [[], {}, [entry, entry], [{ ...entry, filename: "../secret" }], [{ ...entry, version: "0.1.1" }]]) {
    expect(() => packedFilename(value, "fixture", "0.1.0")).toThrow();
  }
});

test("release YAML has pinned tools, read-only PR validation, guarded main publication and existing-tag recovery", async () => {
  const text = await Bun.file(".github/workflows/release.yml").text();
  const workflow = Bun.YAML.parse(text) as any;
  expect(workflow.on.pull_request).toBeDefined();
  expect(workflow.on.push.branches).toEqual(["main"]);
  expect(workflow.on.workflow_dispatch.inputs.release_tag.required).toBe(true);
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
  expect(workflow.jobs.validate.steps[0].with["persist-credentials"]).toBe(false);
  expect(workflow.jobs.release.permissions).toEqual({ contents: "write", "id-token": "write" });
  expect(workflow.jobs.release.if).toContain("github.event_name != 'pull_request'");
  expect(workflow.jobs.release.if).toContain("refs/heads/main");
  const actions = [...workflow.jobs.validate.steps, ...workflow.jobs.release.steps].filter((step: any) => step.uses);
  for (const action of actions) expect(action.uses).toMatch(/^[\w-]+\/[\w-]+@[a-f0-9]{40}$/);
  expect(text).toContain("git merge-base --is-ancestor HEAD origin/main");
  expect(text).toContain('bun scripts/version.ts --check-tag "$RETRY_TAG"');
  expect(text).toContain("git push --atomic");
  expect(text).toContain("[skip release]");
  expect(text).toContain("vars.NPM_PUBLISH_ENABLED == 'true'");
  expect(text).toContain("steps.npm.outputs.exists == 'false'");
  expect(text).not.toContain("NPM_TOKEN");
  expect(text).not.toContain("pull_request_target");
});
