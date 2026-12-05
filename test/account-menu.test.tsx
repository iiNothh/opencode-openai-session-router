import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { createComponent } from "solid-js";
import { AccountsMenu, openAccountsMenu } from "../src/account-menu";
import { registerAccountsCommand } from "../src/tui";

function makeAccounts(count: number, enabled = true) {
  return Array.from({ length: count }, (_, index) => ({
    id: `credential-${index}`,
    index,
    label: `OpenAI account ${index}`,
    enabled,
  }));
}

function fakeContext(initial = makeAccounts(20)) {
  let snapshot = { instanceID: "runtime", revision: 1, accounts: initial };
  const listeners: Array<(event: any) => void> = [];
  const accountCalls: Array<{ id: string; enabled: boolean; directory?: string }> = [];
  const requests: Array<{ directory?: string }> = [];
  const dialogs: Array<{ render: () => unknown; onClose?: () => void }> = [];
  const layers: Array<() => any> = [];
  let resolveSet: ((value: typeof snapshot) => void) | undefined;
  let rejectSet: ((reason?: unknown) => void) | undefined;
  let resolveLoad: ((value: typeof snapshot) => void) | undefined;
  let dialogClearCalls = 0;
  let setDeferred = false;
  let loadDeferred = false;
  const context: any = {
    location: undefined,
    data: { location: { default: () => ({ directory: "D:/fallback" }) } },
    client: {
      rpc: () => ({
        accounts: async (_input: {}, options: { location?: { directory?: string } }) => {
          requests.push(options.location ?? {});
          if (loadDeferred) return new Promise<typeof snapshot>((resolve) => { resolveLoad = resolve; });
          return snapshot;
        },
        setAccountEnabled: (
          input: { id: string; enabled: boolean },
          options: { location?: { directory?: string } },
        ) => {
          accountCalls.push({ ...input, directory: options.location?.directory });
          if (setDeferred) {
            return new Promise<typeof snapshot>((resolve, reject) => {
              resolveSet = resolve;
              rejectSet = reject;
            });
          }
          snapshot = {
            ...snapshot,
            revision: snapshot.revision + 1,
            accounts: snapshot.accounts.map((account) =>
              account.id === input.id ? { ...account, enabled: input.enabled } : account,
            ),
          };
          return Promise.resolve(snapshot);
        },
        events: {
          on: (_name: string, listener: (event: any) => void) => {
            listeners.push(listener);
            return () => {
              const index = listeners.indexOf(listener);
              if (index >= 0) listeners.splice(index, 1);
            };
          },
        },
      }),
    },
    keymap: { layer: (factory: () => any) => layers.push(factory) },
    ui: {
      dialog: {
        show: (render: () => unknown, onClose?: () => void) => dialogs.push({ render, onClose }),
        set: () => {},
        clear: () => {
          dialogClearCalls++;
          dialogs.at(-1)?.onClose?.();
        },
      },
    },
  };
  return {
    context,
    dialogs,
    layers,
    accountCalls,
    requests,
    listenerCount: () => listeners.length,
    get dialogClearCalls() { return dialogClearCalls; },
    emit: (directory: string, value: typeof snapshot) => {
      snapshot = value;
      for (const listener of listeners) listener({ location: { directory }, data: value });
    },
    deferSet: () => { setDeferred = true; },
    deferLoad: () => { loadDeferred = true; },
    resolveLoad: (value: typeof snapshot) => resolveLoad?.(value),
    resolveSet: (value: typeof snapshot) => resolveSet?.(value),
    rejectSet: (reason?: unknown) => rejectSet?.(reason),
  };
}

const mountMenu = async (context: any, directory = "D:/workspace", isCurrent = () => true) =>
  testRender(
    () => createComponent(AccountsMenu, { context, directory, isCurrent }),
    { width: 70, height: 30, useMouse: true },
  );

