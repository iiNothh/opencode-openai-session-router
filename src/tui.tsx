import { Plugin } from "@opencode/plugin/tui";
import { SessionSidebar } from "./sidebar";

export default Plugin.define({
  id: "opencode-openai-session-router",
  setup(ctx) {
    return ctx.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => <SessionSidebar sessionID={sessionID} />,
    });
  },
});
