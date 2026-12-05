import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { RGBA } from "@opentui/core";
import { PluginContextProvider } from "@opencode/plugin/tui";
import { createComponent, createSignal } from "solid-js";
import { pointerWithinRenderable, SessionSidebar, SidebarView } from "../src/sidebar";
import { BASELINE_CHILDREN, nextVisibleChildren, projectSidebar, toggleSidebarCollapsed } from "../src/sidebar-model";
import tuiPlugin from "../src/tui";

function fakeContext(currentSessionID: string, navigate: (sessionID: string) => void) {
  let resolveRoot!: () => void;
  let resolveTree!: () => void;
  const rootReady = new Promise<void>((resolve) => { resolveRoot = resolve; });
  const treeReady = new Promise<void>((resolve) => { resolveTree = resolve; });
  const location = { directory: "D:/Projects/OpenAI-Account-Manager" };
  const defaultLocation = { directory: "D:/OpenCode-default" };
  const rosterLocations: Array<{ directory: string } | undefined> = [];
  const roster = [
    { id: "orchestrator", name: "Orchestrator", hidden: false },
    ...Array.from({ length: 30 }, (_, index) => ({
      id: `agent-${index}`,
      name: `agent-${index}`,
      hidden: false,
    })),
  ];
  const categoricalColors: [number, number, number, number][] = [
    [41, 148, 212, 255],
    [212, 123, 52, 255],
    [157, 93, 190, 255],
  ];
  const hostColor = (channels: number[]) => ({
    buffer: new Uint16Array(RGBA.fromInts(...channels as [number, number, number, number]).buffer),
    toInts: () => channels,
  });
  const sessions: any[] = [
    { id: "root", agent: "orchestrator", title: "Orchestrator: Main session", location, time: { created: 1, updated: 1 } },
    ...Array.from({ length: 30 }, (_, index) => ({
      id: `child-${index}`,
      parentID: "root",
      agent: `agent-${index}`,
      title: index === 29 ? "agent-29: Native title" : `Task ${index}`,
      location,
      time: { created: index + 2, updated: index + 2 },
    })),
  ];
  const changed: Array<(event: { location: { directory: string }; data: { enabled: boolean; instanceID: string; revision: number; assignments: { sessionID: string; accountIndex: number | null }[] } }) => void> = [];
  const nativeEvents: Array<(event: { details: { type: string; data: { sessionID?: string; parentID?: string } } }) => void> = [];
  const requestedLocations: Array<{ directory?: string } | undefined> = [];
  let listCalls = 0;
  let snapshotCalls = 0;
  let setEnabledCalls = 0;
  return {
    sessions,
    rootReady,
    treeReady,
    get listCallCount() { return listCalls; },
    get listenerCount() { return nativeEvents.length; },
    get rpcListenerCount() { return changed.length; },
    get snapshotCallCount() { return snapshotCalls; },
    get setEnabledCallCount() { return setEnabledCalls; },
    requestedLocations,
    rosterLocations,
    emitNative: (type: string, data: { sessionID?: string; parentID?: string }) => {
      for (const handler of nativeEvents) handler({ details: { type, data } });
    },
    emitRpc: (directory: string, revision: number, assignments: { sessionID: string; accountIndex: number | null }[]) => {
      const event = { location: { directory }, data: { enabled: true, instanceID: "runtime-test", revision, assignments } };
      for (const handler of changed) handler(event);
    },
    value: {
      data: {
        location: {
          default: () => defaultLocation,
          agent: { list: (requested?: { directory: string }) => {
            rosterLocations.push(requested);
            return roster;
          } },
        },
        session: {
          root: (id: string) => id,
          list: () => [],
          family: () => [],
        },
        on: () => () => {},
        listen: (handler: (event: (typeof nativeEvents)[number] extends (event: infer E) => void ? E : never) => void) => {
          const callback = handler as (typeof nativeEvents)[number];
          nativeEvents.push(callback);
          return () => {
            const index = nativeEvents.indexOf(callback);
            if (index >= 0) nativeEvents.splice(index, 1);
          };
        },
      },
      client: {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => {
            const found = sessions.find((session) => session.id === sessionID);
            if (!found) throw new Error("not found");
            if (sessionID === "root") resolveRoot();
            return found;
          },
          list: async ({ parentID }: { parentID: string }) => {
            listCalls++;
            const result = {
              data: sessions.filter((session) => "parentID" in session && session.parentID === parentID),
              cursor: {},
            };
            if (parentID === "child-0") resolveTree();
            return result;
          },
        },
        rpc: () => ({
          snapshot: async (_input: {}, options?: { location?: { directory?: string } }) => {
            snapshotCalls++;
            requestedLocations.push(options?.location);
            return {
              enabled: true,
              instanceID: "runtime-test",
              revision: listCalls,
              assignments: options?.location?.directory === location.directory ? [
                { sessionID: "root", accountIndex: 0 },
                { sessionID: "child-29", accountIndex: 2 },
              ] : [],
            };
          },
          setEnabled: async ({ enabled }: { enabled: boolean }) => {
            setEnabledCalls++;
            return {
              enabled,
              instanceID: "runtime-test",
              revision: listCalls + 1,
              assignments: [{ sessionID: "root", accountIndex: 0 }],
            };
          },
          events: { on: (_name: string, handler: (event: (typeof changed)[number] extends (event: infer E) => void ? E : never) => void) => {
            const callback = handler as (typeof changed)[number];
            changed.push(callback);
            return () => {
              const index = changed.indexOf(callback);
              if (index >= 0) changed.splice(index, 1);
            };
          } },
        }),
      },
      theme: {
        categorical: categoricalColors.map((channels) => ({ 400: hostColor(channels) })),
        hover: hostColor([65, 68, 76, 255]),
        text: { muted: hostColor([121, 133, 151, 255]) },
        hue: { interactive: { 200: hostColor([41, 148, 212, 255]) } },
      },
      location,
      ui: { router: { navigate: (route: { sessionID: string }) => navigate(route.sessionID) } },
    } as never,
    categoricalColors,
    hoverColor: [65, 68, 76, 255] as [number, number, number, number],
  };
}

