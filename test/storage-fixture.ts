import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoutingStorage, DurableRouting } from "../src/persistence";

/** Real file-backed atomic JSON KV for storage/reload tests, never HOST's DB. */
export function storageFixture() {
  const base = process.platform === "win32" ? join(tmpdir(), "opencode") : tmpdir();
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, "router-storage-"));
  const filename = join(directory, "storage.sqlite");
  let db: Database;
  let writes = 0;
  const open = () => {
    db = new Database(filename);
    db.run("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  };
  open();
  const read = (key: string): unknown => {
    const row = db.query("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | null;
    return row ? JSON.parse(row.value) : undefined;
  };
  const put = (key: string, value: unknown) => {
    db.run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [key, JSON.stringify(value)]);
  };
  const port: RoutingStorage = {
    get: async (key) => read(key),
    set: async (key, value: DurableRouting) => { writes++; put(key, value); },
  };
  return {
    port, read, put, writes: () => writes,
    reopen: () => { db.close(); open(); },
    cleanup: () => { db.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}
