# OMP Peers

Cross-session messaging, master-session control, and model routing for [OMP](https://github.com/can1357/oh-my-pi). Run separate OMP sessions on one machine, then coordinate them from a session you designate as master.

This repository contains the OMP extension and the optional Python peer watcher. It contains no credentials, session histories, or personal model configuration.

## Install

Use OMP 18.18.1 and npm. OMP supplies the TypeScript runtime and native locking library; there is no build step. The optional watcher needs Python. The commands below run in a POSIX shell or native PowerShell (use `npm.cmd` if your PowerShell policy blocks npm's script shim).

```sh
git clone https://github.com/PIIIX-org/omp-peers.git
cd omp-peers
npm ci --omit=dev --ignore-scripts
omp plugin link .
```

On Windows use native x64 OMP and Bun, not WSL. Keep your profile and plugin on a local NTFS drive. Run as your normal account. Use `omp plugin link .` from the checkout; if linking is denied, enable per-user Developer Mode where permitted or use the single-session `--extension` form below. Do not elevate the host or broaden ACLs to fix a permission error. The Windows CI target is the locked published OMP 18.18.1 host on Bun 1.4.4; other runtime and architecture combinations are not verified.

Start new OMP sessions after linking. For a one-session trial without installing:

```sh
omp --extension ./omp-peers
```

If you already load a standalone `peers.ts` from `~/.omp/agent/extensions`, choose either that copy or this plugin before starting new sessions. Loading both creates duplicate commands and sockets. Installing this package does not change existing sessions.

## Use

Open two OMP sessions. In the coordinating session:

```text
/peers list
/peers master
/peers msg <peer-id> Please report the current blocker.
/peers do <peer-id> status
/peers do <peer-id> tail 6
/peers do <peer-id> rename API worker
/peers release
```

Target a peer by its stable ID, exact name, or unique name/ID prefix. Exact IDs take precedence over another peer's name. Use `all` to target the other logical sessions. Targets exclude the sending logical session, including its legacy aliases. `/peers` opens the interactive dashboard.

### Session identity and master restoration

Resume the same saved OMP session (`omp --session <session-file>` or OMP's resume picker) to keep its peer ID and name. Each ID derives from the host's session ID; PID and random `instance` identify the current process incarnation. Starting a new session or branching creates a new logical peer. Sessions without saved files cannot resume after exit.

To remember master ownership for this session:

```text
/peers master --restore
```

`/peers master` claims the role without enabling restoration. The extension checks remembered ownership on startup and every five seconds. It waits while another live master owns the role; it does not replace that master. `/peers release` releases ownership and disables restoration for the current logical session, including after restart. Until you release it, closing or crashing a remembered master preserves that preference.

Kernel-backed locks permit one plugin writer per logical session and one master. A second process opening the same session cannot publish a server, send peer requests or claim master; it reports `session already owned`. Close that process and resume it after the owner exits. The host may also reject duplicate sessions through its own session lease. Process exit releases the locks, including after a crash. A live legacy master also blocks a new claim, but legacy versions cannot honor the new lock protocol; upgrade all peers before relying on concurrent master claims.

If a legacy peer overwrites a live upgraded master's claim, the displaced peer drops its kernel lock on the next five-second refresh without deleting the legacy claim. Other upgraded peers can claim after the legacy master releases; a displaced `--restore` session retries automatically. This recovery also applies when restoration is disabled, but does not make concurrent legacy claims safe.

The extension stores names, restore preferences and, per session, whether its last run ended cleanly and was working for the master (two booleans the pause restart rule reads) under `~/.omp/agent/peer-sessions` (private directory and files), with lock/registry files under `~/.omp/run/peers`. Preserve this metadata when moving a saved session to another home. Do not publish it. The first upgrade changes the old process-only peer ID once; Unix peers still discover legacy six-hex IDs. Restart upgraded sessions to obtain stable addresses. Deleting a session's metadata forgets its restore preference and fallback name, but its session-derived ID stays the same.

One plugin process serves one logical session at a time. When a host runs several sessions in one process (for example ACP, where each session has its own session manager), the first bound session owns the process's peer identity, server and master claim. Refreshes and events from other sessions in that process are ignored: they do not rebind, tear down or swap the claim, and `/peers` commands from them act on the pinned session. Run one process per session to peer several. OMP's own `/new`, `/resume` and `/fork` mutate the pinned session's manager in place and emit `session_switch`, which still moves the process to the new logical session and releases the old master claim. A `session_switch` from any other session's manager is ignored too. When the pinned session shuts down, the process unpins.

Session metadata is written only when it holds non-default state (a name, `/peers master --restore`, or an unpinned routing policy). Default and `--no-session` sessions create no file; an existing file keeps being updated, so `/peers release` and `/peers pin` persist. A file recording a different session ID is never overwritten.

Duplicate registrations remain visible; listing never deletes a live duplicate. Roster flags show `duplicate-name:<ids>` and `duplicate-session:<ids>`. Same-name sessions with different logical identities are each legitimate. Duplicate-name sends fail with candidate IDs: retry with the exact intended ID.

`canonical` identifies a stable registration whose live socket confirms its current PID, instance, logical session ID and owned session lock. Other aliases show `canonical:<id>`. Timestamps, name ordering and a held lock alone do not establish ownership. Unreachable, refusing or legacy writers without that proof show `canonical:unknown (use explicit ID)`; exact IDs still work subject to ordinary inbound/control gates.

Broadcasts deliver once per logical session, using its proved canonical writer when aliases exist. If any duplicate logical session has no proved writer, the entire broadcast fails before delivery and lists actionable IDs; send to an explicit ID instead. Unique legacy sessions and same-name distinct sessions continue to receive ordinary broadcasts.

### Optional features

- Standing rules: `/peers rules add|remove|list|explain` stores scoped (global, group, session) instructions once and appends the matching ones at each main-agent start. See [docs/features/rules.md](docs/features/rules.md).
- Session groups: `/peers groups add|remove|delete|members|list|preview` keeps named sets of sessions; `group:<name>` is a target for `msg`, `report`, `do`, `peers_send` and `peers_control` that skips and lists paused, refusing and locked members. See [docs/features/groups.md](docs/features/groups.md).
- Session templates: `/peers templates add|show|list|remove|apply|launch` keeps named, user-configured model, role prompt, rules and groups; a template is applied only by the session itself after `apply --yes` (`OMP_PEERS_TEMPLATE=<name>` in a new session only shows the plan), and `launch` only prints the shell line. See [docs/features/templates.md](docs/features/templates.md).
- Decision inbox: sessions queue short user questions with `peers_decision` or `/peers inbox ask`; the master lists, answers or defers them with `/peers inbox`, and an answer is sent once to the live asking session. See [docs/features/inbox.md](docs/features/inbox.md).
- Session task board: `/peers board list|assign|set|clear|stale` keeps a persisted board of each session's assigned task and last reported status (stable-ID keyed, honest about stale and unknown). See [docs/features/board.md](docs/features/board.md).
- Pause and resume: `/peers pause [reason]`, `/peers pause status` and `/peers resume` persistently stop automated wakes (master messages and prompts, watcher digests) of a session until it is resumed; status and listing still work. Every pause records who set it: the master may resume only a session it paused itself (`/peers do <peer> resume`), a session paused by its own user stays paused until that user runs `/peers resume`, and a session that was idle when OMP was killed or crashed comes back paused (by the restart rule) until its own user resumes it. See [docs/features/pause.md](docs/features/pause.md).
- Shared locks: `/peers locks acquire|renew|release|status` and the `peers_lock` tool give sessions named locks and semaphores with capacity, owner-only release and TTL expiry; contention returns `busy` instead of waiting. See [docs/features/locks.md](docs/features/locks.md).
- Audit log: `/peers audit on|off|status|tail|clear --yes` keeps an opt-in, private, local record of master control attempts and outcomes (no prompt text, setting values or transcripts). See [docs/features/audit.md](docs/features/audit.md).
- Report-driven dependencies: `/peers deps add|list|preview|pending|approve|reject|remove|enable|disable|ledger` turns a session's structured DONE report into a queued prompt for another session; confirm mode by default, `--auto` only when you add it, deduplicated across restarts, never to a paused session. See [docs/features/deps.md](docs/features/deps.md).
- Auto-compact (opt-in, off by default): `/peers autocompact on|off|status|set|add|remove|log|reset-suppression` lets sessions you list compact themselves at a safe turn boundary above a context threshold, with a cooldown, an hourly limit, loop suppression and a private audit log; it is local to each session and nothing remote can trigger it. See [docs/features/autocompact.md](docs/features/autocompact.md).
- Watchdog: `/peers watchdog on|off|status|check|set|override|clear-override|ack` is an opt-in alert for sessions that look stuck (busy too long, repeated failed turns, nearly full context) with per-session overrides, scoped recipients, cooldown deduplication and metadata-only alerts; unknown data is shown as `unknown` and never alerts, a paused session is never messaged, and nothing is interrupted, restarted or resumed. See [docs/features/watchdog.md](docs/features/watchdog.md).
- Scheduled digests: `/peers digest on|off|status|set|preview|now|history|clear --yes` is an opt-in, master-only summary of the task board, pending decisions and paused sessions on an hourly, daily or weekly schedule in a configured time zone and group scope; one digest per slot (claimed before it is produced), one catch-up digest after a restart, unknown stays unknown, credential-looking text withheld, delivered only to the master's own next agent start or a local notification and never to another session. See [docs/features/digest.md](docs/features/digest.md).
- Usage and estimated cost: `/peers usage on|off|status|list|set|price|unprice` lets a session opt in (private by default) to publishing the host's numeric token counters; the master lists them with `subscription`, `estimate` (catalog or your own per-model prices, optional currency rate) and `billed` (always unknown) labelled separately, unknown counters stay unknown, and a restart or duplicate registration never double counts. No provider request, transcript or message text is read. See [docs/features/usage.md](docs/features/usage.md).
- Dashboard: `/peers dashboard [--group <name>] [--stale-after <seconds>] [--panels ...] [--once]` is a read-only terminal view (a live overlay in the TUI, one text snapshot with `--once` or in RPC/print) of sessions, groups, locks, the task board and pending decisions; unknown and stale data are labeled, credentials, transcripts and escape sequences are hidden, and opening or refreshing it never wakes or controls a session. There is no web surface. See [docs/features/dashboard.md](docs/features/dashboard.md).
- Discord bridge (opt-in, off by default): `/peers discord on|off|status|log|test|clear-queue|set` posts the reports the master accepts to one Discord channel through a webhook or a bot token (the credential lives in a 0600 file outside the repository; only its path is stored). Posts are a fixed template with credential-looking text withheld, links and absolute paths removed, mentions neutralised (`allowed_mentions` always empty) and a byte cap; queue, rate, retries and a circuit breaker are bounded; 401/403 stops it. A separate, off-by-default inbound switch lets up to 8 allowlisted Discord users run the read-only `!peers status|list|help` and nothing else. Never a user account. See [docs/features/discord.md](docs/features/discord.md).
- External events (opt-in, off by default): `/peers events on cli|on webhook <port>|off|status|source|route|routes|pending|approve|reject|log|quiet|test` turns events from outside OMP into messages for an owning session through your own routes. Primary ingress is a private local spool (`scripts/omp-peers-event.ts`); an optional loopback-only webhook (127.0.0.1, HMAC-SHA256 signature, secret read from a file outside any repository, 64 KiB bodies) is the second. Event text is validated, redacted and framed as untrusted data, deduplicated by event id, rate-limited and queue-bounded; informational routes deliver automatically (never to a paused, refusing or locked session; optional daily quiet hours hold them), while `work` routes only queue until you `approve` them. GitHub events are identified and typed from the signed body only, never from unsigned headers. The receiving session renders the event frame itself, so event text cannot claim authority. GitHub is one example adapter, not a dependency. See [docs/features/events.md](docs/features/events.md).
- Multi-host peers (opt-in, off until you add a host): `/peers hosts add|remove|list|status|test|pin|sessions|msg` lists and messages sessions on another machine you control, over your own `ssh` (one short-lived subprocess per request, a restricted `authorized_keys` forced command on the remote, `StrictHostKeyChecking=yes`, no listener, no discovery, no daemon, no stored keys). Only `hello`, `list` and one informational `message` per command are allowed; control is never remote, the remote session's pause and refusal rules apply, and replays, relay loops, oversize requests and unknown operations are refused. See [docs/features/hosts.md](docs/features/hosts.md) for the threat model, setup, revocation and exact limits.

### Tools

- `peers_list`: list sessions, models, effort, busy/idle state, background job/subagent counts, settled state, context usage, and the master.
- `peers_send`: deliver an agent-attributed message to a peer, `all` or `group:<name>`. Supply either `text` for an ordinary message or `report` for a structured report, never both. Reports deliver immediately; successful same-turn main-session delivery to the current master can suppress a redundant watcher notice.
- `peers_control`: master-only prompt, abort, compact, model, effort, subagents, setting, rename, tail, shutdown, pause, or resume. `status` does not require master ownership. `resume` clears a pause only if the master set it: a pause by the session's own user, or the automatic pause after a restart, can only be cleared by that user with `/peers resume`, and a subagent can never resume.

A message to an idle peer can start a model turn and consume its provider quota. A master's `prompt` starts or queues user work. `abort`, `compact`, and `shutdown` affect running sessions; review your target before sending them. Status and tail inspect local state without asking a model.

### Structured reports

Tool input is `{ "to": "<peer|all>", "report": { ... } }`. The command accepts the same report object as JSON: `/peers report <peer|all> <json-report>`. No shell quoting around the JSON is needed. Ordinary `/peers msg` and `text` messages are unchanged.

| `kind` | Required report fields |
| --- | --- |
| `DONE` | `unit`, `evidence: { description, references? }` |
| `BLOCKED` | `unit`, `blocker`, `nextAction` |
| `WAITING` | `unit`, `background: "pending" \| "none" \| "unknown"`, `nextAction` |
| `DECISION` | `unit`, `question` |

All objects reject unknown fields. `unit`, `description`, `blocker`, `nextAction` and `question` are human descriptions, not identifiers: one trimmed line, 1–240 UTF-16 code units, no control/format characters, with at least two letter-bearing Unicode word segments. Two segments must have whitespace between them or a natural adjacent word boundary from `Intl.Segmenter("und")`. This rejects single identifiers, URLs and space-stripped Latin prose without guessing missing spaces. CJK and other naturally segmented scripts need no ASCII spaces. Segmentation is Unicode/ICU-dependent; single-word descriptions must be expanded, punctuation-only boundaries do not count, and format characters (including joiners) are deliberately unsupported. This checks explicit readable structure, not grammar, truth, language or hidden compression inside otherwise valid text.

DONE evidence requires a readable `description`; optional `references` holds 1–8 nonempty whitespace-free identifiers/URLs (at most 512 code units each, no controls/format characters). References alone cannot replace that description. WAITING always states background work explicitly; `none` and `unknown` are not inferred DONE. Reports do not inspect jobs or prove completion. Include any decision choices/context in `question`.

For example:

```text
/peers report <peer> {"kind":"DONE","unit":"Report validation","evidence":{"description":"Consumer checks passed","references":["tests/notifications.ts"]}}
```

The attributed agent message contains exactly:

```text
DONE
Unit: Report validation
Evidence: Consumer checks passed
References: tests/notifications.ts
```

Other kinds render `KIND`, `Unit: …`, then `Blocker: …` and `Next action: …`; `Background: pending|none|unknown` and `Next action: …`; or `Question: …`, respectively, on separate lines. References are comma-separated on a single optional line. Invalid tool, command or inbound socket reports fail before delivery/rate consumption; no reconstruction or partial delivery is attempted.

The registered tool uses a permissive object ingress before strict handler validation, with the full typed send/report shape retained in its schema for discovery. This prevents OMP's schema-repair pass from discarding unknown report fields or optional nulls before validation. Explicit nulls (including `report: null` with `text`, or `evidence.references: null`) are rejected, not treated as omitted values.
The host can still apply schema-independent argument normalization before extension handlers. This is not a byte-for-byte validation boundary for original model output.

The local message RPC carries `{ "op": "message", "report": { ... }, "from": { ... } }` without `text`. Same-user trust, refusal, rate limits, attribution and master controls are unchanged. Receipt journals store only kind and session/turn/destination metadata, never report fields. Child-agent reports still deliver but cannot suppress their parent's turn notice. Upgrade both ends: the old `report: "DONE"` marker API and old command syntax are rejected, not interpreted as missing structured fields. Old receivers reject report-only messages as empty; new structured reports are not silently downgraded. Explicitly send ordinary `text` if a legacy peer must receive a message (without report suppression).


### Background activity and quiescence

Peer registry JSON and the read-only `status` RPC expose:

| Field | Meaning |
| --- | --- |
| `activity.activeJobs` | Running background jobs owned by this session or descendant agents. Includes task jobs; excludes foreground-backed jobs. |
| `activity.activeSubagents` | Descendant subagents with a live streaming session. Excludes idle/parked agents, advisors and unrelated session trees. |
| `activity.unknownReasons` | Fixed capability/reliability reason codes; no job labels, commands, output or transcript content. |
| `hasPendingAsyncWork` | The host's owner-scoped async-wake predicate, including pending delivery and delivered results awaiting injection. |
| `isSettled` | Conservative tree quiescence at observation time. `true` means no observed running jobs/agents, queued/admitted input, async/IRC wake, post-prompt work or advisor review backlog, and autonomous scheduling proven disabled. It does not mean the task passed its acceptance criteria. |

Counts and predicates use `null` for unavailable capabilities. Older registrations may omit these fields. Neither case means zero or settled. Text status uses `jobs:? agents:? settled:unknown`. Job and subagent counts overlap for task-backed workers; do not add them together.

Status reads current host metadata on each request; the registry refreshes on lifecycle events and at most five seconds after completion/cancellation. A running job prevents `isSettled: true` even if its automatic delivery is suppressed. Cancellation removes the running count; completion may leave pending wake work after the count reaches zero.

OMP 18.18.1 exports the read-only `AgentRegistry` under `@oh-my-pi/pi-coding-agent/registry/agent-registry`. The plugin validates its own registry ref against the current session ID before reading that local session's public `getAsyncJobTree()`, `hasPendingAsyncWork()`, queue/admission and wake-state APIs. It checks `getAdvisorStatusOverview().advisors[].backlog` for queued or in-flight reviews in the root and live descendants; unavailable advisor state keeps settlement unknown. It walks metadata parent links and uses `registry.isRunning()` to count streaming children. It does not scan transcripts, count OS processes as jobs, or revive parked agents.

The host's scheduled-turn probe belongs to mode owners, so active/paused autonomous modes retain `isSettled: null` with `autonomous_scheduler_unavailable` unless known work already makes it `false`. TUI status needs `ctx.sessionModes.getState()` to prove goal/loop/vibe modes inactive. RPC status needs the local session's public `getGoalModeState()` to prove no goal mode. Unsupported mode/host capabilities remain unknown.


### Model routing

Prompt classification defaults to enabled on the sender, but **receivers keep their current model and effort by default**. OMP 18.18.1 exposes the current model, not top-level operator-selection provenance, so the plugin conservatively treats every session as pinned. Normal prompts still dispatch; only automatic model/effort changes require a local opt-in. Status/registry show `routing:keep` or `routing:auto`.

```text
/peers route
/peers route off
/peers do <peer-id> model openai-codex/gpt-6.1-sol
/peers do <peer-id> effort high
/peers do <peer-id> subagents task=openai-codex/gpt-6.1-sol:high,scout=google-antigravity/gemini-3.8-flash:low
/peers do <peer-id> subagents clear
```

On the receiving session, `/peers unpin` opts in to automatic prompt tiering; `/peers pin` restores the safe default. This policy is saved per logical session under `~/.omp/agent/peer-sessions` and survives resume; it is not a host model pin and does not change OMP configuration. A later local `/model` selection does not revoke the explicit `unpin` opt-in: run `/peers pin` before delegating if that selection must remain fixed. Sender `/peers route off` disables its automatic proposals, not receiver pins.

`tier: "keep"` always preserves both model and effort. Other tiers alone do not bypass pins. An authorized master can explicitly override with `peers_control` `{action:"prompt", to:"<peer-id>", text:"...", tier:"heavy", overridePin:true}`; direct `model` and `effort` actions are also explicit overrides. Successful explicit changes pin the resulting selection again. Set effort with its own action instead of relying on a model-selector suffix. Control still requires the existing master authorization and receiver unlock.

Busy sessions queue ordinary prompts without automatic model/effort changes. Explicit prompt/model/effort overrides fail while busy, without dispatch or mutation; retry after the current turn ends. Unavailable requested models (including failed credentials) fail before effort changes or prompt dispatch; no replacement model is selected. Configured role aliases retain OMP's operator-configured priority-list semantics and the resolved identity is reported. Every applied route reports old/new model, old/new effort and reason to the sender and in a visible receiver notice/history entry; retained routes explain the pin or busy reason to the sender.

Default prompt tiers:

| Tier | Model role | Effort |
| --- | --- | --- |
| light | `@smol` | minimal |
| standard | `@default` | medium |
| heavy | `@slow` | high |

Define the OMP roles with models you can access. The plugin does not create provider logins or choose a paid plan. If a newly authenticated provider appears in `omp models` but a peer reports `unknown model`, check that peer's authenticated availability; a fresh CLI listing and a running session can have different refresh timing.

To override tiers, create `~/.omp/agent/peers.json`:

```json
{
  "tiers": {
    "light": { "model": "@smol", "effort": "low" },
    "standard": { "model": "@default", "effort": "medium" },
    "heavy": { "model": "@slow", "effort": "high" }
  },
  "subagentTiers": {
    "scout": "light",
    "sonic": "light",
    "task": "standard",
    "reviewer": "heavy"
  }
}
```

Subagent auto-routing defaults to `auto-managed`: it runs while a master exists and the peer allows control. `auto` enables it without a master; `auto-off` disables it. **OMP operator `task.agentModelOverrides` pins win over both manual peer overrides and automatic routing.** To deliberately replace an operator task pin, the operator must edit/clear that setting explicitly (or authorize the master's existing `setting` action); ordinary peer subagent overrides cannot bypass it. If the host cannot expose task-pin settings, the plugin leaves the host selection intact. Otherwise manual peer overrides beat automatic tiering, and automatic routing leaves `seance` alone. Overrides affect future spawns until cleared or process exit. Unavailable plugin-selected models block the spawn instead of falling back; applied replacements include old/new selectors and their routing reason in the host's visible route note.

Supported API evidence: the pinned 18.18.1 package declares `ExtensionContext.model`, `ctx.models.current()/list()`, `ExtensionAPI.setModel(): Promise<boolean>` and `setThinkingLevel()`, but no top-level pin-provenance field. Its public `AgentSession.setModel(model, role?, {selector?, thinkingLevel?, persist?})` and `setModelTemporary()` are setters, not evidence that an existing selection is unpinned. The public `config/model-resolver` function `resolveModelRoleValue()` returns the selected model, role effort and selector warnings; the plugin rejects warnings rather than accepting a malformed-selector fallback. The settings registry exposes `task.agentModelOverrides`, and `before_subagent_spawn` exposes original `patterns` plus a visible result `note` and `block/reason`. The plugin uses these supported APIs rather than inventing host pin metadata.

### Runtime settings

The master can inspect or override non-protected OMP settings on another peer:

```text
/peers set <peer-id> get modelRoles
/peers set <peer-id> set defaultThinkingLevel "high"
/peers set <peer-id> clear defaultThinkingLevel
```

These overrides live in memory and do not save configuration files. The extension rejects protected settings such as credentials, provider transports, trust, and approval policy. Setting support requires the host's settings-registry API.

## Local trust and privacy

The trust boundary is the OS account. Unix peers share `~/.omp/run/peers` with a `0700` directory and `0600` sockets/registry files. The extension checks master identity for control requests, but a process running as the same OS user can read the registry, claim that identity, or alter the files. This is coordination between trusted local processes, not an authentication boundary against same-user malware.

On Windows the registry is under `%USERPROFILE%\.omp\run\peers`. Local named pipes reject remote clients, allow only the current token user and check the server's user before sending. Each endpoint includes a random instance ID. Discovery checks process creation time as well as PID. The registry, session records, feature state and watcher use owner-only Windows ACLs in place of the Unix modes in this guide. A shared directory, UNC path, junction, alternate data stream or multiply linked file is not a private state location. Keep existing files backed up; do not point the plugin at another user's registry.

For file-backed credentials, use an absolute local path outside the checkout, owned by your SID with one access grant to that SID (for example, a file created inside the plugin's private state directory). Double-quote Windows paths containing spaces in `/peers discord set` and `/peers events source add ... --secret-file`. Invoke the event producer with `bun scripts/omp-peers-event.ts --source <name>`. Optional multi-host commands use native `ssh.exe` from an absolute PATH directory; configure OpenSSH and verify host keys separately. Never paste a credential into a command.

Registry files expose session names, working directories, models, session IDs, and busy/context metadata. Tail requests can expose transcript text. The plugin sends no telemetry itself; model turns and OMP's own services follow your OMP configuration.

```text
/peers lock
/peers unlock
/peers refuse
/peers accept
```

`lock` rejects master control while permitting messages and status. `refuse` rejects all inbound requests. Set `OMP_PEERS_INBOUND=refuse` before launching a session to refuse inbound requests from startup. A new process starts unlocked unless configured to refuse.

The registry and tier configuration use the fixed paths above, shared across OMP profiles under the same OS home. Profile isolation alone does not isolate these peers. Print/JSON sessions do not start a peer server; child agents share the main session's identity. On normal shutdown or a session switch, the extension removes its registry/socket and releases its live master claim; remembered master preferences remain until `/peers release`. Listing peers also removes entries for dead processes after acquiring their identity lock.

## Optional persistent peer watcher

Run from this checkout with Python 3.9 or newer:

```sh
python3 tools/watch.py
```

The watcher keeps running without OMP or a master. It queues metadata-only turn-ended transitions and sends a readable digest to the current master through the local message RPC, at most once per five minutes by default (`--digest-interval 300`). Digests use notification-only delivery: they remain available for the next ordinary turn without starting or extending a model turn or requiring an acknowledgement from the agent. Explicit reports keep their immediate ordinary delivery route and may start a model turn. A turn-ended or idle event does not prove task completion. Notifications distinguish an agent yield from live quiescence, report available background counts, and retain `UNKNOWN` on older or unavailable hosts.

The watcher deduplicates by stable session and event IDs, keeps a version-1-compatible outbox across restarts, and excludes the current master's events to prevent feedback. It suppresses an empty notice only after an acknowledged explicit report for the same logical session, agent-loop turn and current master destination. Initial idle peers, replacement-process initial idle states and departures do not count as completions. It reads peer registry, plugin notification metadata and selected legacy lifecycle-log metadata, never session transcripts. State lives under `$HOME/.omp-peer-watch` with a `0700` directory and `0600` files; state and logs still contain private session metadata. Only one watcher may use a runtime directory.

On Windows, run `py -3 tools/watch.py` in PowerShell and stop with Ctrl+C. For optional per-user startup, use `py -3 tools/install_watcher.py install`; remove it with `py -3 tools/install_watcher.py uninstall`. See [Windows watcher lifecycle](docs/watcher.md#windows-logon) before installing.

For macOS startup independent of OMP:

```sh
python3 tools/install_watcher.py install
```

The installer renders a portable LaunchAgent template with `RunAtLoad` and `KeepAlive`. It accepts `--label`, `--state-dir`, `--python` and `--digest-interval`; it refuses to overwrite an unmanaged watcher. Use `python3 tools/install_watcher.py uninstall` to stop and remove the default installation, or add `--purge` to remove its known state/log files. [Installation, migration, privacy and completion semantics](docs/watcher.md) cover custom labels and runtime directories, Linux foreground use, delivery limitations, and offline checks.

## Contributing

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for the protected branch, CI, independent review, and merge-commit workflow. Every change goes through a pull request.

Keep patches scoped and verify them with isolated OMP sessions. Use a temporary OS home when testing so you cannot send control requests to your real sessions. Do not commit credentials, transcripts, registry snapshots, watcher state, or logs. Preserve PR history with merge commits; squash/rebase merges and force pushes are not accepted.

Run the integration smoke from this checkout on Unix. On Windows use `bun test tests/windows_native.test.ts`, `python tests/windows_smoke.py` and `python tests/routing_smoke.py` after `npm ci --ignore-scripts`. The logon registration test is confined to the disposable GitHub-hosted Windows runner.

```sh
python3 tests/smoke.py
```

```sh
npm run test:activity
npm run test:identity
npm run test:activity-smoke
npm run test:routing
npm run test:routing-smoke
```

Activity regressions cover job completion/cancellation, delivery gaps, streaming versus parked agents and unavailable capabilities. The activity smoke registers real session-owned jobs in a disposable OMP process and checks both socket status and registry refresh. It acknowledges a completion before delivery to avoid a model wake; it does not connect to a provider.

The routing regression loads the extension with deterministic host callbacks in a disposable home and exercises its real Unix socket, authorization, prompt dispatch, pins, unavailable credentials and subagent hook. The routing smoke uses real OMP processes for visible old/new reports, pin policy, unavailable prompt rejection and resume persistence. It sends no successful user prompt to the actual host, so neither scenario needs a provider turn.


The smoke links the plugin into a temporary home and runs real OMP RPC processes with a keyless local-only model configuration. It exercises control gates, model switching, saved-session restarts, crash recovery, master contention/restore opt-out, legacy-overwrite lock recovery with and without auto-restore, duplicate-name and logical-alias rosters, exact-ID/name collisions, deduplicated and blocked broadcasts, and watcher cleanup. Legacy fixture sockets receive explicit-ID messages locally without waking a model. It uses no real provider credentials or model turns and removes its temporary state on exit.

## License

Copyright (c) 2026 PIIIX-org contributors.

Choose either the [MIT License](LICENSE-MIT) or [Apache License, Version 2.0](LICENSE-APACHE), at your option. SPDX: `MIT OR Apache-2.0`.