describe("account routing menu", () => {
  test("shows unknown loading state until the authoritative account settings arrive", async () => {
    const fake = fakeContext(makeAccounts(1, false));
    fake.deferLoad();
    const setup = await mountMenu(fake.context);
    try {
      await setup.waitFor(() => setup.captureCharFrame().includes("Loading accounts"));
      expect(setup.captureCharFrame()).not.toContain("ON");
      expect(setup.captureCharFrame()).not.toContain("OFF");
      fake.resolveLoad({
        instanceID: "runtime",
        revision: 2,
        accounts: makeAccounts(1, false),
      });
      await setup.waitFor(() => setup.captureCharFrame().includes("OFF"));
    } finally {
      await setup.dispose();
    }
  });

  test("lists all native accounts in a scrollable viewport with stable zero-based indices", async () => {
    const fake = fakeContext(makeAccounts(25));
    const setup = await mountMenu(fake.context);
    try {
      await setup.waitFor(() => setup.captureCharFrame().includes("OpenAI account 0"));
      const firstFrame = setup.captureCharFrame();
      expect(firstFrame).toContain("0 OpenAI account 0");
      expect(firstFrame).toContain("11 OpenAI account 11");
      expect(firstFrame).not.toContain("OpenAI account 12");

      const row = firstFrame.split("\n").findIndex((line) => line.includes("OpenAI account 5"));
      for (let step = 0; step < 16; step++) await setup.mockMouse.scroll(20, row, "down");
      await setup.flush();
      expect(setup.captureCharFrame()).toContain("OpenAI account 24");
      expect(fake.requests).toEqual([{ directory: "D:/workspace" }]);
    } finally {
      await setup.dispose();
    }
    expect(fake.listenerCount()).toBe(0);
  });

  test("switch activates only on matching release and blocks duplicate pending requests", async () => {
    const fake = fakeContext(makeAccounts(2));
    fake.deferSet();
    const setup = await mountMenu(fake.context);
    try {
      await setup.waitFor(() => setup.captureCharFrame().includes("OpenAI account 0"));
      const labelLines = setup.captureCharFrame().split("\n");
      const labelY = labelLines.findIndex((line) => line.includes("OpenAI account 0"));
      await setup.mockMouse.click(labelLines[labelY].indexOf("OpenAI account 0"), labelY);
      expect(fake.accountCalls).toEqual([]);
      const findSwitch = () => {
        const lines = setup.captureCharFrame().split("\n");
        const y = lines.findIndex((line) => line.includes("OpenAI account 0"));
        return { x: lines[y].lastIndexOf("ON"), y };
      };
      const point = findSwitch();
      await setup.mockMouse.pressDown(point.x, point.y);
      expect(fake.accountCalls).toEqual([]);
      await setup.mockMouse.release(point.x, point.y);
      await setup.waitFor(() => fake.accountCalls.length === 1);
      await setup.flush();
      expect(fake.accountCalls).toEqual([{ id: "credential-0", enabled: false, directory: "D:/workspace" }]);
      expect(setup.captureCharFrame()).toContain("WAIT…");

      const again = findSwitch();
      await setup.mockMouse.pressDown(again.x, again.y);
      await setup.mockMouse.release(again.x, again.y);
      expect(fake.accountCalls).toHaveLength(1);
      await setup.flush();
      fake.resolveSet({
        instanceID: "runtime",
        revision: 2,
        accounts: [{ ...makeAccounts(2)[0], enabled: false }, makeAccounts(2)[1]],
      });
      await setup.waitFor(() => setup.captureCharFrame().includes("OFF"));
      expect(setup.captureCharFrame()).toContain("1 OpenAI account 1");
    } finally {
      await setup.dispose();
    }
  });

  test("authoritative events survive an older failed request; closed menu ignores late updates", async () => {
    const fake = fakeContext(makeAccounts(2));
    fake.deferSet();
    let current = true;
    const setup = await mountMenu(fake.context, "D:/workspace", () => current);
    try {
      await setup.waitFor(() => setup.captureCharFrame().includes("OpenAI account 0"));
      const lines = setup.captureCharFrame().split("\n");
      const y = lines.findIndex((line) => line.includes("OpenAI account 0"));
      const x = lines[y].lastIndexOf("ON");
      await setup.mockMouse.click(x, y);
      await setup.waitFor(() => fake.accountCalls.length === 1);
      const eventSnapshot = {
        instanceID: "runtime",
        revision: 3,
        accounts: [{ ...makeAccounts(2)[0], enabled: false }, makeAccounts(2)[1]],
      };
      fake.emit("D:/workspace", eventSnapshot);
      await setup.flush();
      fake.rejectSet(new Error("write failed"));
      await setup.waitFor(() => setup.captureCharFrame().includes("Could not save account routing preference"));
      expect(setup.captureCharFrame()).toContain("OFF");

      current = false;
      fake.emit("D:/workspace", {
        instanceID: "runtime",
        revision: 4,
        accounts: makeAccounts(2),
      });
      await setup.flush();
      expect(setup.captureCharFrame()).toContain("OFF");
    } finally {
      await setup.dispose();
    }
    expect(fake.listenerCount()).toBe(0);
  });

  test("native keymap moves selection, toggles the focused account, and closes on Escape", async () => {
    const fake = fakeContext(makeAccounts(3));
    const setup = await mountMenu(fake.context);
    try {
      await setup.waitFor(() => setup.captureCharFrame().includes("OpenAI account 0"));
      const layer = fake.layers[0]();
      expect(layer.target()).toBeDefined();
      const command = (binding: string) => layer.commands.find((item: any) => item.bind === binding)!;
      command("down").run();
      command("space").run();
      await setup.waitFor(() => fake.accountCalls.length === 1);
      expect(fake.accountCalls[0].id).toBe("credential-1");
      command("escape").run();
      expect(fake.dialogClearCalls).toBe(1);
    } finally {
      await setup.dispose();
    }
  });

  test("slash command and sidebar opener use the same dialog surface", () => {
    const fake = fakeContext([]);
    registerAccountsCommand(fake.context);
    const command = fake.layers[0]().commands[0];
    expect(command.slash.name).toBe("oai-router-accounts");
    expect(command.palette).toBe(true);
    command.run();
    expect(fake.dialogs).toHaveLength(1);
    expect(fake.dialogs[0].render).toBeDefined();

    const close = openAccountsMenu(fake.context, "D:/workspace");
    expect(fake.dialogs).toHaveLength(2);
    expect(fake.dialogs[0].onClose).toBeDefined();
    close();
  });

  test("the Accounts button has neutral action styling and opens on completed release", async () => {
    const fake = fakeContext([]);
    const { SidebarView } = await import("../src/sidebar");
    const setup = await testRender(
      () => createComponent(SidebarView, {
        getRows: () => [],
        totalChildren: 0,
        visibleChildren: 9,
        collapsed: true,
        enabled: true,
        togglePending: false,
        treeError: false,
        rpcError: false,
        toggleError: false,
        accent: "#54b8d4",
        muted: "#7f8da3",
        hoverBackground: "#41444c",
        rowColor: () => "#54b8d4",
        onCollapse: () => {},
        onAccounts: () => openAccountsMenu(fake.context, "D:/workspace"),
        onToggle: () => {},
        onNavigate: () => {},
        onMore: () => {},
        onLess: () => {},
      }),
      { width: 40, height: 12, useMouse: true },
    );
    try {
      await setup.renderOnce();
      await setup.flush();
      const lines = setup.captureCharFrame().split("\n");
      const y = lines.findIndex((line) => line.includes("Accounts"));
      const x = lines[y].lastIndexOf("Accounts");
      const spans = setup.captureSpans().lines.flatMap((line) => line.spans);
      const button = spans.find((span) => span.text.includes("Accounts"));
      const toggle = spans.find((span) => span.text.includes("ON"));
      expect(button?.bg.toInts()).toEqual([65, 68, 76, 255]);
      expect(button?.bg.toInts()).not.toEqual(toggle?.bg.toInts());
      await setup.mockMouse.pressDown(x, y);
      expect(fake.dialogs).toHaveLength(0);
      await setup.mockMouse.release(x, y);
      expect(fake.dialogs).toHaveLength(1);
    } finally {
      await setup.dispose();
      fake.dialogs.at(-1)?.onClose?.();
    }
  });
});
