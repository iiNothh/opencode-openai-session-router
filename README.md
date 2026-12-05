# OpenCode OpenAI Session Router

Session-based routing across your saved OpenCode OpenAI accounts, with a compact
sidebar for the orchestrator and its subagents.

**Experimental · Targets OpenCode 2.4.4 · Requires Bun · GPL-3.0-only**

Local tests cover routing, persistence, streaming and sidebar interactions.
Live rate-limit failover and cross-account encrypted-history compatibility have
not been fully verified. This project is not affiliated with OpenAI or OpenCode.

## What it does

- Assigns new eligible sessions to compatible accounts in round-robin order.
- Keeps each session on its assigned account, including after plugin reloads.
- Tries the next compatible account on a rate limit, before response output.
- Changes the stored assignment only after an alternate account succeeds.
- Leaves other providers and unsupported authentication methods alone.
- Shows session titles and account numbers in the main session's right sidebar.

It uses OpenCode's existing account management and credential refresh. There is
no second login flow, token file or globally active account switching.

## Installation

Choose **one** of the following methods.

### 1. Install with OpenCode (recommended)

```sh
opencode plugin add opencode-openai-session-router@latest
```

This command installs the published npm package and **automatically adds it to
your global OpenCode configuration** (`opencode.json` or `opencode.jsonc`).
It loads both account routing and the sidebar; no separate `npm install` or
manual configuration step is needed.

`@latest` tells OpenCode to follow new published releases automatically.

**`npm install opencode-openai-session-router` alone does not register the
plugin in OpenCode or edit its configuration.** Use the command above instead.

To pin a specific release, use
`opencode plugin add opencode-openai-session-router@0.1.1`.

### 2. Add to opencode.json manually

Alternatively, add the npm package name to the `plugins` array in your existing
OpenCode configuration. OpenCode installs the package and its dependencies:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-openai-session-router@latest"]
}
```

Use `~/.config/opencode/opencode.json(c)` for a global installation, or your
project's `opencode.json(c)` for that project. Both methods follow new releases
through `@latest`. Preserve your other plugins and settings. To opt out of
automatic updates, pin a published version with
`opencode-openai-session-router@0.1.1`.

### Other installation options

#### From GitHub

OpenCode also accepts a Git package specifier:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "github:iiNothh/opencode-openai-session-router#main"
  ]
}
```

`main` follows the development branch. For a reproducible installation, replace
it with a published tag such as `vX.Y.Z`; use an actual version from
[GitHub Releases](https://github.com/iiNothh/opencode-openai-session-router/releases).
Git installation requires Git.

#### From a local clone

```sh
git clone https://github.com/iiNothh/opencode-openai-session-router.git
cd opencode-openai-session-router
bun install --frozen-lockfile
```

Merge the clone's directory URL into your existing `plugins` array:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "file:///absolute/path/to/opencode-openai-session-router"
  ]
}
```

On Windows, use a URL such as
`file:///C:/projects/opencode-openai-session-router`. Replace the example with
your actual clone directory; its name does not have to match the package name.
Preserve your other plugins and settings.

Every installation method loads both server routing and the TUI sidebar.
OpenCode reloads configuration on save; use `/reload` if needed.
If you are switching from a local clone or Git entry to npm, remove that old
entry rather than configuring this plugin twice.

Runtime exports intentionally point to the included TypeScript sources, because
OpenCode 2.4.4 disables install lifecycle scripts for plugins. Git installations
do not depend on `prepare` or a generated `dist` directory. Release packages also
include compiled output; they remain OpenCode/Bun plugins, not plain Node.js
programs.

