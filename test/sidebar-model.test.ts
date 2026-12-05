import { describe, expect, test } from "bun:test";
import { RGBA } from "@opentui/core";
import { categoricalAgentPalette, resolveAgentColor, themeColor } from "../src/sidebar-colors";
import {
  acceptSnapshotEvent,
  acceptSnapshotFetch,
  beginSnapshotRequest,
  BASELINE_CHILDREN,
  createPrimaryClickHandler,
  initialSnapshotEpochState,
  PAGE_SIZE,
  navigateSidebarRow,
  moreCount,
  nextVisibleChildren,
  projectSidebar,
  requestRoutingToggle,
  snapshotRequestIsAuthoritative,
  toggleSidebarCollapsed,
} from "../src/sidebar-model";

const sessions = [
  { id: "root", agent: "root-agent", time: { updated: 0 } },
  ...Array.from({ length: 18 }, (_, i) => ({
    id: `child-${i}`,
    parentID: i === 17 ? "child-0" : "root",
    agent: `agent-${i}`,
    time: { updated: i },
  })),
  { id: "other-root", time: { updated: 999 } },
  { id: "foreign", parentID: "other-root", agent: "foreign", time: { updated: 1000 } },
];

describe("sidebar projection", () => {
  test("uses cross-bundle theme RGBA values for deduped categorical colors and text tokens", () => {
    const hostColor = (rgba: [number, number, number, number]) => ({
      buffer: new Uint16Array(RGBA.fromInts(...rgba).buffer),
      toInts: () => rgba,
      equals: (other?: { toInts?: () => number[] }) => {
        const channels = other?.toInts?.();
        return !!channels && channels.every((channel, index) => channel === rgba[index]);
      },
    });
    const palette = categoricalAgentPalette([
      { 400: hostColor([41, 148, 212, 255]) },
      { 400: hostColor([41, 148, 212, 255]) },
      { 400: hostColor([218, 91, 98, 255]) },
    ]);
    expect(palette).toHaveLength(2);
    expect(palette[0]).toBeInstanceOf(RGBA);
    expect((palette[0] as RGBA).toInts()).toEqual([41, 148, 212, 255]);
    const muted = themeColor({ text: { muted: hostColor([121, 133, 151, 255]) } }, [["text", "muted"]], "#000000");
    expect(muted).toBeInstanceOf(RGBA);
    expect((muted as RGBA).toInts()).toEqual([121, 133, 151, 255]);
  });

  test("navigates only on matching primary release and consumes unsafe row events", () => {
    const calls: string[] = [];
    let stopped = 0;
    let prevented = 0;
    const event = (button: number, isDragging = false, x = 5, y = 5) => ({
      button,
      x,
      y,
      isDragging,
      stopPropagation: () => { stopped++; },
      preventDefault: () => { prevented++; },
    });
    const pointers = createPrimaryClickHandler((target) => calls.push(target));

    pointers.down("row:child-a", event(0));
    expect(calls).toEqual([]);
    pointers.up("row:child-a", event(0, true)); // selection activation with no actual pointer movement
    expect(calls).toEqual(["row:child-a"]);

    pointers.up("row:child-a", event(0)); // stray release
    pointers.down("row:child-a", event(2)); // right click
    pointers.up("row:child-a", event(2));
    pointers.down("row:child-a", event(0));
    pointers.up("row:child-a", event(0, true, 6, 5)); // moved/dragged release
    pointers.down("row:child-a", event(0));
    pointers.up("row:child-b", event(0)); // release on a different row
    pointers.up("row:child-a", event(0)); // stale release after cross-row
    expect(calls).toEqual(["row:child-a"]);

    pointers.down("row:child-a", event(0));
    pointers.cancel("row:child-a", event(0, true));
    pointers.up("row:child-a", event(0));
    expect(calls).toEqual(["row:child-a"]);

    const oldView = createPrimaryClickHandler((target) => calls.push(`old:${target}`));
    const newView = createPrimaryClickHandler((target) => calls.push(`new:${target}`));
    oldView.down("row:child-c", event(0));
    newView.up("row:child-c", event(0));
    expect(calls).toEqual(["row:child-a"]);
    expect(stopped).toBeGreaterThan(0);
    expect(prevented).toBeGreaterThan(0);
  });

  test("routes toggles to the current directory, ignores duplicate clicks, and preserves a live event on save failure", async () => {
    let current = true;
    let pending = false;
    let failed = false;
    let calls = 0;
    let directory = "";
    let state = acceptSnapshotEvent(initialSnapshotEpochState(), {
      enabled: true,
      instanceID: "runtime-a",
      revision: 1,
      assignments: [],
    });
    const options = {
      snapshot: state.snapshot,
      directory: "D:/Project",
      isPending: () => pending,
      setPending: (value: boolean) => { pending = value; },
      isCurrent: () => current,
      setEnabled: async (enabled: boolean, requestedDirectory: string) => {
        calls++;
        expect(enabled).toBe(false);
        directory = requestedDirectory;
        state = acceptSnapshotEvent(state, {
          enabled: false,
          instanceID: "runtime-a",
          revision: 2,
          assignments: [],
        });
        throw new Error("durable save failed after event");
      },
      accept: () => {},
      fail: () => { failed = true; },
    };
    await Promise.all([
      requestRoutingToggle(options),
      requestRoutingToggle(options),
    ]);
    expect(calls).toBe(1);
    expect(directory).toBe("D:/Project");
    expect(state.snapshot?.enabled).toBe(false);
    expect(failed).toBe(true);
    expect(pending).toBe(false);
    expect(toggleSidebarCollapsed(false)).toBe(true);
    expect(toggleSidebarCollapsed(true)).toBe(false);
    expect(nextVisibleChildren(9, 25)).toBe(19);

    current = true;
    failed = false;
    let staleCalls = 0;
    let staleAccepts = 0;
    let release!: (value: NonNullable<typeof state.snapshot>) => void;
    const delayed = new Promise<NonNullable<typeof state.snapshot>>((resolve) => { release = resolve; });
    const staleRequest = requestRoutingToggle({
      ...options,
      snapshot: state.snapshot,
      setEnabled: async () => { staleCalls++; return delayed; },
      accept: () => { staleAccepts++; },
    });
    current = false; // root changed or component was disposed before the response arrives
    release({
      enabled: true,
      instanceID: "runtime-a",
      revision: 3,
      assignments: [],
    });
    await staleRequest;
    expect(failed).toBe(false);
    expect(staleCalls).toBe(1);
    expect(staleAccepts).toBe(0);
  });

  test("matches categorical agent-color fallback for a roster containing only hidden agents", () => {
    const palette = categoricalAgentPalette([
      { 400: "#112233" },
      { 400: "#112233" },
      { 400: "#445566" },
    ]);
    expect(palette).toHaveLength(2);
    expect(resolveAgentColor(
      "unknown-agent",
      [{ id: "hidden", name: "Hidden", hidden: true }],
      palette,
      "#778899",
    )).toBe("#112233");
    expect(resolveAgentColor("unknown-agent", [], palette, "#778899")).toBe("#778899");
    expect(resolveAgentColor(
      "known",
      [{ id: "known", name: "Known", color: "#abcdef", hidden: true }],
      palette,
      "#778899",
    )).toBe("#abcdef");
  });

  test("pins orchestrator, shows nine most recent descendants, and excludes other roots", () => {
    const result = projectSidebar("root", sessions, new Map());
    expect(result.rows.map((row) => row.sessionID)).toEqual(["root", "child-17", "child-16", "child-15", "child-14", "child-13", "child-12", "child-11", "child-10", "child-9"]);
    expect(result.totalChildren).toBe(18);
  });

  test("reveals ten more on each activation, supports all, and collapse retains the baseline", () => {
    const firstPage = projectSidebar("root", sessions, new Map(), BASELINE_CHILDREN);
    expect(firstPage.totalChildren > BASELINE_CHILDREN).toBe(true); // expansion controls are visible
    const secondPage = projectSidebar("root", sessions, new Map(), BASELINE_CHILDREN + PAGE_SIZE);
    const thirdPage = projectSidebar("root", sessions, new Map(), BASELINE_CHILDREN + 2 * PAGE_SIZE);
    expect(secondPage.rows).toHaveLength(19);
    expect(thirdPage.rows).toHaveLength(19);
    expect(projectSidebar("root", sessions, new Map(), thirdPage.totalChildren).rows).toHaveLength(19); // show all
    const collapsed = projectSidebar("root", sessions, new Map(), BASELINE_CHILDREN);
    expect(collapsed.rows).toHaveLength(10);
    expect(collapsed.rows[0].sessionID).toBe("root");
    expect(collapsed.rows.slice(1).map((row) => row.sessionID)).toEqual(firstPage.rows.slice(1).map((row) => row.sessionID));
  });

  test("shows only the next page count and preserves native session titles verbatim", () => {
    expect(moreCount(25, 9)).toBe(10);
    expect(moreCount(25, 19)).toBe(6);
    expect(moreCount(9, 9)).toBe(0);
    const localized = projectSidebar("root", [
      { id: "root", time: { updated: 0 }, title: "Orchestrator: keep exactly" },
      { id: "child", parentID: "root", agent: "explorer", time: { updated: 1 }, title: "A title in Turkish: Merhaba" },
    ], new Map(), 9);
    expect(localized.rows[0].title).toBe("Orchestrator: keep exactly");
    expect(localized.rows[1].agent).toBe("explorer");
    expect(localized.rows[1].title).toBe("explorer: A title in Turkish: Merhaba");
    const prefixed = projectSidebar("root", [
      { id: "root", time: { updated: 0 } },
      { id: "child", parentID: "root", agent: "Explorer", time: { updated: 1 }, title: "Explorer: Native title" },
    ], new Map(), 9);
    expect(prefixed.rows[1].title).toBe("Explorer: Native title");
  });

  test("keeps account ordinal zero and renders unknown assignment as null", () => {
    const rows = projectSidebar("root", sessions, new Map([["root", 0], ["child-17", null]])).rows;
    expect(rows[0].accountIndex).toBe(0);
    expect(rows[1].accountIndex).toBeNull();
  });

  test("returns no rows for a child session and orders equal recency deterministically", () => {
    expect(projectSidebar("child-0", sessions, new Map()).rows).toEqual([]);
    const tied = [
      { id: "root", time: { updated: 0 } },
      { id: "b", parentID: "root", time: { updated: 1 } },
      { id: "a", parentID: "root", time: { updated: 1 } },
    ];
    expect(projectSidebar("root", tied, new Map()).rows.map((row) => row.sessionID)).toEqual(["root", "a", "b"]);
  });

  test("uses the latest activity timestamp rather than preferring a stale busy timestamp", () => {
    const activity = [
      { id: "root", time: { updated: 0 } },
      { id: "old-busy", parentID: "root", time: { updated: 10, busy: 2, idle: 3 } },
      { id: "new-idle", parentID: "root", time: { updated: 20, busy: 5, idle: 18 } },
    ];
    expect(projectSidebar("root", activity, new Map()).rows[1].sessionID).toBe("new-idle");
  });

  test("only produces navigable row targets from this root's descendants", () => {
    const targets = projectSidebar("root", sessions, new Map(), 99).rows.map((row) => row.sessionID);
    expect(targets).toContain("child-17");
    expect(targets).not.toContain("foreign");
    expect(targets[0]).toBe("root");
  });

  test("forwards the exact selected session ID to navigation", () => {
    const calls: string[] = [];
    const navigate = (sessionID: string) => calls.push(sessionID);
    navigateSidebarRow("child-17", navigate);
    navigateSidebarRow("root", navigate);
    expect(calls).toEqual(["child-17", "root"]);
  });

  test("accepts a new runtime epoch and ignores stale fetches/events from the retired epoch", () => {
    const oldEpoch = { enabled: true, instanceID: "runtime-a", revision: 90, assignments: [] };
    const newEpoch = { enabled: true, instanceID: "runtime-b", revision: 0, assignments: [{ sessionID: "root", accountIndex: 0 }] };
    let state = initialSnapshotEpochState();
    state = acceptSnapshotEvent(state, oldEpoch);
    state = beginSnapshotRequest(state);
    const oldRequestToken = state.requestToken;
    state = acceptSnapshotEvent(state, newEpoch);
    expect(state.snapshot).toEqual(newEpoch);
    expect(acceptSnapshotFetch(state, oldEpoch, oldRequestToken)).toBe(state);
    expect(acceptSnapshotEvent(state, oldEpoch)).toBe(state);
    expect(state.snapshot).toEqual(newEpoch);
  });

  test("subscribe-first event wins over a late lower-revision initial snapshot", () => {
    let state = beginSnapshotRequest(initialSnapshotEpochState());
    const token = state.requestToken;
    const event = { enabled: true, instanceID: "runtime-a", revision: 8, assignments: [] };
    state = acceptSnapshotEvent(state, event);
    const afterEvent = state;
    state = acceptSnapshotFetch(state, { ...event, revision: 3 }, token);
    expect(state).toBe(afterEvent);
    expect(state.snapshot?.revision).toBe(8);
  });

  test("keeps the live OFF policy after a later rejected persistence operation", () => {
    let state = acceptSnapshotEvent(initialSnapshotEpochState(), {
      enabled: true,
      instanceID: "runtime-a",
      revision: 4,
      assignments: [{ sessionID: "root", accountIndex: 1 }],
    });
    state = beginSnapshotRequest(state);
    const requestToken = state.requestToken;
    const liveOff = {
      enabled: false,
      instanceID: "runtime-a",
      revision: 5,
      assignments: [{ sessionID: "root", accountIndex: 1 }],
    };
    state = acceptSnapshotEvent(state, liveOff);
    const afterLiveEvent = state;
    // Persistence rejects without a response; the observed event remains authoritative.
    expect(acceptSnapshotFetch(state, {
      enabled: true,
      instanceID: "runtime-a",
      revision: 4,
      assignments: liveOff.assignments,
    }, requestToken)).toBe(afterLiveEvent);
    expect(state.snapshot?.enabled).toBe(false);
    expect(state.snapshot?.assignments).toEqual(liveOff.assignments);
  });

  test("accepts a snapshot from a replacement runtime after reconnect", () => {
    let state = acceptSnapshotEvent(initialSnapshotEpochState(), {
      enabled: true,
      instanceID: "runtime-a",
      revision: 12,
      assignments: [],
    });
    state = beginSnapshotRequest(state);
    state = acceptSnapshotFetch(state, {
      enabled: true,
      instanceID: "runtime-b",
      revision: 0,
      assignments: [],
    }, state.requestToken);
    expect(state.snapshot?.instanceID).toBe("runtime-b");
    expect(state.snapshot?.revision).toBe(0);
    expect(state.retiredInstanceIDs.has("runtime-a")).toBe(true);
  });

  test("stale snapshot fetches cannot change the current RPC error authority", () => {
    let state = beginSnapshotRequest(initialSnapshotEpochState());
    const token = state.requestToken;
    state = acceptSnapshotEvent(state, { enabled: true, instanceID: "runtime-a", revision: 2, assignments: [] });
    expect(snapshotRequestIsAuthoritative(state, token)).toBe(false);
  });
});
