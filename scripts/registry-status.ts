// Read-only release recovery probe: never treats network/auth errors as absence.
const manifest = await Bun.file(new URL("../package.json", import.meta.url)).json();
const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(manifest.name)}/${encodeURIComponent(manifest.version)}`);
if (response.status === 404) console.log("false");
else {
  if (!response.ok) throw new Error(`npm metadata lookup failed (${response.status}).`);
  const value = await response.json() as { version?: string; repository?: { url?: string } };
  if (value.version !== manifest.version ||
      value.repository?.url !== manifest.repository.url) throw new Error("Existing npm version has unexpected package provenance.");
  console.log("true");
}
