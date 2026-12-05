import { Plugin } from "@opencode/plugin/tui";
import { SessionSidebar } from "./sidebar";
import { openAccountsMenu } from "./account-menu";
import type { Context } from "@opencode/plugin/tui/context";

export function registerAccountsCommand(ctx: Context) {
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [{
      id: "opencode-openai-session-router.accounts",
      title: "Manage OpenAI account routing",
      group: "OpenAI session router",
      palette: true,
      slash: { name: "oai-router-accounts" },
      run: () => {
        const location = ctx.location ?? ctx.data.location.default();
        openAccountsMenu(ctx, location.directory);
      },
    }],
  }));
}

export default Plugin.define({
  id: "opencode-openai-session-router",
  setup(ctx) {
    registerAccountsCommand(ctx);
    return ctx.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => <SessionSidebar sessionID={sessionID} />,
    });
  },
});