See [OpenCode plugin documentation](https://opencode.ai/docs/build/plugins) for
configuration details.

### Use your existing accounts

Add accounts through OpenCode's own OpenAI account management. With routing
**ON**, new eligible model requests are assigned automatically. An account pool
needs at least two compatible accounts for rotation.

## Supported accounts

| Authentication | Routing |
| --- | --- |
| ChatGPT browser / headless OAuth | Shared compatible pool |
| ChatGPT token-sharing OAuth | Separate compatible pool |
| API keys, unsupported methods or custom providers | OpenCode's native behavior |

Incompatible authentication families are never mixed. Two accounts visible in
OpenCode are not necessarily two accounts in the same routing pool. Both native
OpenAI package entrypoints in 2.4.4 are recognized; third-party OpenAI-compatible
providers are not included.

## Sidebar

The **Account Router** section appears in the main session's right sidebar:

- The orchestrator stays first, followed by the most recently used subagents.
- Ten sessions are shown initially; **Show N more** reveals up to ten additional
  sessions, and **Show less** restores the initial view.
- Each row shows an account number and the session title. Missing agent prefixes
  are added; long titles are truncated to the available width.
- Click a row to open its session. Hover highlights the row without changing its
  agent color.
- The header collapses the list independently of the routing switch.
- **Accounts**, immediately left of the routing switch, opens the account menu.
  Its neutral action-button background is separate from the green/red routing state.
- All controls activate on a completed primary-button press and release.
  Control labels are nonselectable; session titles remain selectable.

Agent colors use public OpenCode theme and agent data, following OMO-Slim 3.0.9's
palette-selection behavior without requiring or importing that plugin.

### ON / OFF

**ON** routes newly admitted eligible requests through this plugin.
**OFF** delegates subsequent requests to OpenCode's selected account.

Already-admitted responses continue normally. Switching OFF does not erase
assignment history or the allocation cursor. While OFF, displayed numbers
describe stored history, not necessarily the account OpenCode is currently using.
The preference is saved per Location and is controlled only from the sidebar.

### Choose accounts for routing

Run **`/oai-router-accounts`** or click **Accounts** in the sidebar header to open the
same scrollable account menu. Each row shows the native account number and label,
with its own **ON / OFF** button.

All accounts default to **ON**, including newly added accounts. Preferences are
saved per Location using stable native credential IDs. Turning an account OFF
does not delete it, change OpenCode's selected account or renumber the list.

While the main routing switch is ON, only enabled, compatible accounts can
receive new routed requests or unsent failover attempts. Responses already sent
are not interrupted. If no enabled compatible account is available, the request
stops instead of falling back to a disabled account or another authentication
family. With the main switch OFF, OpenCode retains control of account selection.

For example, when every account is disabled, the plugin reports:

```text
[opencode-openai-session-router] All OpenAI accounts are disabled for routing. Enable an account with /oai-router-accounts.
```

This is a plugin-owned error, not a simulated OpenCode authentication error.

### Account numbers

Numbers start at **0** and match OpenCode's **Connected accounts** menu: sorted by
credential label, then stable credential ID. Selecting another account does not
renumber existing assignments. Renaming, adding or removing accounts can change
their menu positions.

Assignments are stored using stable native credential IDs, never display
numbers. `—` means an unknown, removed or non-OpenAI assignment; another account
at the same number does not inherit its history.

## Rate-limit behavior

Each logical operation tries compatible accounts in order, without cooldowns,
reset-time tracking or persistent account blacklists. Recognized structured
WebSocket throttle errors are also handled when no numeric status is supplied.

Intermediate failures stay inside the original model invocation, so they do not
send premature subagent completion reports. If every candidate fails, the
original assignment remains and OpenCode receives the final error normally.

Once observable output has started, a rate limit stops the request instead of
replaying it. Partial responses are not automatically continued.

## Important limitations

- **Version-sensitive:** tested against OpenCode 2.4.4 and Bun 1.3.14 on Windows.
  Other versions and platforms are not yet verified.
- **WebSocket overhead:** fresh connection affinity sends full native history
  rather than reusing cross-call incremental checkpoints.
- **Diagnostics:** unusual non-JSON 429 bodies may retain the native message and
  status but receive a different native error category.
- **Transport boundaries:** connect-time native HTTP fallback is supported.
  Later connection failures are not silently bridged or replayed.
- **Live validation:** automated checks do not independently prove which real
  upstream account was charged. Real 429 recovery, encrypted-history portability
  and physical mouse behavior still need manual validation.

Session associations and the routing preference are stored through OpenCode's
plugin storage without OAuth tokens. Independent processes writing the same
Location and moving session history between Locations are not supported.

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run build
```

The suite uses synthetic accounts and owned local transports. Never use saved
credentials in automated tests.

See [CONTRIBUTING.md](CONTRIBUTING.md) for contributor notes.

## Automated releases

Validated pushes to `main` increase the patch version, build the package and
create a tagged GitHub Release. Pull requests only run checks. npm publication
uses tokenless trusted publishing and is enabled separately after the package
owner configures it; no npm credentials are stored in this repository.

## License

Licensed under the [GNU General Public License, version 3 only](LICENSE)
(`GPL-3.0-only`).