describe("native sidebar rendering", () => {
  test("checks pointer containment against translated screen coordinates", () => {
    const rect = { screenX: 37, screenY: 51, width: 12, height: 2 };
    expect(pointerWithinRenderable(rect, 37, 51)).toBe(true);
    expect(pointerWithinRenderable(rect, 48, 52)).toBe(true);
    expect(pointerWithinRenderable(rect, 49, 52)).toBe(false);
    expect(pointerWithinRenderable(rect, 37, 53)).toBe(false);
  });

  test("loads the TUI entry and registers in the existing right-sidebar content slot", async () => {
    const claims: Array<{ append?: string }> = [];
    await tuiPlugin.setup({
      ui: { slot: (claim: { append?: string }) => { claims.push(claim); return () => {}; } },
      keymap: { layer: () => {} },
    } as never);
    expect(claims).toHaveLength(1);
    expect(claims[0].append).toBe("sidebar.content");
  });

  test("keeps a neutral pending header and preference errors visible while collapsed at 40 columns", async () => {
    const rows = projectSidebar("root", [
      { id: "root", title: "Orchestrator: Main session", time: { updated: 0 } },
      ...Array.from({ length: 12 }, (_, index) => ({
        id: `child-${index}`,
        parentID: "root",
        agent: `agent-${index}`,
        title: `Session ${index}`,
        time: { updated: index + 1 },
      })),
    ], new Map(), 9).rows;
    const setup = await testRender(
      () => createComponent(SidebarView, {
        getRows: () => rows,
        totalChildren: 12,
        visibleChildren: 9,
        collapsed: true,
        enabled: undefined,
        togglePending: false,
        treeError: false,
        rpcError: false,
        toggleError: true,
        accent: "#54b8d4",
        muted: "#7f8da3",
        hoverBackground: "#41444c",
        rowColor: () => "#54b8d4",
        onCollapse: () => {},
        onToggle: () => {},
        onNavigate: () => {},
        onMore: () => {},
        onLess: () => {},
      }),
      { width: 40, height: 12 },
    );
    try {
      await setup.renderOnce();
      await setup.flush();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("› ACCOUNT ROUTER · 10");
      expect(frame).toContain("Accounts");
      expect(frame).not.toContain("│");
      expect(frame).toContain("…");
      expect(frame).not.toMatch(/\bOFF\b/);
      expect(frame).not.toMatch(/\bON\b/);
      expect(frame).not.toContain("history while routing is off");
      expect(frame).not.toContain("Main session");
      expect(frame).toContain("Could not save routing");
      expect(frame.split("\n").every((line) => line.length <= 40)).toBe(true);
    } finally {
      await setup.dispose();
    }
  });

  test("keeps Show less right-aligned when every child is visible", async () => {
    const sessions = [
      { id: "root", agent: "orchestrator", time: { updated: 0 } },
      ...Array.from({ length: 18 }, (_, index) => ({
        id: `child-${index}`,
        parentID: "root",
        agent: `agent-${index}`,
        title: `Task ${index}`,
        time: { updated: index + 1 },
      })),
    ];
    const projection = projectSidebar("root", sessions, new Map(), 18);
    const setup = await testRender(
      () => createComponent(SidebarView, {
        getRows: () => projection.rows,
        totalChildren: projection.totalChildren,
        visibleChildren: 18,
        collapsed: false,
        enabled: true,
        togglePending: false,
        treeError: false,
        rpcError: false,
        toggleError: false,
        accent: "#2994d4",
        muted: "#798597",
        hoverBackground: "#41444c",
        rowColor: () => "#2994d4",
        onCollapse: () => {},
        onToggle: () => {},
        onNavigate: () => {},
        onMore: () => {},
        onLess: () => {},
      }),
      { width: 40, height: 32 },
    );
    try {
      await setup.renderOnce();
      await setup.flush();
      const footer = setup.captureCharFrame().split("\n").find((line) => line.includes("Show less"));
      expect(footer).toBeDefined();
      expect(footer!.indexOf("Show less")).toBeGreaterThan(25);
      expect(footer!.trimEnd().endsWith("Show less")).toBe(true);
      expect(setup.captureCharFrame()).not.toContain("Show more");
    } finally {
      await setup.dispose();
    }
  });

  test("all sidebar controls activate only after their matching primary-button release", async () => {
    const sessions = [
      { id: "root", agent: "orchestrator", title: "Orchestrator: Main", time: { updated: 0 } },
      ...Array.from({ length: 14 }, (_, index) => ({
        id: `child-${index}`,
        parentID: "root",
        agent: `agent-${index}`,
        title: `Task ${index}`,
        time: { updated: index + 1 },
      })),
    ];
    const [collapsed, setCollapsed] = createSignal(false);
    const [visibleChildren, setVisibleChildren] = createSignal(BASELINE_CHILDREN);
    const [enabled, setEnabled] = createSignal(true);
    const contextTheme = {
      getRows: () => projectSidebar("root", sessions, new Map(), visibleChildren()).rows,
      get totalChildren() { return 14; },
      get visibleChildren() { return visibleChildren(); },
      get collapsed() { return collapsed(); },
      get enabled() { return enabled(); },
    };
    const setup = await testRender(
      () => createComponent(SidebarView, {
        getRows: contextTheme.getRows,
        get totalChildren() { return contextTheme.totalChildren; },
        get visibleChildren() { return contextTheme.visibleChildren; },
        get collapsed() { return contextTheme.collapsed; },
        get enabled() { return contextTheme.enabled; },
        togglePending: false,
        treeError: false,
        rpcError: false,
        toggleError: false,
        accent: "#2994d4",
        muted: "#798597",
        hoverBackground: "#41444c",
        rowColor: () => "#2994d4",
        onCollapse: () => setCollapsed((value) => !value),
        onToggle: () => setEnabled((value) => !value),
        onNavigate: () => {},
        onMore: () => setVisibleChildren((count) => nextVisibleChildren(count, 14)),
        onLess: () => setVisibleChildren(BASELINE_CHILDREN),
      }),
      { width: 40, height: 35, useMouse: true },
    );
    const click = async (label: string, still: () => boolean) => {
      const lines = setup.captureCharFrame().split("\n");
      const y = lines.findIndex((line) => line.includes(label));
      expect(y).toBeGreaterThanOrEqual(0);
      const x = lines[y].indexOf(label);
      await setup.mockMouse.pressDown(x, y);
      expect(still()).toBe(true);
      await setup.mockMouse.release(x, y);
      await setup.flush();
    };
    try {
      await setup.renderOnce();
      await setup.flush();
      await click("ACCOUNT ROUTER", () => !collapsed());
      expect(collapsed()).toBe(true);
      expect(setup.captureCharFrame()).toContain("› ACCOUNT ROUTER");
      await click("ACCOUNT ROUTER", () => collapsed());
      expect(collapsed()).toBe(false);

      await click("Show 5 more", () => visibleChildren() === BASELINE_CHILDREN);
      expect(visibleChildren()).toBe(14);
      expect(setup.captureCharFrame()).toContain("Show less");
      expect(setup.captureCharFrame()).not.toContain("Show more");
      await click("Show less", () => visibleChildren() === 14);
      expect(visibleChildren()).toBe(BASELINE_CHILDREN);

      await click("ON", () => enabled());
      expect(enabled()).toBe(false);
      expect(setup.captureCharFrame()).toContain("OFF");
    } finally {
      await setup.dispose();
    }
  });

  test("the real ON/OFF control waits for release before calling setEnabled", async () => {
    const context = fakeContext("root", () => {});
    const setup = await testRender(
      () => createComponent(PluginContextProvider, {
        value: context.value,
        get children() { return createComponent(SessionSidebar, { sessionID: "root" }); },
      }),
      { width: 40, height: 45, useMouse: true },
    );
    try {
      await setup.waitFor(() => setup.captureCharFrame().includes("⌄ ACCOUNT ROUTER"));
      const lines = setup.captureCharFrame().split("\n");
      const y = lines.findIndex((line) => /\bON\b/.test(line));
      const x = lines[y].indexOf("ON");
      await setup.mockMouse.pressDown(x, y);
      expect(context.setEnabledCallCount).toBe(0);
      await setup.mockMouse.release(x, y);
      await setup.waitFor(() => context.setEnabledCallCount === 1);
      await setup.waitFor(() => setup.captureCharFrame().includes("OFF"));
      expect(context.setEnabledCallCount).toBe(1);
    } finally {
      await setup.dispose();
    }
  });

  test("mouse down does not navigate; the matching primary release navigates once", async () => {
    const navigated: string[] = [];
    const context = fakeContext("root", (sessionID) => navigated.push(sessionID));
    const setup = await testRender(
      () => createComponent(PluginContextProvider, {
        value: context.value,
        get children() { return createComponent(SessionSidebar, { sessionID: "root" }); },
      }),
      { width: 40, height: 60, useMouse: true },
    );
    try {
      await setup.waitFor(() => setup.captureCharFrame().includes("agent-29: Native title"));
      const lines = setup.captureCharFrame().split("\n");
      const y = lines.findIndex((line) => line.includes("agent-29: Native title"));
      const x = lines[y].indexOf("agent-29: Native title");
      await setup.mockMouse.pressDown(x, y);
      expect(navigated).toEqual([]);
      await setup.mockMouse.release(x, y);
      await setup.waitFor(() => navigated.length === 1);
      expect(navigated).toEqual(["child-29"]);
    } finally {
      await setup.dispose();
    }
  });

  test("a refreshed row cannot inherit a press from the renderable it replaced", async () => {
    const sessions = [
      { id: "root", agent: "orchestrator", title: "Orchestrator: Main", time: { updated: 0 } },
      { id: "child", parentID: "root", agent: "worker", title: "Worker: Task", time: { updated: 1 } },
    ];
    const rows = projectSidebar("root", sessions, new Map()).rows;
    const [projection, setProjection] = createSignal(rows);
    const navigated: string[] = [];
    const setup = await testRender(
      () => createComponent(SidebarView, {
        getRows: () => projection(),
        totalChildren: 1,
        visibleChildren: BASELINE_CHILDREN,
        collapsed: false,
        enabled: true,
        togglePending: false,
        treeError: false,
        rpcError: false,
        toggleError: false,
        accent: "#2994d4",
        muted: "#798597",
        hoverBackground: "#41444c",
        rowColor: () => "#2994d4",
        onCollapse: () => {},
        onToggle: () => {},
        onNavigate: (sessionID) => navigated.push(sessionID),
        onMore: () => {},
        onLess: () => {},
      }),
      { width: 40, height: 20, useMouse: true },
    );
    try {
      await setup.renderOnce();
      await setup.flush();
      const coordinates = () => {
        const lines = setup.captureCharFrame().split("\n");
        const y = lines.findIndex((line) => line.includes("Worker: Task"));
        return { x: lines[y].indexOf("Worker: Task"), y };
      };
      await setup.waitFor(() => setup.captureCharFrame().includes("Worker: Task"));
      const point = coordinates();
      await setup.mockMouse.pressDown(point.x, point.y);
      expect(navigated).toEqual([]);

      // The new projection has the same session ID but new row objects/renderables.
      setProjection(rows.map((row) => ({ ...row })));
      await setup.flush();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Worker: Task");
      await setup.mockMouse.release(point.x, point.y);
      await setup.flush();
      expect(navigated).toEqual([]);

      const refreshedPoint = coordinates();
      await setup.mockMouse.pressDown(refreshedPoint.x, refreshedPoint.y);
      expect(navigated).toEqual([]);
      await setup.mockMouse.release(refreshedPoint.x, refreshedPoint.y);
      await setup.waitFor(() => navigated.length === 1);
      expect(navigated).toEqual(["child"]);
    } finally {
      await setup.dispose();
    }
  });

  test("a completed click keeps hover on a mounted row until pointer leave", async () => {
    const sessions = [
      { id: "root", agent: "orchestrator", title: "Orchestrator: Main", time: { updated: 0 } },
      { id: "child", parentID: "root", agent: "worker", title: "Worker: Task", time: { updated: 1 } },
    ];
    const rows = projectSidebar("root", sessions, new Map()).rows;
    const setup = await testRender(
      () => createComponent(SidebarView, {
        getRows: () => rows,
        totalChildren: 1,
        visibleChildren: BASELINE_CHILDREN,
        collapsed: false,
        enabled: true,
        togglePending: false,
        treeError: false,
        rpcError: false,
        toggleError: false,
        accent: "#2994d4",
        muted: "#798597",
        hoverBackground: "#41444c",
        rowColor: () => "#2994d4",
        onCollapse: () => {},
        onToggle: () => {},
        onNavigate: () => {},
        onMore: () => {},
        onLess: () => {},
      }),
      { width: 40, height: 20, useMouse: true },
    );
    try {
      await setup.renderOnce();
      await setup.flush();
      await setup.waitFor(() => setup.captureCharFrame().includes("Orchestrator: Main"));
      const lines = setup.captureCharFrame().split("\n");
      const y = lines.findIndex((line) => line.includes("Orchestrator: Main"));
      const x = lines[y].indexOf("Orchestrator: Main");
      await setup.mockMouse.moveTo(x, y);
      await setup.flush();
      await setup.mockMouse.pressDown(x, y);
      await setup.mockMouse.release(x, y);
      await setup.flush();

      const spans = () => setup.captureSpans().lines.flatMap((line) => line.spans);
      const hovered = spans().find((span) => span.text.includes("Orchestrator: Main"));
      expect(hovered?.bg.toInts()).toEqual([65, 68, 76, 255]);
      expect(hovered?.fg.toInts()).toEqual([41, 148, 212, 255]);

      await setup.mockMouse.moveTo(0, 0);
      await setup.flush();
      const left = spans().find((span) => span.text.includes("Orchestrator: Main"));
      expect(left?.bg.toInts()).not.toEqual([65, 68, 76, 255]);
    } finally {
      await setup.dispose();
    }
  });

  test("renders ten baseline rows and bottom-aligned controls in a narrow sidebar; hides in child sessions", async () => {
    const navigated: string[] = [];
    const context = fakeContext("root", (sessionID) => navigated.push(sessionID));
    const setup = await testRender(
      () => createComponent(PluginContextProvider, {
        value: context.value,
        get children() { return createComponent(SessionSidebar, { sessionID: "root" }); },
      }),
      { width: 40, height: 60, useMouse: true },
    );
    try {
      const frame = () => setup.captureCharFrame();
      await context.rootReady;
      for (let pass = 0; pass < 8; pass++) await Promise.resolve();
      await setup.renderOnce();
      await setup.flush();
      expect(frame()).toContain("Orchestrator");
      await context.treeReady;
      for (let pass = 0; pass < 8; pass++) await Promise.resolve();
      await setup.renderOnce();
      await setup.flush();
      await setup.waitFor(() => frame().includes("agent-29"));
      const countRows = () => frame().split("\n").filter((line) => /(agent-\d+|Orchestrator):/.test(line)).length;
      expect(countRows()).toBe(10);
      expect(frame()).toContain("Orchestrator: Main session");
      expect(frame()).toContain("agent-29: Native title");
      expect(frame()).not.toContain("agent-29: agent-29:");
      expect(frame()).toContain("⌄ ACCOUNT ROUTER · 10");
      expect(frame()).toContain("Accounts");
      expect(frame()).toContain("ON");
      expect(countRows()).toBeLessThanOrEqual(10);
      const rowSpans = setup.captureSpans().lines.flatMap((line) => line.spans);
      const rootTitle = rowSpans.find((span) => span.text.includes("Orchestrator: Main session"));
      const childTitle = rowSpans.find((span) => span.text.includes("agent-29: Native title"));
      expect(rootTitle?.fg.toInts()).toEqual(context.categoricalColors[0]);
      expect(childTitle?.fg.toInts()).toEqual(context.categoricalColors[0]);
      const rowLine = frame().split("\n").findIndex((line) => line.includes("agent-29: Native title"));
      const rowColumn = frame().split("\n")[rowLine].indexOf("agent-29: Native title");
      await setup.mockMouse.moveTo(rowColumn, rowLine);
      await setup.flush();
      const hoveredTitle = setup.captureSpans().lines.flatMap((line) => line.spans)
        .find((span) => span.text.includes("agent-29: Native title"));
      expect(hoveredTitle?.bg.toInts()).toEqual(context.hoverColor);
      expect(hoveredTitle?.fg.toInts()).toEqual(context.categoricalColors[0]);
      await setup.mockMouse.moveTo(0, 0);
      await setup.flush();
      const leftTitle = setup.captureSpans().lines.flatMap((line) => line.spans)
        .find((span) => span.text.includes("agent-29: Native title"));
      expect(leftTitle?.bg.toInts()).not.toEqual(context.hoverColor);
      const lines = frame().split("\n");
      const sessionLineIndexes = lines
        .map((line, index) => /(agent-\d+|Orchestrator):/.test(line) ? index : -1)
        .filter((index) => index >= 0);
      expect(sessionLineIndexes).toHaveLength(10);
      expect(sessionLineIndexes.every((index, position) => position === 0 || index === sessionLineIndexes[position - 1] + 1)).toBe(true);
      expect(lines.some((line) => line.includes("Show 10 more"))).toBe(true);
      expect(lines.findIndex((line) => line.includes("Show 10 more"))).toBeGreaterThan(sessionLineIndexes.at(-1)!);
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(40);
      expect(navigated).toEqual([]);
      expect(context.rosterLocations).toContainEqual({ directory: "D:/Projects/OpenAI-Account-Manager" });
      expect(context.requestedLocations).toContainEqual({ directory: "D:/Projects/OpenAI-Account-Manager" });
      const callsBeforeTreeRefresh = context.snapshotCallCount;
      const subscriptionsBeforeTreeRefresh = context.rpcListenerCount;

      context.sessions.push({
        id: "child-new",
        parentID: "root",
        agent: "agent-new",
        time: { created: 99, updated: 99 },
      });
      context.emitNative("session.created", { sessionID: "child-new", parentID: "root" });
      for (let pass = 0; pass < 8; pass++) await Promise.resolve();
      await setup.renderOnce();
      await setup.flush();
      await setup.waitFor(() => frame().includes("agent-new"));
      expect(context.snapshotCallCount).toBe(callsBeforeTreeRefresh);
      expect(context.rpcListenerCount).toBe(subscriptionsBeforeTreeRefresh);
      const childZero = context.sessions.find((session) => session.id === "child-0");
      childZero.time.updated = 999;
      context.emitNative("session.execution.started", { sessionID: "child-0" });
      for (let pass = 0; pass < 8; pass++) await Promise.resolve();
      await setup.renderOnce();
      await setup.flush();
      await setup.waitFor(() => frame().includes("agent-0"));
      context.sessions.splice(context.sessions.indexOf(childZero), 1);
      context.emitNative("session.deleted", { sessionID: "child-0" });
      for (let pass = 0; pass < 8; pass++) await Promise.resolve();
      await setup.renderOnce();
      await setup.flush();
      await setup.waitFor(() => !frame().includes("agent-0"));
    } finally {
      await setup.dispose();
    }
    expect(context.listenerCount).toBe(0);
    const listCallsAfterDispose = context.listCallCount;
    context.emitNative("session.created", { sessionID: "late", parentID: "root" });
    expect(context.listCallCount).toBe(listCallsAfterDispose);

    const childContext = fakeContext("child-0", () => {});
    const childSetup = await testRender(
      () => createComponent(PluginContextProvider, {
        value: childContext.value,
        get children() { return createComponent(SessionSidebar, { sessionID: "child-0" }); },
      }),
      { width: 40, height: 30 },
    );
    try {
      await childContext.rootReady;
      for (let pass = 0; pass < 8; pass++) await Promise.resolve();
      await childSetup.flush();
      expect(childSetup.captureCharFrame()).not.toContain("ACCOUNT ROUTER");
    } finally {
      await childSetup.dispose();
    }
  });

  test("keeps current server ordinals across root → child → root prop updates and a root remount", async () => {
    const context = fakeContext("root", () => {});
    const [activeSession, setActiveSession] = createSignal("root");
    const setup = await testRender(
      () => createComponent(PluginContextProvider, {
        value: context.value,
        get children() {
          return createComponent(SessionSidebar, {
            get sessionID() { return activeSession(); },
          });
        },
      }),
      { width: 40, height: 45 },
    );
    try {
      const frame = () => setup.captureCharFrame();
      await setup.waitFor(() => frame().includes("Orchestrator: Main session"));
      await setup.waitFor(() => frame().includes("agent-29: Native title"));
      context.emitRpc("D:/Other-Project", 100, [{ sessionID: "child-29", accountIndex: 1 }]);
      await setup.flush();
      expect(frame()).toContain("agent-29: Native title");
      context.emitRpc("D:/Projects/OpenAI-Account-Manager", 100, [{ sessionID: "child-29", accountIndex: 1 }]);
      await setup.flush();
      await setup.waitFor(() => frame().includes("agent-29: Native title"));

      setActiveSession("child-0");
      await setup.flush();
       await setup.waitFor(() => !frame().includes("ACCOUNT ROUTER"));

      setActiveSession("root");
      await setup.flush();
      await setup.waitFor(() => frame().includes("Orchestrator: Main session"));
      await setup.waitFor(() => frame().includes("agent-29: Native title"));
    } finally {
      await setup.dispose();
    }

    const remount = await testRender(
      () => createComponent(PluginContextProvider, {
        value: context.value,
        get children() { return createComponent(SessionSidebar, { sessionID: "root" }); },
      }),
      { width: 40, height: 45 },
    );
    try {
      await remount.waitFor(() => remount.captureCharFrame().includes("Orchestrator: Main session"));
      await remount.waitFor(() => remount.captureCharFrame().includes("agent-29: Native title"));
    } finally {
      await remount.dispose();
    }
  });

});
